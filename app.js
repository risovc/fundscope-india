/**
 * FundScope India v2 — Main UI Controller
 * Plain-English Guided Goal Finder + Full Quant Lab + Cloudflare R2 Data Loader
 */
(function () {
  'use strict';

  const E = window.MFEngine;
  const C = window.MFCharts;

  // Public Cloudflare R2 custom domain (used as fallback if hosted purely statically without Pages Functions)
  const PUBLIC_R2_BASE = 'https://storage.chakrabortty.in';

  const ALLOC_COLORS = ['#1D4ED8', '#18181B', '#0F766E', '#B45309', '#52525B'];

  const STATE = {
    dataset: null,
    dataOrigin: 'local',
    activeTab: 'tab-guide',
    guideRisk: 'moderate',
    screenerCategory: 'Flexi Cap',
    wfCategory: 'Flexi Cap',
    lastGuideResult: null,
    lastWfResult: null,
    lastBtResult: null,
    customWeights: {
      rollBeat: 35,
      downCap: 25,
      sortino: 20,
      ter: 15,
      trail3Y: 5,
      lowVol: 0,
    },
  };

  // ---------- Format Helpers ----------
  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtPct(v, digits = 1, signed = false) {
    if (!Number.isFinite(v)) return '—';
    const pct = v * 100;
    const prefix = signed && pct > 0 ? '+' : '';
    return `${prefix}${pct.toFixed(digits)}%`;
  }

  function fmtNum(v, digits = 2) {
    return Number.isFinite(v) ? v.toFixed(digits) : '—';
  }

  function fmtInr(v) {
    if (!Number.isFinite(v)) return '—';
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(v);
  }

  function $(id) {
    return document.getElementById(id);
  }

  // ---------- Smart Dataset Loader (R2 Function -> R2 Public CDN -> Local Fallback) ----------
  async function fetchJsonWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.ok) return null;
      const sourceHeader = resp.headers.get('X-FundScope-Source') || '';
      const data = await resp.json();
      if (!data || !Array.isArray(data.funds) || !Array.isArray(data.dates)) return null;
      return { data, sourceHeader };
    } catch (_) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadUniverseDataset() {
    // 1. Cloudflare Pages Function / Local Server R2 endpoint
    const fromApi = await fetchJsonWithTimeout('/api/universe', 3500);
    if (fromApi) {
      STATE.dataOrigin = fromApi.sourceHeader || 'api-universe';
      return fromApi.data;
    }

    // 2. Direct Cloudflare R2 Custom Domain (only when running on a public web origin, never stall offline localhost)
    const host = window.location.hostname;
    const isLocalHost = host === '127.0.0.1' || host === 'localhost' || host.endsWith('.googlers.com');
    if (!isLocalHost && PUBLIC_R2_BASE) {
      const fromR2 = await fetchJsonWithTimeout(`${PUBLIC_R2_BASE}/mf-universe.json`, 2500);
      if (fromR2) {
        STATE.dataOrigin = 'cloudflare-r2-cdn';
        return fromR2.data;
      }
    }

    // 3. Bundled static fallback
    const fromStatic = await fetchJsonWithTimeout('data/mf-universe.json', 5000);
    if (fromStatic) {
      STATE.dataOrigin = 'bundled-static';
      return fromStatic.data;
    }
    throw new Error('Unable to load mutual fund dataset from R2 or local fallback.');
  }

  // ---------- Tab Navigation & Theme ----------
  function switchTab(tabId) {
    STATE.activeTab = tabId;
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      const isActive = btn.dataset.tab === tabId;
      btn.classList.toggle('active', isActive);
      if (isActive && btn.dataset.crumb && $('navBreadcrumb')) {
        $('navBreadcrumb').textContent = btn.dataset.crumb;
      }
    });
    document.querySelectorAll('.tab-pane').forEach((pane) => {
      pane.classList.toggle('active', pane.id === tabId);
    });
    if (tabId === 'tab-guide') renderGoalGuide();
    if (tabId === 'tab-screener') renderScreener();
    if (tabId === 'tab-backtest') renderWalkForward();
    if (tabId === 'tab-backtrack') renderBacktracker();
  }

  function initTheme() {
    const saved = localStorage.getItem('fundscope_theme_v1');
    const theme = saved === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', theme);
    $('btnThemeToggle').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('fundscope_theme_v1', next);
    });
  }

  // ---------- Shareable plan link (the four answers live in the page address) ----------
  function writeGuideHash(input) {
    const p = new URLSearchParams({
      y: String(input.horizonYears),
      m: input.mode,
      a: String(input.amount),
      r: input.riskComfort,
      t: String(input.taxSlabPct),
    });
    history.replaceState(null, '', `#${p.toString()}`);
  }

  function applyGuideHash() {
    const p = new URLSearchParams(window.location.hash.slice(1));
    const y = parseFloat(p.get('y'));
    if (Number.isFinite(y) && y >= 0.5 && y <= 12) $('gdYears').value = String(Math.round(y * 2) / 2);
    if (['sip', 'lumpsum'].includes(p.get('m'))) $('gdMode').value = p.get('m');
    const a = parseFloat(p.get('a'));
    if (Number.isFinite(a) && a >= 1000 && a <= 1e9) $('gdAmount').value = String(Math.round(a));
    if (['low', 'moderate', 'high'].includes(p.get('r'))) {
      STATE.guideRisk = p.get('r');
      document.querySelectorAll('#gdRiskGroup .risk-opt').forEach((b) => {
        b.classList.toggle('active', b.dataset.risk === STATE.guideRisk);
      });
    }
    if (['0', '20', '30'].includes(p.get('t'))) $('gdTaxSlab').value = p.get('t');
  }

  // ---------- TAB 1: FIND MY FUNDS (PLAIN-ENGLISH GUIDE) ----------
  function renderGoalGuide() {
    const ds = STATE.dataset;
    if (!ds) return;

    const years = parseFloat($('gdYears').value);
    const mode = $('gdMode').value;
    const amount = Math.max(1000, parseFloat($('gdAmount').value) || 15000);
    const riskComfort = STATE.guideRisk;
    const taxSlabPct = parseFloat($('gdTaxSlab').value);

    const horizonText = years < 1 ? `${Math.round(years * 12)} Months` : `${years} ${years === 1 ? 'Year' : 'Years'}`;
    $('gdYearsLabel').textContent = horizonText;

    // Sync active pill highlight
    document.querySelectorAll('#gdHorizonPills .pill-btn').forEach((btn) => {
      const v = parseFloat(btn.dataset.years);
      btn.classList.toggle('active', Math.abs(v - years) < 0.01);
    });

    const rec = E.recommendForGoal(ds, {
      horizonYears: years,
      mode,
      amount,
      riskComfort,
      taxSlabPct,
    });
    STATE.lastGuideResult = rec;

    $('gdHeadline').textContent = rec.strategyHeadline;
    $('gdSummary').textContent = rec.strategySummary;

    // Segmented Allocation Bar + Chips
    $('gdAllocBar').innerHTML = rec.recommendedCategories
      .map(
        (c, i) =>
          `<div class="alloc-seg" style="width:${c.weightPct}%; background:${ALLOC_COLORS[i % ALLOC_COLORS.length]}" title="${esc(c.category)}: ${c.weightPct}%"></div>`
      )
      .join('');

    const unitLabel = mode === 'sip' ? '/mo' : ' lump sum';
    $('gdAllocLegend').innerHTML = rec.recommendedCategories
      .map(
        (c, i) => `
        <div class="alloc-chip">
          <span class="legend-dot" style="background:${ALLOC_COLORS[i % ALLOC_COLORS.length]}"></span>
          <strong>${esc(c.category)}</strong>
          <span class="mono">${c.weightPct}%</span>
          <span class="card-sub">(${fmtInr(c.allocatedAmountInr)}${unitLabel})</span>
        </div>
      `
      )
      .join('');

    // Realistic Post-Tax Rupee Projection Range
    const proj = rec.projection;
    $('gdInvestedMeta').textContent = `Total Invested: ${fmtInr(proj.totalInvested)} · Tested across ${proj.windowsAnalyzed} real historical ${horizonText} stretches`;
    $('gdProjectionGrid').innerHTML = [
      { key: 'conservative', cls: '' },
      { key: 'typical', cls: 'proj-typical' },
      { key: 'optimistic', cls: '' },
    ]
      .map(({ key, cls }) => {
        const p = proj[key];
        const gain = p.netValue - proj.totalInvested;
        return `
          <div class="proj-tile ${cls}">
            <div class="proj-label">${esc(p.label)}</div>
            <div class="proj-val">${fmtInr(p.netValue)}</div>
            <div class="proj-sub">
              Net Gain: <strong class="${gain >= 0 ? 'val-pos' : 'val-neg'}">${gain >= 0 ? '+' : ''}${fmtInr(gain)}</strong> ·
              ${fmtPct(p.xirrNet)}/yr post-tax
            </div>
          </div>
        `;
      })
      .join('');

    // Recommended Categories & Plain-English Shortlisted Fund Cards
    C.renderFanChart($('gdGrowthChart'), proj.path);
    writeGuideHash(rec.input);

    const stack = $('gdCategoriesStack');
    stack.innerHTML = rec.recommendedCategories
      .map((cat, idx) => {
        const color = ALLOC_COLORS[idx % ALLOC_COLORS.length];
        const fundCards = cat.shortlistedFunds
          .map((f) => {
            const roleBadge = f.isIndex
              ? '<span class="badge badge-green">Low-Cost Index Anchor</span>'
              : `<span class="badge badge-blue">${esc(f.roleTag)}</span>`;
            let beatCell = '<span class="rec-stat-v">—</span>';
            if (f.isIndex) {
              beatCell = '<span class="rec-stat-v">Tracks</span>';
            } else if (Number.isFinite(f.roll3YBeatPct)) {
              const filled = Math.round(f.roll3YBeatPct / 10);
              const dots = Array.from({ length: 10 }, (_, k) => `<i class="${k < filled ? 'on' : ''}"></i>`).join('');
              beatCell = `<span class="beat-dots" title="Ahead of its benchmark in ${f.roll3YBeatPct.toFixed(0)}% of three-year periods">${dots}</span>`;
            }
            const dcStr = Number.isFinite(f.downsideCapture) ? `${f.downsideCapture.toFixed(0)}%` : '—';

            return `
              <div class="rec-fund-card ${f.isIndex ? 'is-anchor' : ''}">
                <div class="rec-fund-top">
                  <div>
                    ${roleBadge}
                    <div class="rec-fund-name">${esc(f.name)}</div>
                    <div class="rec-fund-meta">${esc(f.style)} · ${f.terVerified === false ? 'Fee not verified' : `Direct Fee ${f.ter.toFixed(2)}%`}</div>
                  </div>
                  <div class="score-pill" title="Process & Resilience Score (0-100)">${f.resilienceScore}/100</div>
                </div>
                <div class="rec-stats-strip">
                  <div>
                    <span class="rec-stat-k">Median 3Y</span>
                    <span class="rec-stat-v val-pos">${fmtPct(f.roll3YMedian)}</span>
                  </div>
                  <div>
                    <span class="rec-stat-k">Beat index, of 10</span>
                    ${beatCell}
                  </div>
                  <div>
                    <span class="rec-stat-k">Crash Fall</span>
                    <span class="rec-stat-v">${dcStr}</span>
                  </div>
                </div>
                <ul class="reason-list">
                  ${f.whyPoints.map((pt) => `<li>${esc(pt)}</li>`).join('')}
                </ul>
                <div class="watchout-box">
                  <strong>Watch out:</strong> ${esc(f.watchOuts[0])}
                </div>
                <div class="rec-fund-foot">
                  <button class="btn btn-secondary btn-sm gd-bt-btn" data-code="${esc(f.code)}" type="button">Check Historically →</button>
                </div>
              </div>
            `;
          })
          .join('');

        return `
          <article class="card">
            <div class="cat-rec-header">
              <div>
                <div class="cat-rec-title">
                  <span class="legend-dot" style="background:${color}; width:12px; height:12px;"></span>
                  <h3>${esc(cat.category)} — ${cat.weightPct}% (${fmtInr(cat.allocatedAmountInr)}${unitLabel})</h3>
                  <span class="badge badge-muted">Benchmark: ${esc(cat.benchmarkName)}</span>
                </div>
                <p class="micro-note" style="margin-top:6px;">${esc(cat.sebiRule)} ${esc(cat.activeEdgeNote)}</p>
              </div>
              <button class="btn btn-secondary btn-sm gd-screen-btn" data-cat="${esc(cat.category)}" type="button">Compare All ${esc(cat.category)} Funds →</button>
            </div>
            <div class="rec-funds-grid">${fundCards}</div>
          </article>
        `;
      })
      .join('');

    stack.querySelectorAll('.gd-bt-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('btFundSelect').value = btn.dataset.code;
        populateBacktrackerEntryDates(btn.dataset.code);
        switchTab('tab-backtrack');
      });
    });

    stack.querySelectorAll('.gd-screen-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = btn.dataset.cat;
        STATE.screenerCategory = cat;
        STATE.wfCategory = cat;
        $('scrCategory').value = cat;
        $('wfCategory').value = cat;
        switchTab('tab-screener');
      });
    });

    // Excluded Categories Box
    $('gdExcludedGrid').innerHTML = rec.excludedCategories
      .map((ex) => {
        const badgeCls = ex.fit === 'Avoid' ? 'badge-red' : ex.fit === 'Parking Only' ? 'badge-blue' : 'badge-amber';
        return `
          <div class="excluded-item">
            <div class="excluded-item-head">
              <strong>${esc(ex.category)}</strong>
              <span class="badge ${badgeCls}">${esc(ex.fit)}</span>
            </div>
            <p>${esc(ex.plainReason)}</p>
          </div>
        `;
      })
      .join('');

    // Collapsible All-7-Categories Horizon Comparison
    renderHorizonMatrix(years, taxSlabPct, riskComfort);
  }

  function renderHorizonMatrix(years, taxSlab, risk) {
    const ds = STATE.dataset;
    const rows = E.analyzeHorizon(ds, years, taxSlab, risk);
    const grid = $('horizonCardsGrid');
    grid.innerHTML = rows
      .map((r) => {
        const cls =
          r.fit === 'Strong Fit'
            ? 'fit-strong'
            : r.fit === 'Caution'
              ? 'fit-caution'
              : r.fit === 'Parking Only'
                ? 'fit-park'
                : 'fit-avoid';
        const badgeCls =
          r.fit === 'Strong Fit'
            ? 'badge-green'
            : r.fit === 'Caution'
              ? 'badge-amber'
              : r.fit === 'Parking Only'
                ? 'badge-blue'
                : 'badge-red';
        const barColor =
          r.negProbPct <= 2 ? 'var(--green)' : r.negProbPct <= 12 ? 'var(--amber)' : 'var(--red)';
        const retLabel = r.isAbsoluteReturn ? 'Median Abs.' : 'Median CAGR';
        const worstLabel = r.isAbsoluteReturn ? 'Worst Window' : 'Worst CAGR';

        return `
          <article class="hz-card ${cls}">
            <div class="hz-top">
              <div>
                <h3 class="hz-title">${esc(r.category)}</h3>
                <div class="hz-bench">Benchmark: ${esc(r.benchmarkName)}</div>
              </div>
              <span class="badge ${badgeCls}">${esc(r.fit)}</span>
            </div>
            <div class="hz-metrics">
              <div>
                <span class="hz-m-label">${retLabel}</span>
                <span class="hz-m-val ${r.medianReturn >= 0 ? 'val-pos' : 'val-neg'}">${fmtPct(r.medianReturn)}</span>
              </div>
              <div>
                <span class="hz-m-label">${worstLabel}</span>
                <span class="hz-m-val ${r.worstReturn >= 0 ? 'val-pos' : 'val-neg'}">${fmtPct(r.worstReturn)}</span>
              </div>
              <div>
                <span class="hz-m-label">Hist. Max DD</span>
                <span class="hz-m-val val-neg">${fmtPct(r.maxDD)}</span>
              </div>
            </div>
            <div class="prob-bar-wrap">
              <div class="prob-bar-head">
                <span>Historical Loss Probability (${r.windowsTested} windows)</span>
                <strong class="mono">${r.negProbPct.toFixed(1)}%</strong>
              </div>
              <div class="prob-bar-track">
                <div class="prob-bar-fill" style="width:${Math.min(100, Math.max(2, r.negProbPct)).toFixed(1)}%; background:${barColor}"></div>
              </div>
            </div>
            <p class="hz-reason">${esc(r.reason)}</p>
            <div class="hz-foot">
              <span>Ideal: ${esc(r.idealHorizonYears)} · Est. Tax: ${r.estTaxRatePct.toFixed(1)}%</span>
              <button class="btn btn-secondary btn-sm hz-jump-btn" data-cat="${esc(r.category)}" type="button">Screen →</button>
            </div>
          </article>
        `;
      })
      .join('');

    grid.querySelectorAll('.hz-jump-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cat = btn.dataset.cat;
        STATE.screenerCategory = cat;
        STATE.wfCategory = cat;
        $('scrCategory').value = cat;
        $('wfCategory').value = cat;
        switchTab('tab-screener');
      });
    });
  }

  // ---------- TAB 2: COMPARE & SCREEN ----------
  function syncWeightsFromSliders() {
    const keys = [
      ['rollBeat', 'wRollBeat', 'wRollBeatVal'],
      ['downCap', 'wDownCap', 'wDownCapVal'],
      ['sortino', 'wSortino', 'wSortinoVal'],
      ['ter', 'wTer', 'wTerVal'],
      ['trail3Y', 'wTrail3Y', 'wTrail3YVal'],
      ['lowVol', 'wLowVol', 'wLowVolVal'],
    ];
    let sum = 0;
    for (const [k, inp] of keys) {
      STATE.customWeights[k] = parseFloat($(inp).value) || 0;
      sum += STATE.customWeights[k];
    }
    const denom = sum || 1;
    for (const [k, , lbl] of keys) {
      $(lbl).textContent = `${Math.round((STATE.customWeights[k] / denom) * 100)}%`;
    }
  }

  function applyWeightPreset(preset) {
    const presets = {
      quality:   { rollBeat: 35, downCap: 25, sortino: 20, ter: 15, trail3Y: 5, lowVol: 0 },
      chaser:    { rollBeat: 0,  downCap: 0,  sortino: 0,  ter: 0,  trail3Y: 100, lowVol: 0 },
      defensive: { rollBeat: 20, downCap: 35, sortino: 15, ter: 10, trail3Y: 0, lowVol: 20 },
    };
    const p = presets[preset];
    if (!p) return;
    $('wRollBeat').value = p.rollBeat;
    $('wDownCap').value = p.downCap;
    $('wSortino').value = p.sortino;
    $('wTer').value = p.ter;
    $('wTrail3Y').value = p.trail3Y;
    $('wLowVol').value = p.lowVol;
    syncWeightsFromSliders();
    renderScreener();
  }

  function renderScreener() {
    const ds = STATE.dataset;
    if (!ds) return;
    syncWeightsFromSliders();

    const catId = $('scrCategory').value;
    const catChanged = STATE.screenerCategory !== catId;
    STATE.screenerCategory = catId;
    const sortBy = $('scrSortBy').value;
    const showDead = $('scrShowDead').checked;
    const searchQuery = ($('scrSearchInput') ? $('scrSearchInput').value : '').trim().toLowerCase();

    const catMeta = ds.categories.find((c) => c.id === catId);
    const bench = ds.benchmarks[catMeta.benchmarkId];
    $('scrCategoryNote').innerHTML = `<strong>SEBI Mandate:</strong> ${esc(catMeta.sebiRule)} <br/><strong>Empirical Note:</strong> ${esc(catMeta.activeEdgeNote)}`;

    const lastIdx = ds.dates.length - 1;
    const rawFunds = ds.funds.filter((f) => f.category === catId && (showDead || f.status === 'active'));

    // Populate AMC filter dropdown cleanly for the active category
    const amcSel = $('scrAmcFilter');
    if (amcSel) {
      const prevAmc = catChanged ? '' : amcSel.value;
      const amcs = Array.from(new Set(rawFunds.map((f) => f.amc).filter(Boolean))).sort();
      amcSel.innerHTML = `<option value="">All Fund Houses (${amcs.length})</option>` +
        amcs.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
      amcSel.value = amcs.includes(prevAmc) ? prevAmc : '';
    }
    const amcFilter = amcSel ? amcSel.value : '';

    const computed = rawFunds
      .map((fund) => ({
        fund,
        metrics: E.computeFundMetrics(fund, bench.navs, ds.dates, lastIdx),
      }))
      .filter((x) => x.metrics);

    const ranked = E.rankCandidates(computed, 'custom', STATE.customWeights);

    const filtered = ranked.filter((r) => {
      if (amcFilter && r.fund.amc !== amcFilter) return false;
      if (searchQuery) {
        const hay = `${r.fund.name} ${r.fund.amc} ${r.fund.code} ${r.fund.style}`.toLowerCase();
        if (!hay.includes(searchQuery)) return false;
      }
      return true;
    });

    const sorted = filtered.slice().sort((a, b) => {
      if (sortBy === 'customScore') return b.score - a.score;
      if (sortBy === 'roll3Beat') {
        const av = a.metrics.roll3Y ? a.metrics.roll3Y.beatRatePct : -1;
        const bv = b.metrics.roll3Y ? b.metrics.roll3Y.beatRatePct : -1;
        return bv - av;
      }
      if (sortBy === 'downsideCapture') {
        const av = Number.isFinite(a.metrics.downsideCapture) ? a.metrics.downsideCapture : 999;
        const bv = Number.isFinite(b.metrics.downsideCapture) ? b.metrics.downsideCapture : 999;
        return av - bv;
      }
      if (sortBy === 'sortino') return (b.metrics.sortino || -99) - (a.metrics.sortino || -99);
      if (sortBy === 'trail3Y') return (b.metrics.trail3Y || -99) - (a.metrics.trail3Y || -99);
      if (sortBy === 'ter') return a.fund.ter - b.fund.ter;
      return 0;
    });

    const deadCount = sorted.filter((r) => r.fund.status !== 'active').length;
    $('scrSummaryCount').textContent = `${sorted.length} schemes (${sorted.length - deadCount} active${deadCount ? `, ${deadCount} dead/merged` : ''}) · Benchmark: ${bench.name}`;

    C.renderScatterChart($('screenerScatterChart'), sorted);

    const tbody = $('screenerTbody');
    tbody.innerHTML = sorted
      .map((r) => {
        const m = r.metrics;
        const f = r.fund;
        const flags = [];
        if (f.isIndex) flags.push('<span class="badge badge-green">Direct Index</span>');
        if (f.status !== 'active') flags.push(`<span class="badge badge-red">${esc(f.status.replace('_', ' '))}</span>`);
        if (m.isClosetIndexer) flags.push('<span class="badge badge-amber">Closet Indexer</span>');
        if (m.aumCapacityFlag !== 'Healthy') flags.push(`<span class="badge badge-amber">${esc(m.aumCapacityFlag)}</span>`);
        if (!flags.length) flags.push('<span class="badge badge-muted">Clean Active</span>');

        const rollBeat = m.roll3Y ? `${m.roll3Y.beatRatePct.toFixed(0)}%` : '—';
        const worst3Y = m.roll3Y ? fmtPct(m.roll3Y.min) : '—';
        const downCap = Number.isFinite(m.downsideCapture) ? `${m.downsideCapture.toFixed(0)}%` : '—';
        const rowCls = f.status !== 'active' ? 'row-dead' : f.isIndex ? 'row-highlight' : '';

        return `
          <tr class="${rowCls}">
            <td>
              <span class="fund-cell-name">${esc(f.name)}</span>
              <span class="fund-cell-sub">${esc(f.style)} · ${f.aumCr > 0 ? `AUM ₹${f.aumCr.toLocaleString('en-IN')} Cr` : 'AUM not available'}${f.stressTestDays50Pct ? ` · 50% Liq: ${f.stressTestDays50Pct}d` : ''}</span>
            </td>
            <td class="num mono"><strong>${(r.score * 100).toFixed(0)}</strong></td>
            <td class="num mono">${f.terVerified === false ? '<span title="Fee could not be verified from scheme disclosures">—</span>' : `${f.ter.toFixed(2)}%`}</td>
            <td class="num mono">${rollBeat}</td>
            <td class="num mono ${m.roll3Y && m.roll3Y.min >= 0 ? 'val-pos' : 'val-neg'}">${worst3Y}</td>
            <td class="num mono">${downCap}</td>
            <td class="num mono">${fmtNum(m.sortino, 2)}</td>
            <td class="num mono val-neg">${fmtPct(m.maxDD)}</td>
            <td class="num mono">${fmtNum(m.rSquared, 2)}</td>
            <td class="num mono">${fmtPct(m.trail3Y)}</td>
            <td>${flags.join(' ')}</td>
            <td>
              <button class="btn btn-secondary btn-sm bt-jump-btn" data-code="${esc(f.code)}" type="button">Check Past</button>
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll('.bt-jump-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('btFundSelect').value = btn.dataset.code;
        populateBacktrackerEntryDates(btn.dataset.code);
        switchTab('tab-backtrack');
      });
    });
  }

  // ---------- TAB 3: TEST STRATEGIES (WALK-FORWARD LAB) ----------
  function renderWalkForward() {
    const ds = STATE.dataset;
    if (!ds) return;

    const categoryId = $('wfCategory').value;
    STATE.wfCategory = categoryId;
    const horizonYears = parseFloat($('wfHorizon').value);
    const mode = $('wfMode').value;
    $('wfAmountLabel').textContent = mode === 'sip' ? 'Monthly SIP Amount (₹)' : 'One-Time Lump Sum (₹)';
    const amount = Math.max(1000, parseFloat($('wfAmount').value) || 10000);
    const topN = parseInt($('wfTopN').value, 10) || 2;
    const rebalanceFreqMonths = parseInt($('wfRebal').value, 10) || 0;
    const taxSlabPct = parseFloat($('wfTaxSlab').value);
    const applyTaxes = $('wfApplyTaxes').checked;
    const includeDeadFunds = $('wfIncludeDead').checked;

    const res = E.runWalkForwardBacktest(ds, {
      categoryId,
      horizonYears,
      topN,
      mode,
      amount,
      rebalanceFreqMonths,
      taxSlabPct,
      applyTaxes,
      applyExitLoad: applyTaxes,
      includeDeadFunds,
      customWeights: STATE.customWeights,
    });
    STATE.lastWfResult = res;

    const altRes = E.runWalkForwardBacktest(ds, {
      categoryId,
      horizonYears,
      topN,
      mode,
      amount,
      rebalanceFreqMonths,
      taxSlabPct,
      applyTaxes,
      applyExitLoad: applyTaxes,
      includeDeadFunds: !includeDeadFunds,
      customWeights: STATE.customWeights,
    });
    const catDeadCount = ds.funds.filter((f) => f.category === categoryId && f.status !== 'active').length;
    const avgCur = res.summary.find((s) => s.id === 'category_median').meanXirrNet;
    const avgAlt = altRes.summary.find((s) => s.id === 'category_median').meanXirrNet;
    const survBiasPct = Math.abs(avgAlt - avgCur) * 100;

    const sorted = res.summary.slice().sort((a, b) => b.medianXirrNet - a.medianXirrNet);
    const best = sorted[0];
    const idxStrat = res.summary.find((s) => s.id === 'index_baseline');
    const chaser = res.summary.find((s) => s.id === 'trailing_3y');
    const customStrat = res.summary.find((s) => s.id === 'custom');
    const topSignal = res.signalIC[0];

    // Plain-English Bottom Line callout for non-technical readers
    $('wfPlainSummary').innerHTML = `
      <strong>Plain-English Bottom Line for ${esc(categoryId)} (${horizonYears}-Year ${mode === 'sip' ? 'SIP' : 'Lump Sum'}):</strong>
      Across ${res.cohortRange.count} historical starting dates, <strong>${esc(best.short)}</strong> delivered the strongest post-tax median return (<strong>${fmtPct(best.medianXirrNet)}/yr</strong> vs. <strong>${fmtPct(idxStrat.medianXirrNet)}/yr</strong> for a simple Direct Index fund).
      ${customStrat.medianXirrNet >= chaser.medianXirrNet
        ? `Focusing on process quality (your Custom Rule) beat naive 3Y return-chasing by <strong>${fmtPct(customStrat.medianXirrNet - chaser.medianXirrNet, 2, true)}/yr</strong>.`
        : `Return-chasing edged ahead in this specific window, though with deeper average drawdowns (${fmtPct(chaser.avgMaxDD)}).`}
      ${topSignal ? ` Strongest predictive trait in history here: <strong>${esc(topSignal.label)}</strong>.` : ''}
    `;

    $('wfCohortMeta').textContent = `${res.cohortRange.count} rolling quarterly start dates (${res.cohortRange.firstStart.slice(0, 7)} → ${res.cohortRange.lastStart.slice(0, 7)}) · Horizon: ${horizonYears}Y · Benchmark: ${res.config.benchmarkName}`;

    $('wfVerdictBanner').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Top Out-of-Sample Path</div>
        <div class="kpi-value val-pos">${fmtPct(best.medianXirrNet)}</div>
        <div class="kpi-sub"><strong>${esc(best.short)}</strong> · Beat Index in ${best.beatIndexPct.toFixed(0)}% of cohorts</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Direct TRI Index Baseline</div>
        <div class="kpi-value">${fmtPct(idxStrat.medianXirrNet)}</div>
        <div class="kpi-sub">Avg Max DD ${fmtPct(idxStrat.avgMaxDD)} · 0 switching churn</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Custom Rule vs. Return Chaser</div>
        <div class="kpi-value ${customStrat.medianXirrNet >= chaser.medianXirrNet ? 'val-pos' : 'val-neg'}">${fmtPct(customStrat.medianXirrNet - chaser.medianXirrNet, 2, true)}</div>
        <div class="kpi-sub">Custom: ${fmtPct(customStrat.medianXirrNet)} vs. Chaser: ${fmtPct(chaser.medianXirrNet)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Survivorship Bias Distortion</div>
        <div class="kpi-value">${catDeadCount > 0 ? `${survBiasPct.toFixed(2)}%/yr` : 'Not measured'}</div>
        <div class="kpi-sub">${
          catDeadCount > 0
            ? includeDeadFunds
              ? `${catDeadCount} closed/merged scheme${catDeadCount === 1 ? '' : 's'} included`
              : `${catDeadCount} closed/merged scheme${catDeadCount === 1 ? '' : 's'} hidden (inflated)`
            : 'No past closed schemes in this category yet; closures tracked going forward'
        }</div>
      </div>
    `;

    $('wfLeaderboardTbody').innerHTML = sorted
      .map((s) => {
        const rowCls = s.id === 'index_baseline' || s.id === 'custom' ? 'row-highlight' : '';
        const tag =
          s.kind === 'control'
            ? '<span class="badge badge-muted">Control</span>'
            : s.kind === 'custom'
              ? '<span class="badge badge-blue">Custom</span>'
              : '';
        return `
          <tr class="${rowCls}">
            <td>
              <span class="fund-cell-name">${esc(s.name)} ${tag}</span>
              <span class="fund-cell-sub">${esc(s.desc)}</span>
            </td>
            <td class="num mono ${s.medianXirrNet >= idxStrat.medianXirrNet - 1e-5 ? 'val-pos' : ''}"><strong>${fmtPct(s.medianXirrNet)}</strong></td>
            <td class="num mono">${s.id === 'index_baseline' ? 'Baseline' : `${s.beatIndexPct.toFixed(0)}%`}</td>
            <td class="num mono ${s.worstXirrNet >= 0 ? 'val-pos' : 'val-neg'}">${fmtPct(s.worstXirrNet)}</td>
            <td class="num mono val-neg">${fmtPct(s.avgMaxDD)}</td>
            <td class="num mono">${fmtInr(s.avgDragInr)} <span class="fund-cell-sub">(${(s.avgDragPctAnn * 100).toFixed(2)}%/yr)</span></td>
            <td class="num mono">${s.avgSwitches.toFixed(1)}</td>
            <td class="num mono"><strong>${fmtInr(s.medianFinalValue)}</strong></td>
          </tr>
        `;
      })
      .join('');

    const sel = $('wfCohortSelect');
    const prevIdx = sel.value ? parseInt(sel.value, 10) : -1;
    const cohorts = idxStrat.cohorts;
    sel.innerHTML = cohorts
      .map((c, i) => `<option value="${i}">Start ${c.startDate.slice(0, 7)} → ${c.endDate.slice(0, 7)}</option>`)
      .join('');
    sel.value = prevIdx >= 0 && prevIdx < cohorts.length ? String(prevIdx) : String(cohorts.length - 1);

    renderWalkForwardCohortChart();
    C.renderSignalIcChart($('wfSignalIcChart'), res.signalIC);
  }

  function renderWalkForwardCohortChart() {
    const res = STATE.lastWfResult;
    if (!res) return;
    const cIdx = parseInt($('wfCohortSelect').value, 10) || 0;

    const plotIds = [
      { id: 'downside_protector', label: 'Downside Protector', color: 'var(--green)' },
      { id: 'rolling_consistency', label: 'Rolling Consistency', color: 'var(--accent)' },
      { id: 'custom', label: 'Your Custom Rule', color: 'var(--purple)' },
      { id: 'trailing_3y', label: 'Naive Return Chaser', color: 'var(--red)', dashed: true },
      { id: 'index_baseline', label: 'Direct TRI Index', color: 'var(--text-secondary)', dashed: true },
    ];

    const series = [];
    const pickNotes = [];
    for (const p of plotIds) {
      const strat = res.summary.find((s) => s.id === p.id);
      if (!strat || !strat.cohorts[cIdx]) continue;
      const cohort = strat.cohorts[cIdx];
      series.push({
        label: p.label,
        color: p.color,
        dashed: p.dashed,
        points: cohort.equityCurve,
      });
      if (p.id === 'trailing_3y' || p.id === 'downside_protector' || p.id === 'custom') {
        pickNotes.push(`<strong>${esc(p.label)} picked:</strong> ${esc(cohort.initialPicks.join(', '))}`);
      }
    }

    C.renderLineChart($('wfEquityChart'), series);
    $('wfCohortPicks').innerHTML = pickNotes.join(' &nbsp;|&nbsp; ');
  }

  // ---------- TAB 4: CHECK A PAST FUND (BACKTRACKER) ----------
  function populateBacktrackerEntryDates(fundCode) {
    const ds = STATE.dataset;
    const fund = ds.funds.find((f) => f.code === fundCode);
    if (!fund) return;

    const sel = $('btEntryDate');
    const prev = sel.value;
    const opts = [];
    for (let i = 0; i < ds.dates.length - 12; i++) {
      if (Number.isFinite(fund.navs[i]) && ds.dates[i].slice(5, 7) === '01') {
        opts.push(ds.dates[i]);
      }
    }
    if (!opts.length) {
      const first = fund.navs.findIndex((v) => Number.isFinite(v));
      if (first >= 0) opts.push(ds.dates[first]);
    }
    sel.innerHTML = opts.map((d) => `<option value="${d}">${d.slice(0, 7)}</option>`).join('');
    if (opts.includes(prev)) {
      sel.value = prev;
    } else {
      const def = opts.find((d) => d >= '2018-01-01') || opts[Math.floor(opts.length / 2)] || opts[0];
      if (def) sel.value = def;
    }
  }

  function renderBacktracker() {
    const ds = STATE.dataset;
    if (!ds) return;
    const fundCode = $('btFundSelect').value;
    const entryDate = $('btEntryDate').value;
    const mode = $('btMode').value;
    $('btAmountLabel').textContent = mode === 'sip' ? 'Monthly SIP (₹)' : 'One-Time Lump Sum (₹)';
    const amount = Math.max(1000, parseFloat($('btAmount').value) || 15000);
    const exitTriggerAlphaPct = parseFloat($('btTriggerAlpha').value);
    const taxSlabPct = parseFloat($('btTaxSlab').value);
    const applyTaxes = $('btApplyTaxes').checked;

    const bt = E.backtrackFund(ds, {
      fundCode,
      entryDate,
      mode,
      amount,
      taxSlabPct,
      applyTaxes,
      applyExitLoad: applyTaxes,
      exitTriggerAlphaPct,
    });
    STATE.lastBtResult = bt;

    const diffVsIdx = bt.holdSim.finalNetValue - bt.idxSim.finalNetValue;
    const xirrDiff = bt.holdSim.xirrNet - bt.idxSim.xirrNet;

    $('btKpiGrid').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Your Post-Tax XIRR</div>
        <div class="kpi-value ${bt.holdSim.xirrNet >= bt.idxSim.xirrNet ? 'val-pos' : 'val-neg'}">${fmtPct(bt.holdSim.xirrNet)}</div>
        <div class="kpi-sub">vs. Index ${fmtPct(bt.idxSim.xirrNet)} (${fmtPct(xirrDiff, 2, true)} alpha)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Net Wealth (After Tax)</div>
        <div class="kpi-value">${fmtInr(bt.holdSim.finalNetValue)}</div>
        <div class="kpi-sub">Invested: ${fmtInr(bt.holdSim.totalInvested)} · ${bt.monthsHeld} months</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Gap vs. Direct Index</div>
        <div class="kpi-value ${diffVsIdx >= 0 ? 'val-pos' : 'val-neg'}">${diffVsIdx >= 0 ? '+' : ''}${fmtInr(diffVsIdx)}</div>
        <div class="kpi-sub">Index Net Wealth: ${fmtInr(bt.idxSim.finalNetValue)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Tax + Exit Load Paid</div>
        <div class="kpi-value">${fmtInr(bt.holdSim.totalTaxPaid + bt.holdSim.totalExitLoadPaid)}</div>
        <div class="kpi-sub">Max Drawdown endured: <span class="val-neg">${fmtPct(bt.holdSim.maxDD)}</span></div>
      </div>
    `;

    $('btEntryDateBadge').textContent = `(${bt.entryDate.slice(0, 7)})`;
    const em = bt.entrySnapshot.metrics;
    const rankStr = bt.entrySnapshot.rank3Y > 0 ? `#${bt.entrySnapshot.rank3Y} of ${bt.entrySnapshot.peerCount}` : 'Too new (<3Y)';
    $('btEntrySnapshot').innerHTML = `
      <div class="snapshot-grid">
        <div class="snap-tile">
          <div class="snap-tile-k">3Y Peer Rank at Entry</div>
          <div class="snap-tile-v">${esc(rankStr)}</div>
        </div>
        <div class="snap-tile">
          <div class="snap-tile-k">Trailing 3Y CAGR then</div>
          <div class="snap-tile-v">${em ? fmtPct(em.trail3Y) : '—'}</div>
        </div>
        <div class="snap-tile">
          <div class="snap-tile-k">Roll 3Y Beat Rate then</div>
          <div class="snap-tile-v">${em && em.roll3Y ? `${em.roll3Y.beatRatePct.toFixed(0)}%` : '—'}</div>
        </div>
        <div class="snap-tile">
          <div class="snap-tile-k">Downside Capture then</div>
          <div class="snap-tile-v">${em && Number.isFinite(em.downsideCapture) ? `${em.downsideCapture.toFixed(0)}%` : '—'}</div>
        </div>
        <div class="snap-tile">
          <div class="snap-tile-k">Direct TER</div>
          <div class="snap-tile-v">${bt.fund.ter.toFixed(2)}%</div>
        </div>
        <div class="snap-tile">
          <div class="snap-tile-k">Scheme Status</div>
          <div class="snap-tile-v">${esc(bt.fund.status === 'active' ? 'Active' : bt.fund.status.toUpperCase())}</div>
        </div>
      </div>
      ${bt.fund.statusNote ? `<p class="micro-note"><strong>Lifecycle Note:</strong> ${esc(bt.fund.statusNote)}</p>` : ''}
    `;

    const tr = bt.triggerEvent;
    $('btTriggerVerdict').innerHTML = tr.triggered
      ? `
        <div class="insight-callout" style="margin-top:0">
          <strong>Exit Rule Triggered on ${esc(tr.switchDate.slice(0, 7))}:</strong>
          3Y rolling alpha fell below ${tr.thresholdAlphaPct}% for 4 consecutive quarters. Switching to Direct Index yielded
          <strong>${fmtInr(bt.triggerSim.finalNetValue)}</strong> (${fmtPct(bt.triggerSim.xirrNet)} net XIRR) — a net difference of
          <strong class="${tr.netBenefitInr >= 0 ? 'val-pos' : 'val-neg'}">${tr.netBenefitInr >= 0 ? '+' : ''}${fmtInr(tr.netBenefitInr)}</strong>
          after paying ${fmtInr(bt.triggerSim.totalTaxPaid + bt.triggerSim.totalExitLoadPaid)} in total taxes &amp; exit loads.
        </div>
      `
      : `
        <div class="insight-callout" style="margin-top:0">
          <strong>Exit Rule Never Triggered:</strong>
          This fund never breached the 3Y rolling alpha threshold (${tr.thresholdAlphaPct}%) for 4 consecutive quarters after ${esc(bt.entryDate.slice(0, 7))}. Staying invested avoided unnecessary capital-gains tax friction.
        </div>
      `;

    const series = [
      { label: `${bt.fund.name.split(' ').slice(0, 3).join(' ')} (Hold)`, color: 'var(--accent)', points: bt.holdSim.equityCurve },
      { label: `Direct Index (${bt.benchmarkName})`, color: 'var(--text-secondary)', dashed: true, points: bt.idxSim.equityCurve },
    ];
    if (tr.triggered) {
      series.push({
        label: 'Objective Review Trigger',
        color: 'var(--green)',
        points: bt.triggerSim.equityCurve,
      });
    }
    C.renderLineChart($('btWealthChart'), series, {
      marker: tr.triggered ? { date: tr.switchDate, label: `Switched ${tr.switchDate.slice(0, 7)}` } : null,
    });

    const roll = bt.rollingSeries;
    C.renderLineChart(
      $('btRollingChart'),
      [
        { label: 'Fund, 3-year return', color: 'var(--accent)', points: roll.map((p) => ({ date: p.date, value: p.fund })) },
        { label: 'Benchmark, 3-year return', color: 'var(--text-secondary)', dashed: true, points: roll.map((p) => ({ date: p.date, value: p.bench })) },
      ],
      {
        format: 'pct',
        ariaLabel: 'Rolling three-year returns, fund versus benchmark',
        marker: roll.length && bt.entryDate >= roll[0].date ? { date: bt.entryDate, label: `Entry ${bt.entryDate.slice(0, 7)}` } : null,
      }
    );

    $('btQuartileStrip').innerHTML = bt.yearlyAudit
      .map(
        (y) => `
        <div class="q-tile q-${y.quartile}">
          <div class="q-year">${y.year}</div>
          <div class="q-badge">${y.quartile}</div>
          <div class="q-ret">${fmtPct(y.fundReturn, 1, true)}</div>
          <div class="q-ret">vs TRI ${fmtPct(y.excess, 1, true)}</div>
        </div>
      `
      )
      .join('');
  }

  // ---------- Import & Live AMFI Lookup Modal ----------
  function initImportModal() {
    const modal = $('importModal');
    $('btnOpenImport').addEventListener('click', () => {
      modal.classList.remove('hidden');
      $('impError').classList.add('hidden');
    });
    $('btnCloseImport').addEventListener('click', () => modal.classList.add('hidden'));
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.add('hidden');
    });

    $('impFile').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        $('impText').value = reader.result || '';
        if (!$('impName').value) $('impName').value = file.name.replace(/\.(json|csv|txt)$/i, '');
      };
      reader.readAsText(file);
    });

    $('btnConfirmImport').addEventListener('click', () => {
      const errEl = $('impError');
      errEl.classList.add('hidden');
      try {
        const raw = $('impText').value;
        if (!raw.trim()) throw new Error('Paste JSON/CSV content or choose a file first.');
        const cat = $('impCategory').value;
        const catMeta = STATE.dataset.categories.find((c) => c.id === cat);
        const imported = E.parseImportedFund(
          raw,
          {
            name: $('impName').value.trim(),
            category: cat,
            ter: parseFloat($('impTer').value) || 0.65,
            taxClass: catMeta ? catMeta.taxClass : 'equity',
          },
          STATE.dataset.dates
        );
        addFundToUniverse(imported);
        modal.classList.add('hidden');
        switchTab('tab-backtrack');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    $('btnLiveSearch').addEventListener('click', async () => {
      const q = $('liveSearchInput').value.trim();
      const status = $('liveSearchStatus');
      const resultsEl = $('liveSearchResults');
      if (q.length < 3) {
        status.textContent = 'Enter at least 3 characters (e.g. "Parag Parikh" or "Nifty 50").';
        return;
      }
      status.textContent = 'Querying live AMFI via /api/mf…';
      resultsEl.innerHTML = '';
      try {
        const resp = await fetch(`/api/mf?q=${encodeURIComponent(q)}`);
        if (!resp.ok) throw new Error(`Proxy returned HTTP ${resp.status}`);
        const list = await resp.json();
        if (!Array.isArray(list) || !list.length) {
          status.textContent = 'No matching AMFI schemes found.';
          return;
        }
        status.textContent = `Found ${list.length} schemes (showing top 10 Direct/Growth matches):`;
        const filtered = list
          .filter((x) => /direct/i.test(x.schemeName) && /growth/i.test(x.schemeName))
          .slice(0, 10);
        const display = filtered.length ? filtered : list.slice(0, 10);
        resultsEl.innerHTML = display
          .map(
            (item) => `
            <div class="search-result-item">
              <span><strong>${esc(item.schemeName)}</strong> <span class="mono">(#${esc(item.schemeCode)})</span></span>
              <button class="btn btn-secondary btn-sm live-load-btn" data-code="${esc(item.schemeCode)}" data-name="${esc(item.schemeName)}" type="button">Load</button>
            </div>
          `
          )
          .join('');

        resultsEl.querySelectorAll('.live-load-btn').forEach((btn) => {
          btn.addEventListener('click', async () => {
            status.textContent = `Fetching full historical NAV for #${btn.dataset.code}…`;
            try {
              const r2 = await fetch(`/api/mf?code=${encodeURIComponent(btn.dataset.code)}`);
              if (!r2.ok) throw new Error(`HTTP ${r2.status}`);
              const txt = await r2.text();
              const cat = $('impCategory').value;
              const catMeta = STATE.dataset.categories.find((c) => c.id === cat);
              const fund = E.parseImportedFund(
                txt,
                {
                  name: btn.dataset.name,
                  category: cat,
                  ter: parseFloat($('impTer').value) || 0.65,
                  taxClass: catMeta ? catMeta.taxClass : 'equity',
                },
                STATE.dataset.dates
              );
              addFundToUniverse(fund);
              modal.classList.add('hidden');
              switchTab('tab-backtrack');
            } catch (e2) {
              status.textContent = `Failed to load scheme history: ${e2.message}`;
            }
          });
        });
      } catch (err) {
        status.textContent = `Live AMFI proxy unavailable in this offline environment (${err.message}). Use Option B below to import any mfapi.in JSON or CSV offline!`;
      }
    });
  }

  function addFundToUniverse(fund) {
    const idx = STATE.dataset.funds.findIndex((f) => f.code === fund.code);
    if (idx >= 0) STATE.dataset.funds[idx] = fund;
    else STATE.dataset.funds.unshift(fund);
    populateFundSelect();
    $('btFundSelect').value = fund.code;
    populateBacktrackerEntryDates(fund.code);
  }

  function populateFundSelect(filterText) {
    const ds = STATE.dataset;
    const sel = $('btFundSelect');
    const prev = sel.value;
    const q = (filterText || '').trim().toLowerCase();
    const matched = q
      ? ds.funds.filter((f) => `${f.name} ${f.amc} ${f.code} ${f.category}`.toLowerCase().includes(q))
      : ds.funds;
    const listToShow = matched.length ? matched : ds.funds;

    const countEl = $('btFundMatchCount');
    if (countEl) {
      countEl.textContent = q
        ? `(${matched.length} match${matched.length === 1 ? '' : 'es'})`
        : `(${ds.funds.length} funds)`;
    }

    const groups = new Map();
    for (const f of listToShow) {
      if (!groups.has(f.category)) groups.set(f.category, []);
      groups.get(f.category).push(f);
    }
    let html = '';
    for (const [cat, list] of groups.entries()) {
      html += `<optgroup label="${esc(cat)}">`;
      for (const f of list) {
        html += `<option value="${esc(f.code)}">${esc(f.name)}${f.status !== 'active' ? ' [' + f.status + ']' : ''}</option>`;
      }
      html += '</optgroup>';
    }
    sel.innerHTML = html;
    if (prev && listToShow.some((f) => f.code === prev)) sel.value = prev;
    else if (listToShow.length) {
      const def = !q ? (listToShow.find((f) => f.code === 'FC_ACT_01') || listToShow[0]) : listToShow[0];
      if (def) sel.value = def.code;
    }
  }

  // ---------- Export JSON Report ----------
  function exportReport() {
    const payload = {
      exportedAt: new Date().toISOString(),
      dataOrigin: STATE.dataOrigin,
      datasetMeta: STATE.dataset ? STATE.dataset.meta : null,
      goalRecommendation: STATE.lastGuideResult,
      customWeights: STATE.customWeights,
      lastWalkForward: STATE.lastWfResult
        ? {
            config: STATE.lastWfResult.config,
            cohortRange: STATE.lastWfResult.cohortRange,
            leaderboard: STATE.lastWfResult.summary.map((s) => ({
              id: s.id,
              name: s.name,
              medianXirrNet: s.medianXirrNet,
              beatIndexPct: s.beatIndexPct,
              worstXirrNet: s.worstXirrNet,
              avgMaxDD: s.avgMaxDD,
              avgDragInr: s.avgDragInr,
            })),
            signalIC: STATE.lastWfResult.signalIC,
          }
        : null,
      lastBacktrack: STATE.lastBtResult
        ? {
            fund: STATE.lastBtResult.fund.name,
            entryDate: STATE.lastBtResult.entryDate,
            endDate: STATE.lastBtResult.endDate,
            xirrNet: STATE.lastBtResult.holdSim.xirrNet,
            indexXirrNet: STATE.lastBtResult.idxSim.xirrNet,
            triggerEvent: STATE.lastBtResult.triggerEvent,
          }
        : null,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `fundscope-india-research-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---------- Bootstrap ----------
  async function init() {
    initTheme();
    initImportModal();

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    $('btnCloseBanner').addEventListener('click', () => {
      $('provenanceBanner').classList.add('hidden');
    });
    $('btnExportReport').addEventListener('click', exportReport);

    STATE.dataset = await loadUniverseDataset();

    const meta = STATE.dataset.meta;
    const isLive = meta.mode === 'live_amfi';
    const badge = $('dataModeBadge');
    badge.className = 'meta-tag';
    badge.textContent = isLive
      ? `LIVE AMFI DATA · ${meta.endDate}`
      : `OFFLINE PLACEHOLDER SAMPLE · SYNC AMFI FOR REAL FUNDS`;

    const banner = $('provenanceBanner');
    if (isLive) banner.classList.add('is-live');
    $('provenanceText').innerHTML = `<strong>${esc(meta.modeLabel)}:</strong> ${esc(meta.schemeCount)} schemes (${esc(meta.activeCount)} active, ${esc(meta.deadCount)} merged/wound-up) spanning ${esc(meta.startDate.slice(0, 7))} → ${esc(meta.endDate.slice(0, 7))}. ${esc(meta.sourceNote)}`;

    // Populate Category Selects
    const catOpts = STATE.dataset.categories
      .map((c) => `<option value="${esc(c.id)}">${esc(c.id)}</option>`)
      .join('');
    $('scrCategory').innerHTML = catOpts;
    $('wfCategory').innerHTML = catOpts;
    $('impCategory').innerHTML = catOpts;
    $('scrCategory').value = STATE.screenerCategory;
    $('wfCategory').value = STATE.wfCategory;
    $('impCategory').value = 'Flexi Cap';

    populateFundSelect();
    populateBacktrackerEntryDates($('btFundSelect').value);

    // Wire Tab 1 (Find My Funds) listeners
    document.querySelectorAll('#gdHorizonPills .pill-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('gdYears').value = btn.dataset.years;
        renderGoalGuide();
      });
    });
    document.querySelectorAll('#gdRiskGroup .risk-opt').forEach((btn) => {
      btn.addEventListener('click', () => {
        STATE.guideRisk = btn.dataset.risk;
        document.querySelectorAll('#gdRiskGroup .risk-opt').forEach((b) => b.classList.toggle('active', b === btn));
        renderGoalGuide();
      });
    });
    $('btnCopyPlanLink').addEventListener('click', async () => {
      const btn = $('btnCopyPlanLink');
      try {
        await navigator.clipboard.writeText(window.location.href);
        btn.textContent = 'Link copied';
      } catch (_) {
        btn.textContent = 'Copy the link from the address bar';
      }
      setTimeout(() => {
        btn.textContent = 'Copy link to this plan';
      }, 2500);
    });
    ['gdYears', 'gdMode', 'gdAmount', 'gdTaxSlab'].forEach((id) => {
      $(id).addEventListener('input', renderGoalGuide);
      $(id).addEventListener('change', renderGoalGuide);
    });

    // Wire Tab 2 listeners
    ['scrCategory', 'scrSortBy', 'scrShowDead', 'scrAmcFilter'].forEach((id) => {
      if ($(id)) $(id).addEventListener('change', renderScreener);
    });
    if ($('scrSearchInput')) {
      $('scrSearchInput').addEventListener('input', renderScreener);
    }
    ['wRollBeat', 'wDownCap', 'wSortino', 'wTer', 'wTrail3Y', 'wLowVol'].forEach((id) => {
      $(id).addEventListener('input', renderScreener);
    });
    document.querySelectorAll('.chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => applyWeightPreset(btn.dataset.preset));
    });
    $('btnSendRuleToBacktest').addEventListener('click', () => {
      $('wfCategory').value = $('scrCategory').value;
      switchTab('tab-backtest');
    });

    // Wire Tab 3 listeners
    ['wfCategory', 'wfHorizon', 'wfMode', 'wfAmount', 'wfTopN', 'wfRebal', 'wfTaxSlab', 'wfApplyTaxes', 'wfIncludeDead'].forEach((id) => {
      $(id).addEventListener('change', renderWalkForward);
    });
    $('wfCohortSelect').addEventListener('change', renderWalkForwardCohortChart);

    // Wire Tab 4 listeners
    if ($('btFundSearch')) {
      $('btFundSearch').addEventListener('input', () => {
        const before = $('btFundSelect').value;
        populateFundSelect($('btFundSearch').value);
        if ($('btFundSelect').value !== before) {
          populateBacktrackerEntryDates($('btFundSelect').value);
          renderBacktracker();
        }
      });
    }
    $('btFundSelect').addEventListener('change', () => {
      populateBacktrackerEntryDates($('btFundSelect').value);
      renderBacktracker();
    });
    ['btEntryDate', 'btMode', 'btAmount', 'btTriggerAlpha', 'btTaxSlab', 'btApplyTaxes'].forEach((id) => {
      $(id).addEventListener('change', renderBacktracker);
    });

    applyGuideHash();
    // Initial render on Tab 1 (Find My Funds)
    renderGoalGuide();

    window.FundScopeApp = {
      getState: () => STATE,
      switchTab,
      applyWeightPreset,
      renderGoalGuide,
      renderWalkForward,
      renderBacktracker,
    };
  }

  document.addEventListener('DOMContentLoaded', () => {
    init().catch((err) => {
      console.error(err);
      const b = $('provenanceText');
      if (b) b.textContent = `Initialization error: ${err.message}`;
    });
  });
})();
