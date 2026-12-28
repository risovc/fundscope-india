/**
 * Cloudflare Pages Function: /api/stocks-search
 * Fast multi-market company resolver combining:
 *   1. Screener.in public search API (India NSE/BSE)
 *   2. SEC EDGAR company_tickers.json (US NYSE/NASDAQ, edge-cached 24h)
 *
 * Returns normalized candidates so users confirm the exact entity/exchange
 * before triggering a 7-workflow GitHub Actions research run.
 */

const SEC_TICKERS_URL = 'https://www.sec.gov/files/company_tickers.json';
const SEC_UA = 'FundScopeIndia/1.0 (https://invest.chakrabortty.in; contact@chakrabortty.in)';

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function guessAccountingMode(name) {
  const n = String(name || '').toLowerCase();
  if (/\b(bank|finance|finserv|housing finance|nbfc|credit|capital|microfinance|cholamandalam|bajaj fin)\b/.test(n)) {
    return 'bank_nbfc';
  }
  if (/\b(insurance|life|assurance|reinsurance)\b/.test(n)) {
    return 'insurance';
  }
  if (/\b(reit|invit|real estate investment trust)\b/.test(n)) {
    return 'reit';
  }
  return 'corporate';
}

async function searchScreenerIndia(query) {
  const url = `https://www.screener.in/api/company/search/?q=${encodeURIComponent(query)}`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) return [];
    const rows = await resp.json();
    if (!Array.isArray(rows)) return [];
    return rows.slice(0, 6).map((row) => {
      const m = String(row.url || '').match(/^\/company\/([^/]+)\//);
      const sym = m ? m[1] : '';
      const isBseNumeric = /^\d{5,6}$/.test(sym);
      const exchange = isBseNumeric ? 'BSE' : 'NSE';
      const ticker = isBseNumeric ? `${sym}.BO` : `${sym}.NS`;
      const baseSlug = slugify(sym || row.name);
      return {
        name: row.name,
        ticker: sym ? ticker : '',
        symbol: sym,
        exchange,
        country: 'India',
        slug: `${baseSlug}-${exchange.toLowerCase()}`,
        suggested_mode: guessAccountingMode(row.name),
      };
    }).filter((x) => x.symbol);
  } catch (_) {
    return [];
  }
}

async function searchSecUs(query) {
  try {
    const cacheKey = new Request(SEC_TICKERS_URL, { method: 'GET' });
    let edgeCache = null;
    try {
      edgeCache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
    } catch (_) {}

    let resp = edgeCache ? await edgeCache.match(cacheKey) : null;
    if (!resp) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const fetched = await fetch(SEC_TICKERS_URL, {
        headers: { 'User-Agent': SEC_UA },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!fetched.ok) return [];
      resp = new Response(fetched.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=86400, s-maxage=86400',
        },
      });
      if (edgeCache) {
        try {
          await edgeCache.put(cacheKey, resp.clone());
        } catch (_) {}
      }
    }

    const data = await resp.json();
    const qLow = query.toLowerCase();
    const exact = [];
    const partial = [];
    for (const entry of Object.values(data || {})) {
      const ticker = String(entry.ticker || '');
      const title = String(entry.title || '');
      const item = {
        name: title,
        ticker,
        symbol: ticker,
        exchange: 'US',
        country: 'United States',
        slug: `${slugify(ticker)}-us`,
        suggested_mode: guessAccountingMode(title),
      };
      if (ticker.toLowerCase() === qLow || title.toLowerCase() === qLow) {
        exact.push(item);
      } else if (title.toLowerCase().includes(qLow) || ticker.toLowerCase().includes(qLow)) {
        if (partial.length < 12) partial.push(item);
      }
    }
    return [...exact, ...partial].slice(0, 5);
  } catch (_) {
    return [];
  }
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const q = (url.searchParams.get('q') || '').trim();
  if (q.length < 2 || q.length > 80) {
    return new Response(JSON.stringify({ matches: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const [india, us] = await Promise.all([searchScreenerIndia(q), searchSecUs(q)]);
  return new Response(JSON.stringify({ query: q, matches: [...india, ...us] }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=300',
      'Access-Control-Allow-Origin': '*',
    },
  });
}
