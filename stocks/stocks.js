'use strict';

(function () {
  const THEME_KEY = 'fundscope_theme_v1';
  const STEP_LABELS = [
    ['01', 'WF1 · Identify'],
    ['02', 'WF2 · Peers'],
    ['03', 'WF3 · 3M News'],
    ['04', 'WF4 · 3-Yr Fin'],
    ['05', 'WF5 · Forensics'],
    ['06', 'WF6 · Grade'],
    ['07', 'WF7 · Publish'],
  ];

  const state = {
    config: { turnstileSiteKey: '', dailyLimit: 10, dailyUsed: 0, dailyRemaining: 10, liveEnabled: false },
    reports: [],
    activeBand: '',
    selectedCompany: null,
    turnstileToken: '',
    turnstileWidgetId: null,
    activeBundle: null,
    pollTimer: null,
    jobStartTs: 0,
  };

  const $ = (id) => document.getElementById(id);

  function esc(v, fallback = '—') {
    if (v === null || v === undefined || v === '') return fallback;
    return String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtNum(v, suffix = '') {
    if (v === null || v === undefined || typeof v === 'boolean') return '—';
    if (typeof v === 'number' && Number.isFinite(v)) {
      if (Math.abs(v) >= 1000 && Number.isInteger(v)) return `${v.toLocaleString('en-IN')}${suffix}`;
      if (Math.abs(v) >= 1000) return `${v.toLocaleString('en-IN', { maximumFractionDigits: 1 })}${suffix}`;
      if (Number.isInteger(v)) return `${v}${suffix}`;
      return `${Number(v.toFixed(2))}${suffix}`;
    }
    return esc(v);
  }

  function fmtPct(v) {
    if (v === null || v === undefined || typeof v === 'boolean') return '—';
    return typeof v === 'number' ? `${v.toFixed(1)}%` : esc(v);
  }

  function currencySymbol(cur) {
    const c = String(cur || '').trim().toUpperCase();
    if (c === 'INR' || c === '₹') return '₹';
    if (c === 'USD' || c === '$') return '$';
    if (c === 'EUR' || c === '€') return '€';
    if (c === 'GBP' || c === '£') return '£';
    return c ? `${c} ` : '';
  }

  function fmtPrice(v, cur, forceDecimals) {
    if (v === null || v === undefined || typeof v === 'boolean' || !Number.isFinite(Number(v))) return '—';
    const n = Number(v);
    const c = String(cur || '').trim().toUpperCase();
    const locale = c === 'INR' ? 'en-IN' : 'en-US';
    const maxFrac = forceDecimals !== undefined ? forceDecimals : (Math.abs(n) >= 1000 ? (Number.isInteger(n) ? 0 : 1) : (Math.abs(n) >= 50 ? 1 : 2));
    return `${currencySymbol(cur)}${n.toLocaleString(locale, { maximumFractionDigits: maxFrac })}`;
  }

  function fmtSignedPct(v) {
    if (v === null || v === undefined || typeof v === 'boolean' || !Number.isFinite(Number(v))) return '—';
    const n = Number(v);
    return `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;
  }

  function signedClass(v) {
    if (v === null || v === undefined || typeof v === 'boolean' || !Number.isFinite(Number(v))) return 'stocks-muted';
    const n = Number(v);
    return n > 0.05 ? 'tp-positive' : n < -0.05 ? 'tp-negative' : 'stocks-muted';
  }

  function ordinalPct(p) {
    if (p === null || p === undefined || !Number.isFinite(Number(p))) return '—';
    const n = Math.round(Number(p));
    const mod100 = n % 100;
    const suf = (mod100 >= 11 && mod100 <= 13) ? 'th' : (n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th');
    return `${n}${suf} %ile`;
  }

  function bandClasses(band) {
    const b = String(band || '').toLowerCase();
    if (b.includes('high')) return { tile: 'band-green', badge: 'stocks-badge-green' };
    if (b.includes('accumulate')) return { tile: '', badge: 'stocks-badge-blue' };
    if (b.includes('watch')) return { tile: 'band-amber', badge: 'stocks-badge-amber' };
    return { tile: 'band-red', badge: 'stocks-badge-red' };
  }

  function sentBadge(s) {
    const l = String(s || 'Mixed').toLowerCase();
    const cls = l.includes('pos') ? 'stocks-badge-green' : l.includes('neg') ? 'stocks-badge-red' : 'stocks-badge-amber';
    return `<span class="stocks-badge ${cls}">${esc(s || 'Mixed')}</span>`;
  }

  function polBadge(p) {
    const l = String(p || '').toLowerCase();
    const cls = l.includes('red') ? 'stocks-badge-red' : l.includes('strength') ? 'stocks-badge-green' : 'stocks-badge-amber';
    return `<span class="stocks-badge ${cls}">${esc(p)}</span>`;
  }

  function initTheme() {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'dark' || saved === 'light') {
      document.documentElement.setAttribute('data-theme', saved);
    }
    const btn = $('btnThemeToggle');
    if (btn) {
      btn.addEventListener('click', () => {
        const cur = document.documentElement.getAttribute('data-theme');
        const next = cur === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', next);
        localStorage.setItem(THEME_KEY, next);
      });
    }
    const printBtn = $('btnPrintReport');
    if (printBtn) printBtn.addEventListener('click', () => window.print());
  }

  async function fetchJsonWithFallback(primaryUrl, fallbackUrl) {
    try {
      const r = await fetch(primaryUrl, { cache: 'no-store' });
      if (r.ok) return await r.json();
    } catch (_) {}
    if (fallbackUrl) {
      const r2 = await fetch(fallbackUrl, { cache: 'no-store' });
      if (r2.ok) return await r2.json();
    }
    return null;
  }

  function updateRunButtonState() {
    const btn = $('btnRunResearch');
    if (!btn) return;
    const hasCompany = Boolean(state.selectedCompany);
    const needsTurnstile = Boolean(state.config.turnstileSiteKey);
    const hasToken = !needsTurnstile || Boolean(state.turnstileToken);
    const hasQuota = state.config.dailyRemaining > 0;
    btn.disabled = !(hasCompany && state.config.liveEnabled && hasToken && hasQuota);
  }

  function mountTurnstile(siteKey) {
    if (!siteKey) {
      $('turnstileHint').textContent = state.config.liveEnabled
        ? 'Human verification widget not configured.'
        : 'Browse published dossiers below. Live on-demand runs require backend configuration.';
      return;
    }
    $('turnstileHint').textContent = '';
    const renderWidget = () => {
      if (!window.turnstile || state.turnstileWidgetId !== null) return;
      state.turnstileWidgetId = window.turnstile.render('#turnstileMount', {
        sitekey: siteKey,
        theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light',
        callback: (token) => {
          state.turnstileToken = token;
          updateRunButtonState();
        },
        'expired-callback': () => {
          state.turnstileToken = '';
          updateRunButtonState();
        },
        'error-callback': () => {
          state.turnstileToken = '';
          updateRunButtonState();
        },
      });
    };
    if (window.turnstile) {
      renderWidget();
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.defer = true;
    script.onload = renderWidget;
    document.head.appendChild(script);
  }

  async function loadConfig() {
    const cfg = await fetchJsonWithFallback('/api/stocks?file=config', null);
    if (cfg && typeof cfg === 'object') {
      state.config = { ...state.config, ...cfg };
    }
    const pill = $('quotaPill');
    if (!state.config.liveEnabled) {
      pill.className = 'stocks-badge stocks-badge-amber';
      pill.textContent = 'LIVE RUNS: SETUP PENDING';
    } else if (state.config.dailyRemaining <= 0) {
      pill.className = 'stocks-badge stocks-badge-red';
      pill.textContent = `DAILY CAP REACHED (0 / ${state.config.dailyLimit})`;
    } else {
      pill.className = 'stocks-badge stocks-badge-blue';
      pill.textContent = `${state.config.dailyRemaining} / ${state.config.dailyLimit} LIVE RUNS LEFT TODAY`;
    }
    mountTurnstile(state.config.turnstileSiteKey);
    updateRunButtonState();
  }

  async function loadLibrary() {
    const data = await fetchJsonWithFallback('/api/stocks?file=index.json', '/data/stocks/index.json');
    state.reports = (data && Array.isArray(data.reports)) ? data.reports : [];
    $('libraryCount').textContent = `${state.reports.length} COMPANY DOSSIER${state.reports.length === 1 ? '' : 'S'}`;
    renderLibrary();
  }

  function renderLibrary() {
    const tbody = $('libraryRows');
    const q = ($('libSearch').value || '').trim().toLowerCase();
    const sortBy = $('libSort').value;
    let list = state.reports.filter((r) => {
      const hay = `${r.company_name} ${r.ticker} ${r.exchange} ${r.sector} ${r.country}`.toLowerCase();
      return (!q || hay.includes(q)) && (!state.activeBand || String(r.action_band || '').toLowerCase().includes(state.activeBand));
    });
    if (sortBy === 'score') list.sort((a, b) => (b.final_score || 0) - (a.final_score || 0));
    else if (sortBy === 'date') list.sort((a, b) => String(b.as_of_date || '').localeCompare(String(a.as_of_date || '')));
    else list.sort((a, b) => String(a.company_name || '').localeCompare(String(b.company_name || '')));

    if (!list.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="stocks-muted">No matching company dossiers yet.</td></tr>';
      return;
    }

    tbody.innerHTML = list.map((r) => {
      const bc = bandClasses(r.action_band);
      const hasTarget = Boolean(r.target_price_display);
      const tpCell = hasTarget
        ? `<strong>${esc(r.target_price_display)}</strong>${r.target_upside_pct != null ? `<div class="stocks-mono ${signedClass(r.target_upside_pct)}">${fmtSignedPct(r.target_upside_pct)}</div>` : ''}`
        : '<span class="stocks-muted">—</span>';
      return `
        <tr>
          <td>
            <button class="lib-link" data-open-slug="${esc(r.slug)}" type="button">${esc(r.company_name)}</button>
            <div class="stocks-mono stocks-muted">${esc(r.ticker)} &middot; ${esc(r.market_cap_display)}</div>
          </td>
          <td class="stocks-mono">${esc(r.exchange)}</td>
          <td>${esc(r.sector)}</td>
          <td class="num"><strong>${r.final_score != null ? `${r.final_score} / 10` : '—'}</strong></td>
          <td class="num">${tpCell}</td>
          <td><span class="stocks-badge ${bc.badge}">${esc(r.action_band)}</span>${r.hard_veto ? ' <span class="stocks-badge stocks-badge-red">VETO</span>' : ''}</td>
          <td>${sentBadge(r.sentiment_3m)}</td>
          <td class="num stocks-muted">${esc(r.as_of_date)}</td>
        </tr>
      `;
    }).join('');

    tbody.querySelectorAll('[data-open-slug]').forEach((btn) => {
      btn.addEventListener('click', () => openDossier(btn.getAttribute('data-open-slug'), true));
    });
  }

  function showLauncherMsg(text, kind = 'info') {
    const el = $('launcherMessage');
    if (!text) {
      el.hidden = true;
      return;
    }
    el.hidden = false;
    el.className = `stocks-alert ${kind === 'error' ? 'is-error' : 'is-info'}`;
    el.textContent = text;
  }

  function selectCompany(item) {
    state.selectedCompany = item;
    $('searchResults').hidden = true;
    $('confirmedBox').hidden = false;
    $('confirmedName').textContent = item.name;
    $('confirmedMeta').textContent = `${item.exchange}: ${item.ticker} (${item.country || 'Global'})`;
    if (item.suggested_mode) $('accountingModeSelect').value = item.suggested_mode;
    showLauncherMsg('');
    updateRunButtonState();
  }

  function initSearch() {
    let timer = null;
    const input = $('companySearchInput');
    const dropdown = $('searchResults');
    const spinner = $('searchSpinner');

    input.addEventListener('input', () => {
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) {
        dropdown.hidden = true;
        return;
      }
      timer = setTimeout(async () => {
        spinner.hidden = false;
        try {
          const resp = await fetch(`/api/stocks-search?q=${encodeURIComponent(q)}`);
          const data = resp.ok ? await resp.json() : { matches: [] };
          const matches = Array.isArray(data.matches) ? data.matches : [];
          const customSlug = q.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
          const items = [
            ...matches,
            {
              name: q,
              ticker: q.toUpperCase().replace(/\s+/g, '').slice(0, 12),
              exchange: 'GLOBAL',
              country: 'Auto-Detect',
              slug: `${customSlug || 'company'}-global`,
              suggested_mode: 'corporate',
              isCustom: true,
            },
          ];
          dropdown.innerHTML = items.map((m, idx) => `
            <button class="search-option" type="button" data-idx="${idx}">
              <span><strong>${esc(m.name)}</strong> ${m.isCustom ? '<span class="stocks-muted">(Custom / Auto-Resolve)</span>' : ''}</span>
              <span class="stocks-mono stocks-muted">${esc(m.exchange)}: ${esc(m.ticker)}</span>
            </button>
          `).join('');
          dropdown.hidden = false;
          dropdown.querySelectorAll('.search-option').forEach((btn) => {
            btn.addEventListener('click', () => selectCompany(items[Number(btn.getAttribute('data-idx'))]));
          });
        } catch (_) {
          dropdown.hidden = true;
        } finally {
          spinner.hidden = true;
        }
      }, 280);
    });

    $('btnClearSelection').addEventListener('click', () => {
      state.selectedCompany = null;
      $('confirmedBox').hidden = true;
      input.value = '';
      input.focus();
      updateRunButtonState();
    });

    document.addEventListener('click', (ev) => {
      if (!dropdown.contains(ev.target) && ev.target !== input) dropdown.hidden = true;
    });
  }

  function renderJobSteps(stepsMap) {
    const grid = $('jobStepsGrid');
    grid.innerHTML = STEP_LABELS.map(([code, label]) => {
      const st = (stepsMap && stepsMap[code]) || 'pending';
      const icon = st === 'done' ? '✓' : st === 'running' ? '●' : st === 'failed' ? '✕' : '○';
      return `<div class="job-step ${esc(st)}"><strong>${icon} ${esc(label)}</strong><div>${esc(st.toUpperCase())}</div></div>`;
    }).join('');
  }

  function startJobPolling(jobId, slug, companyName) {
    clearInterval(state.pollTimer);
    state.jobStartTs = Date.now();
    $('jobProgressPanel').hidden = false;
    $('jobTitle').textContent = `Analyzing ${companyName}...`;
    $('jobStatusBadge').className = 'stocks-badge stocks-badge-blue';
    $('jobStatusBadge').textContent = 'QUEUED';
    renderJobSteps({});

    const poll = async () => {
      const elapsed = Math.round((Date.now() - state.jobStartTs) / 1000);
      $('jobElapsed').textContent = `${elapsed}s`;
      try {
        const resp = await fetch(`/api/stocks-status?job=${encodeURIComponent(jobId)}`, { cache: 'no-store' });
        if (!resp.ok) return;
        const job = await resp.json();
        renderJobSteps(job.steps || {});
        if (job.message) $('jobMessage').textContent = job.message;
        const st = String(job.status || 'queued').toLowerCase();
        if (st === 'completed') {
          clearInterval(state.pollTimer);
          $('jobStatusBadge').className = 'stocks-badge stocks-badge-green';
          $('jobStatusBadge').textContent = 'COMPLETED';
          await loadLibrary();
          await openDossier(job.slug || slug, true);
        } else if (st === 'failed') {
          clearInterval(state.pollTimer);
          $('jobStatusBadge').className = 'stocks-badge stocks-badge-red';
          $('jobStatusBadge').textContent = 'FAILED';
          showLauncherMsg(job.error || 'Workflow execution failed. Please try again shortly.', 'error');
        } else {
          $('jobStatusBadge').textContent = st.toUpperCase();
        }
      } catch (_) {}
    };

    poll();
    state.pollTimer = setInterval(poll, 4000);
  }

  async function triggerResearchRun() {
    if (!state.selectedCompany) return;
    showLauncherMsg('');
    const btn = $('btnRunResearch');
    btn.disabled = true;
    btn.textContent = 'Submitting...';
    try {
      const payload = {
        company_name: state.selectedCompany.name,
        ticker: state.selectedCompany.ticker,
        exchange: state.selectedCompany.exchange,
        slug: state.selectedCompany.slug,
        accounting_mode: $('accountingModeSelect').value,
        turnstile_token: state.turnstileToken,
      };
      const resp = await fetch('/api/stocks-run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      if (!resp.ok) {
        showLauncherMsg(data.error || `Request rejected (HTTP ${resp.status})`, 'error');
        if (window.turnstile && state.turnstileWidgetId !== null) {
          window.turnstile.reset(state.turnstileWidgetId);
          state.turnstileToken = '';
        }
        return;
      }
      if (data.status === 'cached' && data.slug) {
        showLauncherMsg(`Fresh research dossier already exists (${data.as_of_date}). Opening immediately!`, 'info');
        await openDossier(data.slug, true);
        return;
      }
      if (typeof data.daily_remaining === 'number') {
        state.config.dailyRemaining = data.daily_remaining;
        $('quotaPill').textContent = `${data.daily_remaining} / ${state.config.dailyLimit} LIVE RUNS LEFT TODAY`;
      }
      startJobPolling(data.job_id, data.slug, payload.company_name);
    } catch (err) {
      showLauncherMsg('Unable to reach the research service right now. Please try again.', 'error');
    } finally {
      btn.textContent = 'Run 7-Workflow Research →';
      updateRunButtonState();
    }
  }

  function renderStatementTable(title, eyebrow, stmt, periods, unitScale) {
    if (!stmt || !periods || !periods.length) return '';
    const rows = [];
    Object.values(stmt).forEach((node) => {
      if (!node || typeof node !== 'object') return;
      const vals = node.values || {};
      if (!periods.some((p) => vals[p] !== null && vals[p] !== undefined)) return;
      const cells = periods.map((p) => `<td class="num">${fmtNum(vals[p])}</td>`).join('');
      rows.push(`<tr><td>${esc(node.label)}</td>${cells}</tr>`);
    });
    if (!rows.length) return '';
    const heads = periods.map((p) => `<th class="num">${esc(p)}</th>`).join('');
    return `
      <div class="stocks-card">
        <div class="stocks-card-head">
          <div><div class="stocks-eyebrow"><span class="dot"></span>${esc(eyebrow)}</div><h3 class="stocks-h3">${esc(title)}</h3></div>
          <span class="meta-tag">UNITS: ${esc(unitScale)}</span>
        </div>
        <div class="table-wrap"><table class="stocks-table"><thead><tr><th>Line Item</th>${heads}</tr></thead><tbody>${rows.join('')}</tbody></table></div>
      </div>
    `;
  }

  function renderPriceTrajectorySvg(vh, tp, currency) {
    const series = (vh && Array.isArray(vh.chart_series)) ? vh.chart_series.filter((pt) => pt && typeof pt.p === 'number' && pt.p > 0) : [];
    const sc = (tp && tp.scenarios) || {};
    const curPrice = (tp && tp.current_price) || ((vh && vh.price_metrics) ? vh.price_metrics.current_price : null) || (series.length ? series[series.length - 1].p : null);
    const bearP = (sc.bear || {}).target_price;
    const baseP = (sc.base || {}).target_price;
    const bullP = (sc.bull || {}).target_price;
    if (!curPrice) return '';

    // Compact horizontal range fallback when 5Y historical price series is unavailable
    if (series.length < 4) {
      if (bearP == null || baseP == null || bullP == null) return '';
      const vals = [bearP, curPrice, baseP, bullP];
      const lo = Math.min(...vals) * 0.92;
      const hi = Math.max(...vals) * 1.08;
      const pct = (v) => Math.max(2, Math.min(98, ((v - lo) / Math.max(1, hi - lo)) * 100));
      return `
        <div class="tp-chart-box">
          <div class="tp-chart-head">
            <div class="stocks-eyebrow" style="margin:0">0–3 YEAR TARGET RANGE (MODEL ESTIMATE)</div>
            <span class="stocks-mono stocks-muted">Current: ${esc(fmtPrice(curPrice, currency))}</span>
          </div>
          <div class="val-band-track" style="margin:14px 0 12px">
            <div class="val-band-iqr" style="left:${pct(bearP).toFixed(1)}%;width:${Math.max(2, pct(bullP) - pct(bearP)).toFixed(1)}%"></div>
            <div class="val-band-median" style="left:${pct(curPrice).toFixed(1)}%" title="Current Price"></div>
            <div class="val-band-current" style="left:${pct(baseP).toFixed(1)}%" title="Base Target"></div>
          </div>
          <div class="val-band-ticks">
            <span>Bear: <strong>${esc(fmtPrice(bearP, currency, 0))}</strong></span>
            <span>Current: <strong>${esc(fmtPrice(curPrice, currency))}</strong></span>
            <span>Base Target: <strong style="color:var(--accent)">${esc(fmtPrice(baseP, currency, 0))}</strong></span>
            <span>Bull: <strong>${esc(fmtPrice(bullP, currency, 0))}</strong></span>
          </div>
        </div>
      `;
    }

    const W = 760;
    const H = 248;
    const padL = 66;
    const padR = 148;
    const padT = 20;
    const padB = 30;
    const histW = 384;
    const foreW = W - padL - padR - histW; // 162
    const xToday = padL + histW;
    const xEnd = xToday + foreW;
    const plotH = H - padT - padB;

    const allVals = series.map((pt) => pt.p);
    series.forEach((pt) => { if (typeof pt.dma200 === 'number' && pt.dma200 > 0) allVals.push(pt.dma200); });
    [curPrice, bearP, baseP, bullP].forEach((v) => { if (typeof v === 'number' && v > 0) allVals.push(v); });
    const rawMin = Math.min(...allVals);
    const rawMax = Math.max(...allVals);
    const padSpan = Math.max(rawMax - rawMin, rawMax * 0.15) * 0.10;
    const lo = Math.max(0, rawMin - padSpan);
    const hi = rawMax + padSpan;
    const span = Math.max(1e-6, hi - lo);

    const xHist = (idx) => padL + (idx / Math.max(1, series.length - 1)) * histW;
    const yPos = (v) => padT + plotH - ((v - lo) / span) * plotH;

    // Horizontal gridlines (5 ticks)
    const ticks = [0, 0.25, 0.5, 0.75, 1.0].map((frac) => {
      const val = lo + frac * span;
      const y = yPos(val);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${xEnd}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-width="1" />
        <text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-family="var(--font-mono)" font-size="10">${esc(fmtPrice(val, currency, val >= 100 ? 0 : 1))}</text>
      `;
    }).join('');

    // Historical price polyline & 200-DMA polyline
    const pricePts = series.map((pt, i) => `${xHist(i).toFixed(1)},${yPos(pt.p).toFixed(1)}`).join(' ');
    const dmaSegments = [];
    let curSeg = [];
    series.forEach((pt, i) => {
      if (typeof pt.dma200 === 'number' && pt.dma200 > 0) {
        curSeg.push(`${xHist(i).toFixed(1)},${yPos(pt.dma200).toFixed(1)}`);
      } else if (curSeg.length) {
        dmaSegments.push(curSeg.join(' '));
        curSeg = [];
      }
    });
    if (curSeg.length) dmaSegments.push(curSeg.join(' '));
    const dmaSvg = dmaSegments.map((pts) => `<polyline fill="none" stroke="var(--text-muted)" stroke-width="1.25" stroke-dasharray="4 3" opacity="0.75" points="${pts}" />`).join('');

    // Year x-axis labels (skip a partial December starting year so full years label evenly)
    const firstYr = String((series[0] || {}).d || '').slice(0, 4);
    const firstMo = Number(String((series[0] || {}).d || '').slice(5, 7));
    const seenYears = new Set();
    const yearTicks = [];
    series.forEach((pt, i) => {
      const yr = String(pt.d || '').slice(0, 4);
      if (yr && !(yr === firstYr && firstMo >= 11) && !seenYears.has(yr)) {
        seenYears.add(yr);
        const x = xHist(i);
        if (!yearTicks.length || x - yearTicks[yearTicks.length - 1].x >= 44) {
          yearTicks.push({ yr, x });
        }
      }
    });
    const xAxisLabels = yearTicks.map((t) => `<text x="${t.x.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--text-muted)" font-family="var(--font-mono)" font-size="10">${esc(t.yr)}</text>`).join('');

    const yCur = yPos(series[series.length - 1].p);
    let coneSvg = '';
    if (typeof bearP === 'number' && typeof baseP === 'number' && typeof bullP === 'number') {
      const yBull = yPos(bullP);
      const yBase = yPos(baseP);
      const yBear = yPos(bearP);

      // Vertical collision-avoidance for right-side target labels
      const labels = [
        { key: 'BULL', yRaw: yBull, val: bullP, up: (sc.bull || {}).upside_pct, color: 'var(--green)' },
        { key: 'BASE', yRaw: yBase, val: baseP, up: (sc.base || {}).upside_pct, color: 'var(--accent)', bold: true },
        { key: 'BEAR', yRaw: yBear, val: bearP, up: (sc.bear || {}).upside_pct, color: 'var(--red)' },
      ].sort((a, b) => a.yRaw - b.yRaw);
      const minGap = 20;
      for (let i = 0; i < labels.length; i++) {
        labels[i].yLbl = Math.max(padT + 8, Math.min(padT + plotH - 4, labels[i].yRaw));
        if (i > 0 && labels[i].yLbl < labels[i - 1].yLbl + minGap) {
          labels[i].yLbl = labels[i - 1].yLbl + minGap;
        }
      }
      for (let i = labels.length - 1; i >= 0; i--) {
        if (labels[i].yLbl > padT + plotH - 4) {
          labels[i].yLbl = padT + plotH - 4;
        }
        if (i > 0 && labels[i - 1].yLbl > labels[i].yLbl - minGap) {
          labels[i - 1].yLbl = labels[i].yLbl - minGap;
        }
      }

      const labelSvg = labels.map((lb) => `
        <line x1="${xEnd}" y1="${lb.yRaw.toFixed(1)}" x2="${xEnd + 6}" y2="${lb.yLbl.toFixed(1)}" stroke="${lb.color}" stroke-width="1" opacity="0.6" />
        <circle cx="${xEnd}" cy="${lb.yRaw.toFixed(1)}" r="${lb.bold ? 3.5 : 2.8}" fill="${lb.color}" />
        <text x="${xEnd + 10}" y="${(lb.yLbl + 3.5).toFixed(1)}" fill="${lb.color}" font-family="var(--font-mono)" font-size="${lb.bold ? 10.5 : 10}" font-weight="${lb.bold ? 700 : 600}">${lb.key} ${esc(fmtPrice(lb.val, currency, lb.val >= 100 ? 0 : 1))} (${esc(fmtSignedPct(lb.up))})</text>
      `).join('');

      coneSvg = `
        <polygon points="${xToday.toFixed(1)},${yCur.toFixed(1)} ${xEnd.toFixed(1)},${yBull.toFixed(1)} ${xEnd.toFixed(1)},${yBear.toFixed(1)}" fill="var(--accent)" fill-opacity="0.10" />
        <line x1="${xToday.toFixed(1)}" y1="${yCur.toFixed(1)}" x2="${xEnd.toFixed(1)}" y2="${yBull.toFixed(1)}" stroke="var(--green)" stroke-width="1.25" stroke-dasharray="3 3" />
        <line x1="${xToday.toFixed(1)}" y1="${yCur.toFixed(1)}" x2="${xEnd.toFixed(1)}" y2="${yBear.toFixed(1)}" stroke="var(--red)" stroke-width="1.25" stroke-dasharray="3 3" />
        <line x1="${xToday.toFixed(1)}" y1="${yCur.toFixed(1)}" x2="${xEnd.toFixed(1)}" y2="${yBase.toFixed(1)}" stroke="var(--accent)" stroke-width="2.2" />
        <text x="${(xToday + foreW * 0.5).toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--accent)" font-family="var(--font-mono)" font-size="10">0–3 YR MODEL CONE</text>
        <text x="${xEnd.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--text-muted)" font-family="var(--font-mono)" font-size="10">+3Y</text>
        ${labelSvg}
      `;
    }

    const hitW = (coneSvg ? xEnd : xToday) - padL;
    return `
      <div class="tp-chart-box">
        <div class="tp-chart-head">
          <div class="stocks-eyebrow" style="margin:0">5-YEAR PRICE TRAJECTORY &amp; 0–3 YEAR TARGET CONE</div>
          <div class="tp-legend">
            <span class="tp-legend-item"><span class="tp-swatch" style="background:var(--text-primary)"></span>5Y Price</span>
            <span class="tp-legend-item"><span class="tp-swatch dashed"></span>200-DMA</span>
            <span class="tp-legend-item"><span class="tp-swatch" style="background:var(--accent)"></span>Base Target</span>
            <span class="tp-legend-item"><span class="tp-swatch cone"></span>Bear–Bull Range</span>
          </div>
        </div>
        <div class="tp-chart-stage" data-tp-chart="1">
          <svg class="tp-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="5-year historical stock price and 0-to-3-year Bear, Base, and Bull model target price trajectory">
            ${ticks}
            <line x1="${xToday.toFixed(1)}" y1="${padT}" x2="${xToday.toFixed(1)}" y2="${padT + plotH}" stroke="var(--border-strong)" stroke-width="1" stroke-dasharray="3 3" />
            ${dmaSvg}
            <polyline fill="none" stroke="var(--text-primary)" stroke-width="1.75" points="${pricePts}" />
            ${coneSvg}
            <circle cx="${xToday.toFixed(1)}" cy="${yCur.toFixed(1)}" r="3.5" fill="var(--text-primary)" stroke="var(--bg-surface)" stroke-width="1.5" />
            <text x="${xToday.toFixed(1)}" y="${padT - 6}" text-anchor="middle" fill="var(--text-secondary)" font-family="var(--font-mono)" font-size="9.5" font-weight="600">TODAY · ${esc(fmtPrice(curPrice, currency))}</text>
            ${xAxisLabels}
            <line class="chart-crosshair" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="var(--border-strong)" stroke-width="1.2" stroke-dasharray="3,3" style="display:none" />
            <circle class="tp-dot-dma" cx="0" cy="0" r="3.8" fill="var(--text-muted)" stroke="var(--bg-surface)" stroke-width="1.8" style="display:none" />
            <circle class="tp-dot-price" cx="0" cy="0" r="4.5" fill="var(--text-primary)" stroke="var(--bg-surface)" stroke-width="2" style="display:none" />
            <circle class="tp-dot-bull" cx="0" cy="0" r="3.8" fill="var(--green)" stroke="var(--bg-surface)" stroke-width="1.8" style="display:none" />
            <circle class="tp-dot-base" cx="0" cy="0" r="4.5" fill="var(--accent)" stroke="var(--bg-surface)" stroke-width="2" style="display:none" />
            <circle class="tp-dot-bear" cx="0" cy="0" r="3.8" fill="var(--red)" stroke="var(--bg-surface)" stroke-width="1.8" style="display:none" />
            <rect class="chart-hit" x="${padL}" y="${padT}" width="${hitW.toFixed(1)}" height="${plotH}" fill="transparent" />
          </svg>
          <div class="chart-tooltip hidden" role="status" aria-live="polite"></div>
        </div>
        <div class="tp-chart-hint">Hover or drag across chart to inspect exact historical prices &amp; 0–3Y model path</div>
      </div>
    `;
  }

  function positionChartTooltip(tooltipEl, stageEl, clientX, clientY) {
    const rect = stageEl.getBoundingClientRect();
    const relX = clientX - rect.left;
    const relY = clientY - rect.top;
    const tipW = tooltipEl.offsetWidth || 225;
    const tipH = tooltipEl.offsetHeight || 105;
    const flipLeft = relX > rect.width * 0.56;
    let left = flipLeft ? relX - tipW - 14 : relX + 14;
    left = Math.max(8, Math.min(rect.width - tipW - 8, left));
    let top = Math.max(6, Math.min(rect.height - tipH - 22, relY - tipH * 0.45));
    tooltipEl.style.left = `${left.toFixed(0)}px`;
    tooltipEl.style.top = `${top.toFixed(0)}px`;
  }

  function wireTrajectoryCharts(rootEl, vh, tp, currency) {
    if (!rootEl) return;
    const series = (vh && Array.isArray(vh.chart_series)) ? vh.chart_series.filter((pt) => pt && typeof pt.p === 'number' && pt.p > 0) : [];
    if (series.length < 4) return;

    const sc = (tp && tp.scenarios) || {};
    const curPrice = (tp && tp.current_price) || ((vh && vh.price_metrics) ? vh.price_metrics.current_price : null) || series[series.length - 1].p;
    const bearP = (sc.bear || {}).target_price;
    const baseP = (sc.base || {}).target_price;
    const bullP = (sc.bull || {}).target_price;
    const hasCone = typeof bearP === 'number' && typeof baseP === 'number' && typeof bullP === 'number';

    const W = 760;
    const H = 248;
    const padL = 66;
    const padR = 148;
    const padT = 20;
    const padB = 30;
    const histW = 384;
    const foreW = W - padL - padR - histW;
    const xToday = padL + histW;
    const plotH = H - padT - padB;

    const allVals = series.map((pt) => pt.p);
    series.forEach((pt) => { if (typeof pt.dma200 === 'number' && pt.dma200 > 0) allVals.push(pt.dma200); });
    [curPrice, bearP, baseP, bullP].forEach((v) => { if (typeof v === 'number' && v > 0) allVals.push(v); });
    const rawMin = Math.min(...allVals);
    const rawMax = Math.max(...allVals);
    const padSpan = Math.max(rawMax - rawMin, rawMax * 0.15) * 0.10;
    const lo = Math.max(0, rawMin - padSpan);
    const hi = rawMax + padSpan;
    const span = Math.max(1e-6, hi - lo);

    const xHist = (idx) => padL + (idx / Math.max(1, series.length - 1)) * histW;
    const yPos = (v) => padT + plotH - ((v - lo) / span) * plotH;
    const startP = series[series.length - 1].p;

    rootEl.querySelectorAll('.tp-chart-stage[data-tp-chart]').forEach((stage) => {
      const svgEl = stage.querySelector('svg');
      const hitEl = stage.querySelector('.chart-hit');
      const crossEl = stage.querySelector('.chart-crosshair');
      const dotPrice = stage.querySelector('.tp-dot-price');
      const dotDma = stage.querySelector('.tp-dot-dma');
      const dotBull = stage.querySelector('.tp-dot-bull');
      const dotBase = stage.querySelector('.tp-dot-base');
      const dotBear = stage.querySelector('.tp-dot-bear');
      const tipEl = stage.querySelector('.chart-tooltip');
      if (!svgEl || !hitEl || !crossEl || !tipEl) return;

      const hideAll = () => {
        crossEl.style.display = 'none';
        [dotPrice, dotDma, dotBull, dotBase, dotBear].forEach((d) => { if (d) d.style.display = 'none'; });
        tipEl.classList.add('hidden');
      };

      const setDot = (dot, x, y, show) => {
        if (!dot) return;
        if (show) {
          dot.setAttribute('cx', x.toFixed(1));
          dot.setAttribute('cy', y.toFixed(1));
          dot.style.display = '';
        } else {
          dot.style.display = 'none';
        }
      };

      const handleMove = (ev) => {
        const rect = svgEl.getBoundingClientRect();
        if (!rect.width) return;
        const svgX = ((ev.clientX - rect.left) / rect.width) * W;

        if (!hasCone || svgX <= xToday) {
          const ratio = Math.max(0, Math.min(1, (svgX - padL) / histW));
          const idx = Math.round(ratio * (series.length - 1));
          const pt = series[idx];
          const x = xHist(idx);

          crossEl.setAttribute('x1', x.toFixed(1));
          crossEl.setAttribute('x2', x.toFixed(1));
          crossEl.style.display = '';

          const hasDma = typeof pt.dma200 === 'number' && pt.dma200 > 0;
          setDot(dotPrice, x, yPos(pt.p), true);
          setDot(dotDma, x, hasDma ? yPos(pt.dma200) : 0, hasDma);
          setDot(dotBull, 0, 0, false);
          setDot(dotBase, 0, 0, false);
          setDot(dotBear, 0, 0, false);

          const rows = [
            `<div class="ct-row"><span class="ct-lbl"><span class="legend-dot" style="background:var(--text-primary)"></span>Close Price</span><strong>${esc(fmtPrice(pt.p, currency))}</strong></div>`,
          ];
          if (hasDma) {
            rows.push(`<div class="ct-row"><span class="ct-lbl"><span class="legend-dot" style="background:var(--text-muted)"></span>200-DMA</span><strong>${esc(fmtPrice(pt.dma200, currency))}</strong></div>`);
          }
          let diffHtml = '';
          if (hasDma) {
            const vsDma = ((pt.p - pt.dma200) / pt.dma200) * 100;
            diffHtml += `<div class="ct-diff"><span>vs 200-DMA</span><strong class="stocks-mono ${signedClass(vsDma)}">${esc(fmtSignedPct(vsDma))}</strong></div>`;
          }
          if (idx < series.length - 1 && curPrice > 0) {
            const toToday = ((curPrice - pt.p) / pt.p) * 100;
            diffHtml += `<div class="ct-diff" style="${hasDma ? 'margin-top:3px;padding-top:3px;border-top:none;' : ''}"><span>Return to Today</span><strong class="stocks-mono ${signedClass(toToday)}">${esc(fmtSignedPct(toToday))}</strong></div>`;
          }
          tipEl.innerHTML = `<div class="ct-head">${esc(pt.d)}</div>${rows.join('')}${diffHtml}`;
        } else {
          const rawT = Math.max(0, Math.min(1, (svgX - xToday) / foreW));
          const months = Math.max(1, Math.min(36, Math.round(rawT * 36)));
          const t = months / 36;
          const x = xToday + t * foreW;

          const vBull = startP + (bullP - startP) * t;
          const vBase = startP + (baseP - startP) * t;
          const vBear = startP + (bearP - startP) * t;

          crossEl.setAttribute('x1', x.toFixed(1));
          crossEl.setAttribute('x2', x.toFixed(1));
          crossEl.style.display = '';

          setDot(dotPrice, 0, 0, false);
          setDot(dotDma, 0, 0, false);
          setDot(dotBull, x, yPos(vBull), true);
          setDot(dotBase, x, yPos(vBase), true);
          setDot(dotBear, x, yPos(vBear), true);

          const basePct = curPrice > 0 ? ((vBase - curPrice) / curPrice) * 100 : null;
          const dec = vBase >= 100 ? 0 : 1;
          const headLbl = months === 36
            ? '+3Y MODEL TARGET'
            : `+${months}M (${(months / 12).toFixed(1)}Y) · MODEL PATH`;

          tipEl.innerHTML = `
            <div class="ct-head">${esc(headLbl)}</div>
            <div class="ct-row"><span class="ct-lbl"><span class="legend-dot" style="background:var(--green)"></span>Bull Case</span><strong>${esc(fmtPrice(vBull, currency, dec))}</strong></div>
            <div class="ct-row"><span class="ct-lbl"><span class="legend-dot" style="background:var(--accent)"></span>Base Target</span><strong style="color:var(--accent)">${esc(fmtPrice(vBase, currency, dec))}</strong></div>
            <div class="ct-row"><span class="ct-lbl"><span class="legend-dot" style="background:var(--red)"></span>Bear Case</span><strong>${esc(fmtPrice(vBear, currency, dec))}</strong></div>
            ${basePct !== null ? `<div class="ct-diff"><span>Base vs Today</span><strong class="stocks-mono ${signedClass(basePct)}">${esc(fmtSignedPct(basePct))}</strong></div>` : ''}
          `;
        }

        tipEl.classList.remove('hidden');
        if (Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY)) {
          positionChartTooltip(tipEl, stage, ev.clientX, ev.clientY);
        }
      };

      hitEl.addEventListener('pointermove', handleMove);
      hitEl.addEventListener('pointerdown', handleMove);
      hitEl.addEventListener('pointerleave', hideAll);
    });
  }

  function renderValuationTargetCard(w1, w6, vh, eyebrowText) {
    const tp = w6.target_price_0_3y || null;
    const hasHist = Boolean(vh && vh.available);
    const priceObj = w1.price_at_research || w6.price_at_research || {};
    const cur = (tp && tp.currency) || priceObj.currency || w1.reporting_currency || '';

    if (!tp && !hasHist) {
      return `
        <div class="stocks-card">
          <div class="stocks-card-head">
            <div><div class="stocks-eyebrow"><span class="dot"></span>${esc(eyebrowText)}</div><h2 class="stocks-h2">0–3 Year Target Price &amp; <em>Valuation Bridge</em></h2></div>
            <span class="stocks-badge">LEGACY SNAPSHOT</span>
          </div>
          <p class="stocks-small">5-year historical valuation bands and deterministic Bear/Base/Bull target prices were added after this dossier was generated. Re-run research on this company to compute its 0–3 year target price bridge.</p>
        </div>
      `;
    }

    let scenariosHtml = '';
    if (tp && tp.scenarios) {
      const isYield = String(tp.multiple_name || '').toLowerCase().includes('yield') || String(tp.method || '').toLowerCase().includes('yield');
      const mUnit = isYield ? '%' : 'x';
      const opSign = isYield ? '÷' : '×';
      const tileDefs = [
        ['bear', 'BEAR CASE (DOWNSIDE)', 'is-bear', 'stocks-badge-red'],
        ['base', 'BASE TARGET (0–3 YR)', 'is-base', 'stocks-badge-blue'],
        ['bull', 'BULL CASE (UPSIDE)', 'is-bull', 'stocks-badge-green'],
      ];
      const tiles = tileDefs.map(([k, label, cls, bdg]) => {
        const s = tp.scenarios[k] || {};
        const upCls = signedClass(s.upside_pct);
        const formulaParts = [];
        if (s.projected_metric_y3 != null) formulaParts.push(`Y3 ${esc(tp.metric_name || 'Metric')} ${esc(fmtPrice(s.projected_metric_y3, cur, 1))}`);
        if (s.exit_multiple != null) formulaParts.push(`${opSign} ${fmtNum(s.exit_multiple)}${mUnit}`);
        const cagrTag = s.growth_cagr_3y_pct != null ? ` (${fmtSignedPct(s.growth_cagr_3y_pct)} 3Y CAGR)` : '';
        return `
          <div class="tp-tile ${cls}">
            <div class="tp-tile-head">
              <span class="stocks-eyebrow" style="margin:0">${label}</span>
              <span class="stocks-badge ${bdg}">${k === 'base' ? 'MODEL BASE' : k.toUpperCase()}</span>
            </div>
            <div class="tp-price">${esc(fmtPrice(s.target_price, cur, (s.target_price || 0) >= 1000 ? 0 : 1))}</div>
            <div class="tp-delta-row">
              <span class="${upCls}">${fmtSignedPct(s.upside_pct)}</span>
              <span class="stocks-muted">&middot;</span>
              <span class="stocks-muted">${s.implied_3y_cagr_pct != null ? `${fmtSignedPct(s.implied_3y_cagr_pct)}/yr` : '—'}</span>
            </div>
            ${formulaParts.length ? `<div class="tp-formula">${formulaParts.join(' ')}${cagrTag}</div>` : ''}
            ${s.assumption ? `<p class="tp-assumption">${esc(s.assumption)}</p>` : ''}
          </div>
        `;
      }).join('');

      const normLine = (tp.starting_metric_normalized != null || tp.normalization_note)
        ? `<div class="tp-norm-note"><strong>Valuation Basis:</strong> ${esc(tp.method)}${tp.starting_metric_normalized != null ? ` &middot; Starting ${esc(tp.metric_name)}: <strong>${esc(fmtPrice(tp.starting_metric_normalized, cur, 1))}</strong>` : ''}${tp.normalization_note ? ` — ${esc(tp.normalization_note)}` : ''}</div>`
        : '';
      const guardrails = Array.isArray(tp.guardrail_notes) && tp.guardrail_notes.length
        ? `<div class="tp-guardrail"><strong>GRADE-CONSISTENCY GUARDRAIL APPLIED:</strong> ${esc(tp.guardrail_notes.join(' | '))}</div>`
        : '';

      scenariosHtml = `<div class="tp-scenarios-grid">${tiles}</div>${normLine}${guardrails}`;
    }

    // 5-Year Valuation Multiple Band Bar
    let bandHtml = '';
    let statsHtml = '';
    if (hasHist) {
      const bands = vh.multiple_bands || {};
      const primaryKey = vh.primary_multiple_name === 'P/B' && bands.pb ? 'pb' : (bands.pe ? 'pe' : (bands.pb ? 'pb' : (bands.ev_ebitda ? 'ev_ebitda' : null)));
      const bandLabels = { pe: 'P/E (TTM)', pb: 'P/B', ev_ebitda: 'EV / EBITDA' };
      const pb = primaryKey ? bands[primaryKey] : null;
      if (pb && pb.p25 != null && pb.p75 != null && pb.median_5y != null) {
        const anchorLo = Math.min(pb.p10 ?? pb.p25, pb.current ?? pb.p25) * 0.90;
        const anchorHi = Math.max(pb.p90 ?? pb.p75, pb.current ?? pb.p75) * 1.10;
        const span = Math.max(0.5, anchorHi - anchorLo);
        const pos = (v) => Math.max(2, Math.min(98, ((v - anchorLo) / span) * 100));
        const leftIqr = pos(pb.p25);
        const widthIqr = Math.max(4, pos(pb.p75) - leftIqr);
        const otherChips = Object.entries(bands)
          .filter(([k, b]) => k !== primaryKey && b && b.current != null && b.median_5y != null)
          .map(([k, b]) => `<span class="meta-tag">${bandLabels[k] || k}: ${fmtNum(b.current, 'x')} (5Y Med ${fmtNum(b.median_5y, 'x')})</span>`)
          .join(' ');
        bandHtml = `
          <div class="val-band-box">
            <div class="val-band-head">
              <div>
                <div class="stocks-eyebrow" style="margin:0">5-YEAR HISTORICAL ${esc(bandLabels[primaryKey] || 'MULTIPLE')} BAND (${pb.samples || '—'} OBS)</div>
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
                <span class="stocks-badge stocks-badge-blue">CURRENT ${fmtNum(pb.current, 'x')} &middot; ${esc(ordinalPct(pb.current_percentile))}</span>
                ${otherChips}
              </div>
            </div>
            <div class="val-band-track">
              <div class="val-band-iqr" style="left:${leftIqr.toFixed(1)}%;width:${widthIqr.toFixed(1)}%" title="25th to 75th percentile normal valuation range"></div>
              <div class="val-band-median" style="left:${pos(pb.median_5y).toFixed(1)}%" title="5Y Median: ${pb.median_5y}x"></div>
              ${pb.current != null ? `<div class="val-band-current" style="left:${pos(pb.current).toFixed(1)}%" title="Current: ${pb.current}x (${ordinalPct(pb.current_percentile)})"></div>` : ''}
            </div>
            <div class="val-band-ticks">
              <span>10th: <strong>${fmtNum(pb.p10, 'x')}</strong></span>
              <span>25th: <strong>${fmtNum(pb.p25, 'x')}</strong></span>
              <span>5Y Median: <strong>${fmtNum(pb.median_5y, 'x')}</strong></span>
              <span>75th: <strong>${fmtNum(pb.p75, 'x')}</strong></span>
              <span>90th: <strong>${fmtNum(pb.p90, 'x')}</strong></span>
            </div>
          </div>
        `;
      }

      const pm = vh.price_metrics || {};
      const gh = vh.growth_history || {};
      const isFin = ['bank_nbfc', 'insurance'].includes(String(w1.accounting_mode || '').toLowerCase());
      const growth5y = isFin ? (gh.bvps_cagr_5y_pct ?? gh.eps_cagr_5y_pct) : (gh.eps_cagr_5y_pct ?? gh.revenue_cagr_5y_pct);
      const growth3y = isFin ? (gh.bvps_cagr_3y_pct ?? gh.eps_cagr_3y_pct) : (gh.eps_cagr_3y_pct ?? gh.revenue_cagr_3y_pct);
      const growthLbl = isFin ? '5Y BVPS CAGR' : (gh.eps_cagr_5y_pct != null ? '5Y EPS CAGR' : '5Y REV CAGR');

      statsHtml = `
        <div class="val-stats-strip">
          <div class="val-stat">
            <div class="stocks-eyebrow" style="margin:0">${growthLbl}</div>
            <div class="val-stat-val ${signedClass(growth5y)}">${fmtSignedPct(growth5y)}</div>
            <div class="val-stat-sub">3Y CAGR: ${fmtSignedPct(growth3y)}</div>
          </div>
          <div class="val-stat">
            <div class="stocks-eyebrow" style="margin:0">52-WEEK RANGE</div>
            <div class="val-stat-val">${esc(fmtPrice(pm.low_52w, cur, 0))} – ${esc(fmtPrice(pm.high_52w, cur, 0))}</div>
            <div class="val-stat-sub">${pm.pct_from_52w_high != null ? `${fmtSignedPct(pm.pct_from_52w_high)} vs 52W high` : '—'}</div>
          </div>
          <div class="val-stat">
            <div class="stocks-eyebrow" style="margin:0">VS 200-DAY MA</div>
            <div class="val-stat-val ${signedClass(pm.pct_vs_dma_200)}">${fmtSignedPct(pm.pct_vs_dma_200)}</div>
            <div class="val-stat-sub">200-DMA: ${esc(fmtPrice(pm.dma_200, cur, 0))}</div>
          </div>
          <div class="val-stat">
            <div class="stocks-eyebrow" style="margin:0">5Y MAX DRAWDOWN</div>
            <div class="val-stat-val tp-negative">${pm.max_drawdown_5y_pct != null ? `${pm.max_drawdown_5y_pct.toFixed(1)}%` : '—'}</div>
            <div class="val-stat-sub">Ann. Vol: ${fmtPct(pm.annualized_volatility_pct)}</div>
          </div>
          <div class="val-stat">
            <div class="stocks-eyebrow" style="margin:0">BULL / BEAR R:R</div>
            <div class="val-stat-val">${tp && tp.risk_reward_ratio != null ? `${fmtNum(tp.risk_reward_ratio)}x` : '—'}</div>
            <div class="val-stat-sub">5Y Price CAGR: ${fmtSignedPct(pm.price_cagr_5y_pct)}</div>
          </div>
        </div>
      `;
    }

    return `
      <section class="stocks-card">
        <div class="stocks-card-head">
          <div>
            <div class="stocks-eyebrow"><span class="dot"></span>${esc(eyebrowText)}</div>
            <h2 class="stocks-h2">0–3 Year Target Price &amp; <em>Valuation Bridge</em></h2>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <span class="stocks-badge stocks-badge-blue">MODEL ESTIMATE (0–3 YR)</span>
            ${tp && tp.multiple_name ? `<span class="meta-tag">${esc(tp.metric_name || '')} &middot; ${esc(tp.multiple_name)}</span>` : ''}
          </div>
        </div>
        ${scenariosHtml}
        ${renderPriceTrajectorySvg(vh, tp, cur)}
        ${bandHtml}
        ${statsHtml}
      </section>
    `;
  }

  function renderDossier(bundle) {
    const w1 = bundle.wf1 || {};
    const w2 = bundle.wf2 || {};
    const w3 = bundle.wf3 || {};
    const w4 = bundle.wf4 || {};
    const w4b = bundle.wf4b || {};
    const w5 = bundle.wf5 || {};
    const w6 = bundle.wf6 || {};
    const vh = bundle.valuation_history || {};
    const tp = w6.target_price_0_3y || null;

    const company = w1.company_name || w6.company_name || bundle.slug;
    const ticker = w1.ticker || w6.ticker || '';
    const exchange = w1.primary_exchange || '';
    const asOf = w6.as_of_date || w1.as_of_date || '';
    const bc = bandClasses(w6.action_band);
    const priceObj = w1.price_at_research || w6.price_at_research || {};
    const priceCur = priceObj.currency || w1.reporting_currency || '';
    const priceDisp = priceObj.value != null ? fmtPrice(priceObj.value, priceCur) : '—';
    const val = w1.valuation_snapshot || {};
    const caps = w6.caps_applied || [];
    const peBand = ((vh.multiple_bands || {}).pe) || null;

    const pillars = [
      ['financial_health', 'Financial Health', 25, 'var(--accent)'],
      ['forensic_quality', 'Forensic Quality', 25, 'var(--teal)'],
      ['valuation_risk_reward', 'Valuation', 20, 'var(--purple)'],
      ['business_peer_position', 'Business & Peers', 15, 'var(--green)'],
      ['sentiment_catalysts', '3M Sentiment & Catalysts', 15, 'var(--amber)'],
    ];
    const sc = w6.scorecard || {};
    const segBar = pillars.map(([, l, wt, col]) => `<div style="width:${wt}%;background:${col}" title="${esc(l)} (${wt}%)"></div>`).join('');
    const segChips = pillars.map(([k, l, wt, col]) => {
      const s = (sc[k] || {}).score;
      return `<span class="seg-chip"><span class="seg-dot" style="background:${col}"></span>${esc(l)} <strong>${wt}%</strong> <span class="stocks-muted">(${fmtNum(s)}/10)</span></span>`;
    }).join('');
    const pillarBars = pillars.map(([k, l, wt, col]) => {
      const s = (sc[k] || {}).score;
      const pct = typeof s === 'number' ? Math.max(0, Math.min(100, s * 10)) : 0;
      return `<div><div class="pillar-meta"><span>${esc(l)} <span class="stocks-muted">(${wt}%)</span></span><span class="stocks-mono"><strong>${fmtNum(s)} / 10</strong></span></div><div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${col}"></div></div></div>`;
    }).join('');
    const pillarCards = pillars.map(([k, l, wt]) => {
      const e = sc[k] || {};
      return `<div class="stocks-subcard"><div class="pillar-meta"><strong>${esc(l)} (${wt}% weight)</strong><span class="stocks-badge stocks-badge-blue">${fmtNum(e.score)} / 10</span></div><p class="stocks-small">${esc(e.rationale)}</p></div>`;
    }).join('');

    const posHtml = (w4.positive_points || []).map((p) => `<li><strong>${esc(p.title)}:</strong> ${esc(p.detail)}<span class="stocks-cite">${esc(p.evidence)}</span></li>`).join('');
    const negHtml = (w4.negative_points || []).map((n) => `<li><strong>${esc(n.title)}:</strong> ${esc(n.detail)}<span class="stocks-cite">${esc(n.evidence)}</span></li>`).join('');

    const forensicCards = (w5.findings || []).map((f) => `
      <div class="stocks-subcard">
        <div class="finding-head">
          <span class="finding-id">${esc(f.id)}</span>
          <strong>${esc(f.title)}</strong>
          ${polBadge(f.polarity)}
          <span class="stocks-badge">${esc(f.severity)}</span>
          <span class="meta-tag">${esc(f.category)}</span>
        </div>
        <p class="stocks-small" style="color:var(--text-primary)">${esc(f.analysis)}</p>
        <div class="meta-grid">
          <div><span class="k">Statement Grounding</span>${esc(((f.statement_grounding || {}).statements || []).join(', '))} — ${esc((f.statement_grounding || {}).exact_figures)}</div>
          <div><span class="k">0–3 Yr Materiality</span>${esc((f.materiality || {}).metric)}: <strong>${fmtPct((f.materiality || {}).value_pct)}</strong> — ${esc((f.materiality || {}).horizon_0_3y_impact)}</div>
          <div><span class="k">Novelty Check</span>Coverage: <strong>${esc((f.novelty_verification || {}).open_web_coverage)}</strong>. ${esc((f.novelty_verification || {}).why_under_reported)}</div>
        </div>
      </div>
    `).join('');

    const fys = w4.fiscal_years || [];
    const bsPeriods = w4.latest_interim_period ? [...fys, w4.latest_interim_period] : fys;
    const stmts = w4.statements || {};
    const unitScale = w4.unit_scale || w1.unit_scale || '';

    let ratiosHtml = '';
    const rby = w4b.ratios_by_year || {};
    if (fys.length && Object.keys(rby).length) {
      const keys = [];
      fys.forEach((fy) => {
        Object.keys(rby[fy] || {}).forEach((k) => {
          if (!keys.includes(k) && rby[fy][k] !== null && rby[fy][k] !== undefined) keys.push(k);
        });
      });
      if (keys.length) {
        const heads = fys.map((fy) => `<th class="num">${esc(fy)}</th>`).join('');
        const rows = keys.map((k) => {
          const pretty = k.replace(/_pct/g, ' (%)').replace(/_x/g, ' (x)').replace(/_days/g, ' (days)').replace(/_/g, ' ');
          const cells = fys.map((fy) => `<td class="num">${fmtNum((rby[fy] || {})[k])}</td>`).join('');
          return `<tr><td style="text-transform:capitalize">${esc(pretty)}</td>${cells}</tr>`;
        }).join('');
        ratiosHtml = `<div class="stocks-card"><div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>04E &middot; DETERMINISTIC VALIDATOR</div><h3 class="stocks-h3">Computed Financial Ratios</h3></div></div><div class="table-wrap"><table class="stocks-table"><thead><tr><th>Ratio</th>${heads}</tr></thead><tbody>${rows}</tbody></table></div></div>`;
      }
    }

    const footnotesHtml = (stmts.footnote_highlights || []).length ? `
      <div class="stocks-card">
        <div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>04F &middot; DISCLOSURES</div><h3 class="stocks-h3">Footnote Highlights</h3></div></div>
        <div class="table-wrap"><table class="stocks-table"><thead><tr><th>Note</th><th>Topic</th><th>Figures</th><th>Detail</th></tr></thead><tbody>
          ${(stmts.footnote_highlights || []).map((fn) => `<tr><td class="stocks-mono">${esc(fn.note_ref)}</td><td><strong>${esc(fn.topic)}</strong></td><td class="stocks-mono">${esc(fn.figures)}</td><td>${esc(fn.detail)}</td></tr>`).join('')}
        </tbody></table></div>
      </div>` : '';

    $('stocksBreadcrumb').textContent = `STOCKS / ${ticker || company.toUpperCase()}`;
    $('navReportBtn').hidden = false;
    $('navReportBtn').textContent = ticker || company;

    $('dossierRoot').innerHTML = `
      <section class="dossier-hero">
        <div class="dossier-hero-left">
          <div class="eyebrow-row">
            <span class="status-pill"><span class="status-dot"></span>${esc(exchange)}: ${esc(ticker)}</span>
            <span class="meta-tag">${esc(w1.sector)} &middot; ${esc(w1.industry)}</span>
            <span class="meta-tag">MODE: ${esc(w1.accounting_mode || 'corporate')}</span>
            <span class="meta-tag">AS OF ${esc(asOf)}</span>
          </div>
          <h1 class="stocks-h1">${esc(company)} <em>(${esc(w6.horizon || '0–3 Yr')})</em></h1>
          <p class="stocks-lead">${esc(w6.executive_verdict)}</p>
        </div>
        <div class="grade-tile ${bc.tile}">
          <div class="stocks-eyebrow" style="margin-bottom:4px">INVESTMENT GRADE (0–3 YR)</div>
          <div class="grade-val">${fmtNum(w6.final_score)}<span> / 10</span></div>
          <div style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <span class="stocks-badge ${bc.badge}">${esc(w6.action_band)}</span>
            <span class="stocks-mono stocks-muted">Raw ${fmtNum(w6.raw_weighted_score)}</span>
          </div>
        </div>
      </section>

      ${caps.length ? `<div class="stocks-alert is-error"><strong>SCORE CAPS / FORENSIC VETO APPLIED:</strong> ${esc(caps.join(' | '))}</div>` : ''}

      <section class="stocks-kpi-grid">
        <div class="stocks-kpi-tile"><div class="stocks-eyebrow">PRICE AT RESEARCH</div><div class="stocks-kpi-val">${esc(priceDisp)}</div><div class="stocks-small">As of ${esc(priceObj.date || asOf)}</div></div>
        <div class="stocks-kpi-tile highlight">
          <div class="stocks-eyebrow">0–3Y TARGET (BASE)</div>
          <div class="stocks-kpi-val">${tp && tp.base_target != null ? esc(fmtPrice(tp.base_target, tp.currency || priceCur, tp.base_target >= 1000 ? 0 : 1)) : '—'}</div>
          <div class="stocks-small">${tp && tp.base_upside_pct != null ? `<span class="stocks-mono ${signedClass(tp.base_upside_pct)}" style="font-weight:600">${tp.base_upside_pct >= 0 ? '▲' : '▼'} ${fmtSignedPct(tp.base_upside_pct)}</span>${tp.base_implied_3y_cagr_pct != null ? ` &middot; ${fmtSignedPct(tp.base_implied_3y_cagr_pct)}/yr` : ''}` : 'Model estimate pending'}</div>
        </div>
        <div class="stocks-kpi-tile"><div class="stocks-eyebrow">MARKET CAP</div><div class="stocks-kpi-val">${esc((w1.market_cap || {}).display)}</div><div class="stocks-small">Basis: ${esc(w4.basis || 'Consolidated')}</div></div>
        <div class="stocks-kpi-tile"><div class="stocks-eyebrow">ANNUAL REVENUE</div><div class="stocks-kpi-val">${esc((w1.latest_annual_revenue || {}).display)}</div><div class="stocks-small">Net Margin: ${fmtPct(w1.profit_margin_pct)}</div></div>
        <div class="stocks-kpi-tile"><div class="stocks-eyebrow">P/E (TTM)</div><div class="stocks-kpi-val">${fmtNum(val.pe_ttm, 'x')}</div><div class="stocks-small">5Y Med: ${fmtNum(val.pe_5y_median, 'x')}${peBand && peBand.current_percentile != null ? ` (${esc(ordinalPct(peBand.current_percentile))})` : ''}</div></div>
        <div class="stocks-kpi-tile"><div class="stocks-eyebrow">3M SENTIMENT</div><div style="margin-top:8px">${sentBadge(w3.overall_sentiment)}</div><div class="stocks-small">90-day window</div></div>
        <div class="stocks-kpi-tile"><div class="stocks-eyebrow">FORENSIC / DATA</div><div style="margin-top:8px">${w5.hard_veto_triggered ? '<span class="stocks-badge stocks-badge-red">VETO</span>' : '<span class="stocks-badge stocks-badge-green">CLEAR</span>'}</div><div class="stocks-small">Confidence: ${esc(w6.data_confidence)}</div></div>
      </section>

      <!-- TAB: CONSOLIDATED 1-PAGER -->
      <div id="d-summary" class="dtab-panel active">
        <div class="stocks-card">
          <div class="stocks-card-head">
            <div><div class="stocks-eyebrow"><span class="dot"></span>01 &middot; WEIGHTED INVESTMENT SCORECARD</div><h2 class="stocks-h2">Five-Pillar <em>Decision Blueprint</em></h2></div>
            <span class="meta-tag">0–3 YEAR HORIZON</span>
          </div>
          <div class="seg-bar">${segBar}</div>
          <div class="seg-chips">${segChips}</div>
          <div class="stocks-grid-2">
            <div class="stocks-stack" style="gap:12px">${pillarBars}</div>
            <div class="stocks-stack" style="gap:12px">
              <div class="stocks-subcard"><div class="stocks-eyebrow">COMPANY &amp; MOAT</div><p class="stocks-small" style="color:var(--text-primary)">${esc(w1.business_summary)}</p><p class="stocks-small"><strong>Founders:</strong> ${esc((w1.founders || []).join(', '))}</p></div>
              <div class="stocks-subcard"><div class="stocks-eyebrow">3-MONTH MARKET NARRATIVE</div><p class="stocks-small" style="color:var(--text-primary)">${esc(w3.sentiment_summary)}</p></div>
            </div>
          </div>
        </div>

        ${renderValuationTargetCard(w1, w6, vh, '02 · 0–3 YEAR TARGET & 5-YEAR VALUATION ANCHOR')}

        <div class="stocks-grid-2">
          <div class="stocks-card"><div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot" style="background:var(--green)"></span>UPSIDE</div><h3 class="stocks-h3">Bull Case (0–3 Yr)</h3></div></div><ul class="stocks-list">${(w6.bull_case || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
          <div class="stocks-card"><div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot" style="background:var(--red)"></span>DOWNSIDE</div><h3 class="stocks-h3">Bear Case (0–3 Yr)</h3></div></div><ul class="stocks-list">${(w6.bear_case || []).map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>
        </div>

        <div class="stocks-grid-2">
          <div class="stocks-card"><div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot" style="background:var(--green)"></span>WF4 &middot; 3-YEAR STATEMENTS</div><h3 class="stocks-h3">Financial Positives</h3></div></div><ul class="stocks-list">${posHtml}</ul></div>
          <div class="stocks-card"><div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot" style="background:var(--red)"></span>WF4 &middot; 3-YEAR STATEMENTS</div><h3 class="stocks-h3">Financial Negatives</h3></div></div><ul class="stocks-list">${negHtml}</ul></div>
        </div>

        <div class="stocks-card">
          <div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>WF5 &middot; STATEMENT-GROUNDED FORENSICS</div><h2 class="stocks-h2">Under-Reported <em>Filing Insights</em></h2></div><span class="meta-tag">NON-DUPLICATE &middot; OPEN-WEB VERIFIED</span></div>
          <div class="stocks-stack" style="gap:12px">${forensicCards || '<p class="stocks-muted">No forensic findings.</p>'}</div>
        </div>

        <div class="stocks-grid-2">
          <div class="stocks-card"><div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>CATALYSTS</div><h3 class="stocks-h3">0–3 Year Catalysts</h3></div></div><div class="table-wrap"><table class="stocks-table"><thead><tr><th>Window</th><th>Catalyst</th><th>Expected Impact</th></tr></thead><tbody>${(w6.catalysts_0_3y || []).map((c) => `<tr><td class="stocks-mono">${esc(c.timeframe)}</td><td><strong>${esc(c.catalyst)}</strong></td><td>${esc(c.impact)}</td></tr>`).join('')}</tbody></table></div></div>
          <div class="stocks-card"><div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot" style="background:var(--red)"></span>GUARDRAILS</div><h3 class="stocks-h3">Thesis-Breaking Triggers</h3></div></div><div class="table-wrap"><table class="stocks-table"><thead><tr><th>Signal</th><th>Threshold</th><th>Why It Breaks</th></tr></thead><tbody>${(w6.thesis_breakers || []).map((t) => `<tr><td><strong>${esc(t.signal)}</strong></td><td class="stocks-mono">${esc(t.threshold)}</td><td>${esc(t.why_it_breaks)}</td></tr>`).join('')}</tbody></table></div></div>
        </div>
      </div>

      <!-- TAB: WF1 -->
      <div id="d-wf1" class="dtab-panel">
        <div class="stocks-card">
          <div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>WORKFLOW 01</div><h2 class="stocks-h2">Company <em>Identification</em></h2></div></div>
          <p>${esc(w1.business_summary)}</p>
          <div class="table-wrap"><table class="stocks-table"><tbody>
            <tr><th>Legal Name</th><td>${esc(w1.legal_name || company)}</td><th>Founders</th><td>${esc((w1.founders || []).join(', '))}</td></tr>
            <tr><th>Founded / HQ</th><td>${esc(w1.founded_year)} &middot; ${esc(w1.headquarters)}</td><th>Currency / Scale</th><td>${esc(w1.reporting_currency)} (${esc(w1.unit_scale)})</td></tr>
            <tr><th>Primary Listing</th><td class="stocks-mono">${esc(exchange)}: ${esc(ticker)}</td><th>Secondary Listings</th><td class="stocks-mono">${esc((w1.secondary_listings || []).map((s) => `${s.exchange}: ${s.ticker}`).join(', ') || 'None')}</td></tr>
            <tr><th>P/E (TTM) / 5Y Median</th><td class="stocks-mono">${fmtNum(val.pe_ttm, 'x')} / ${fmtNum(val.pe_5y_median, 'x')}</td><th>P/B / EV/EBITDA / Div</th><td class="stocks-mono">${fmtNum(val.pb, 'x')} / ${fmtNum(val.ev_ebitda, 'x')} / ${fmtPct(val.dividend_yield_pct)}</td></tr>
          </tbody></table></div>
        </div>
      </div>

      <!-- TAB: WF2 -->
      <div id="d-wf2" class="dtab-panel">
        <div class="stocks-card">
          <div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>WORKFLOW 02 &middot; BUSINESS MODEL ONLY</div><h2 class="stocks-h2">Qualitative <em>Peer Landscape</em></h2></div></div>
          <p>${esc(w2.positioning_summary)}</p>
          <div class="stocks-stack" style="gap:12px">
            ${(w2.peers || []).map((p) => `<div class="stocks-subcard"><div class="finding-head"><strong>${esc(p.name)}</strong><span class="stocks-mono stocks-muted">${esc(p.exchange)}: ${esc(p.ticker)}</span><span class="stocks-badge ${String(p.threat_level).toLowerCase() === 'high' ? 'stocks-badge-red' : String(p.threat_level).toLowerCase() === 'low' ? 'stocks-badge-green' : 'stocks-badge-amber'}">Threat: ${esc(p.threat_level)}</span></div><p class="stocks-small"><strong>Overlap:</strong> ${esc(p.business_model_overlap)}</p><p class="stocks-small"><strong>Differences:</strong> ${esc(p.key_differences)}</p><p class="stocks-small"><strong>Relative Edge:</strong> ${esc(p.competitive_edge_vs_subject)}</p></div>`).join('')}
          </div>
        </div>
      </div>

      <!-- TAB: WF3 -->
      <div id="d-wf3" class="dtab-panel">
        <div class="stocks-card">
          <div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>WORKFLOW 03 &middot; LAST 90 DAYS</div><h2 class="stocks-h2">Market News &amp; <em>Sentiment</em></h2></div>${sentBadge(w3.overall_sentiment)}</div>
          <p class="meta-tag">WINDOW: ${esc(w3.window_start_date)} TO ${esc(w3.window_end_date)}</p>
          <p>${esc(w3.sentiment_summary)}</p>
          <div class="stocks-subcard" style="margin-bottom:16px"><div class="stocks-eyebrow">DOMINANT MEDIA NARRATIVES (FILTERED OUT IN WF5)</div><ul class="stocks-list">${(w3.dominant_narratives || []).map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>
          <div class="table-wrap"><table class="stocks-table"><thead><tr><th>Date</th><th>Category</th><th>Sentiment</th><th>Headline &amp; Summary</th><th>Source</th></tr></thead><tbody>
            ${(w3.items || []).map((it) => `<tr><td class="stocks-mono">${esc(it.date)}</td><td><span class="stocks-badge">${esc(it.category)}</span></td><td>${sentBadge(it.sentiment)}</td><td><a href="${esc(it.url)}" target="_blank" rel="noopener"><strong>${esc(it.headline)}</strong></a><div class="stocks-small">${esc(it.summary)}</div></td><td class="stocks-mono stocks-muted">${esc(it.source_name)}</td></tr>`).join('')}
          </tbody></table></div>
        </div>
      </div>

      <!-- TAB: WF4 -->
      <div id="d-wf4" class="dtab-panel">
        <div class="stocks-card">
          <div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>WORKFLOW 04 &middot; 3-YEAR 3-STATEMENT EXTRACTION</div><h2 class="stocks-h2">Financial Statements <em>(${esc(w4.basis || 'Consolidated')})</em></h2></div><span class="meta-tag">${esc(fys.join(', '))}${w4.latest_interim_period ? ` + ${esc(w4.latest_interim_period)}` : ''}</span></div>
          <div class="stocks-grid-2">
            <div><div class="stocks-eyebrow"><span class="dot" style="background:var(--green)"></span>POSITIVES</div><ul class="stocks-list">${posHtml}</ul></div>
            <div><div class="stocks-eyebrow"><span class="dot" style="background:var(--red)"></span>NEGATIVES</div><ul class="stocks-list">${negHtml}</ul></div>
          </div>
        </div>
        ${renderStatementTable('Balance Sheet', '04A · STATEMENT OF FINANCIAL POSITION', stmts.balance_sheet, bsPeriods, unitScale)}
        ${renderStatementTable('Income Statement (P&L)', '04B · PROFIT & LOSS', stmts.income_statement, fys, unitScale)}
        ${renderStatementTable('Cash Flow Statement', '04C · CASH FLOWS', stmts.cash_flow, fys, unitScale)}
        ${renderStatementTable(`Sector Metrics (${w4.accounting_mode || 'corporate'})`, '04D · SECTOR METRICS', stmts.sector_metrics, bsPeriods, unitScale)}
        ${ratiosHtml}
        ${footnotesHtml}
      </div>

      <!-- TAB: WF5 -->
      <div id="d-wf5" class="dtab-panel">
        <div class="stocks-card">
          <div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>WORKFLOW 05 &middot; STATEMENT-GROUNDED FORENSICS</div><h2 class="stocks-h2">Under-Reported <em>Deep Dive</em></h2></div>${w5.hard_veto_triggered ? '<span class="stocks-badge stocks-badge-red">HARD VETO TRIGGERED</span>' : '<span class="stocks-badge stocks-badge-green">NO HARD VETO</span>'}</div>
          <p>${esc(w5.forensic_summary)}</p>
          <div class="stocks-stack" style="gap:12px">${forensicCards}</div>
        </div>
        <div class="stocks-card">
          <div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>DEDUPLICATION PROOF</div><h3 class="stocks-h3">Exclusion Ledger</h3></div></div>
          <div class="table-wrap"><table class="stocks-table"><thead><tr><th>Excluded Topic</th><th>Reason</th><th>Reference</th></tr></thead><tbody>
            ${(w5.exclusion_ledger || []).map((e) => `<tr><td>${esc(e.topic)}</td><td><span class="stocks-badge">${esc(e.excluded_because)}</span></td><td class="stocks-mono stocks-muted">${esc(e.reference)}</td></tr>`).join('')}
          </tbody></table></div>
        </div>
      </div>

      <!-- TAB: WF6 -->
      <div id="d-wf6" class="dtab-panel">
        ${renderValuationTargetCard(w1, w6, vh, 'WORKFLOW 06A · TARGET PRICE & VALUATION BRIDGE')}
        <div class="stocks-card">
          <div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>WORKFLOW 06B &middot; 0–3 YEAR RUBRIC</div><h2 class="stocks-h2">Investment Grade <em>Scorecard</em></h2></div><span class="stocks-badge ${bc.badge}">${fmtNum(w6.final_score)} / 10 &middot; ${esc(w6.action_band)}</span></div>
          <p>${esc(w6.executive_verdict)}</p>
          <div class="stocks-stack" style="gap:12px">${pillarCards}</div>
        </div>
      </div>
    `;

    wireTrajectoryCharts($('dossierRoot'), vh, tp, (tp && tp.currency) || priceCur);
  }

  function showLibraryView(pushUrl) {
    $('libraryView').hidden = false;
    $('dossierView').hidden = true;
    $('navLibraryBtn').classList.add('active');
    $('navReportBtn').classList.remove('active');
    $('stocksBreadcrumb').textContent = 'STOCKS RESEARCH';
    if (pushUrl) {
      const url = new URL(window.location.href);
      url.searchParams.delete('stock');
      window.history.pushState({}, '', url.toString());
    }
  }

  async function openDossier(slug, pushUrl) {
    if (!slug) return;
    const bundle = await fetchJsonWithFallback(
      `/api/stocks?slug=${encodeURIComponent(slug)}`,
      `/data/stocks/${encodeURIComponent(slug)}/bundle.json`
    );
    if (!bundle) {
      showLauncherMsg(`Could not load stock dossier '${slug}'.`, 'error');
      return;
    }
    state.activeBundle = bundle;
    renderDossier(bundle);
    $('libraryView').hidden = true;
    $('dossierView').hidden = false;
    $('navLibraryBtn').classList.remove('active');
    $('navReportBtn').classList.add('active');
    document.querySelectorAll('#dossierTabs .pill-btn').forEach((b, i) => b.classList.toggle('active', i === 0));
    if (pushUrl) {
      const url = new URL(window.location.href);
      url.searchParams.set('stock', slug);
      window.history.pushState({ slug }, '', url.toString());
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function initEvents() {
    $('navLibraryBtn').addEventListener('click', () => showLibraryView(true));
    $('btnBackToLibrary').addEventListener('click', () => showLibraryView(true));
    $('navReportBtn').addEventListener('click', () => {
      if (state.activeBundle) {
        $('libraryView').hidden = true;
        $('dossierView').hidden = false;
        $('navLibraryBtn').classList.remove('active');
        $('navReportBtn').classList.add('active');
      }
    });

    $('dossierTabs').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-dtab]');
      if (!btn) return;
      const target = btn.getAttribute('data-dtab');
      document.querySelectorAll('#dossierTabs .pill-btn').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('#dossierRoot .dtab-panel').forEach((p) => p.classList.toggle('active', p.id === target));
    });

    $('libSearch').addEventListener('input', renderLibrary);
    $('libSort').addEventListener('change', renderLibrary);
    $('bandPills').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-band]');
      if (!btn) return;
      state.activeBand = btn.getAttribute('data-band') || '';
      document.querySelectorAll('#bandPills .pill-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderLibrary();
    });

    $('btnRunResearch').addEventListener('click', triggerResearchRun);

    window.addEventListener('popstate', () => {
      const slug = new URL(window.location.href).searchParams.get('stock');
      if (slug) openDossier(slug, false);
      else showLibraryView(false);
    });
  }

  async function boot() {
    initTheme();
    initSearch();
    initEvents();
    await Promise.all([loadConfig(), loadLibrary()]);
    const slug = new URL(window.location.href).searchParams.get('stock');
    if (slug) await openDossier(slug, false);
  }

  boot();
})();
