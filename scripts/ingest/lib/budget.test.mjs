import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setStepOutput, timeBudget } from './budget.mjs';

describe('timeBudget', () => {
  it('son tarih yoksa sınırsızdır (yerel çalıştırma)', () => {
    const b = timeBudget(30, { env: {} });
    expect(b.limited).toBe(false);
    expect(b.expired()).toBe(false);
  });

  it('son tarihten reserveMinutes önce dolar', () => {
    const deadline = 10 * 60_000 * 6; // 60. dakika
    let now = 0;
    const b = timeBudget(15, { env: { JOB_DEADLINE_EPOCH_MS: String(deadline) }, now: () => now });
    expect(b.limited).toBe(true);
    now = 44 * 60_000;
    expect(b.expired()).toBe(false);
    now = 45 * 60_000;
    expect(b.expired()).toBe(true);
  });

  it('geçersiz değeri sınırsız sayar', () => {
    expect(timeBudget(10, { env: { JOB_DEADLINE_EPOCH_MS: 'abc' } }).limited).toBe(false);
  });
});

describe('setStepOutput', () => {
  it('GITHUB_OUTPUT dosyasına ad=değer satırı ekler', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'budget-')), 'out');
    setStepOutput('complete', 'true', { env: { GITHUB_OUTPUT: file } });
    setStepOutput('x', 'false', { env: { GITHUB_OUTPUT: file } });
    expect(readFileSync(file, 'utf8')).toBe('complete=true\nx=false\n');
  });

  it('Actions dışında hiçbir şey yazmaz', () => {
    expect(() => setStepOutput('complete', 'true', { env: {} })).not.toThrow();
  });
});
