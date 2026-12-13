import { describe, expect, it } from 'vitest';
import { discoverSpeciesKeys, facetAll, FacetOverflowError } from './gbif-taxonomy.mjs';

/**
 * Sahte GBIF: verilen kayıtlardan (her biri {family, genus, species, count})
 * occurrence facet yanıtı üretir. GBIF'in gerçek davranışını taklit eder:
 * `facetOffset` sınırı aşarsa HTTP 400 döner.
 */
function fakeGbif(records, { rejectOffsetAtOrAbove = Infinity } = {}) {
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    const q = new URL(url).searchParams;
    const offset = Number(q.get('facetOffset'));
    const limit = Number(q.get('facetLimit'));
    if (offset >= rejectOffsetAtOrAbove) {
      const err = new Error(`HTTP 400: ${url}`);
      err.httpStatus = 400;
      throw err;
    }
    const taxonKey = Number(q.get('taxonKey'));
    const field = q.get('facet');
    const inScope = records.filter(
      (r) => taxonKey === 7707728 || r.family === taxonKey || r.genus === taxonKey,
    );
    const attr = { familyKey: 'family', genusKey: 'genus', speciesKey: 'species' }[field];
    const totals = new Map();
    for (const r of inScope) totals.set(r[attr], (totals.get(r[attr]) ?? 0) + r.count);
    const counts = [...totals]
      .sort((a, b) => b[1] - a[1])
      .slice(offset, offset + limit)
      .map(([name, count]) => ({ name: String(name), count }));
    return { facets: [{ field, counts }] };
  };
  return { fetchJson, calls };
}

/** n türü verilen familya/cinslere dağıtır. */
function makeRecords(groups) {
  const records = [];
  let species = 1;
  for (const { family, genus, n } of groups) {
    for (let i = 0; i < n; i++) records.push({ family, genus, species: species++, count: 1 + (i % 7) });
  }
  return records;
}

describe('GBIF facet sayfalama', () => {
  it('sınır içindeki listeyi sayfa sayfa eksiksiz toplar', async () => {
    const { fetchJson } = fakeGbif(makeRecords([{ family: 100, genus: 10, n: 25 }]));
    const counts = await facetAll(fetchJson, 'taxonKey=100', 'speciesKey', { pageSize: 10, maxWindow: 100 });
    expect(counts.size).toBe(25);
  });

  it('sınırı aşacak listede FacetOverflowError fırlatır', async () => {
    const { fetchJson } = fakeGbif(makeRecords([{ family: 100, genus: 10, n: 50 }]));
    await expect(
      facetAll(fetchJson, 'taxonKey=100', 'speciesKey', { pageSize: 10, maxWindow: 30 }),
    ).rejects.toBeInstanceOf(FacetOverflowError);
  });

  it("GBIF'in ilk sayfadan sonraki 400'ünü de taşma olarak yorumlar", async () => {
    const { fetchJson } = fakeGbif(makeRecords([{ family: 100, genus: 10, n: 50 }]), {
      rejectOffsetAtOrAbove: 20,
    });
    await expect(
      facetAll(fetchJson, 'taxonKey=100', 'speciesKey', { pageSize: 10, maxWindow: 1000 }),
    ).rejects.toBeInstanceOf(FacetOverflowError);
  });

  it('ilk sayfadaki 400 taşma değil, gerçek hatadır', async () => {
    const { fetchJson } = fakeGbif([], { rejectOffsetAtOrAbove: 0 });
    await expect(facetAll(fetchJson, 'taxonKey=1', 'speciesKey')).rejects.not.toBeInstanceOf(FacetOverflowError);
  });
});

describe('tür anahtarı keşfi (familya/cins bölümlemesi)', () => {
  it('tek listede sınırı aşan floranın TAMAMINI familya bazında bulur', async () => {
    // Toplam 45 tür; tek listede 30'luk pencereye sığmazdı (gerçekteki ~11.000 > 10.000 durumu)
    const records = makeRecords([
      { family: 100, genus: 10, n: 20 },
      { family: 200, genus: 20, n: 15 },
      { family: 300, genus: 30, n: 10 },
    ]);
    const { fetchJson } = fakeGbif(records);
    const counts = await discoverSpeciesKeys(fetchJson, { pageSize: 10, maxWindow: 30, concurrency: 2 });
    expect(counts.size).toBe(45);
    for (const r of records) expect(counts.get(r.species)).toBe(r.count);
  });

  it('kendi başına sınırı aşan bir familyayı cinslere bölerek yine eksiksiz bulur', async () => {
    const records = makeRecords([
      { family: 100, genus: 11, n: 18 },
      { family: 100, genus: 12, n: 17 }, // familya 100 = 35 tür > 30'luk pencere
      { family: 200, genus: 20, n: 5 },
    ]);
    const { fetchJson, calls } = fakeGbif(records);
    const counts = await discoverSpeciesKeys(fetchJson, { pageSize: 10, maxWindow: 30, concurrency: 2 });
    expect(counts.size).toBe(40);
    expect(calls.some((u) => u.includes('facet=genusKey') && u.includes('taxonKey=100'))).toBe(true);
  });
});
