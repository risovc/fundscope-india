/**
 * Cloudflare Pages Function: /api/stocks
 * Reads stock research library index, company dossier bundles, and public
 * runtime configuration (Turnstile site key + remaining daily quota) from
 * the existing Cloudflare R2 bucket binding (`env.MF_DATA` -> `fundscope-data`).
 *
 * Routes:
 *   GET /api/stocks?file=config       -> public Turnstile site key & daily quota
 *   GET /api/stocks?file=index.json   -> R2 key: stocks/index.json
 *   GET /api/stocks?slug=titan-nse    -> R2 key: stocks/titan-nse/bundle.json
 */

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function jsonResp(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      ...extraHeaders,
    },
  });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const file = (url.searchParams.get('file') || '').trim();
  const slug = (url.searchParams.get('slug') || '').trim().toLowerCase();

  if (file === 'config') {
    const dailyLimit = Math.max(1, Math.min(200, Number(env?.STOCKS_DAILY_CAP) || 10));
    const turnstileSiteKey = (env?.TURNSTILE_SITE_KEY || '').trim();
    const liveEnabled = Boolean(
      env?.MF_DATA &&
      env?.GH_DISPATCH_TOKEN &&
      env?.TURNSTILE_SECRET_KEY &&
      turnstileSiteKey
    );

    let dailyUsed = 0;
    if (env?.MF_DATA) {
      try {
        const usageObj = await env.MF_DATA.get(`stocks/usage/${todayUtc()}.json`);
        if (usageObj) {
          const usage = await usageObj.json();
          dailyUsed = Number(usage?.total) || 0;
        }
      } catch (_) {}
    }

    return jsonResp(
      {
        turnstileSiteKey,
        dailyLimit,
        dailyUsed,
        dailyRemaining: Math.max(0, dailyLimit - dailyUsed),
        liveEnabled,
      },
      200,
      { 'Cache-Control': 'no-store' }
    );
  }

  let key = '';
  let maxAge = 60;
  if (file === 'index.json') {
    key = 'stocks/index.json';
    maxAge = 30;
  } else if (slug && /^[a-z0-9-]{2,64}$/.test(slug)) {
    key = `stocks/${slug}/bundle.json`;
    maxAge = 300;
  } else {
    return jsonResp({ error: 'Provide ?file=config, ?file=index.json, or ?slug=<slug>' }, 400);
  }

  if (!env || !env.MF_DATA) {
    return jsonResp({ error: 'R2 bucket binding MF_DATA not configured', key }, 404, {
      'X-FundScope-Source': 'unbound',
    });
  }

  try {
    const obj = await env.MF_DATA.get(key);
    if (!obj) {
      return jsonResp({ error: `Object not found in R2: ${key}` }, 404, {
        'X-FundScope-Source': 'r2-miss',
      });
    }
    return new Response(obj.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${maxAge}, s-maxage=${maxAge}, stale-while-revalidate=600`,
        'Access-Control-Allow-Origin': '*',
        'X-FundScope-Source': 'cloudflare-r2',
      },
    });
  } catch (_) {
    return jsonResp({ error: 'Unable to read stock dossier from R2' }, 502);
  }
}
