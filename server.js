#!/usr/bin/env node
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 8088;
const ROOT = __dirname;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
  '.csv': 'text/csv; charset=utf-8',
};

function handleApiUniverse(reqUrl, res) {
  const cat = (reqUrl.searchParams.get('category') || '').trim().toLowerCase();
  const file = (reqUrl.searchParams.get('file') || 'mf-universe.json').trim();

  let target = path.join(ROOT, 'data', 'mf-universe.json');
  if (cat && /^[a-z0-9-]{2,40}$/.test(cat)) {
    target = path.join(ROOT, 'data', 'categories', `${cat}.json`);
  } else if (['mf-universe.json', 'manifest.json', 'search-index.json', 'groww-map.json'].includes(file)) {
    target = path.join(ROOT, 'data', file);
  } else {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid dataset key' }));
    return;
  }

  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Dataset file not found locally' }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': st.size,
      'X-FundScope-Source': 'local-dev',
      'Connection': 'close',
    });
    fs.createReadStream(target).pipe(res);
  });
}

async function handleApiMf(reqUrl, res) {
  const growwCode = (reqUrl.searchParams.get('groww') || '').trim();
  if (growwCode) {
    const rawName = (reqUrl.searchParams.get('name') || '').trim();
    const cleanName = rawName.replace(/\s*[-–—]\s*(direct|regular).*$/i, '').replace(/\b(direct|regular|plan|growth|option)\b/gi, ' ').replace(/[-–—\s]+$/g, '').replace(/\s+/g, ' ').trim();
    const query = cleanName || growwCode;
    const norm = (s) => String(s || '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/\b(direct|regular|plan|growth|option|idcw|dividend|fund|scheme)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const u = `https://groww.in/v1/api/search/v1/entity?app=false&entity_type=scheme&page=0&q=${encodeURIComponent(query)}&size=10`;
      const resp = await fetch(u, { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' } });
      clearTimeout(timer);
      const data = resp.ok ? await resp.json() : {};
      const hits = Array.isArray(data && data.content) ? data.content : [];
      const codeOnly = /^\d{4,8}$/.test(growwCode) ? growwCode : '';
      let matched = codeOnly ? hits.find((h) => String(h.scheme_code || '').trim() === codeOnly && (h.search_id || h.id)) : null;
      if (!matched && cleanName) {
        const targetNorm = norm(cleanName);
        matched = hits.find((h) => String(h.search_id || h.id || '').includes('direct') && norm(h.title || h.search_id) === targetNorm) || null;
      }
      const slug = matched ? String(matched.search_id || matched.id || '').trim() : '';
      const outUrl = slug ? `https://groww.in/mutual-funds/${encodeURIComponent(slug)}` : '';
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
      res.end(JSON.stringify({ code: codeOnly, slug, url: outUrl }));
    } catch (_) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: growwCode, slug: '', url: '' }));
    }
    return;
  }

  const q = (reqUrl.searchParams.get('q') || '').trim();
  const code = (reqUrl.searchParams.get('code') || '').trim();
  let upstream = '';
  if (code && /^\d{4,8}$/.test(code)) {
    upstream = `https://api.mfapi.in/mf/${encodeURIComponent(code)}`;
  } else if (q && q.length >= 2 && q.length <= 80) {
    upstream = `https://api.mfapi.in/mf/search?q=${encodeURIComponent(q)}`;
  } else {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Provide ?q=<query>, ?code=<scheme_code>, or ?groww=<scheme_code>' }));
    return;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(upstream, { signal: controller.signal });
    clearTimeout(timer);
    const text = await resp.text();
    res.writeHead(resp.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    });
    res.end(text);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Upstream AMFI service unreachable' }));
  }
}

function handleApiStocks(reqUrl, res) {
  const file = (reqUrl.searchParams.get('file') || '').trim();
  const slug = (reqUrl.searchParams.get('slug') || '').trim().toLowerCase();
  if (file === 'config') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || '',
      dailyLimit: Number(process.env.STOCKS_DAILY_CAP) || 10,
      dailyUsed: 0,
      dailyRemaining: Number(process.env.STOCKS_DAILY_CAP) || 10,
      liveEnabled: false,
    }));
    return;
  }
  let target = '';
  if (file === 'index.json') {
    target = path.join(ROOT, 'data', 'stocks', 'index.json');
  } else if (slug && /^[a-z0-9-]{2,64}$/.test(slug)) {
    target = path.join(ROOT, 'data', 'stocks', slug, 'bundle.json');
  } else {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid stocks query' }));
    return;
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Stock dossier not found locally' }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': st.size,
      'X-FundScope-Source': 'local-dev',
      'Connection': 'close',
    });
    fs.createReadStream(target).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  if (reqUrl.pathname === '/api/universe') {
    handleApiUniverse(reqUrl, res);
    return;
  }
  if (reqUrl.pathname === '/api/mf') {
    handleApiMf(reqUrl, res);
    return;
  }
  if (reqUrl.pathname === '/api/stocks') {
    handleApiStocks(reqUrl, res);
    return;
  }

  let relPath;
  try {
    relPath = decodeURIComponent(reqUrl.pathname);
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad Request');
    return;
  }
  if (relPath === '/') relPath = '/index.html';
  else if (relPath === '/stocks' || relPath === '/stocks/') relPath = '/stocks/index.html';
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const rootResolved = path.resolve(ROOT);
  const fullPath = path.resolve(rootResolved, safePath.replace(/^[/\\]+/, ''));

  if (!fullPath.startsWith(rootResolved + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(fullPath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Connection': 'close',
    };
    if (ext === '.zip') {
      headers['Content-Disposition'] = `attachment; filename="${path.basename(fullPath)}"`;
    }
    res.writeHead(200, headers);
    fs.createReadStream(fullPath).pipe(res);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`FundScope India listening on http://127.0.0.1:${PORT}/`);
});
