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
        ? 'Turnstile not configured yet (set TURNSTILE_SITE_KEY & TURNSTILE_SECRET_KEY in Cloudflare Pages).'
        : 'Browse cached dossiers below. Configure TURNSTILE_SITE_KEY + GH_DISPATCH_TOKEN + GEMINI_API_KEY to enable live runs.';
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
      tbody.innerHTML = '<tr><td colspan="7" class="stocks-muted">No matching company dossiers yet.</td></tr>';
      return;
    }

    tbody.innerHTML = list.map((r) => {
      const bc = bandClasses(r.action_band);
      return `
        <tr>
          <td>
            <button class="lib-link" data-open-slug="${esc(r.slug)}" type="button">${esc(r.company_name)}</button>
            <div class="stocks-mono stocks-muted">${esc(r.ticker)} &middot; ${esc(r.market_cap_display)}</div>
          </td>
          <td class="stocks-mono">${esc(r.exchange)}</td>
          <td>${esc(r.sector)}</td>
          <td class="num"><strong>${r.final_score != null ? `${r.final_score} / 10` : '—'}</strong></td>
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
          showLauncherMsg(job.error || 'Workflow execution failed. Check GitHub Actions logs.', 'error');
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
        showLauncherMsg(`Fresh research dossier already exists in R2 (${data.as_of_date}). Opening immediately!`, 'info');
        await openDossier(data.slug, true);
        return;
      }
      if (typeof data.daily_remaining === 'number') {
        state.config.dailyRemaining = data.daily_remaining;
        $('quotaPill').textContent = `${data.daily_remaining} / ${state.config.dailyLimit} LIVE RUNS LEFT TODAY`;
      }
      startJobPolling(data.job_id, data.slug, payload.company_name);
    } catch (err) {
      showLauncherMsg('Unable to reach /api/stocks-run. Ensure Cloudflare Pages Functions are deployed.', 'error');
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

  function renderDossier(bundle) {
    const w1 = bundle.wf1 || {};
    const w2 = bundle.wf2 || {};
    const w3 = bundle.wf3 || {};
    const w4 = bundle.wf4 || {};
    const w4b = bundle.wf4b || {};
    const w5 = bundle.wf5 || {};
    const w6 = bundle.wf6 || {};

    const company = w1.company_name || w6.company_name || bundle.slug;
    const ticker = w1.ticker || w6.ticker || '';
    const exchange = w1.primary_exchange || '';
    const asOf = w6.as_of_date || w1.as_of_date || '';
    const bc = bandClasses(w6.action_band);
    const priceObj = w1.price_at_research || w6.price_at_research || {};
    const priceDisp = `${priceObj.currency || ''} ${fmtNum(priceObj.value)}`.trim();
    const val = w1.valuation_snapshot || {};
    const caps = w6.caps_applied || [];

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
        <div class="stocks-kpi-tile highlight"><div class="stocks-eyebrow">PRICE AT RESEARCH</div><div class="stocks-kpi-val">${esc(priceDisp)}</div><div class="stocks-small">As of ${esc(priceObj.date || asOf)}</div></div>
        <div class="stocks-kpi-tile"><div class="stocks-eyebrow">MARKET CAP</div><div class="stocks-kpi-val">${esc((w1.market_cap || {}).display)}</div><div class="stocks-small">Basis: ${esc(w4.basis || 'Consolidated')}</div></div>
        <div class="stocks-kpi-tile"><div class="stocks-eyebrow">ANNUAL REVENUE</div><div class="stocks-kpi-val">${esc((w1.latest_annual_revenue || {}).display)}</div><div class="stocks-small">Net Margin: ${fmtPct(w1.profit_margin_pct)}</div></div>
        <div class="stocks-kpi-tile"><div class="stocks-eyebrow">P/E (TTM)</div><div class="stocks-kpi-val">${fmtNum(val.pe_ttm, 'x')}</div><div class="stocks-small">5Y Median: ${fmtNum(val.pe_5y_median, 'x')}</div></div>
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
        <div class="stocks-card">
          <div class="stocks-card-head"><div><div class="stocks-eyebrow"><span class="dot"></span>WORKFLOW 06 &middot; 0–3 YEAR RUBRIC</div><h2 class="stocks-h2">Investment Grade <em>Scorecard</em></h2></div><span class="stocks-badge ${bc.badge}">${fmtNum(w6.final_score)} / 10 &middot; ${esc(w6.action_band)}</span></div>
          <p>${esc(w6.executive_verdict)}</p>
          <div class="stocks-stack" style="gap:12px">${pillarCards}</div>
        </div>
      </div>
    `;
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
