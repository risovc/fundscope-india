/**
 * Cloudflare Pages Function: GET /api/stocks-status?job=<job_id>
 * Reads live 7-workflow job progress from R2 (`stocks/jobs/<job_id>.json`).
 */

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const jobId = (url.searchParams.get('job') || '').trim();

  if (!/^[a-zA-Z0-9-]{6,48}$/.test(jobId)) {
    return new Response(JSON.stringify({ error: 'Invalid job ID' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
  if (!env?.MF_DATA) {
    return new Response(JSON.stringify({ error: 'R2 binding MF_DATA unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  try {
    const obj = await env.MF_DATA.get(`stocks/jobs/${jobId}.json`);
    if (!obj) {
      return new Response(JSON.stringify({ error: 'Job not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    return new Response(obj.body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (_) {
    return new Response(JSON.stringify({ error: 'Failed to read job status' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
}
