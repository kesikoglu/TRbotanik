/**
 * İş akışı zaman bütçesi.
 *
 * refresh-data.yml işi GitHub'ın 6 saatlik sınırına sahiptir. Tam ölçekli
 * çalıştırmalar (run 49238374222, deneme 1 ve 2) yayılış adımında bu sınıra
 * takılıp İPTAL edildi: sonraki adımlar (fotoğraflar, anlık görüntü, commit)
 * hiç çalışmadı ve son ara kayıttan sonraki ilerleme kayboldu.
 *
 * Bunu önlemek için iş akışı başında `JOB_DEADLINE_EPOCH_MS` ortam değişkeni
 * (işin güvenle bitmesi gereken an) yazılır. Uzun süren her betik, kendinden
 * sonraki adımlara pay bırakmak için bu andan `reserveMinutes` önce durur,
 * kontrol noktasını yazar ve TEMİZ çıkar (çıkış kodu 0). Değişken yoksa (yerel
 * çalıştırma) bütçe sınırsızdır.
 */
import { appendFileSync } from 'node:fs';

/**
 * @param {number} reserveMinutes Son tarihten önce sonraki adımlara bırakılacak süre.
 * @param {{ env?: Record<string, string | undefined>, now?: () => number }} [opts]
 */
export function timeBudget(reserveMinutes, { env = process.env, now = Date.now } = {}) {
  const deadline = Number(env['JOB_DEADLINE_EPOCH_MS']);
  if (!Number.isFinite(deadline) || deadline <= 0) {
    return { limited: false, expired: () => false, describe: () => 'sınırsız (yerel çalıştırma)' };
  }
  const stopAt = deadline - reserveMinutes * 60_000;
  return {
    limited: true,
    expired: () => now() >= stopAt,
    describe: () => `${new Date(stopAt).toISOString()} (kalan ~${Math.max(0, Math.round((stopAt - now()) / 60_000))} dk)`,
  };
}

/** GitHub Actions adım çıktısı yazar (`steps.<id>.outputs.<name>`); Actions dışında no-op. */
export function setStepOutput(name, value, { env = process.env } = {}) {
  const file = env['GITHUB_OUTPUT'];
  if (file) appendFileSync(file, `${name}=${value}\n`);
}
