/**
 * Cloudflare Pages Function: /api/mf
 * CORS-safe, edge-cached proxy to api.mfapi.in + exact Groww Direct scheme slug lookup
 * so visitors can search, backtest, and jump directly to any Indian AMFI Direct fund.
 *
 * Routes:
 *   GET /api/mf?q=<search_term>                 -> https://api.mfapi.in/mf/search?q=<search_term>
 *   GET /api/mf?code=<scheme_code>              -> https://api.mfapi.in/mf/<scheme_code>
 *   GET /api/mf?groww=<scheme_code>&name=<name> -> exact Groww Direct Growth URL lookup
 */
function normalizeFundTokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/\b(direct|regular|plan|growth|option|idcw|dividend|fund|scheme)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function handleGrowwLookup(code, name) {
  const cleanName = String(name || '')
    .replace(/\s*[-–—]\s*(direct|regular).*$/i, '')
    .replace(/\b(direct|regular|plan|growth|option)\b/gi, ' ')
    .replace(/[-–—\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const query = cleanName || code;
  if (!query || query.length < 2 || query.length > 120) {
    return new Response(JSON.stringify({ code, slug: '', url: '' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
    });
  }

  const upstream = `https://groww.in/v1/api/search/v1/entity?app=false&entity_type=scheme&page=0&q=${encodeURIComponent(query)}&size=10`;
  try {
    const resp = await fetch(upstream, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36',
        'Accept': 'application/json',
      },
      cf: { cacheTtl: 86400, cacheEverything: true },
    });
    if (!resp.ok) {
      return new Response(JSON.stringify({ code, slug: '', url: '' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
      });
    }
    const data = await resp.json();
    const hits = Array.isArray(data && data.content) ? data.content : [];

    // 1. Strict AMFI scheme_code match
    let matched = code ? hits.find((h) => String(h.scheme_code || '').trim() === code && (h.search_id || h.id)) : null;

    // 2. Fallback: exact normalized title match on a direct-growth slug
    if (!matched && cleanName) {
      const targetNorm = normalizeFundTokens(cleanName);
      matched = hits.find((h) => {
        const sid = String(h.search_id || h.id || '');
        return sid.includes('direct') && normalizeFundTokens(h.title || sid) === targetNorm;
      }) || null;
    }

    const slug = matched ? String(matched.search_id || matched.id || '').trim() : '';
    const outUrl = slug ? `https://groww.in/mutual-funds/${encodeURIComponent(slug)}` : '';
    return new Response(JSON.stringify({ code, slug, url: outUrl }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (_) {
    return new Response(JSON.stringify({ code, slug: '', url: '' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
    });
  }
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const growwCode = (url.searchParams.get('groww') || '').trim();
  if (growwCode) {
    const name = (url.searchParams.get('name') || '').trim();
    return handleGrowwLookup(/^\d{4,8}$/.test(growwCode) ? growwCode : '', name);
  }

  const q = (url.searchParams.get('q') || '').trim();
  const code = (url.searchParams.get('code') || '').trim();

  let upstream = '';
  if (code) {
    if (!/^\d{4,8}$/.test(code)) {
      return new Response(JSON.stringify({ error: 'Invalid AMFI scheme code' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    upstream = `https://api.mfapi.in/mf/${encodeURIComponent(code)}`;
  } else if (q) {
    if (q.length < 2 || q.length > 80) {
      return new Response(JSON.stringify({ error: 'Search query must be 2–80 characters' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    upstream = `https://api.mfapi.in/mf/search?q=${encodeURIComponent(q)}`;
  } else {
    return new Response(JSON.stringify({ error: 'Specify ?q=<query>, ?code=<amfi_code>, or ?groww=<amfi_code>&name=<name>' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  try {
    const resp = await fetch(upstream, {
      headers: { 'User-Agent': 'FundScopeIndia/1.0' },
      cf: { cacheTtl: 21600, cacheEverything: true }, // 6-hour edge cache
    });
    const body = await resp.text();
    return new Response(body, {
      status: resp.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=21600',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: `Upstream AMFI fetch failed: ${err.message}` }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
