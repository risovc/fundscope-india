/**
 * Cloudflare Pages Function: /api/mf
 * CORS-safe, edge-cached proxy to api.mfapi.in so visitors can search and
 * backtrack any of India's 10,000+ AMFI mutual fund schemes in the browser.
 *
 * Routes:
 *   GET /api/mf?q=<search_term>   -> https://api.mfapi.in/mf/search?q=<search_term>
 *   GET /api/mf?code=<scheme_code> -> https://api.mfapi.in/mf/<scheme_code>
 */
export async function onRequestGet(context) {
  const url = new URL(context.request.url);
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
    return new Response(JSON.stringify({ error: 'Specify ?q=<query> or ?code=<amfi_code>' }), {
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
