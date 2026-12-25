import type Database from 'better-sqlite3';
import {
  getAllStaticFallbackRates,
  getStaticFallbackRate,
  normalizeCurrencyCode,
} from '../shared/currencies.js';
import type { FxRatesStateDTO, FxSource } from '../shared/schema.js';

const CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours refresh interval
const STALE_WARN_MS = 24 * 60 * 60 * 1000; // 24 hours stale threshold (RULE-10)

export type FxUpstreamFetcher = (baseCurrency: string) => Promise<{
  provider: string;
  ratesToBase: Record<string, number>;
}>;

async function fetchJsonWithTimeout(url: string, timeoutMs = 5000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches 1 targetCurrency = X baseCurrency from public free sources (server-side only).
 * Primary: open.er-api.com (160+ currencies incl. TWD/VND/MOP/AED).
 * Secondary: api.frankfurter.dev.
 */
export async function defaultFxUpstreamFetcher(baseCurrency: string): Promise<{
  provider: string;
  ratesToBase: Record<string, number>;
}> {
  const base = normalizeCurrencyCode(baseCurrency);
  // Primary: open.er-api.com
  try {
    const data = (await fetchJsonWithTimeout(
      `https://open.er-api.com/v6/latest/${encodeURIComponent(base)}`,
      5000,
    )) as { result?: string; rates?: Record<string, number> };
    if (data?.rates && typeof data.rates === 'object' && Object.keys(data.rates).length > 5) {
      const ratesToBase: Record<string, number> = { [base]: 1 };
      for (const [code, perBase] of Object.entries(data.rates)) {
        if (typeof perBase === 'number' && perBase > 0) {
          ratesToBase[code.toUpperCase()] = Math.round((1 / perBase) * 1_000_000) / 1_000_000;
        }
      }
      return { provider: 'open.er-api.com', ratesToBase };
    }
  } catch (err) {
    console.warn('[fx] primary open.er-api.com failed:', err instanceof Error ? err.message : String(err));
  }

  // Secondary: api.frankfurter.dev
  const data = (await fetchJsonWithTimeout(
    `https://api.frankfurter.dev/v1/latest?base=${encodeURIComponent(base)}`,
    5000,
  )) as { rates?: Record<string, number> };
  if (data?.rates && typeof data.rates === 'object' && Object.keys(data.rates).length > 5) {
    const ratesToBase: Record<string, number> = { [base]: 1 };
    for (const [code, perBase] of Object.entries(data.rates)) {
      if (typeof perBase === 'number' && perBase > 0) {
        ratesToBase[code.toUpperCase()] = Math.round((1 / perBase) * 1_000_000) / 1_000_000;
      }
    }
    return { provider: 'api.frankfurter.dev', ratesToBase };
  }

  throw new Error('All upstream FX providers failed');
}

export class FxService {
  private readonly inflight = new Map<string, Promise<FxRatesStateDTO>>();

  constructor(
    private readonly sqlite: Database.Database,
    private readonly fetcher: FxUpstreamFetcher = defaultFxUpstreamFetcher,
    private readonly forceFallback = false,
  ) {}

  readCached(baseCurrency: string): { rates: Record<string, number>; fetchedAt: string | null } {
    const base = normalizeCurrencyCode(baseCurrency);
    const rows = this.sqlite
      .prepare(
        `SELECT target_currency, rate_to_base, fetched_at
         FROM fx_rate_cache WHERE base_currency = ?`,
      )
      .all(base) as Array<{ target_currency: string; rate_to_base: number; fetched_at: string }>;

    const rates: Record<string, number> = {};
    let latestFetched: string | null = null;
    for (const r of rows) {
      rates[r.target_currency] = r.rate_to_base;
      if (!latestFetched || r.fetched_at > latestFetched) {
        latestFetched = r.fetched_at;
      }
    }
    return { rates, fetchedAt: latestFetched };
  }

  private saveCache(baseCurrency: string, provider: string, ratesToBase: Record<string, number>): string {
    const base = normalizeCurrencyCode(baseCurrency);
    const nowIso = new Date().toISOString();
    const upsert = this.sqlite.prepare(`
      INSERT INTO fx_rate_cache (base_currency, target_currency, rate_to_base, fetched_at, provider)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(base_currency, target_currency)
      DO UPDATE SET rate_to_base = excluded.rate_to_base,
                    fetched_at = excluded.fetched_at,
                    provider = excluded.provider
    `);
    const tx = this.sqlite.transaction(() => {
      for (const [target, rate] of Object.entries(ratesToBase)) {
        upsert.run(base, target, rate, nowIso, provider);
      }
    });
    tx();
    return nowIso;
  }

  async getRatesState(baseCurrency: string, nowMs = Date.now()): Promise<FxRatesStateDTO> {
    const base = normalizeCurrencyCode(baseCurrency);
    const fallbackRates = getAllStaticFallbackRates(base);

    if (this.forceFallback) {
      return {
        baseCurrency: base,
        rates: fallbackRates,
        fetchedAt: null,
        source: 'fallback',
        isStaleOrFallback: true,
      };
    }

    const cached = this.readCached(base);
    const fetchedMs = cached.fetchedAt ? Date.parse(cached.fetchedAt) : 0;
    const ageMs = fetchedMs > 0 ? nowMs - fetchedMs : Number.POSITIVE_INFINITY;

    if (Object.keys(cached.rates).length > 0 && ageMs < CACHE_TTL_MS) {
      return {
        baseCurrency: base,
        rates: { ...fallbackRates, ...cached.rates },
        fetchedAt: cached.fetchedAt,
        source: 'live',
        isStaleOrFallback: false,
      };
    }

    // Deduplicate concurrent refreshes; race against a 1200ms UI budget so ledger loads never stall
    let pending = this.inflight.get(base);
    if (!pending) {
      pending = (async (): Promise<FxRatesStateDTO> => {
        try {
          const upstream = await this.fetcher(base);
          const nowIso = this.saveCache(base, upstream.provider, upstream.ratesToBase);
          return {
            baseCurrency: base,
            rates: { ...fallbackRates, ...upstream.ratesToBase },
            fetchedAt: nowIso,
            source: 'live',
            isStaleOrFallback: false,
          };
        } catch (err) {
          console.warn(
            '[fx] refresh failed, falling back:',
            err instanceof Error ? err.message : String(err),
          );
          if (Object.keys(cached.rates).length > 0 && fetchedMs > 0) {
            const isStale = nowMs - fetchedMs > STALE_WARN_MS;
            return {
              baseCurrency: base,
              rates: { ...fallbackRates, ...cached.rates },
              fetchedAt: cached.fetchedAt,
              source: isStale ? 'fallback' : 'live',
              isStaleOrFallback: isStale,
            };
          }
          return {
            baseCurrency: base,
            rates: fallbackRates,
            fetchedAt: null,
            source: 'fallback',
            isStaleOrFallback: true,
          };
        } finally {
          this.inflight.delete(base);
        }
      })();
      this.inflight.set(base, pending);
    }

    const immediateFallback: FxRatesStateDTO =
      Object.keys(cached.rates).length > 0 && fetchedMs > 0
        ? {
            baseCurrency: base,
            rates: { ...fallbackRates, ...cached.rates },
            fetchedAt: cached.fetchedAt,
            source: nowMs - fetchedMs > STALE_WARN_MS ? 'fallback' : 'live',
            isStaleOrFallback: nowMs - fetchedMs > STALE_WARN_MS,
          }
        : {
            baseCurrency: base,
            rates: fallbackRates,
            fetchedAt: null,
            source: 'fallback',
            isStaleOrFallback: true,
          };

    let softTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        pending,
        new Promise<FxRatesStateDTO>((resolve) => {
          softTimer = setTimeout(() => resolve(immediateFallback), 1200);
        }),
      ]);
    } finally {
      if (softTimer) clearTimeout(softTimer);
    }
  }

  /**
   * Resolves default FX rate strictly by priority (R03-02):
   * same currency (1.0) > room custom rate > server live cache > static fallback table.
   */
  resolveRateForCurrency(
    origCurrency: string,
    baseCurrency: string,
    roomCustomRates: Record<string, number>,
    fxState: FxRatesStateDTO,
  ): { rate: number; source: FxSource; isFallbackOrStale: boolean } {
    const orig = normalizeCurrencyCode(origCurrency);
    const base = normalizeCurrencyCode(baseCurrency);
    if (orig === base) {
      return { rate: 1, source: 'same', isFallbackOrStale: false };
    }
    const custom = roomCustomRates[orig];
    if (typeof custom === 'number' && custom > 0) {
      return { rate: custom, source: 'custom', isFallbackOrStale: false };
    }
    const cachedRate = fxState.rates[orig];
    if (typeof cachedRate === 'number' && cachedRate > 0) {
      if (fxState.source === 'live' && !fxState.isStaleOrFallback) {
        return { rate: cachedRate, source: 'live', isFallbackOrStale: false };
      }
      return { rate: cachedRate, source: 'fallback', isFallbackOrStale: true };
    }
    const staticRate = getStaticFallbackRate(orig, base);
    if (staticRate !== null) {
      return { rate: staticRate, source: 'fallback', isFallbackOrStale: true };
    }
    return { rate: 1, source: 'fallback', isFallbackOrStale: true };
  }
}
