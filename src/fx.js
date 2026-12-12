const DEFAULT_FALLBACK_INR_RATE = 92.42;
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour cache

async function fetchWithTimeout(url, timeoutMs = 4000) {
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
 * Fetch live 1 USD -> INR exchange rate with dual free endpoints and caching.
 */
export function createUsdInrRateProvider(options = {}) {
  const ttlMs = Number(options.ttlMs) || DEFAULT_TTL_MS;
  const fallbackRate = Number(options.fallbackRate) || DEFAULT_FALLBACK_INR_RATE;
  let cachedRate = null;
  let cachedSource = 'fallback';
  let expiresAt = 0;

  return async function getUsdInrQuote() {
    const now = Date.now();
    if (cachedRate && now < expiresAt) {
      return {
        rate: cachedRate,
        paise: Math.round(cachedRate * 100),
        source: cachedSource,
      };
    }

    const providers = [
      {
        name: 'frankfurter',
        url: 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=INR',
        extract: (d) => d?.rates?.INR,
      },
      {
        name: 'open-er-api',
        url: 'https://open.er-api.com/v6/latest/USD',
        extract: (d) => d?.rates?.INR,
      },
    ];

    for (const p of providers) {
      try {
        const data = await fetchWithTimeout(p.url);
        const rate = Number(p.extract(data));
        if (Number.isFinite(rate) && rate > 10 && rate < 500) {
          cachedRate = rate;
          cachedSource = p.name;
          expiresAt = now + ttlMs;
          return {
            rate,
            paise: Math.round(rate * 100),
            source: p.name,
          };
        }
      } catch {
        // Try next provider
      }
    }

    const safeRate = cachedRate || fallbackRate;
    return {
      rate: safeRate,
      paise: Math.round(safeRate * 100),
      source: cachedRate ? cachedSource : 'fallback',
    };
  };
}
