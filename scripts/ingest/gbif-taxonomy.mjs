#!/usr/bin/env node
/**
 * GBIF'ten Türkiye'de kaydı olan damarlı bitki (Tracheophyta) türlerini keşfeder.
 *
 * Yöntem: `/v1/occurrence/search` üzerinde önce `facet=familyKey`, sonra her
 * familya için `facet=speciesKey` ile Türkiye'de en az bir kaydı olan tüm tür
 * anahtarlarını ve kayıt sayılarını alır. Eskiden tek bir speciesKey listesi
 * sayfalanıyordu; GBIF'in facet derinlik sınırı (bkz. `discoverSpeciesKeys`)
 * bunu ~11.000 türde kırdı.
 *
 * Her tür anahtarı için `/v1/species/{key}` (kabul edilmemişse `acceptedKey`'e
 * takip edilir) ve `/v1/species/{key}/vernacularNames` (tr/en) çekilir.
 *
 * ÇIKTI: data/raw/gbif/species.json (gitignore'da; regenere edilebilir ham veri).
 * Bu script KESİNTİYE DAYANIKLIDIR: zaten çekilmiş türler bir sonraki çalıştırmada
 * atlanır — GitHub Actions runner'ında uzun sürebileceği ve iş zaman aşımına
 * uğrayabileceği için önemlidir (bkz. refresh-data.yml, actions/cache).
 *
 * Bu SADECE gerçek internet erişimi olan bir ortamda (GitHub Actions) çalışır —
 * geliştirme konteynerinin egress politikası api.gbif.org'u engelliyor.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchJsonRetry, mapWithConcurrency } from './lib/http.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const RAW_DIR = resolve(here, '../../data/raw/gbif');
const SPECIES_FILE = resolve(RAW_DIR, 'species.json');

const GBIF = 'https://api.gbif.org/v1';
const TRACHEOPHYTA_KEY = 7707728; // GBIF backbone: Tracheophyta (damarlı bitkiler)
// Occurrences adımında (bkz. gbif-occurrences.mjs) GBIF saatler süren bir 429
// fırtınasına girdi; bu adım kendi başına sorunsuz tamamlanmış olsa da, aynı
// çalıştırma içinde toplam yükü azaltmak için ihtiyatlı biçimde düşürüldü.
const CONCURRENCY = 4;
const SPECIES_LIMIT = process.env['GBIF_SPECIES_LIMIT']
  ? Number(process.env['GBIF_SPECIES_LIMIT'])
  : null;

/**
 * GBIF bir facet listesinin ne kadar derine sayfalanabileceğini sınırlıyor:
 * Aralık 2026'da `facetOffset=10000` çalışırken `facetOffset=11000` HTTP 400
 * döndü ve tam flora yenilemesini ilk adımda düşürdü (Türkiye'deki tür anahtarı
 * sayısı tek listede ~11.000'i aştı). Bu yüzden keşif artık TEK liste değil,
 * familya başına ayrı listelerle yapılır; bir familya yine de sınırı aşarsa o
 * familya cinslere bölünür. Bir tür tek bir familyaya/cinse ait olduğundan
 * parçaların birleşimi tam listeyle aynıdır.
 */
export const FACET_PAGE_SIZE = 1000;
/** `facetOffset + facetLimit` için ihtiyatlı tavan (gözlenen sınırın altında). */
export const MAX_FACET_WINDOW = 10000;

export class FacetOverflowError extends Error {}

/**
 * Tek bir facet alanının tüm değerlerini sayfalayarak toplar.
 * Tavanı aşacaksa (ya da GBIF ilk sayfadan sonra 400 dönerse)
 * `FacetOverflowError` fırlatır — çağıran sorguyu daha küçük parçalara böler.
 *
 * @param fetchJson  (url) => Promise<object>  — testlerde sahte GBIF verilir
 * @returns {Promise<Map<number, number>>} anahtar -> kayıt sayısı
 */
export async function facetAll(fetchJson, filter, field, opts = {}) {
  const pageSize = opts.pageSize ?? FACET_PAGE_SIZE;
  const maxWindow = opts.maxWindow ?? MAX_FACET_WINDOW;
  const counts = new Map();
  for (let offset = 0; ; offset += pageSize) {
    if (offset + pageSize > maxWindow) {
      throw new FacetOverflowError(`${field} facet'i ${filter} için ${maxWindow} sınırını aşıyor`);
    }
    const url =
      `${GBIF}/occurrence/search?${filter}&limit=0` +
      `&facet=${field}&facetLimit=${pageSize}&facetOffset=${offset}`;
    let data;
    try {
      data = await fetchJson(url);
    } catch (err) {
      if (err.httpStatus === 400 && offset > 0) {
        throw new FacetOverflowError(`GBIF ${field} facet'ini offset=${offset}'te reddetti (${filter})`);
      }
      throw err;
    }
    const page = data.facets?.[0]?.counts ?? [];
    for (const c of page) {
      if (c.name === null || c.name === undefined) continue;
      counts.set(Number(c.name), Number(c.count));
    }
    if (page.length < pageSize) return counts;
  }
}

/** Türkiye'de kaydı olan tüm Tracheophyta tür anahtarlarını familya/cins bölümlemesiyle bulur. */
export async function discoverSpeciesKeys(fetchJson = fetchJsonRetry, opts = {}) {
  const base = 'country=TR';
  console.log('Türkiye Tracheophyta tür anahtarları keşfediliyor (familya bazında facet)…');
  const families = await facetAll(fetchJson, `${base}&taxonKey=${TRACHEOPHYTA_KEY}`, 'familyKey', opts);
  console.log(`  ${families.size} familya bulundu.`);

  const counts = new Map();
  let split = 0;
  await mapWithConcurrency([...families.keys()], opts.concurrency ?? CONCURRENCY, async (familyKey) => {
    let part;
    try {
      part = await facetAll(fetchJson, `${base}&taxonKey=${familyKey}`, 'speciesKey', opts);
    } catch (err) {
      if (!(err instanceof FacetOverflowError)) throw err;
      split++;
      part = new Map();
      const genera = await facetAll(fetchJson, `${base}&taxonKey=${familyKey}`, 'genusKey', opts);
      for (const genusKey of genera.keys()) {
        const genusPart = await facetAll(fetchJson, `${base}&taxonKey=${genusKey}`, 'speciesKey', opts);
        for (const [key, count] of genusPart) part.set(key, count);
      }
    }
    for (const [key, count] of part) counts.set(key, count);
  });
  if (split) console.log(`  ${split} familya sınırı aştığı için cinslere bölündü.`);
  return counts;
}

/** Kabul edilmemişse (synonym) kabul edilen kayda takip eder. */
async function resolveAcceptedSpecies(key) {
  const record = await fetchJsonRetry(`${GBIF}/species/${key}`);
  if (record.taxonomicStatus && record.taxonomicStatus !== 'ACCEPTED' && record.acceptedKey) {
    const accepted = await fetchJsonRetry(`${GBIF}/species/${record.acceptedKey}`);
    return { record: accepted, originalSynonym: record };
  }
  return { record, originalSynonym: null };
}

async function fetchVernacularNames(key) {
  try {
    const data = await fetchJsonRetry(`${GBIF}/species/${key}/vernacularNames`);
    const tr = [];
    const en = [];
    for (const v of data.results ?? []) {
      const lang = (v.language ?? '').toLowerCase();
      if (!v.vernacularName) continue;
      if (lang === 'tur' || lang === 'tr') tr.push(v.vernacularName);
      else if (lang === 'eng' || lang === 'en') en.push(v.vernacularName);
    }
    return { tr: [...new Set(tr)], en: [...new Set(en)] };
  } catch {
    return { tr: [], en: [] };
  }
}

async function main() {
  await mkdir(RAW_DIR, { recursive: true });

  /** @type {Record<string, object>} */
  let checkpoint = {};
  if (existsSync(SPECIES_FILE)) {
    checkpoint = JSON.parse(await readFile(SPECIES_FILE, 'utf8'));
    console.log(`Var olan kontrol noktası yüklendi: ${Object.keys(checkpoint).length} tür.`);
  }

  const counts = await discoverSpeciesKeys();
  let keys = [...counts.keys()].sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0));
  console.log(`Toplam ${keys.length} benzersiz tür anahtarı bulundu.`);

  if (SPECIES_LIMIT) {
    keys = keys.slice(0, SPECIES_LIMIT);
    console.log(`GBIF_SPECIES_LIMIT=${SPECIES_LIMIT} — en çok kayıtlı ilk ${keys.length} tür işlenecek.`);
  }

  const pending = keys.filter((k) => !checkpoint[String(k)]);
  console.log(`${pending.length} tür yeni işlenecek (${keys.length - pending.length} zaten kontrol noktasında).`);

  let processed = 0;
  const acceptedCache = new Map();

  await mapWithConcurrency(pending, CONCURRENCY, async (key) => {
    try {
      const { record, originalSynonym } = await resolveAcceptedSpecies(key);
      const acceptedKey = record.key;

      let vernacular = acceptedCache.get(acceptedKey);
      if (!vernacular) {
        vernacular = await fetchVernacularNames(acceptedKey);
        acceptedCache.set(acceptedKey, vernacular);
      }

      checkpoint[String(key)] = {
        gbifKey: acceptedKey,
        occurrenceKey: key, // occurrence facet'inin orijinal anahtarı — occurrence eşleştirmesi için
        occurrenceCount: counts.get(key) ?? 0,
        canonicalName: record.canonicalName ?? record.scientificName,
        authorship: record.authorship ?? null,
        rank: record.rank,
        taxonomicStatus: originalSynonym ? 'SYNONYM' : (record.taxonomicStatus ?? 'ACCEPTED'),
        kingdom: record.kingdom ?? null,
        phylum: record.phylum ?? null,
        class: record.class ?? null,
        order: record.order ?? null,
        family: record.family ?? null,
        genus: record.genus ?? null,
        vernacularTr: vernacular.tr,
        vernacularEn: vernacular.en,
        synonymOf: originalSynonym ? record.canonicalName ?? record.scientificName : null,
        originalName: originalSynonym
          ? originalSynonym.canonicalName ?? originalSynonym.scientificName
          : null,
      };
    } catch (err) {
      console.warn(`  ⚠ tür ${key} atlandı: ${err.message}`);
    }

    processed++;
    if (processed % 200 === 0) {
      await writeFile(SPECIES_FILE, JSON.stringify(checkpoint));
      console.log(`  💾 ara kayıt: ${Object.keys(checkpoint).length} tür kontrol noktasında.`);
    }
  });

  await writeFile(SPECIES_FILE, JSON.stringify(checkpoint));
  console.log(`✓ ${Object.keys(checkpoint).length} tür data/raw/gbif/species.json içinde.`);
}

// Yalnızca doğrudan çalıştırıldığında — testler fonksiyonları import edebilsin.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
