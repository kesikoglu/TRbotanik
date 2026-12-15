#!/usr/bin/env node
/**
 * `gbif-taxonomy.mjs`'in bulduğu her tür için gerçek koordinatlı yayılış
 * kayıtlarını çeker.
 *
 * Tam GBIF Download API (hesap gerektirir, DOI üretir) yerine hesapsız arama
 * uç noktası kullanılır — `/v1/occurrence/search`. Derin sayfalama (offset+limit)
 * 100.000 ile sınırlı; ancak harita görselleştirmesi için tür başına birkaç yüz
 * nokta yeterlidir (istatistiksel örnekleme, tam sayım değil). Gerçek toplam kayıt
 * sayısı zaten `gbif-taxonomy.mjs`'in facet sonucundan `occurrenceCount` olarak
 * bilinir ve `distribution.occurrenceCount` alanında GÖSTERİLEN nokta sayısından
 * bağımsız olarak korunur — hangi rakamın "çizilen" hangisinin "gerçek toplam"
 * olduğu asla karıştırılmaz.
 *
 * ÇIKTI: data/raw/gbif/occurrences.json — { [acceptedGbifKey]: RawOccurrence[] }
 * Kesintiye dayanıklı: tür başına kontrol noktası tutulur.
 */
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { davisSquareFor, normalizeProvinceName } from '@trbotanik/shared';
import { fetchJsonRetry, mapWithConcurrency, rateLimiter } from './lib/http.mjs';
import { timeBudget, setStepOutput } from './lib/budget.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const RAW_DIR = resolve(here, '../../data/raw/gbif');
const SPECIES_FILE = resolve(RAW_DIR, 'species.json');
const OCCURRENCES_FILE = resolve(RAW_DIR, 'occurrences.json');

const GBIF = 'https://api.gbif.org/v1';
// İlk tam ölçekli çalıştırmada (13.319 tür, concurrency=6, sınırsız hız) GBIF
// birkaç saat sürdürülen yükten sonra 429 fırtınasına girdi. Concurrency
// düşürüldü ve toplam hız ayrıca dakikada 240 istekle (4/sn) sınırlandı —
// hem daha kibar hem de 429 tetiklenirse Retry-After'a uyan tek istekler
// halinde ilerler, art arda başarısız isteklerle zaman kaybetmez.
//
// İkinci tam ölçekli çalıştırmada (run 30491030720) concurrency=3'te bile
// son ~25 dakikada neredeyse her istek 429 aldı — kendi 240/dk sınırımızın
// çok altında. Bu, GBIF'in GitHub Actions'ın paylaşılan runner IP havuzunu
// (bizim trafiğimizden bağımsız olarak) zaten sınıra yakın tuttuğunu
// düşündürüyor. Concurrency 2'ye düşürüldü — tükenen deneme sayısını (ve
// dolayısıyla bir sonraki çalıştırmaya ertelenen tür sayısını) azaltmak için.
const CONCURRENCY = 2;
const REQUESTS_PER_MINUTE = 240;
const PER_SPECIES_LIMIT = Number(process.env['GBIF_OCCURRENCE_PER_SPECIES_LIMIT'] ?? 300);
const wait = rateLimiter(REQUESTS_PER_MINUTE);
// Bu adımdan sonra iNaturalist + Wikimedia + anlık görüntü adımlarına bırakılan süre.
const RESERVE_MINUTES = Number(process.env['GBIF_OCCURRENCE_RESERVE_MINUTES'] ?? 75);

async function fetchOccurrencesForKey(occurrenceKey, limit) {
  await wait();
  const page = await fetchJsonRetry(
    `${GBIF}/occurrence/search?country=TR&speciesKey=${occurrenceKey}` +
      `&hasCoordinate=true&hasGeospatialIssue=false&limit=${Math.min(limit, 300)}`,
  );
  return page.results ?? [];
}

function toRawRecord(rec) {
  const lat = rec.decimalLatitude;
  const lon = rec.decimalLongitude;
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;
  const square = davisSquareFor(lat, lon);
  return {
    id: `gbif-${rec.key}`,
    lat: Number(lat.toFixed(5)),
    lon: Number(lon.toFixed(5)),
    davisSquare: square,
    coordinateUncertaintyM: rec.coordinateUncertaintyInMeters ?? null,
    year: rec.year ?? null,
    // GBIF `stateProvince` denetimsiz serbest metindir (lokalite açıklamaları, eski
    // adlar, aksansız yazımlar dahil); yalnızca 81 kanonik ilden birine çözülüyorsa
    // saklanır, aksi hâlde `null` — "22 km north of Van" gibi bir değer il adı sanılmaz.
    province: normalizeProvinceName(rec.stateProvince),
    elevationM: typeof rec.elevation === 'number' ? Math.round(rec.elevation) : null,
    basisOfRecord: rec.basisOfRecord ?? 'OCCURRENCE',
    license: normalizeLicense(rec.license),
  };
}

function normalizeLicense(license) {
  if (!license) return 'UNKNOWN';
  const l = license.toUpperCase();
  if (l.includes('CC0')) return 'CC0';
  if (l.includes('CC-BY-NC-SA') || l.includes('CC BY-NC-SA')) return 'CC-BY-NC-SA';
  if (l.includes('CC-BY-NC') || l.includes('CC BY-NC')) return 'CC-BY-NC';
  if (l.includes('CC-BY-SA') || l.includes('CC BY-SA')) return 'CC-BY-SA';
  if (l.includes('CC-BY') || l.includes('CC BY')) return 'CC-BY';
  return 'UNKNOWN';
}

async function main() {
  if (!existsSync(SPECIES_FILE)) {
    console.error('data/raw/gbif/species.json yok — önce `npm run data:gbif-taxonomy` çalıştırın.');
    process.exit(1);
  }
  const species = JSON.parse(await readFile(SPECIES_FILE, 'utf8'));

  // occurrenceKey'leri kabul edilen gbifKey'e göre grupla (eş anlamlılar birleşir).
  const groups = new Map(); // acceptedGbifKey -> Set<occurrenceKey>
  for (const entry of Object.values(species)) {
    const set = groups.get(entry.gbifKey) ?? new Set();
    set.add(entry.occurrenceKey);
    groups.set(entry.gbifKey, set);
  }
  const acceptedKeys = [...groups.keys()];
  console.log(`${acceptedKeys.length} kabul edilen tür için yayılış kaydı çekilecek.`);

  await mkdir(RAW_DIR, { recursive: true });
  let checkpoint = {};
  if (existsSync(OCCURRENCES_FILE)) {
    checkpoint = JSON.parse(await readFile(OCCURRENCES_FILE, 'utf8'));
    console.log(`Var olan kontrol noktası: ${Object.keys(checkpoint).length} tür.`);
  }

  const pending = acceptedKeys.filter((k) => !checkpoint[String(k)]);
  console.log(`${pending.length} tür yeni işlenecek.`);

  const budget = timeBudget(RESERVE_MINUTES);
  console.log(`Zaman bütçesi: ${budget.describe()}`);
  let processed = 0;
  let stoppedEarly = false;
  await mapWithConcurrency(pending, CONCURRENCY, async (acceptedKey) => {
    if (budget.expired()) {
      if (!stoppedEarly) console.log('  ⏱ zaman bütçesi doldu — kalan türler bir sonraki çalıştırmaya bırakılıyor.');
      stoppedEarly = true;
      return;
    }
    try {
      const occurrenceKeys = [...groups.get(acceptedKey)];
      const seen = new Map();
      for (const key of occurrenceKeys) {
        if (seen.size >= PER_SPECIES_LIMIT) break;
        const raw = await fetchOccurrencesForKey(key, PER_SPECIES_LIMIT - seen.size);
        for (const rec of raw) {
          const parsed = toRawRecord(rec);
          if (parsed) seen.set(parsed.id, parsed);
        }
      }
      checkpoint[String(acceptedKey)] = [...seen.values()];
    } catch (err) {
      // ÖNEMLİ: burada checkpoint'e YAZILMAZ. Kontrol noktasına `[]` yazmak,
      // "gerçekten sıfır kaydı var" ile "GBIF 429 nedeniyle çekilemedi"
      // durumlarını ayırt edilemez hale getirirdi — ilk tam ölçekli
      // çalıştırmada (13.319 tür) tam bunun yaşandığı ve saatlerce süren bir
      // 429 fırtınasında başarısız türlerin sessizce "sıfır kayıt" olarak
      // kalıcılaştığı görüldü. Anahtar kontrol noktasında yer almadığı sürece
      // bir sonraki çalıştırmada otomatik olarak yeniden denenir.
      console.warn(`  ⚠ tür ${acceptedKey} yayılış kaydı atlandı (yeniden denenecek): ${err.message}`);
    }
    processed++;
    if (processed % 200 === 0) {
      await writeFile(OCCURRENCES_FILE, JSON.stringify(checkpoint));
      console.log(`  💾 ara kayıt: ${Object.keys(checkpoint).length} tür.`);
    }
  });

  await writeFile(OCCURRENCES_FILE, JSON.stringify(checkpoint));
  const total = Object.values(checkpoint).reduce((s, arr) => s + arr.length, 0);
  const missing = acceptedKeys.filter((k) => !checkpoint[String(k)]).length;
  console.log(`✓ ${Object.keys(checkpoint).length} tür, toplam ${total} örneklenmiş nokta.`);
  if (stoppedEarly) {
    console.log(
      `ℹ Zaman bütçesi doldu: ${missing} tür henüz çekilmedi. Anlık görüntü bu çalıştırmada ` +
        'üretilmeyecek; ilerleme önbelleğe kaydedilir ve bir sonraki çalıştırma kaldığı yerden sürer.',
    );
  } else if (missing > 0) {
    // Önceki davranışla aynı: tüm türler denendi, yalnızca birkaçı geçici
    // hatayla (429) atlandı — bunlar bir sonraki çalıştırmada yeniden denenir,
    // anlık görüntüyü engellemez.
    console.log(`ℹ ${missing} tür geçici hatalar nedeniyle atlandı; bir sonraki çalıştırmada yeniden denenecek.`);
  }
  // "Tamam" = bekleyen her tür bu çalıştırmada DENENDİ (bütçe dolmadı).
  setStepOutput('complete', stoppedEarly ? 'false' : 'true');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
