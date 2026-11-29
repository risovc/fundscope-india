/**
 * Cloudflare Pages Function: /api/universe
 * Reads live Indian Mutual Fund JSON datasets straight from the Cloudflare R2
 * bucket binding (`env.MF_DATA` -> bucket `fundscope-data`) with edge caching.
 *
 * Supported routes:
 *   GET /api/universe                          -> R2 key: mf-universe.json
 *   GET /api/universe?file=search-index.json   -> R2 key: search-index.json
 *   GET /api/universe?category=flexi-cap       -> R2 key: categories/flexi-cap.json
 *
 * Fallback behavior:
 *   If `env.MF_DATA` is not bound or the key hasn't been synced yet, returns 404
 *   so the browser transparently falls back to `https://storage.chakrabortty.in/mf-universe.json`
 *   or the bundled `data/mf-universe.json`.
 */

const ALLOWED_STATIC_FILES = new Set([
  'mf-universe.json',
  'manifest.json',
  'search-index.json',
]);

export function resolveR2Key(searchParams) {
  const cat = (searchParams.get('category') || '').trim().toLowerCase();
  if (cat) {
    if (!/^[a-z0-9-]{2,40}$/.test(cat)) return null;
    return `categories/${cat}.json`;
  }
  const file = (searchParams.get('file') || 'mf-universe.json').trim();
  if (!ALLOWED_STATIC_FILES.has(file)) return null;
  return file;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const key = resolveR2Key(url.searchParams);

  if (!key) {
    return new Response(JSON.stringify({ error: 'Invalid dataset key requested' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  if (!env || !env.MF_DATA) {
    return new Response(
      JSON.stringify({ error: 'R2 bucket binding MF_DATA not configured', key }),
      {
        status: 404,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-FundScope-Source': 'unbound',
        },
      }
    );
  }

  try {
    const obj = await env.MF_DATA.get(key);
    if (!obj) {
      return new Response(JSON.stringify({ error: `Object not found in R2: ${key}` }), {
        status: 404,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-FundScope-Source': 'r2-miss',
        },
      });
    }

    const headers = new Headers();
    headers.set('Content-Type', 'application/json; charset=utf-8');
    headers.set('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600');
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('X-FundScope-Source', 'cloudflare-r2');
    if (obj.httpEtag) headers.set('ETag', obj.httpEtag);

    return new Response(obj.body, { status: 200, headers });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: `R2 read error: ${err.message}` }),
      {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }
    );
  }
}
