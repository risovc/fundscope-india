/**
 * Cloudflare Pages Function: POST /api/stocks-run
 * Publicly accessible endpoint protected by:
 *   1. 7-day R2 cache deduplication (returns fresh dossier immediately, 0 cost)
 *   2. Cloudflare Turnstile verification (anti-bot)
 *   3. Global daily cap (`STOCKS_DAILY_CAP`, default 10) + hashed per-IP daily limit (default 3)
 *   4. In-flight job deduplication per slug
 *   5. GitHub Actions `workflow_dispatch` trigger on `.github/workflows/stock-research.yml`
 */

const VALID_MODES = new Set(['corporate', 'bank_nbfc', 'insurance', 'reit']);
const CACHE_TTL_DAYS = 7;

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 16);
}

function daysBetween(isoDate, nowMs) {
  const t = Date.parse(isoDate);
  if (Number.isNaN(t)) return 999;
  return (nowMs - t) / (1000 * 60 * 60 * 24);
}

async function verifyTurnstile(token, ip, secret) {
  const form = new URLSearchParams();
  form.set('secret', secret);
  form.set('response', token);
  if (ip) form.set('remoteip', ip);
  const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (!resp.ok) return { success: false, codes: [`http-${resp.status}`] };
  const data = await resp.json();
  return { success: Boolean(data.success), codes: data['error-codes'] || [] };
}

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env?.MF_DATA || !env?.GH_DISPATCH_TOKEN || !env?.TURNSTILE_SECRET_KEY) {
    return jsonResp(
      { error: 'Live stock research is not configured yet (missing R2, Turnstile, or GitHub dispatch secret).' },
      503
    );
  }

  let body;
  try {
    body = await request.json();
  } catch (_) {
    return jsonResp({ error: 'Invalid JSON request body.' }, 400);
  }

  const companyName = String(body.company_name || '').trim().slice(0, 100);
  const ticker = String(body.ticker || '').trim().toUpperCase().slice(0, 24);
  const exchange = String(body.exchange || 'GLOBAL').trim().toUpperCase().slice(0, 16);
  const mode = VALID_MODES.has(body.accounting_mode) ? body.accounting_mode : 'corporate';
  const rawSlug = String(body.slug || `${ticker || companyName}-${exchange}`).trim();
  const slug = slugify(rawSlug);
  const turnstileToken = String(body.turnstile_token || '').trim();

  if (!companyName || companyName.length < 2 || !slug || slug.length < 2) {
    return jsonResp({ error: 'Please select a valid company before running research.' }, 400);
  }

  // 1. Check 7-day R2 cache BEFORE consuming Turnstile or daily cap
  try {
    const existing = await env.MF_DATA.get(`stocks/${slug}/bundle.json`);
    if (existing) {
      const bundle = await existing.json();
      const asOf = bundle?.wf6?.as_of_date || bundle?.wf1?.as_of_date || '';
      if (asOf && daysBetween(asOf, Date.now()) <= CACHE_TTL_DAYS) {
        return jsonResp({
          status: 'cached',
          slug,
          as_of_date: asOf,
          message: 'Serving fresh cached dossier from R2.',
        });
      }
    }
  } catch (_) {}

  // 2. Verify Cloudflare Turnstile anti-bot challenge
  if (!turnstileToken) {
    return jsonResp({ error: 'Please complete the human verification challenge.' }, 400);
  }
  const clientIp = request.headers.get('CF-Connecting-IP') || '';
  const tsCheck = await verifyTurnstile(turnstileToken, clientIp, env.TURNSTILE_SECRET_KEY);
  if (!tsCheck.success) {
    return jsonResp(
      { error: 'Verification challenge failed or expired. Please retry.', codes: tsCheck.codes },
      403
    );
  }

  // 3. Enforce global daily cap & per-IP daily limit in R2
  const today = todayUtc();
  const usageKey = `stocks/usage/${today}.json`;
  const dailyCap = Math.max(1, Math.min(200, Number(env.STOCKS_DAILY_CAP) || 10));
  const ipCap = Math.max(1, Math.min(20, Number(env.STOCKS_IP_DAILY_CAP) || 3));
  const ipHash = clientIp ? await sha256Hex(`${today}:${clientIp}:${env.TURNSTILE_SECRET_KEY}`) : 'anon';

  let usage = { date: today, total: 0, by_ip: {}, active_slugs: {} };
  try {
    const uObj = await env.MF_DATA.get(usageKey);
    if (uObj) {
      const parsed = await uObj.json();
      if (parsed && typeof parsed === 'object') {
        usage = {
          date: today,
          total: Number(parsed.total) || 0,
          by_ip: parsed.by_ip || {},
          active_slugs: parsed.active_slugs || {},
        };
      }
    }
  } catch (_) {}

  // Deduplicate active in-flight job for the same slug (< 15 minutes old)
  const existingActive = usage.active_slugs[slug];
  if (existingActive && existingActive.job_id && (Date.now() - (existingActive.started_at || 0)) < 15 * 60 * 1000) {
    try {
      const jObj = await env.MF_DATA.get(`stocks/jobs/${existingActive.job_id}.json`);
      if (jObj) {
        const jData = await jObj.json();
        if (jData.status === 'queued' || jData.status === 'running') {
          return jsonResp({
            status: jData.status,
            job_id: existingActive.job_id,
            slug,
            daily_remaining: Math.max(0, dailyCap - usage.total),
          });
        }
      }
    } catch (_) {}
  }

  if (usage.total >= dailyCap) {
    return jsonResp(
      { error: `Daily live research limit (${dailyCap}/day) reached. Resets at 00:00 UTC — you can still browse all cached reports.` },
      429
    );
  }
  const ipCount = Number(usage.by_ip[ipHash]) || 0;
  if (ipCount >= ipCap) {
    return jsonResp(
      { error: `You have reached the per-user daily limit (${ipCap} new stock analyses/day).` },
      429
    );
  }

  // 4. Create job record in R2
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  const jobId = `${today.replace(/-/g, '')}-${rand}`;
  const jobRecord = {
    job_id: jobId,
    slug,
    company_name: companyName,
    ticker,
    exchange,
    accounting_mode: mode,
    status: 'queued',
    message: 'Dispatched to GitHub Actions runner...',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    steps: {
      '01': 'pending',
      '02': 'pending',
      '03': 'pending',
      '04': 'pending',
      '05': 'pending',
      '06': 'pending',
      '07': 'pending',
    },
  };
  await env.MF_DATA.put(`stocks/jobs/${jobId}.json`, JSON.stringify(jobRecord), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });

  // 5. Trigger GitHub Actions workflow_dispatch
  const ghRepo = (env.GH_REPO || 'risovc/fundscope-india').trim();
  const ghRef = (env.GH_REF || 'main').trim();
  const dispatchUrl = `https://api.github.com/repos/${ghRepo}/actions/workflows/stock-research.yml/dispatches`;
  const ghResp = await fetch(dispatchUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'FundScopeIndia-Worker/1.0',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({
      ref: ghRef,
      inputs: {
        job_id: jobId,
        slug,
        company_name: companyName,
        ticker,
        exchange,
        accounting_mode: mode,
      },
    }),
  });

  if (!ghResp.ok) {
    const errText = await ghResp.text();
    jobRecord.status = 'failed';
    jobRecord.error = `GitHub dispatch failed (HTTP ${ghResp.status}).`;
    jobRecord.updated_at = new Date().toISOString();
    await env.MF_DATA.put(`stocks/jobs/${jobId}.json`, JSON.stringify(jobRecord), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
    });
    return jsonResp(
      { error: `Could not trigger research workflow (GitHub HTTP ${ghResp.status}).`, detail: errText.slice(0, 200) },
      502
    );
  }

  // 6. Record usage counters in R2
  usage.total += 1;
  usage.by_ip[ipHash] = ipCount + 1;
  usage.active_slugs[slug] = { job_id: jobId, started_at: Date.now() };
  await env.MF_DATA.put(usageKey, JSON.stringify(usage), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });

  return jsonResp({
    status: 'queued',
    job_id: jobId,
    slug,
    daily_remaining: Math.max(0, dailyCap - usage.total),
  });
}
