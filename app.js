/**
 * FundScope India v3.0 — Main UI Controller
 * Plain-English Guided Goal Finder + Full Quant Lab + Cloudflare R2 Data Loader
 * TODO(security): Some untouched legacy renderers (Tab 1 guide, horizon matrix, walk-forward KPIs,
 * tax harvester, backtracker KPIs) still use esc()-sanitized innerHTML; migrate those remaining
 * blocks to the DOM builder `el()` in a follow-up. All v3.0 code uses strict createElement/textContent.
 */
(function () {
  'use strict';

  const E = window.MFEngine;
  const C = window.MFCharts;

  // Strict safe DOM builder (never assigns innerHTML)
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') node.className = String(v);
        else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
        else if (k === 'dataset' && typeof v === 'object') {
          for (const [dk, dv] of Object.entries(v)) if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        } else if (k.startsWith('on') && typeof v === 'function') {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'readOnly') {
          node[k] = Boolean(v);
        } else if (k === 'value') {
          node.value = String(v);
        } else {
          node.setAttribute(k, v === true ? '' : String(v));
        }
      }
    }
    const appendItem = (c) => {
      if (c === null || c === undefined || c === false) return;
      if (Array.isArray(c)) c.forEach(appendItem);
      else node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    };
    appendItem(children);
    return node;
  }

  async function copyTextWithFeedback(text, btn, doneLabel) {
    const orig = btn ? btn.textContent : '';
    try {
      await navigator.clipboard.writeText(text);
      if (btn) btn.textContent = doneLabel || 'Copied!';
    } catch (_) {
      if (btn) btn.textContent = 'Copy unavailable';
    }
    if (btn) setTimeout(() => { btn.textContent = orig; }, 2000);
  }

  function safePopulateFundSelect(sel, selectedCode, includeInactive) {
    if (!sel || !STATE.dataset) return;
    const groups = new Map();
    for (const f of STATE.dataset.funds) {
      if (!includeInactive && f.status !== 'active') continue;
      if (!groups.has(f.category)) groups.set(f.category, []);
      groups.get(f.category).push(f);
    }
    const nodes = [];
    for (const [cat, list] of groups.entries()) {
      const og = el('optgroup', { label: cat }, list.map((f) =>
        el('option', { value: f.code, selected: f.code === selectedCode }, `${f.name}${f.status !== 'active' ? ` [${f.status}]` : ''}`)
      ));
      nodes.push(og);
    }
    sel.replaceChildren(...nodes);
    if (selectedCode) sel.value = selectedCode;
  }

  // Public Cloudflare R2 custom domain (used as fallback if hosted purely statically without Pages Functions)
  const PUBLIC_R2_BASE = 'https://storage.chakrabortty.in';

  const ALLOC_COLORS = ['var(--alloc-1)', 'var(--alloc-2)', 'var(--alloc-3)', 'var(--alloc-4)', 'var(--alloc-5)'];
  const ALL_CATEGORIES_ID = '__ALL__';

  const STATE = {
    dataset: null,
    dataOrigin: 'local',
    activeTab: 'tab-guide',
    tab3SubView: 'sub-wf',
    guideRisk: 'moderate',
    guideGoalMode: 'invest',
    screenerCategory: 'Flexi Cap',
    screenerSubStyle: '',
    screenerSortCol: 'customScore',
    screenerSortDir: 'desc',
    screenerColView: 'core',
    screenerScatterPreset: 'crash_return',
    screenerActiveRecipe: '',
    screenerFocusIdx: -1,
    wfCategory: 'Flexi Cap',
    wfSortCol: 'medianXirrNet',
    wfSortDir: 'desc',
    btRollWin: 36,
    btSelectedCode: '',
    btPickerOpen: false,
    btPickerScope: 'all',
    btPickerCat: '',
    btPickerIdx: -1,
    btPickerItems: [],
    btRecentCodes: [],
    cmpMetricMode: 'key',
    cmpChartMode: 'growth',
    lastCompareResult: null,
    openDrawerCode: '',
    drawerTab: 'overview',
    drawerRollWin: 36,
    drawerRollMode: 'lumpsum',
    cmdItems: [],
    cmdActiveIdx: 0,
    watchlist: new Set(),
    compareCodes: [],
    stressHoldings: [],
    xrayHoldings: [],
    savedScreens: [],
    savedPortfolios: [],
    notes: {},
    lastFilteredScreener: [],
    lastGuideResult: null,
    lastWfResult: null,
    lastBtResult: null,
    growwMap: {},
    growwByName: {},
    growwLiveCache: {},
    growwMapLoaded: false,
    customWeights: {
      rollBeat: 35,
      downCap: 25,
      sortino: 20,
      ter: 15,
      trail3Y: 5,
      lowVol: 0,
      infoAlpha: 0,
      calmarMartin: 0,
      captureRatio: 0,
    },
  };

  const WATCHLIST_KEY = 'fundscope_watchlist_v1';
  const COMPARE_KEY = 'fundscope_compare_v1';
  const SCREENS_KEY = 'fundscope_screens_v1';
  const PORTFOLIOS_KEY = 'fundscope_portfolios_v1';
  const NOTES_KEY = 'fundscope_notes_v1';
  const RECENT_BT_KEY = 'fundscope_recent_bt_v1';

  function loadJsonStorage(key, fallback) {
    try {
      const raw = JSON.parse(localStorage.getItem(key) || 'null');
      return raw === null ? fallback : raw;
    } catch (_) {
      return fallback;
    }
  }

  function saveJsonStorage(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch (_) {}
  }

  function loadWatchlist() {
    const raw = loadJsonStorage(WATCHLIST_KEY, []);
    STATE.watchlist = Array.isArray(raw) ? new Set(raw.map(String)) : new Set();
    const cmp = loadJsonStorage(COMPARE_KEY, []);
    STATE.compareCodes = Array.isArray(cmp) ? cmp.map(String).slice(0, 4) : [];
    const sc = loadJsonStorage(SCREENS_KEY, []);
    STATE.savedScreens = Array.isArray(sc) ? sc.slice(0, 12) : [];
    const pf = loadJsonStorage(PORTFOLIOS_KEY, []);
    STATE.savedPortfolios = Array.isArray(pf) ? pf.slice(0, 12) : [];
    const nt = loadJsonStorage(NOTES_KEY, {});
    STATE.notes = nt && typeof nt === 'object' && !Array.isArray(nt) ? nt : {};
    const recBt = loadJsonStorage(RECENT_BT_KEY, []);
    STATE.btRecentCodes = Array.isArray(recBt) ? recBt.map(String).filter(Boolean).slice(0, 5) : [];
    syncWatchlistCount();
  }

  function saveWatchlist() {
    saveJsonStorage(WATCHLIST_KEY, Array.from(STATE.watchlist));
    syncWatchlistCount();
  }

  function syncWatchlistCount() {
    const el = $('fltWatchlistCount');
    if (el) el.textContent = String(STATE.watchlist.size);
  }

  function toggleWatchlist(code) {
    if (STATE.watchlist.has(code)) STATE.watchlist.delete(code);
    else STATE.watchlist.add(code);
    saveWatchlist();
    if (STATE.activeTab === 'tab-guide') renderGoalGuide();
    if (STATE.activeTab === 'tab-screener') renderScreener();
    if (STATE.btPickerOpen) renderBtPickerList();
  }

  function toggleCompareCode(code) {
    const idx = STATE.compareCodes.indexOf(code);
    if (idx >= 0) {
      STATE.compareCodes.splice(idx, 1);
    } else {
      if (STATE.compareCodes.length >= 4) {
        STATE.compareCodes.shift();
      }
      STATE.compareCodes.push(code);
    }
    saveJsonStorage(COMPARE_KEY, STATE.compareCodes);
    renderCompareTray();
    writeAppHash();
    // Sync compare checkboxes & buttons in-place without tearing down the DOM or losing focus
    document.querySelectorAll('.scr-cmp-chk').forEach((chk) => {
      chk.checked = STATE.compareCodes.includes(chk.dataset.code);
    });
    document.querySelectorAll('.cmp-toggle-btn[data-cmp]').forEach((btn) => {
      const picked = STATE.compareCodes.includes(btn.dataset.cmp);
      btn.classList.toggle('is-picked', picked);
      btn.textContent = picked ? '✓ Compared' : '+ Compare';
    });
  }

  function renderCompareTray() {
    const tray = $('compareTray');
    if (!tray || !STATE.dataset) return;
    const codes = STATE.compareCodes.filter((c) => STATE.dataset.funds.some((f) => f.code === c));
    STATE.compareCodes = codes;
    if (!codes.length) {
      tray.classList.add('hidden');
      return;
    }
    tray.classList.remove('hidden');
    $('compareChips').innerHTML = codes
      .map((c) => {
        const f = STATE.dataset.funds.find((x) => x.code === c);
        const shortName = f ? f.name.split(' ').slice(0, 3).join(' ') : c;
        return `<span class="cmp-chip" title="${esc(f ? f.name : c)}"><span>${esc(shortName)}</span><button type="button" data-rm-cmp="${esc(c)}" aria-label="Remove ${esc(shortName)}">×</button></span>`;
      })
      .join('');
    $('compareChips').querySelectorAll('button[data-rm-cmp]').forEach((btn) => {
      btn.addEventListener('click', () => toggleCompareCode(btn.dataset.rmCmp));
    });
    const openBtn = $('btnOpenCompare');
    const stressBtn = $('btnCompareToStress');
    openBtn.disabled = codes.length < 2;
    openBtn.textContent = `Compare Side-by-Side (${codes.length})`;
    stressBtn.disabled = codes.length < 2;
  }

  function getCompareRowSpecs(mode) {
    const keyRows = [
      { label: 'Direct BER (Core Fee)', dir: 'min', raw: (it) => (it.fund.terVerified === false ? NaN : (it.metrics && Number.isFinite(it.metrics.feeForRank) ? it.metrics.feeForRank : it.fund.ter)), fmt: (v, it) => (it.fund.terVerified === false ? 'Unverified' : `${v.toFixed(2)}%`) },
      { label: 'Total TER (incl. STT/Brok.)', dir: 'min', raw: (it) => (it.fund.terVerified === false ? NaN : it.fund.ter), fmt: (v, it) => (it.fund.terVerified === false ? 'Unverified' : `${v.toFixed(2)}%`) },
      { label: 'Reg. − Dir. Spread', dir: null, raw: (it) => (it.metrics ? it.metrics.commissionSpread : NaN), fmt: (v) => `+${v.toFixed(2)}%/yr` },
      { label: 'AUM (₹ Cr)', dir: null, raw: (it) => (it.fund.aumCr > 0 ? it.fund.aumCr : NaN), fmt: (v) => `₹${Math.round(v).toLocaleString('en-IN')}` },
      { label: 'Rolling 3Y Median', dir: 'max', raw: (it) => (it.metrics && it.metrics.roll3Y ? it.metrics.roll3Y.median : NaN), fmt: (v) => fmtPct(v) },
      { label: 'Rolling 3Y Beat %', dir: 'max', raw: (it) => (it.metrics && it.metrics.roll3Y ? it.metrics.roll3Y.beatRatePct : NaN), fmt: (v) => `${v.toFixed(0)}%` },
      { label: 'Worst 3Y Stretch', dir: 'max', raw: (it) => (it.metrics && it.metrics.roll3Y ? it.metrics.roll3Y.min : NaN), fmt: (v) => fmtPct(v) },
      { label: 'Downside Capture', dir: 'min', raw: (it) => (it.metrics ? it.metrics.downsideCapture : NaN), fmt: (v) => fmtDownCap(v) },
      { label: 'Sortino Ratio (5Y)', dir: 'max', raw: (it) => (it.metrics ? it.metrics.sortino : NaN), fmt: (v) => fmtNum(v, 2) },
      { label: 'Sharpe Ratio (5Y)', dir: 'max', raw: (it) => (it.metrics ? it.metrics.sharpe : NaN), fmt: (v) => fmtNum(v, 2) },
      { label: 'Calmar Ratio (5Y)', dir: 'max', raw: (it) => (it.metrics ? it.metrics.calmar : NaN), fmt: (v) => fmtNum(v, 2) },
      { label: 'Max Drawdown (5Y)', dir: 'max', raw: (it) => (it.metrics ? it.metrics.maxDD : NaN), fmt: (v) => fmtPct(v) },
      { label: 'Trailing 3Y CAGR', dir: 'max', raw: (it) => (it.metrics ? it.metrics.trail3Y : NaN), fmt: (v) => fmtPct(v) },
    ];
    if (mode !== 'all') return keyRows;
    return keyRows.concat([
      { label: 'Martin Ratio (UPI)', dir: 'max', raw: (it) => it.metrics && it.metrics.martinRatio, fmt: (v) => fmtNum(v, 2) },
      { label: 'Omega Ratio', dir: 'max', raw: (it) => it.metrics && it.metrics.omegaRatio, fmt: (v) => fmtNum(v, 2) },
      { label: 'M² Alpha (%/yr)', dir: 'max', raw: (it) => it.metrics && it.metrics.mSquaredAlpha, fmt: (v) => fmtPct(v, 2, true) },
      { label: 'Treynor Ratio', dir: 'max', raw: (it) => it.metrics && it.metrics.treynor, fmt: (v) => fmtPct(v, 2) },
      { label: 'Jensen Alpha (%/yr)', dir: 'max', raw: (it) => it.metrics && it.metrics.jensenAlpha, fmt: (v) => fmtPct(v, 2, true) },
      { label: 'Information Ratio', dir: 'max', raw: (it) => it.metrics && it.metrics.infoRatio, fmt: (v) => fmtNum(v, 2) },
      { label: 'Tracking Error', dir: null, raw: (it) => it.metrics && it.metrics.trackingError, fmt: (v) => fmtPct(v, 1) },
      { label: 'Beta (5Y)', dir: 'min', raw: (it) => it.metrics && it.metrics.beta, fmt: (v) => fmtNum(v, 2) },
      { label: 'R² vs Benchmark', dir: null, raw: (it) => it.metrics && it.metrics.rSquared, fmt: (v) => fmtNum(v, 2) },
      { label: 'Upside Capture', dir: 'max', raw: (it) => it.metrics && it.metrics.upsideCapture, fmt: (v) => `${v.toFixed(0)}%` },
      { label: 'Capture Ratio (Up/Down)', dir: 'max', raw: (it) => it.metrics && it.metrics.captureRatio, fmt: (v) => fmtNum(v, 2) },
      { label: 'Batting Average %', dir: 'max', raw: (it) => it.metrics && it.metrics.battingAvgPct, fmt: (v) => `${v.toFixed(0)}%` },
      { label: 'Annualized Volatility', dir: 'min', raw: (it) => it.metrics && it.metrics.annVol, fmt: (v) => fmtPct(v, 1) },
      { label: 'Max DD (Full History)', dir: 'max', raw: (it) => it.metrics && it.metrics.fullMaxDD, fmt: (v) => fmtPct(v) },
      { label: 'Current DD vs Peak', dir: 'max', raw: (it) => it.metrics && it.metrics.currentDD, fmt: (v) => fmtPct(v) },
      { label: 'Ulcer Index', dir: 'min', raw: (it) => it.metrics && it.metrics.ulcerIndex, fmt: (v) => fmtNum(v, 2) },
      { label: 'CVaR 95% (Monthly)', dir: 'max', raw: (it) => it.metrics && it.metrics.cvar95, fmt: (v) => fmtPct(v) },
      { label: 'Max Recovery (Months)', dir: 'min', raw: (it) => it.metrics && it.metrics.maxRecoveryMonths, fmt: (v) => `${Math.round(v)}m` },
      { label: 'Trailing 1Y CAGR', dir: 'max', raw: (it) => it.metrics && it.metrics.trail1Y, fmt: (v) => fmtPct(v) },
      { label: 'Trailing 5Y CAGR', dir: 'max', raw: (it) => it.metrics && it.metrics.trail5Y, fmt: (v) => fmtPct(v) },
      { label: 'Rolling 5Y Median', dir: 'max', raw: (it) => it.metrics && it.metrics.roll5Y ? it.metrics.roll5Y.median : NaN, fmt: (v) => fmtPct(v) },
      { label: '% 3Y Windows ≥ 12%', dir: 'max', raw: (it) => it.metrics && it.metrics.roll3Y ? it.metrics.roll3Y.pctAbove12 : NaN, fmt: (v) => `${v.toFixed(0)}%` },
    ]);
  }

  function renderCompareModalContent(res) {
    if (!res) return;
    const items = res.items;
    document.querySelectorAll('#cmpMetricMode .mini-seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.cmode === STATE.cmpMetricMode);
    });
    document.querySelectorAll('#cmpChartMode .mini-seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.cchart === STATE.cmpChartMode);
    });

    const headRow = el('tr', null, [
      el('th', null, 'Metric'),
      ...items.map((it) => el('th', null, [
        it.fund.name.split(' ').slice(0, 4).join(' '),
        el('br'),
        el('span', { class: 'fund-cell-sub' }, it.fund.category),
      ])),
    ]);
    const specs = getCompareRowSpecs(STATE.cmpMetricMode);
    const bodyRows = specs.map((spec) => {
      const raws = items.map((it) => spec.raw(it));
      const finite = raws.filter((v) => Number.isFinite(v));
      let bestVal = null;
      if (spec.dir && finite.length >= 2) {
        bestVal = spec.dir === 'max' ? Math.max(...finite) : Math.min(...finite);
        if (Math.max(...finite) - Math.min(...finite) < 1e-10) bestVal = null;
      }
      return el('tr', null, [
        el('td', null, el('strong', null, spec.label)),
        ...items.map((it, i) => {
          const v = raws[i];
          const isBest = bestVal !== null && Number.isFinite(v) && Math.abs(v - bestVal) < 1e-10;
          const txt = Number.isFinite(v) ? spec.fmt(v, it) : '—';
          return el('td', { class: `mono${isBest ? ' cmp-best' : ''}` }, txt);
        }),
      ]);
    });
    const growwRow = el('tr', null, [
      el('td', null, el('strong', null, 'Invest Direct')),
      ...items.map((it) => {
        const g = resolveGrowwLink(it.fund);
        const a = el('a', {
          class: 'btn btn-groww btn-sm',
          href: g.url,
          target: '_blank',
          rel: 'noopener noreferrer',
          'data-groww-code': String(it.fund.code || ''),
          'data-groww-name': it.fund.name || '',
          'data-groww-label': 'Open on Groww ↗',
          title: g.exact ? `Open ${it.fund.name} Direct Growth on Groww` : `Find ${it.fund.name} on Groww`,
        }, 'Open on Groww ↗');
        if (!g.exact) hydrateGrowwAnchor(a, it.fund, 'Open on Groww ↗');
        return el('td', null, a);
      }),
    ]);
    bodyRows.push(growwRow);
    $('cmpMetricTable').replaceChildren(el('thead', null, headRow), el('tbody', null, bodyRows));

    const colors = ['var(--accent)', 'var(--green)', 'var(--amber)', 'var(--purple)'];
    if (STATE.cmpChartMode === 'drawdown') {
      if ($('cmpChartHeading')) $('cmpChartHeading').textContent = '02 · UNDERWATER DRAWDOWN OVER COMMON HISTORY';
      const ddSeries = items
        .filter((it) => it.drawdownCurve && it.drawdownCurve.length >= 2)
        .map((it, i) => ({
          label: it.fund.name.split(' ').slice(0, 3).join(' '),
          color: colors[i % colors.length],
          points: it.drawdownCurve,
        }));
      C.renderDrawdownChart($('cmpGrowthChart'), null, null, { series: ddSeries, ariaLabel: 'Drawdown comparison chart' });
    } else {
      if ($('cmpChartHeading')) $('cmpChartHeading').textContent = '02 · NORMALIZED ₹1,00,000 GROWTH OVER COMMON HISTORY';
      const series = items
        .filter((it) => it.growthCurve.length >= 2)
        .map((it, i) => ({
          label: it.fund.name.split(' ').slice(0, 3).join(' '),
          color: colors[i % colors.length],
          points: it.growthCurve,
        }));
      C.renderLineChart($('cmpGrowthChart'), series, { ariaLabel: 'Normalized 1 Lakh growth comparison chart' });
    }

    $('cmpOverlapVerdict').replaceChildren(el('strong', null, 'Diversification Check: '), res.overlapVerdict);
    const shortNames = items.map((it) => it.fund.name.split(' ').slice(0, 3).join(' '));
    const corrTbl = el('table', { class: 'data-table corr-table' }, [
      el('thead', null, el('tr', null, [el('th', null, 'Fund'), ...shortNames.map((n) => el('th', null, n))])),
      el('tbody', null, res.correlationMatrix.map((row, i) => el('tr', null, [
        el('td', null, shortNames[i]),
        ...row.map((v, j) => {
          if (i === j) return el('td', { class: 'corr-self' }, '100%');
          if (!Number.isFinite(v)) return el('td', null, '—');
          const cls = v >= 0.92 ? 'corr-high' : v >= 0.78 ? 'corr-mid' : 'corr-low';
          return el('td', { class: cls }, `${Math.round(v * 100)}%`);
        }),
      ]))),
    ]);
    $('cmpCorrMatrix').replaceChildren(corrTbl);
  }

  function copyCompareMarkdown(btn) {
    const res = STATE.lastCompareResult;
    if (!res) return;
    const items = res.items;
    const specs = getCompareRowSpecs(STATE.cmpMetricMode);
    const header = `| Metric | ${items.map((it) => it.fund.name.replace(/\|/g, '/')).join(' | ')} |`;
    const sep = `|---|${items.map(() => '---:').join('|')}|`;
    const body = specs.map((s) => `| ${s.label} | ${items.map((it) => { const v = s.raw(it); return Number.isFinite(v) ? s.fmt(v, it) : '—'; }).join(' | ')} |`);
    copyTextWithFeedback([header, sep, ...body].join('\n'), btn, 'Copied MD!');
  }

  function openCompareModal() {
    if (!STATE.dataset || STATE.compareCodes.length < 2) return;
    const res = E.compareFunds(STATE.dataset, STATE.compareCodes);
    STATE.lastCompareResult = res;
    $('cmpWindowMeta').textContent = res.commonStartDate
      ? `COMMON OVERLAP: ${res.commonStartDate.slice(0, 7)} → ${res.commonEndDate.slice(0, 7)} (${res.commonMonths} MONTHS)`
      : 'LIMITED OVERLAP WINDOW';
    renderCompareModalContent(res);
    $('compareModal').classList.remove('hidden');
    if ($('compareTray')) $('compareTray').classList.add('hidden');
    activateFocusTrap($('compareModal'));
    if ($('btnCloseCompare')) $('btnCloseCompare').focus();
  }

  function closeCompareModal() {
    const wasOpen = $('compareModal') && !$('compareModal').classList.contains('hidden');
    $('compareModal').classList.add('hidden');
    if (wasOpen) releaseFocusTrap(true);
    renderCompareTray();
  }

  // ---------- P2: Global Search (⌘K) & Clickable Fund Overview Drawer ----------
  function openGlobalSearch() {
    const modal = $('globalSearchModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    activateFocusTrap(modal);
    const inp = $('globalSearchInput');
    if (inp) {
      inp.value = '';
      renderGlobalSearchResults('');
      setTimeout(() => inp.focus(), 20);
    }
  }

  function closeGlobalSearch() {
    const wasOpen = $('globalSearchModal') && !$('globalSearchModal').classList.contains('hidden');
    if ($('globalSearchModal')) $('globalSearchModal').classList.add('hidden');
    if (wasOpen) releaseFocusTrap(true);
  }

  function getCommandPaletteActions() {
    return [
      { id: 'tab1', title: 'Go to Find My Funds', sub: 'Tab 1 · Guided goal & blueprint', run: () => switchTab('tab-guide') },
      { id: 'tab2', title: 'Go to Compare & Screen', sub: 'Tab 2 · Multi-view quant screener', run: () => switchTab('tab-screener') },
      { id: 'tab3', title: 'Go to Walk-Forward Lab', sub: 'Tab 3 · Out-of-sample rules & Rank IC', run: () => { switchTab('tab-backtest'); switchTab3Sub('sub-wf'); } },
      { id: 'xray', title: 'Open Portfolio X-Ray', sub: 'Tab 3 · Health score, overlap & fee drag', run: () => { switchTab('tab-backtest'); switchTab3Sub('sub-xray'); } },
      { id: 'calc', title: 'Open Regular vs Direct & SWP', sub: 'Tab 3 · Commission drag & withdrawal simulator', run: () => { switchTab('tab-backtest'); switchTab3Sub('sub-calc'); } },
      { id: 'stress', title: 'Open Portfolio Stress Test', sub: 'Tab 3 · Multi-fund crash scorecard', run: () => { switchTab('tab-backtest'); switchTab3Sub('sub-stress'); } },
      { id: 'tax', title: 'Open LTCG Tax Harvester (₹1.25L)', sub: 'Tab 3 · Annual March harvest simulator', run: () => { switchTab('tab-backtest'); switchTab3Sub('sub-tax'); } },
      { id: 'tab4', title: 'Go to Backtracker', sub: 'Tab 4 · Forensic past-pick audit', run: () => switchTab('tab-backtrack') },
      { id: 'tab5', title: 'Go to Methodology & Glossary', sub: 'Tab 5 · Ratio formulas & Indian tax rules', run: () => switchTab('tab-method') },
      { id: 'rec_aw', title: 'Screen: All-Weather Compounders', sub: 'Smart screen recipe', run: () => { switchTab('tab-screener'); applySmartRecipe('all_weather'); } },
      { id: 'rec_dip', title: 'Screen: On Sale (Dip ≥ 10% off peak)', sub: 'Smart screen recipe', run: () => { switchTab('tab-screener'); applySmartRecipe('on_sale'); } },
      { id: 'rec_wl', title: 'Screen: ★ Watchlist Only', sub: 'All categories · starred funds', run: () => { switchTab('tab-screener'); applySmartRecipe('watchlist'); } },
      { id: 'v_risk', title: 'Screener View: Risk & Ratios', sub: 'Sharpe, Sortino, Calmar, Martin, Omega, M²', run: () => { STATE.screenerColView = 'risk'; switchTab('tab-screener'); } },
      { id: 'v_alpha', title: 'Screener View: Alpha & Capture', sub: 'Jensen α, Info Ratio, Beta, Capture, Batting %', run: () => { STATE.screenerColView = 'alpha'; switchTab('tab-screener'); } },
      { id: 'v_dd', title: 'Screener View: Drawdown & Tail', sub: 'Current DD, Max DD, Recovery, Ulcer, CVaR 95%', run: () => { STATE.screenerColView = 'dd'; switchTab('tab-screener'); } },
      { id: 'theme', title: 'Toggle Dark / Light Theme', sub: 'Shortcut: d', run: () => { if ($('btnThemeToggle')) $('btnThemeToggle').click(); } },
      { id: 'csv', title: 'Export Screener CSV (35+ ratios)', sub: 'Download filtered table', run: () => { if (!STATE.lastFilteredScreener.length) { switchTab('tab-screener'); } exportScreenerCsv(); } },
      { id: 'keys', title: 'Show Keyboard Shortcuts', sub: 'Shortcut: ?', run: () => openShortcutsModal() },
    ];
  }

  function updateCmdSelection(delta) {
    const n = STATE.cmdItems.length;
    if (!n) return;
    STATE.cmdActiveIdx = (STATE.cmdActiveIdx + delta + n) % n;
    const rows = document.querySelectorAll('#globalSearchResults .search-result-item');
    rows.forEach((r, i) => {
      const act = i === STATE.cmdActiveIdx;
      r.classList.toggle('is-active', act);
      if (act) r.scrollIntoView({ block: 'nearest' });
    });
  }

  function runActiveCommand() {
    const item = STATE.cmdItems[STATE.cmdActiveIdx];
    if (!item) return;
    closeGlobalSearch();
    item.run();
  }

  const SEARCH_NOISE_TOKENS = new Set(['direct', 'regular', 'plan', 'growth', 'option', 'fund', 'scheme', 'the', 'mf', 'of']);

  function normalizeSearchText(str) {
    return String(str == null ? '' : str)
      .toLowerCase()
      .replace(/\b(nifty|sensex|midcap|smallcap|microcap|midsmallcap|largemidcap|bse)(\d)/g, '$1 $2')
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function tokenizeFundQuery(rawQuery) {
    const norm = normalizeSearchText(rawQuery);
    if (!norm) return [];
    const all = norm.split(' ').filter(Boolean);
    const core = all.filter((t) => !SEARCH_NOISE_TOKENS.has(t));
    return core.length ? core : all;
  }

  const FUND_HAY_CACHE = new WeakMap();

  function buildFundSearchHaystack(f) {
    if (!f) return '';
    const cached = FUND_HAY_CACHE.get(f);
    if (cached !== undefined) return cached;
    const base = normalizeSearchText(`${f.name || ''} ${f.amc || ''} ${f.category || ''} ${f.style || ''} ${f.plan || 'direct plan growth option'} ${f.code || ''} ${f.isin || ''}`);
    const extras = [];
    if (base.includes('parag parikh') || base.includes('ppfas')) extras.push('ppfas parag parikh pp');
    if (base.includes('aditya birla')) extras.push('absl birla');
    if (base.includes('icici prudential')) extras.push('icici pru');
    if (base.includes('motilal oswal')) extras.push('motilal mo');
    if (base.includes('baroda bnp')) extras.push('bnp');
    if (base.includes('nippon india')) extras.push('reliance nippon');
    if (base.includes('bandhan')) extras.push('idfc');
    if (base.includes('large midcap') || base.includes('largemidcap')) extras.push('large and mid cap largemidcap');
    if (base.includes('mid smallcap') || base.includes('midsmallcap')) extras.push('mid and small cap midsmallcap');
    if (base.includes('midcap')) extras.push('mid cap');
    else if (base.includes('mid cap')) extras.push('midcap');
    if (base.includes('smallcap')) extras.push('small cap');
    else if (base.includes('small cap')) extras.push('smallcap');
    if (base.includes('largecap')) extras.push('large cap');
    else if (base.includes('large cap')) extras.push('largecap');
    if (base.includes('flexicap')) extras.push('flexi cap');
    else if (base.includes('flexi cap')) extras.push('flexicap');
    if (base.includes('multicap')) extras.push('multi cap');
    else if (base.includes('multi cap')) extras.push('multicap');
    if (base.includes('bluechip')) extras.push('blue chip');
    else if (base.includes('blue chip')) extras.push('bluechip');
    if (base.includes('nifty index fund')) extras.push('nifty 50');
    const result = extras.length ? `${base} ${extras.join(' ')}` : base;
    FUND_HAY_CACHE.set(f, result);
    return result;
  }

  // Bounded Levenshtein distance for typo-tolerant "Did you mean?" suggestions (only used on 0 exact matches)
  function editDistance(a, b, maxDist) {
    if (a === b) return 0;
    const al = a.length;
    const bl = b.length;
    if (Math.abs(al - bl) > maxDist) return maxDist + 1;
    let prev = new Array(bl + 1);
    let curr = new Array(bl + 1);
    for (let j = 0; j <= bl; j++) prev[j] = j;
    for (let i = 1; i <= al; i++) {
      curr[0] = i;
      let rowMin = i;
      const ca = a.charCodeAt(i - 1);
      for (let j = 1; j <= bl; j++) {
        const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
        let v = prev[j - 1] + cost;
        if (prev[j] + 1 < v) v = prev[j] + 1;
        if (curr[j - 1] + 1 < v) v = curr[j - 1] + 1;
        curr[j] = v;
        if (v < rowMin) rowMin = v;
      }
      if (rowMin > maxDist) return maxDist + 1;
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }
    return prev[bl];
  }

  function scoreFundQuery(f, rawQuery) {
    const normQ = normalizeSearchText(rawQuery);
    if (!normQ) return 1;
    const codeNorm = normalizeSearchText(f.code);
    const isinNorm = normalizeSearchText(f.isin);
    if (normQ === codeNorm || (isinNorm && normQ === isinNorm)) return 1000;
    const tokens = tokenizeFundQuery(rawQuery);
    if (!tokens.length) return 1;
    const hay = buildFundSearchHaystack(f);
    for (let i = 0; i < tokens.length; i++) {
      if (!hay.includes(tokens[i])) return 0;
    }
    const nameNorm = normalizeSearchText(f.name);
    const corePhrase = tokens.join(' ');
    let score = 100;
    if (nameNorm === corePhrase) score += 400;
    else if (nameNorm.startsWith(corePhrase)) score += 250;
    else if (nameNorm.includes(corePhrase)) score += 160;
    else if (tokens.every((t) => nameNorm.includes(t))) score += 120;
    if (f.status === 'active') score += 20;
    return score;
  }

  function matchesFundQuery(f, rawQuery) {
    return scoreFundQuery(f, rawQuery) > 0;
  }

  function matchesTextQuery(text, rawQuery) {
    const normQ = normalizeSearchText(rawQuery);
    if (!normQ) return true;
    const hay = normalizeSearchText(text);
    return normQ.split(' ').every((t) => hay.includes(t));
  }

  function renderGlobalSearchResults(rawQ) {
    const ds = STATE.dataset;
    const listEl = $('globalSearchResults');
    const metaEl = $('globalSearchMeta');
    if (!ds || !listEl) return;
    const q = (rawQ || '').trim();

    const allActions = getCommandPaletteActions();
    const matchedActions = q
      ? allActions.filter((a) => matchesTextQuery(`${a.title} ${a.sub}`, q)).slice(0, 6)
      : allActions.slice(0, 6);

    let totalMatchedFunds = 0;
    let matchedFunds = [];
    if (q) {
      const scored = [];
      for (let i = 0; i < ds.funds.length; i++) {
        const f = ds.funds[i];
        const sc = scoreFundQuery(f, q);
        if (sc > 0) scored.push({ f, sc });
      }
      scored.sort((a, b) => (b.sc - a.sc) || a.f.name.localeCompare(b.f.name));
      totalMatchedFunds = scored.length;
      matchedFunds = scored.slice(0, 20).map((x) => x.f);
    } else {
      matchedFunds = ds.funds.filter((f) => f.status === 'active').slice(0, 8);
      totalMatchedFunds = matchedFunds.length;
    }

    STATE.cmdItems = [];
    STATE.cmdActiveIdx = 0;
    const nodes = [];

    if (matchedActions.length) {
      nodes.push(el('div', { class: 'cmd-group-head' }, 'COMMANDS & QUICK ACTIONS'));
      for (const a of matchedActions) {
        const idx = STATE.cmdItems.length;
        STATE.cmdItems.push({ run: a.run });
        nodes.push(el('div', {
          class: `search-result-item${idx === 0 ? ' is-active' : ''}`,
          onmouseenter: () => { STATE.cmdActiveIdx = idx; updateCmdSelection(0); },
          onclick: () => { closeGlobalSearch(); a.run(); },
        }, [
          el('div', { style: { minWidth: '0' } }, [
            el('div', { class: 'fund-cell-name' }, a.title),
            el('div', { class: 'fund-cell-sub' }, a.sub),
          ]),
          el('span', { class: 'meta-tag' }, 'RUN ↵'),
        ]));
      }
    }

    if (matchedFunds.length) {
      nodes.push(el('div', { class: 'cmd-group-head' }, q ? 'MATCHING SCHEMES (DIRECT-GROWTH)' : 'SCHEMES (DIRECT-GROWTH)'));
      for (const f of matchedFunds) {
        const idx = STATE.cmdItems.length;
        const fee = fmtFundFeeShort(f);
        const run = () => openFundDrawer(f.code);
        STATE.cmdItems.push({ run });
        nodes.push(el('div', {
          class: `search-result-item${idx === 0 ? ' is-active' : ''}`,
          onmouseenter: () => { STATE.cmdActiveIdx = idx; updateCmdSelection(0); },
          onclick: () => { closeGlobalSearch(); run(); },
        }, [
          el('div', { style: { minWidth: '0' } }, [
            el('div', { class: 'fund-cell-name' }, f.name),
            el('div', { class: 'fund-cell-sub' }, `${f.category} · ${f.amc} · #${f.code} · ${f.terVerified === false ? 'Fee unverified' : `Fee ${fee.text}`}`),
          ]),
          el('span', { class: 'meta-tag' }, 'DOSSIER →'),
        ]));
      }
    }

    if (!nodes.length) {
      nodes.push(el('div', { class: 'micro-note', style: { padding: '12px 0' } }, 'No commands or schemes matched your search.'));
    }
    listEl.replaceChildren(...nodes);
    const schemeSummary = totalMatchedFunds > matchedFunds.length
      ? `${matchedFunds.length} of ${totalMatchedFunds} schemes shown`
      : `${matchedFunds.length} scheme${matchedFunds.length === 1 ? '' : 's'} shown`;
    metaEl.textContent = q
      ? `${matchedActions.length} command${matchedActions.length === 1 ? '' : 's'} · ${schemeSummary}. ↑/↓ to move, Enter to run.`
      : `Search ${ds.funds.length} Direct-Growth schemes or jump to any tool. ↑/↓ + Enter, Esc to close.`;
  }

  function openShortcutsModal() {
    const m = $('shortcutsModal');
    if (!m) return;
    m.classList.remove('hidden');
    activateFocusTrap(m);
    if ($('btnCloseShortcuts')) $('btnCloseShortcuts').focus();
  }

  function closeShortcutsModal() {
    const m = $('shortcutsModal');
    const wasOpen = m && !m.classList.contains('hidden');
    if (m) m.classList.add('hidden');
    if (wasOpen) releaseFocusTrap(true);
  }

  // ---------- Instant Plain-English Floating Tooltip ----------
  let fsTooltipEl = null;
  let fsTooltipTarget = null;

  function hideGlobalTooltip() {
    fsTooltipTarget = null;
    if (fsTooltipEl) fsTooltipEl.classList.add('hidden');
  }

  function showGlobalTooltip(target) {
    if (!target || !fsTooltipEl) return;
    const text = target.getAttribute('data-tip');
    if (!text) return;
    const title = target.getAttribute('data-tip-title') || '';
    const sub = target.getAttribute('data-tip-sub') || '';
    const parts = [];
    if (title) parts.push(el('div', { class: 'fs-tooltip-title' }, title));
    parts.push(el('div', null, text));
    if (sub) parts.push(el('div', { class: 'fs-tooltip-sub' }, sub));
    fsTooltipEl.replaceChildren(...parts);
    fsTooltipEl.classList.remove('hidden');
    fsTooltipTarget = target;

    const r = target.getBoundingClientRect();
    const tw = fsTooltipEl.offsetWidth || 260;
    const th = fsTooltipEl.offsetHeight || 64;
    const gap = 8;
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(10, Math.min(window.innerWidth - tw - 10, left));
    let top = r.top - th - gap;
    if (top < 10) top = Math.min(window.innerHeight - th - 10, r.bottom + gap);
    fsTooltipEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  }

  function initGlobalTooltip() {
    if (fsTooltipEl) return;
    fsTooltipEl = el('div', { id: 'fsTooltip', class: 'fs-tooltip hidden', role: 'tooltip' });
    document.body.appendChild(fsTooltipEl);

    document.addEventListener('pointerover', (e) => {
      if (e.pointerType === 'touch') return;
      const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (t) showGlobalTooltip(t);
    });
    document.addEventListener('pointerout', (e) => {
      if (!fsTooltipTarget) return;
      const rel = e.relatedTarget;
      if (!rel || !fsTooltipTarget.contains(rel)) {
        const next = rel && rel.closest ? rel.closest('[data-tip]') : null;
        if (next) showGlobalTooltip(next);
        else hideGlobalTooltip();
      }
    });
    document.addEventListener('focusin', (e) => {
      const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (t) showGlobalTooltip(t);
    });
    document.addEventListener('focusout', (e) => {
      if (fsTooltipTarget && (!e.relatedTarget || !fsTooltipTarget.contains(e.relatedTarget))) {
        hideGlobalTooltip();
      }
    });
    document.addEventListener('click', (e) => {
      const t = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
      if (!t) hideGlobalTooltip();
      else showGlobalTooltip(t);
    });
    document.addEventListener('scroll', hideGlobalTooltip, true);
    window.addEventListener('resize', hideGlobalTooltip);
  }

  function makeRatioChip(k, v, cls, tip) {
    const attrs = { class: `ratio-chip${tip ? ' has-tip' : ''}` };
    if (tip) {
      attrs.tabindex = '0';
      attrs['data-tip-title'] = k;
      attrs['data-tip'] = tip;
      attrs['aria-label'] = `${k}: ${v}. ${tip}`;
    }
    return el('div', attrs, [
      el('span', { class: 'ratio-chip-k' }, tip ? [k, el('span', { class: 'kv-tip-dot', 'aria-hidden': 'true' }, '?')] : k),
      el('span', { class: `ratio-chip-v${cls ? ' ' + cls : ''}` }, v),
    ]);
  }

  const AMFI_PORTFOLIO_URL = 'https://www.amfiindia.com/online-center/portfolio-disclosure';

  // Verified live official AMC portals across all 49 AMCs in the universe (checked Dec 2026).
  // Ordered so more specific names precede substrings (e.g. `quantum` before `quant`).
  const AMC_FACTSHEET_PORTALS = [
    ['ppfas', 'https://amc.ppfas.com/downloads/factsheet/'],
    ['parag parikh', 'https://amc.ppfas.com/downloads/factsheet/'],
    ['whiteoak', 'https://mf.whiteoakamc.com/resources/downloads/product-documents'],
    ['motilal oswal', 'https://www.motilaloswalmf.com/downloads/factsheets'],
    ['aditya birla', 'https://mutualfund.adityabirlacapital.com/forms-and-downloads/factsheets'],
    ['baroda bnp', 'https://www.barodabnpparibasmf.in/downloads/monthly-factsheet'],
    ['bajaj finserv', 'https://www.bajajamc.com/downloads'],
    ['mahindra manulife', 'https://www.mahindramanulife.com/downloads'],
    ['bank of india', 'https://www.boimf.in/investor-corner'],
    ['jio blackrock', 'https://www.jioblackrockamc.com/'],
    ['jm financial', 'https://www.jmfinancialmf.com/downloads'],
    ['canara robeco', 'https://www.canararobeco.com/'],
    ['franklin templeton', 'https://www.franklintempletonindia.com/downloads/fund-literature'],
    ['nippon india', 'https://mf.nipponindiaim.com/investor-service/downloads/factsheets'],
    ['mirae asset', 'https://www.miraeassetmf.co.in/downloads/factsheet'],
    ['icici prudential', 'https://www.icicipruamc.com/mutual-fund/all-funds'],
    ['wealth company', 'https://www.wealthcompanyamc.in/'],
    ['old bridge', 'https://www.oldbridgemf.com/'],
    ['angel one', 'https://www.angelonemf.com/'],
    ['360 one', 'https://www.360.one/asset/mutual-funds/home/'],
    ['quantum', 'https://www.quantumamc.com/downloads/'],
    ['quant', 'https://quantmutual.com/downloads/factsheet'],
    ['hdfc', 'https://www.hdfcfund.com/statutory-disclosure/factsheets'],
    ['sbi', 'https://www.sbimf.com/factsheets'],
    ['kotak', 'https://www.kotakmf.com/Information/forms-and-downloads'],
    ['uti', 'https://www.utimf.com/forms-and-downloads/'],
    ['axis', 'https://www.axismf.com/downloads'],
    ['tata', 'https://www.tatamutualfund.com/information-documents/factsheets'],
    ['dsp', 'https://www.dspim.com/downloads'],
    ['edelweiss', 'https://www.edelweissmf.com/downloads/factsheets'],
    ['bandhan', 'https://bandhanmutual.com/downloads/factsheets'],
    ['invesco', 'https://www.invescomutualfund.com/'],
    ['lic', 'https://www.licmf.com/downloads/factsheet'],
    ['sundaram', 'https://www.sundarammutual.com/Downloads'],
    ['hsbc', 'https://www.assetmanagement.hsbc.co.in/en/mutual-funds'],
    ['union', 'https://www.unionmf.com/'],
    ['pgim', 'https://www.pgimindia.com/mutual-funds/downloads'],
    ['iti', 'https://www.itiamc.com/downloads'],
    ['groww', 'https://www.growwmf.in/downloads/factsheet'],
    ['trust', 'https://www.trustmf.com/disclosures'],
    ['samco', 'https://www.samcomf.com/downloads'],
    ['helios', 'https://www.heliosmf.in/downloads'],
    ['shriram', 'https://www.shriramamc.in/'],
    ['nj', 'https://www.njmutualfund.com/downloads'],
    ['taurus', 'https://www.taurusmutualfund.com/'],
    ['navi', 'https://navi.com/mutual-fund/downloads/statutory-disclosure/'],
    ['unifi', 'https://unifimf.com/'],
    ['zerodha', 'https://www.zerodhacasefunds.com/resources/disclosures'],
    ['capitalmind', 'https://www.capitalmindmf.com/'],
    ['abakkus', 'https://www.abakkusmf.com/'],
  ];

  function cleanSchemeSlug(name) {
    return String(name || '')
      .toLowerCase()
      .replace(/\(.*?\)/g, ' ')
      .replace(/\b(direct|regular|plan|growth|option)\b/g, ' ')
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  // Exact scheme-page builders ONLY for AMCs where 100% of live schemes pass HTTP 200 with real scheme pages.
  const AMC_SCHEME_URL_BUILDERS = [
    ['whiteoak', (slug) => `https://mf.whiteoakamc.com/scheme/${slug}-direct-growth`],
    ['ppfas', (slug) => `https://amc.ppfas.com/schemes/${slug}/`],
    ['parag parikh', (slug) => `https://amc.ppfas.com/schemes/${slug}/`],
    ['motilal oswal', (slug) => `https://www.motilaloswalmf.com/mutual-funds/${slug}`],
  ];

  function matchesAmcKeyword(text, kw) {
    if (!text || !kw) return false;
    if (kw.length <= 4 && !kw.includes(' ')) {
      return new RegExp(`(^|[^a-z0-9])${kw}([^a-z0-9]|$)`).test(text);
    }
    return text.includes(kw);
  }

  function resolveAmcLinks(fund) {
    const amcLow = String((fund && fund.amc) || '').toLowerCase();
    const nameLow = String((fund && fund.name) || '').toLowerCase();
    let factsheetUrl = '';
    for (const [kw, url] of AMC_FACTSHEET_PORTALS) {
      if (matchesAmcKeyword(amcLow, kw)) { factsheetUrl = url; break; }
    }
    if (!factsheetUrl) {
      for (const [kw, url] of AMC_FACTSHEET_PORTALS) {
        if (matchesAmcKeyword(nameLow, kw)) { factsheetUrl = url; break; }
      }
    }
    const isFallbackAmfi = !factsheetUrl;
    if (!factsheetUrl) factsheetUrl = AMFI_PORTFOLIO_URL;

    let schemeUrl = '';
    if (fund && typeof fund.schemeUrl === 'string' && /^https:\/\//i.test(fund.schemeUrl)) {
      schemeUrl = fund.schemeUrl;
    } else if (fund && fund.name) {
      const slug = cleanSchemeSlug(fund.name);
      if (slug) {
        for (const [kw, build] of AMC_SCHEME_URL_BUILDERS) {
          if (matchesAmcKeyword(amcLow, kw) || matchesAmcKeyword(nameLow, kw)) {
            schemeUrl = build(slug);
            break;
          }
        }
      }
    }

    let amcHost = '';
    try { amcHost = new URL(factsheetUrl).hostname; } catch (_) {}
    const searchUrl = !schemeUrl && !isFallbackAmfi && amcHost && fund && fund.name
      ? `https://www.google.com/search?q=${encodeURIComponent(`site:${amcHost} "${fund.name}"`)}`
      : '';
    return { schemeUrl, factsheetUrl, searchUrl, amcHost, isFallbackAmfi };
  }

  function resolveAmcFactsheetUrl(amc, schemeName) {
    return resolveAmcLinks({ amc, name: schemeName }).factsheetUrl;
  }

  // ---------- Direct Investment Link Resolver (Groww — Zero Affiliate / Zero Referral) ----------
  function normalizeGrowwName(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/\(.*?\)/g, ' ')
      .replace(/\b(direct|regular|plan|growth|option|idcw|dividend|fund|scheme)\b/g, ' ')
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function cleanGrowwSearchName(name) {
    return String(name || '')
      .replace(/\s*[-–—]\s*(direct|regular).*$/i, '')
      .replace(/\b(direct|regular|plan|growth|option)\b/gi, ' ')
      .replace(/[-–—\s]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function buildGrowwSchemeUrl(slug) {
    return `https://groww.in/mutual-funds/${encodeURIComponent(String(slug || '').trim())}`;
  }

  function resolveGrowwLink(fund) {
    const code = String((fund && fund.code) || '').trim();
    const name = String((fund && fund.name) || '').trim();

    // 1. Pre-attached verified slug from R2 AMFI sync
    if (fund && typeof fund.growwSlug === 'string' && fund.growwSlug.trim()) {
      const slug = fund.growwSlug.trim();
      return { url: buildGrowwSchemeUrl(slug), slug, exact: true };
    }
    // 2. Exact AMFI scheme_code lookup in groww-map.json
    if (code && STATE.growwMap[code]) {
      const slug = STATE.growwMap[code];
      return { url: buildGrowwSchemeUrl(slug), slug, exact: true };
    }
    // 3. Cached live lookup from /api/mf?groww=...
    if (code && STATE.growwLiveCache[code]) {
      const slug = STATE.growwLiveCache[code];
      return { url: buildGrowwSchemeUrl(slug), slug, exact: true };
    }
    // 4. Normalized scheme-name match against Groww catalog slugs
    const norm = normalizeGrowwName(name);
    if (norm && STATE.growwByName[norm]) {
      const slug = STATE.growwByName[norm];
      return { url: buildGrowwSchemeUrl(slug), slug, exact: true };
    }
    // 5. Graceful fallback to Groww search so no fund ever produces a 404 link
    const q = cleanGrowwSearchName(name) || code || 'mutual funds';
    return { url: `https://groww.in/search?q=${encodeURIComponent(q)}`, slug: '', exact: false };
  }

  const growwPendingLookups = new Map();
  function hydrateGrowwAnchor(anchorEl, fund, exactLabel) {
    if (!anchorEl || !fund) return;
    const code = String(fund.code || '').trim();
    if (!/^\d{4,8}$/.test(code)) return; // Only query live API for real numeric AMFI codes
    if (Object.prototype.hasOwnProperty.call(STATE.growwLiveCache, code)) return;

    const cleanName = cleanGrowwSearchName(fund.name || '');
    let req = growwPendingLookups.get(code);
    if (!req) {
      req = fetch(`/api/mf?groww=${encodeURIComponent(code)}&name=${encodeURIComponent(cleanName)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          const slug = d && typeof d.slug === 'string' ? d.slug.trim() : '';
          STATE.growwLiveCache[code] = slug;
          return slug;
        })
        .catch(() => {
          STATE.growwLiveCache[code] = '';
          return '';
        })
        .finally(() => growwPendingLookups.delete(code));
      growwPendingLookups.set(code, req);
    }
    req.then((slug) => {
      if (!slug) return;
      anchorEl.href = buildGrowwSchemeUrl(slug);
      if (exactLabel) anchorEl.textContent = exactLabel;
      anchorEl.title = `Open ${fund.name} Direct Growth on Groww`;
    });
  }

  function refreshVisibleGrowwLinks() {
    document.querySelectorAll('a[data-groww-code]').forEach((a) => {
      const code = a.getAttribute('data-groww-code') || '';
      const name = a.getAttribute('data-groww-name') || '';
      const lbl = a.getAttribute('data-groww-label') || '';
      const dsFund = STATE.dataset && STATE.dataset.funds ? STATE.dataset.funds.find((f) => String(f.code) === code) : null;
      const g = resolveGrowwLink(dsFund || { code, name });
      if (g.exact) {
        a.href = g.url;
        if (lbl) a.textContent = lbl;
        a.title = `Open ${name || code} Direct Growth on Groww`;
      } else if (dsFund) {
        hydrateGrowwAnchor(a, dsFund, lbl);
      }
    });
  }

  async function loadGrowwMap() {
    const urls = ['/api/universe?file=groww-map.json', 'data/groww-map.json', `${PUBLIC_R2_BASE}/groww-map.json`];
    for (const u of urls) {
      try {
        const resp = await fetch(u, { cache: 'default' });
        if (!resp.ok) continue;
        const payload = await resp.json();
        const byCode = payload && payload.byCode && typeof payload.byCode === 'object' ? payload.byCode : null;
        if (byCode && Object.keys(byCode).length >= 50) {
          STATE.growwMap = byCode;
          const byName = {};
          for (const slug of Object.values(byCode)) {
            if (typeof slug !== 'string' || !slug) continue;
            const norm = normalizeGrowwName(slug.replace(/-/g, ' '));
            if (norm && !byName[norm]) byName[norm] = slug;
          }
          STATE.growwByName = byName;
          STATE.growwMapLoaded = true;
          refreshVisibleGrowwLinks();
          return;
        }
      } catch (_) {}
    }
    STATE.growwMapLoaded = true;
  }

  // ---------- Accessibility Focus Trap, Honest Input Validation & Helpers ----------
  let activeTrapCleanup = null;
  let lastTriggerBeforeModal = null;

  function activateFocusTrap(containerEl) {
    releaseFocusTrap(false);
    if (!containerEl) return;
    lastTriggerBeforeModal = document.activeElement;
    const focusableSel = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const onKeyDown = (e) => {
      if (e.key !== 'Tab') return;
      const nodes = Array.from(containerEl.querySelectorAll(focusableSel)).filter(
        (el) => el.offsetParent !== null && !el.closest('.hidden')
      );
      if (!nodes.length) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !containerEl.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !containerEl.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    activeTrapCleanup = () => document.removeEventListener('keydown', onKeyDown, true);
  }

  function releaseFocusTrap(restoreFocus = true) {
    if (activeTrapCleanup) {
      activeTrapCleanup();
      activeTrapCleanup = null;
    }
    if (restoreFocus && lastTriggerBeforeModal && typeof lastTriggerBeforeModal.focus === 'function') {
      try { lastTriggerBeforeModal.focus(); } catch (_) {}
      lastTriggerBeforeModal = null;
    }
  }

  function readValidatedAmount(inputEl, errEl, minVal, fallbackVal, label, syncField = false) {
    if (!inputEl) return fallbackVal;
    const rawStr = String(inputEl.value || '').trim();
    const num = parseFloat(rawStr);
    const invalid = !rawStr || !Number.isFinite(num) || num < minVal;
    if (invalid) {
      const clamped = Number.isFinite(num) && num > 0 ? Math.max(minVal, Math.round(num)) : fallbackVal;
      inputEl.classList.add('input-invalid');
      if (errEl) {
        errEl.textContent = `${label} must be at least ${fmtInr(minVal)} — ${syncField ? 'adjusted to' : 'using'} ${fmtInr(clamped)}.`;
        errEl.classList.remove('hidden');
      }
      if (syncField) {
        inputEl.value = String(clamped);
        inputEl.classList.remove('input-invalid');
        if (errEl) {
          // Keep the adjustment notice visible briefly even across the immediate re-render
          errEl.dataset.holdUntil = String(Date.now() + 4000);
        }
      }
      return clamped;
    }
    inputEl.classList.remove('input-invalid');
    if (errEl) {
      const holdUntil = Number(errEl.dataset.holdUntil || 0);
      if (Date.now() > holdUntil) {
        errEl.textContent = '';
        errEl.classList.add('hidden');
      }
    }
    return num;
  }

  function renderAccessibleTable(detailsEl, headers, rows) {
    if (!detailsEl) return;
    if (!rows || !rows.length) {
      detailsEl.classList.add('hidden');
      return;
    }
    detailsEl.classList.remove('hidden');
    const wrap = detailsEl.querySelector('.table-scroll');
    if (!wrap) return;
    wrap.innerHTML = `
      <table class="data-table">
        <thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>
    `;
  }

  function fmtMonthYear(iso) {
    if (!iso || iso.length < 7) return '';
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const yr = iso.slice(0, 4);
    const mo = parseInt(iso.slice(5, 7), 10);
    return mo >= 1 && mo <= 12 ? `${months[mo - 1]} ${yr}` : iso.slice(0, 7);
  }

  const SUBSTYLE_BUCKETS = {
    'Large Cap': ['Active Large Cap', 'Nifty 50 Index', 'BSE Sensex Index', 'Nifty Next 50', 'Nifty 100 / Factor'],
    'Flexi Cap': ['Flexi Cap', 'Large & Mid Cap', 'Multi Cap', 'Value / Contra', 'Focused', 'Broad / Factor Index'],
    'Mid Cap': ['Active Mid Cap', 'Midcap 150 Index', 'Other Midcap Index'],
    'Small Cap': ['Active Small Cap', 'Smallcap 250 Index', 'Other Smallcap Index'],
    'Hybrid / BAF': ['Aggressive Hybrid', 'BAF / Dynamic', 'Multi Asset', 'Equity Savings'],
    'Short Duration Debt': ['Short Duration', 'Ultra Short / Low', 'Money Market', 'Corporate Bond', 'Banking & PSU'],
    'Liquid & Arbitrage': ['Arbitrage', 'Liquid', 'Overnight'],
  };

  function resolveSubStyle(fund) {
    const hay = normalizeSearchText(`${fund.style || ''} ${fund.name || ''}`);
    if (fund.category === 'Large Cap') {
      if (!fund.isIndex) return 'Active Large Cap';
      if (hay.includes('nifty next 50')) return 'Nifty Next 50';
      if (hay.includes('sensex')) return 'BSE Sensex Index';
      if (hay.includes('equal weight') || hay.includes('factor') || hay.includes('quality') || hay.includes('low vol') || hay.includes('momentum') || hay.includes('value 20') || hay.includes('nifty 100') || hay.includes('bse 100')) return 'Nifty 100 / Factor';
      return 'Nifty 50 Index';
    }
    if (fund.category === 'Flexi Cap') {
      if (fund.isIndex) return 'Broad / Factor Index';
      if (hay.includes('large and mid') || hay.includes('large midcap') || hay.includes('largemidcap')) return 'Large & Mid Cap';
      if (hay.includes('multi cap') || hay.includes('multicap')) return 'Multi Cap';
      if (hay.includes('value') || hay.includes('contra')) return 'Value / Contra';
      if (hay.includes('focused')) return 'Focused';
      return 'Flexi Cap';
    }
    if (fund.category === 'Mid Cap') {
      if (!fund.isIndex) return 'Active Mid Cap';
      if (hay.includes('midcap 150') && !hay.includes('momentum') && !hay.includes('quality') && !hay.includes('factor')) return 'Midcap 150 Index';
      return 'Other Midcap Index';
    }
    if (fund.category === 'Small Cap') {
      if (!fund.isIndex) return 'Active Small Cap';
      if (hay.includes('smallcap 250') && !hay.includes('momentum') && !hay.includes('quality') && !hay.includes('factor')) return 'Smallcap 250 Index';
      return 'Other Smallcap Index';
    }
    if (fund.category === 'Hybrid / BAF') {
      if (hay.includes('equity savings')) return 'Equity Savings';
      if (hay.includes('multi asset')) return 'Multi Asset';
      if (hay.includes('balanced advantage') || hay.includes('dynamic asset') || hay.includes('baf')) return 'BAF / Dynamic';
      return 'Aggressive Hybrid';
    }
    if (fund.category === 'Short Duration Debt') {
      if (hay.includes('banking') && hay.includes('psu')) return 'Banking & PSU';
      if (hay.includes('corporate bond')) return 'Corporate Bond';
      if (hay.includes('money market')) return 'Money Market';
      if (hay.includes('ultra short') || hay.includes('low duration')) return 'Ultra Short / Low';
      return 'Short Duration';
    }
    if (fund.category === 'Liquid & Arbitrage') {
      if (hay.includes('arbitrage') || fund.taxClass === 'equity') return 'Arbitrage';
      if (hay.includes('overnight')) return 'Overnight';
      return 'Liquid';
    }
    return '';
  }

  function fmtFundFeeShort(fund) {
    if (fund.terVerified === false) return { text: '—', title: 'Fee could not be verified from scheme disclosures' };
    const hasBer = Number.isFinite(fund.ber) && fund.ber > 0;
    if (hasBer) {
      const diverged = Math.abs((fund.ter || 0) - fund.ber) >= 0.05;
      return {
        text: diverged ? `${fund.ber.toFixed(2)}% BER` : `${fund.ber.toFixed(2)}%`,
        title: `SEBI 2026 Base Expense Ratio (BER): ${fund.ber.toFixed(2)}% | Total TER (incl. brokerage & STT/GST): ${fund.ter.toFixed(2)}%${Number.isFinite(fund.regTer) ? ` | Regular TER: ${fund.regTer.toFixed(2)}%` : ''}`,
      };
    }
    return { text: `${fund.ter.toFixed(2)}%`, title: `Direct Plan TER: ${fund.ter.toFixed(2)}%` };
  }

  function exportScreenerCsv() {
    const rows = STATE.lastFilteredScreener || [];
    if (!rows.length) return;
    // Neutralize CSV formula injection (=, +, -, @, tab, CR) while keeping plain signed numbers/percentages intact
    const csvCell = (v) => {
      let s = String(v == null ? '' : v);
      if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?%?$/.test(s)) {
        s = `'${s}`;
      }
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const headers = [
      'AMFI Code', 'ISIN', 'Scheme Name', 'AMC', 'Category', 'Sub-Style', 'Status',
      'Score (0-100)', 'Direct BER (%)', 'Direct Total TER (%)', 'Regular TER (%)', 'Reg-Dir Spread (%)', 'AUM (Cr)',
      'Roll 3Y Beat (%)', 'Roll 3Y Median (%)', 'Worst 3Y (%)', 'Roll 3Y IQR (%)', 'Roll 3Y >=12% (%)',
      'Roll 5Y Median (%)', 'Roll 5Y Beat (%)',
      'Sharpe (5Y)', 'Sortino (5Y)', 'Calmar (5Y)', 'Martin UPI (5Y)', 'Pain Ratio', 'Omega Ratio',
      'Treynor (%)', 'M2 Alpha (%)', 'Jensen Alpha (%)', 'Info Ratio', 'Tracking Error (%)', 'Beta', 'R2 vs TRI',
      'Upside Capture (%)', 'Downside Capture (%)', 'Capture Ratio', 'Batting Avg (%)',
      'Ann Vol (%)', 'Current DD (%)', 'Max DD 5Y (%)', 'Max DD Full (%)', 'Max Recovery (mo)',
      'Ulcer Index', 'Pain Index (%)', 'VaR 95% (%)', 'CVaR 95% (%)', 'Tail Ratio',
      'Trail 1Y (%)', 'Trail 3Y (%)', 'Trail 5Y (%)', 'Since Inception (%)', 'Mom 12-1 (%)', 'Flags',
    ];
    const p1 = (x) => (Number.isFinite(x) ? (x * 100).toFixed(2) : '');
    const n2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : '');
    const lines = [headers.map(csvCell).join(',')];
    for (const r of rows) {
      const f = r.fund;
      const m = r.metrics;
      const flags = [];
      if (f.isIndex) flags.push('Direct Index');
      if (f.status !== 'active') flags.push(f.status);
      if (m.isClosetIndexer) flags.push('Closet Indexer');
      if (m.aumCapacityFlag !== 'Healthy') flags.push(m.aumCapacityFlag);
      if (m.creditEvents && m.creditEvents.length) flags.push('Credit Event');
      if (m.insufficientHistory) flags.push('<3Y History');
      lines.push([
        f.code, f.isin || '', f.name, f.amc, f.category, resolveSubStyle(f) || f.style || '', f.status,
        (r.score * 100).toFixed(0),
        f.terVerified === false ? '' : (Number.isFinite(f.ber) ? f.ber.toFixed(2) : f.ter.toFixed(2)),
        f.terVerified === false ? '' : f.ter.toFixed(2),
        Number.isFinite(f.regTer) ? f.regTer.toFixed(2) : '',
        Number.isFinite(m.commissionSpread) ? m.commissionSpread.toFixed(2) : '',
        f.aumCr > 0 ? Math.round(f.aumCr) : '',
        m.roll3Y && Number.isFinite(m.roll3Y.beatRatePct) ? m.roll3Y.beatRatePct.toFixed(1) : '',
        m.roll3Y ? p1(m.roll3Y.median) : '', m.roll3Y ? p1(m.roll3Y.min) : '',
        m.roll3Y ? p1(m.roll3Y.iqr) : '', m.roll3Y && Number.isFinite(m.roll3Y.pctAbove12) ? m.roll3Y.pctAbove12.toFixed(1) : '',
        m.roll5Y ? p1(m.roll5Y.median) : '', m.roll5Y && Number.isFinite(m.roll5Y.beatRatePct) ? m.roll5Y.beatRatePct.toFixed(1) : '',
        n2(m.sharpe), n2(m.sortino), n2(m.calmar), n2(m.martinRatio), n2(m.painRatio), n2(m.omegaRatio),
        p1(m.treynor), p1(m.mSquaredAlpha), p1(m.jensenAlpha), n2(m.infoRatio), p1(m.trackingError), n2(m.beta),
        Number.isFinite(m.rSquared) ? m.rSquared.toFixed(3) : '',
        Number.isFinite(m.upsideCapture) ? m.upsideCapture.toFixed(1) : '',
        Number.isFinite(m.downsideCapture) ? m.downsideCapture.toFixed(1) : '',
        n2(m.captureRatio), Number.isFinite(m.battingAvgPct) ? m.battingAvgPct.toFixed(1) : '',
        p1(m.annVol), p1(m.currentDD), p1(m.maxDD), p1(m.fullMaxDD),
        Number.isFinite(m.maxRecoveryMonths) ? Math.round(m.maxRecoveryMonths) : '',
        n2(m.ulcerIndex), p1(m.painIndex), p1(m.var95), p1(m.cvar95), n2(m.tailRatio),
        p1(m.trail1Y), p1(m.trail3Y), p1(m.trail5Y), p1(m.sinceInception), p1(m.mom12Skip1),
        flags.join(' | ') || 'Clean Active',
      ].map(csvCell).join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const slug = (STATE.screenerCategory === ALL_CATEGORIES_ID ? 'all-categories' : STATE.screenerCategory || 'funds').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    a.href = url;
    a.download = `fundscope-${slug}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function copyScreenerMarkdown(btn) {
    const rows = (STATE.lastFilteredScreener || []).slice(0, 30);
    if (!rows.length) return;
    const cols = getScreenerColumns(STATE.screenerColView);
    const head = `| Scheme | ${cols.map((c) => c.label).join(' | ')} |`;
    const sep = `|---|${cols.map(() => '---:').join('|')}|`;
    const body = rows.map((r) => `| ${r.fund.name.replace(/\|/g, '/')} | ${cols.map((c) => c.text(r).replace(/\|/g, '/')).join(' | ')} |`);
    copyTextWithFeedback([head, sep, ...body].join('\n'), btn, 'Copied MD!');
  }

  function getPeerMetricsList(categoryId) {
    const ds = STATE.dataset;
    if (!ds) return [];
    const catMeta = ds.categories.find((c) => c.id === categoryId);
    if (!catMeta) return [];
    const bench = ds.benchmarks[catMeta.benchmarkId];
    const lastIdx = ds.dates.length - 1;
    return ds.funds
      .filter((f) => f.category === categoryId && f.status === 'active')
      .map((f) => E.computeFundMetrics(f, bench.navs, ds.dates, lastIdx))
      .filter(Boolean);
  }

  function renderDrawerTabContent(ctx) {
    const { ds, fund, catMeta, bench, m, lastIdx, panel } = ctx;
    if (!panel) return;
    const taxDesc = fund.taxClass === 'equity' ? 'Equity (20% STCG / 12.5% LTCG)' : 'Debt (Marginal Income Slab)';
    const exitDesc = fund.exitLoadNote
      ? fund.exitLoadNote
      : Number.isFinite(fund.exitLoadPct)
        ? (fund.exitLoadPct > 0 ? `${fund.exitLoadPct}% if < ${fund.exitLoadMonths || 12}m` : 'Nil')
        : fund.isIndex
          ? 'Nil (typical Direct Index)'
          : catMeta && catMeta.exitLoadPct > 0
            ? `${catMeta.exitLoadPct}% if < ${catMeta.exitLoadMonths}m`
            : 'Nil';
    const histSpan = fund.launchDate ? `${fund.launchDate.slice(0, 7)} → ${(fund.endDate || ds.dates[lastIdx]).slice(0, 7)}` : '—';
    const kv = (k, v, cls, small, tip, tipSub) => {
      const attrs = { class: `drawer-kv${tip ? ' has-tip' : ''}` };
      if (tip) {
        attrs.tabindex = '0';
        attrs['data-tip-title'] = k;
        attrs['data-tip'] = tip;
        if (tipSub) attrs['data-tip-sub'] = tipSub;
        attrs['aria-label'] = `${k}: ${v}. ${tip}${tipSub ? ' ' + tipSub : ''}`;
      }
      return el('div', attrs, [
        el('span', { class: 'drawer-kv-k' }, tip ? [k, el('span', { class: 'kv-tip-dot', 'aria-hidden': 'true' }, '?')] : k),
        el('span', { class: `drawer-kv-v${cls ? ' ' + cls : ''}`, style: small ? { fontSize: '11.5px' } : null }, v),
      ]);
    };

    if (STATE.drawerTab === 'overview') {
      const nodes = [];
      const curDd = fund.daily && Number.isFinite(fund.daily.pctFromATH)
        ? fund.daily.pctFromATH
        : (m ? m.currentDD : NaN);

      if (fund.daily && Number.isFinite(fund.daily.latestNav)) {
        const d = fund.daily;
        const dayChgStr = Number.isFinite(d.dayChangePct)
          ? `${d.dayChangePct >= 0 ? '+' : ''}${d.dayChangePct.toFixed(2)}%`
          : '—';
        const dayChgCls = Number.isFinite(d.dayChangePct)
          ? (d.dayChangePct >= 0 ? 'val-pos' : 'val-neg')
          : '';
        const fmtDecPct = (x) => fmtPct(x, 1, true);
        nodes.push(el('div', { class: 'drawer-kv-grid', style: { marginBottom: '12px' } }, [
          kv(`NAV (${d.latestNavDate || 'Latest'})`, `₹${d.latestNav.toFixed(2)} (${dayChgStr})`, dayChgCls, true,
            'Price of one unit of this fund (after daily fees) and its 1-day change.',
            'A lower NAV does NOT mean a cheaper or better fund — returns depend on % growth.'),
          kv('1M / 3M / 6M', `${fmtDecPct(d.ret1M)} / ${fmtDecPct(d.ret3M)} / ${fmtDecPct(d.ret6M)}`, '', true,
            'Recent short-term total % return over the last 1, 3, and 6 months.',
            'Too short to judge skill — use the 3-year rolling numbers below instead.'),
          kv('YTD / Off 52W High', `${fmtDecPct(d.retYTD)} / ${fmtDecPct(d.pctFrom52WHigh)}`, '', true,
            'Return since January 1 this year, and how far the NAV sits below its highest price in the past 1 year.'),
        ]));
      } else if (Number.isFinite(curDd)) {
        const isDip = curDd <= -0.05;
        nodes.push(el('div', { style: { marginBottom: '10px', display: 'flex', gap: '8px', flexWrap: 'wrap' } }, [
          el('span', { class: `badge ${isDip ? 'badge-amber' : 'badge-green'}` },
            curDd > -0.005 ? 'At All-Time Monthly Peak' : `${(curDd * 100).toFixed(1)}% off peak (${(m && m.currentUnderwaterMonths) || 0}m underwater)`
          ),
          ...(Number.isFinite(fund.berChangeBps) && Math.abs(fund.berChangeBps) >= 2
            ? [el('span', { class: `badge ${fund.berChangeBps > 0 ? 'badge-red' : 'badge-green'}` }, `BER ${fund.berChangeBps > 0 ? '+' : ''}${Math.round(fund.berChangeBps)} bps`)]
            : []),
        ]));
      }

      const hasBerSplit = fund.terVerified !== false && Number.isFinite(fund.ber) && fund.ber > 0 && Math.abs(fund.ter - fund.ber) >= 0.05;
      const terLabel = fund.terVerified === false
        ? 'Unverified'
        : hasBerSplit
          ? `${fund.ber.toFixed(2)}% BER (${fund.ter.toFixed(2)}% Total)`
          : `${fund.ter.toFixed(2)}%${fund.terAsOf ? ` (${fund.terAsOf})` : ''}`;
      const aumDelta = Number.isFinite(fund.aumChangePct) && Math.abs(fund.aumChangePct) >= 1
        ? ` (${fund.aumChangePct > 0 ? '+' : ''}${fund.aumChangePct.toFixed(0)}%)`
        : '';
      const aumLabel = fund.aumCr > 0
        ? `₹${fund.aumCr.toLocaleString('en-IN')} Cr${aumDelta}`
        : 'Not available';

      nodes.push(el('div', null, [
        el('div', { class: 'eyebrow-inline', style: { marginBottom: '8px' } }, 'FUND FUNDAMENTALS & STRUCTURE'),
        el('div', { class: 'drawer-kv-grid' }, [
          kv(hasBerSplit ? 'Direct BER / Total TER' : 'Direct TER', terLabel, '', hasBerSplit,
            'Yearly fee deducted automatically inside the fund NAV (you never pay a separate bill). Lower is better.',
            hasBerSplit ? `BER (${fund.ber.toFixed(2)}%) is the core AMC fee; Total TER (${fund.ter.toFixed(2)}%) also includes trading brokerage, STT & GST.` : ''),
          kv('Fund Size (AUM)', aumLabel, '', Boolean(aumDelta),
            'Total money invested by all investors in this scheme. Very tiny funds can be less steady; mega Small/Mid-Cap funds can lose agility.'),
          kv('Style / Mandate', fund.style || fund.category, '', true,
            'SEBI rulebook category defining where the fund manager is allowed to invest (large, mid, small stocks, debt, or arbitrage).'),
          kv('Tax Treatment', taxDesc, '', true,
            fund.taxClass === 'equity'
              ? 'Taxed as equity: 20% on gains sold within 12 months; 12.5% on gains after 12 months (first ₹1.25L/FY across all equity is tax-free).'
              : 'Taxed as debt: gains are added to your income and taxed at your income-tax slab rate regardless of holding period.'),
          kv('Exit Load', exitDesc, '', true,
            'One-time small penalty charged only if you withdraw units before the stated waiting period (nil after that).'),
          kv('Tracked History', histSpan, '', true,
            'Date range of monthly Direct-Growth NAV data used to compute the ratios below. Longer histories cover more market cycles.'),
        ]),
      ]));

      // SEBI 2026 4-part fee stacked bar (BER / Brokerage / Tx / Levies)
      if (fund.terVerified !== false && Number.isFinite(fund.ter) && fund.ter > 0 && Number.isFinite(fund.ber)) {
        const ber = Math.max(0, fund.ber);
        const brok = Math.max(0, Number(fund.brokerage) || 0);
        const tx = Math.max(0, Number(fund.txCost) || 0);
        const lev = Math.max(0, Number(fund.levies) || 0);
        const other = Math.max(0, fund.ter - ber - brok - tx - lev);
        const parts = [
          { label: 'BER (AMC)', val: ber, color: 'var(--accent)' },
          ...(brok > 0.004 ? [{ label: 'Brokerage', val: brok, color: 'var(--amber)' }] : []),
          ...(tx > 0.004 ? [{ label: 'Tx / STT', val: tx, color: 'var(--red)' }] : []),
          ...(lev > 0.004 ? [{ label: 'GST / Levies', val: lev, color: 'var(--teal)' }] : []),
          ...(other > 0.01 ? [{ label: 'STT / Brok. / Levies', val: other, color: 'var(--amber)' }] : []),
        ];
        if (parts.length > 1) {
          const tot = parts.reduce((s, p) => s + p.val, 0) || 1;
          nodes.push(el('div', { class: 'fee-stack-wrap' }, [
            el('div', { class: 'eyebrow-inline' }, `SEBI 2026 FEE BREAKUP · TOTAL ${fund.ter.toFixed(2)}%`),
            el('div', { class: 'fee-stack-bar' }, parts.map((p) =>
              el('div', { class: 'fee-stack-seg', style: { width: `${(p.val / tot) * 100}%`, background: p.color }, title: `${p.label}: ${p.val.toFixed(2)}%` })
            )),
            el('div', { class: 'fee-stack-legend' }, parts.map((p) =>
              el('span', { class: 'legend-item' }, [el('span', { class: 'legend-dot', style: { background: p.color } }), `${p.label}: ${p.val.toFixed(2)}%`])
            )),
          ]));
        }
      }

      // Regular vs Direct 10Y SIP commission drag callout
      if (fund.terVerified !== false && Number.isFinite(fund.ter)) {
        const hasRealReg = Number.isFinite(fund.regTer) && fund.regTer > fund.ter + 0.05;
        const spread = hasRealReg ? fund.regTer - fund.ter : (fund.isIndex ? 0.35 : 0.85);
        const simRd = E.simulateRegularVsDirect({
          mode: 'sip', amount: 15000, stepUpPct: 0, horizonYears: 10,
          grossCagrPct: fund.taxClass === 'debt' ? 8 : 13,
          directTerPct: fund.ter, regularTerPct: fund.ter + spread,
        });
        nodes.push(el('div', { class: 'insight-callout', style: { marginTop: '8px', marginBottom: '0' } }, [
          el('strong', null, 'Direct vs. Regular 10Y SIP (₹15k/mo): '),
          `Choosing Direct saves `,
          el('strong', { class: 'val-pos' }, fmtInr(simRd.wealthLost)),
          ` over 10 yrs (spread `,
          el('span', { class: 'mono' }, `+${spread.toFixed(2)}%/yr`),
          hasRealReg ? ', verified AMFI Regular TER).' : ', illustrative estimate until next R2 sync).',
        ]));
      }

      if (fund.manager) {
        const mgrChildren = [el('strong', null, 'Fund Manager: '), fund.manager];
        if (fund.prevManager && fund.managerSince) {
          mgrChildren.push(' ', el('span', { class: 'badge badge-amber' }, `Changed ${fund.managerSince} (was ${fund.prevManager})`));
        }
        nodes.push(el('p', { class: 'micro-note', style: { marginTop: '8px', marginBottom: '0' } }, mgrChildren));
      }

      if (m && m.creditEvents && m.creditEvents.length) {
        nodes.push(el('div', { class: 'survivor-caveat', style: { marginTop: '8px', borderColor: 'var(--red)', background: 'var(--red-soft)' } }, [
          el('strong', null, 'Debt Credit Write-Down History: '),
          `Single-month NAV drop detected (${m.creditEvents.map((ev) => `${ev.dropPct}% in ${ev.date}`).join(', ')}). Check current portfolio credit quality.`,
        ]));
      }

      const riskWinLbl = m && m.riskWindowMonths ? `${(m.riskWindowMonths / 12).toFixed(m.riskWindowMonths >= 60 ? 0 : 1)}Y MONTHLY` : '5Y MONTHLY';
      const r3 = m && m.roll3Y;
      const tipRollMedSub = r3 && Number.isFinite(r3.median)
        ? `Half of all 3-year periods earned at least ${fmtPct(r3.median)} per year.` : '';
      const tipBeatSub = r3 && Number.isFinite(r3.beatRatePct)
        ? `Beat ${bench.name} in ${Math.round(r3.beatRatePct / 10)} out of 10 three-year periods (${r3.beatRatePct.toFixed(0)}%).` : '';
      const tipWorstSub = r3 && Number.isFinite(r3.min)
        ? (r3.min >= 0 ? `Even the unluckiest 3-year entry earned ${fmtPct(r3.min)}/yr.` : `The unluckiest 3-year entry lost ${fmtPct(Math.abs(r3.min))}/yr.`) : '';
      const tipSharpeSub = m && Number.isFinite(m.sortino)
        ? `Sortino ${fmtNum(m.sortino, 2)}: ${m.sortino >= 1.2 ? 'strong' : m.sortino >= 0.7 ? 'decent' : 'modest'} reward for downside drops (above 1.0 is strong).` : 'Above 1.0 is generally considered strong.';
      const tipCalmarSub = m && Number.isFinite(m.calmar)
        ? `Higher = smoother recovery with fewer long waits. Here: Calmar ${fmtNum(m.calmar, 2)} (${m.calmar >= 1.0 ? 'strong' : m.calmar >= 0.5 ? 'moderate' : 'cautious'}).` : 'Higher means smoother recovery without long waits.';
      const tipDdSub = m && Number.isFinite(m.fullMaxDD)
        ? `At its worst month-end drop, ₹1,00,000 briefly dipped to ~${fmtInr(100000 * (1 + m.fullMaxDD))} before recovering.` : '';
      const tipCapSub = m && Number.isFinite(m.downsideCapture) && Number.isFinite(m.upsideCapture)
        ? `When the index fell 10%, it ${m.downsideCapture < 0 ? `gained ~${Math.abs(m.downsideCapture / 10).toFixed(1)}%` : `fell ~${(m.downsideCapture / 10).toFixed(1)}%`}; when it rose 10%, it rose ~${(m.upsideCapture / 10).toFixed(1)}%.` : '';
      const tipAlphaSub = m && Number.isFinite(m.jensenAlpha)
        ? `${fmtPct(m.jensenAlpha, 1, true)}/yr vs. what market risk alone predicts; Info Ratio > 0.5 shows steady skill.` : 'Positive Alpha and Info Ratio > 0.5 show steady skill.';
      const tipBetaSub = m && Number.isFinite(m.beta) && Number.isFinite(m.rSquared)
        ? `Moves ~${Math.round(m.beta * 100)}% as much as the index; ~${Math.round(m.rSquared * 100)}% of its swings mirror the benchmark.` : '';

      nodes.push(el('div', null, [
        el('div', { class: 'drawer-score-head' }, [
          el('div', { class: 'eyebrow-inline' }, `QUANTITATIVE SCORECARD VS. ${bench.name.toUpperCase()} (${riskWinLbl})`),
          el('span', { class: 'drawer-tip-hint' }, 'Hover or tap any metric to explain'),
        ]),
        el('div', { class: 'drawer-kv-grid' }, [
          kv('Roll 3Y Median', r3 ? fmtPct(r3.median) : '—', r3 && r3.median >= 0 ? 'val-pos' : 'val-neg', false,
            'Typical yearly return across every 3-year stretch in history — far fairer than checking just last year. Higher is better.', tipRollMedSub),
          kv('Roll 3Y Beat %', r3 && Number.isFinite(r3.beatRatePct) ? `${r3.beatRatePct.toFixed(0)}%` : '—', '', false,
            'How often this fund beat its benchmark over any 3-year period. Higher means more consistent outperformance.', tipBeatSub),
          kv('Worst 3Y Stretch', r3 ? fmtPct(r3.min) : '—', r3 && r3.min >= 0 ? 'val-pos' : 'val-neg', false,
            'Lowest yearly return if you had invested on the single worst 3-year start date. Shows how much patience it required.', tipWorstSub),
          kv('Sharpe / Sortino', m ? `${fmtNum(m.sharpe, 2)} / ${fmtNum(m.sortino, 2)}` : '—', '', false,
            'Extra return over safe govt T-Bills per unit of ups & downs (Sharpe), or only painful drops (Sortino).', tipSharpeSub),
          kv('Calmar / Martin', m ? `${fmtNum(m.calmar, 2)} / ${fmtNum(m.martinRatio, 2)}` : '—', '', false,
            'Return earned relative to the worst fall (Calmar) and how long the fund stayed stuck below peak (Martin).', tipCalmarSub),
          kv('Max DD (5Y / Full)', m ? `${fmtPct(m.maxDD)} / ${fmtPct(m.fullMaxDD)}` : '—', 'val-neg', true,
            'Biggest peak-to-bottom fall over the last 5 years vs. full history (using monthly NAVs). Smaller drop is calmer.', tipDdSub),
          kv('Downside / Up Cap.', m ? `${fmtDownCap(m.downsideCapture, true)} / ${Number.isFinite(m.upsideCapture) ? `${m.upsideCapture.toFixed(0)}%` : '—'}` : '—', '', true,
            'How much the fund moves when the benchmark drops vs. rises. Under 100% down + over 100% up is the sweet spot.', tipCapSub),
          kv('Jensen Alpha / Info R.', m ? `${fmtPct(m.jensenAlpha, 1, true)} / ${fmtNum(m.infoRatio, 2)}` : '—', '', true,
            'Extra yearly return above what market risk explains (Alpha), and how reliably the manager earned it (Info Ratio).', tipAlphaSub),
          kv('Beta / R²', m ? `${fmtNum(m.beta, 2)} / ${fmtNum(m.rSquared, 2)}` : '—', '', false,
            'Beta = bumpiness vs. the index (1.0 = same). R² = how closely it copies the index (1.0 = exact twin).', tipBetaSub),
        ]),
      ]));

      const chartWrap = el('div', { id: 'drawerGrowthChart', class: 'chart-wrap' });
      nodes.push(el('div', null, [
        el('div', { class: 'eyebrow-inline', style: { marginBottom: '8px', marginTop: '12px' } }, 'NORMALIZED ₹1,00,000 GROWTH VS. BENCHMARK'),
        chartWrap,
      ]));

      const links = resolveAmcLinks(fund);
      const groww = resolveGrowwLink(fund);
      const idCopyText = fund.isin ? `${fund.code} / ${fund.isin}` : String(fund.code);
      const copyBtn = el('button', {
        class: 'btn btn-secondary btn-sm', type: 'button',
        onclick: () => copyTextWithFeedback(idCopyText, copyBtn, 'Copied!'),
      }, fund.isin ? 'Copy Code & ISIN' : 'Copy AMFI Code');

      const growwBtn = el('a', {
        class: 'btn btn-groww btn-sm',
        href: groww.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        'data-groww-code': String(fund.code || ''),
        'data-groww-name': fund.name || '',
        'data-groww-label': 'Open on Groww (Direct) ↗',
        title: groww.exact ? `Open ${fund.name} Direct Growth on Groww` : `Find ${fund.name} on Groww`,
      }, 'Open on Groww (Direct) ↗');
      if (!groww.exact) hydrateGrowwAnchor(growwBtn, fund, 'Open on Groww (Direct) ↗');

      const bridgeBtns = [growwBtn];
      if (links.schemeUrl) {
        bridgeBtns.push(el('a', { class: 'btn btn-secondary btn-sm', href: links.schemeUrl, target: '_blank', rel: 'noopener noreferrer', style: { textDecoration: 'none' } }, 'Official Scheme Page (Direct) ↗'));
        bridgeBtns.push(el('a', { class: 'btn btn-secondary btn-sm', href: links.factsheetUrl, target: '_blank', rel: 'noopener noreferrer', style: { textDecoration: 'none' } }, 'AMC Factsheets & PDFs ↗'));
      } else {
        if (!links.isFallbackAmfi) {
          bridgeBtns.push(el('a', { class: 'btn btn-secondary btn-sm', href: links.factsheetUrl, target: '_blank', rel: 'noopener noreferrer', style: { textDecoration: 'none' } }, 'AMC Factsheets & Holdings ↗'));
        }
        if (links.searchUrl) {
          bridgeBtns.push(el('a', { class: 'btn btn-secondary btn-sm', href: links.searchUrl, target: '_blank', rel: 'noopener noreferrer', style: { textDecoration: 'none' } }, 'Find Scheme on AMC Site ↗'));
        }
      }
      bridgeBtns.push(el('a', { class: 'btn btn-secondary btn-sm', href: AMFI_PORTFOLIO_URL, target: '_blank', rel: 'noopener noreferrer', style: { textDecoration: 'none' } }, 'AMFI Portfolio Disclosure ↗'));
      bridgeBtns.push(copyBtn);

      nodes.push(el('div', { class: 'drawer-bridge-box', style: { marginTop: '12px' } }, [
        el('div', { class: 'eyebrow-inline', style: { marginBottom: '6px' } }, 'OFFICIAL DISCLOSURES & DIRECT INVEST BRIDGE'),
        el('p', { class: 'micro-note', style: { margin: '0 0 10px' } }, 'Open the Direct Growth scheme directly on Groww (zero affiliate/referral links), or verify monthly stock holdings, sector weights, riskometer, and Scheme Information Document (SID) from official filings:'),
        el('div', { class: 'drawer-actions-bar' }, bridgeBtns),
      ]));

      panel.replaceChildren(...nodes);

      const fCurve = []; const bCurve = [];
      const firstValid = fund.navs.findIndex((v) => Number.isFinite(v) && v > 0);
      if (firstValid >= 0 && Number.isFinite(bench.navs[firstValid]) && bench.navs[firstValid] > 0) {
        const fBase = fund.navs[firstValid]; const bBase = bench.navs[firstValid];
        for (let i = firstValid; i <= lastIdx; i++) {
          if (Number.isFinite(fund.navs[i]) && Number.isFinite(bench.navs[i])) {
            fCurve.push({ date: ds.dates[i], value: 100000 * (fund.navs[i] / fBase) });
            bCurve.push({ date: ds.dates[i], value: 100000 * (bench.navs[i] / bBase) });
          }
        }
      }
      if (fCurve.length >= 2) {
        C.renderLineChart(chartWrap, [
          { label: fund.name.split(' ').slice(0, 3).join(' '), color: 'var(--accent)', points: fCurve },
          { label: bench.name, color: 'var(--text-secondary)', dashed: true, points: bCurve },
        ], { ariaLabel: `${fund.name} normalized 1 Lakh growth versus benchmark` });
      } else {
        chartWrap.replaceChildren(el('div', { class: 'micro-note' }, 'Insufficient history to plot growth curve.'));
      }
      return;
    }

    if (STATE.drawerTab === 'ratios') {
      if (!m) { panel.replaceChildren(el('div', { class: 'micro-note' }, 'Insufficient NAV history to compute ratios.')); return; }
      const peers = getPeerMetricsList(fund.category);
      const pct = E.computePeerPercentiles(m, peers);
      const effFee = fund.terVerified === false ? NaN : (Number.isFinite(m.feeForRank) ? m.feeForRank : fund.ter);
      const grade = (v, hi, mid) => (!Number.isFinite(v) ? '' : v >= hi ? 'strong' : v >= mid ? 'decent' : 'modest');
      const groups = [
        {
          title: 'RISK-ADJUSTED RETURNS',
          rows: [
            ['Sharpe Ratio (5Y)', 'Excess return per unit of total volatility (vs 91d T-Bill)', fmtNum(m.sharpe, 2), pct.sharpe,
              'Reward earned above safe govt T-Bills for each unit of ups and downs. Higher is better.',
              Number.isFinite(m.sharpe) ? `${fmtNum(m.sharpe, 2)} is ${grade(m.sharpe, 1.0, 0.5)} (above 1.0 means great return for the bumpiness).` : ''],
            ['Sortino Ratio (5Y)', 'Excess return per unit of downside volatility', fmtNum(m.sortino, 2), pct.sortino,
              'Like Sharpe, but ignores happy upward jumps and only penalizes painful drops. Higher is better.',
              Number.isFinite(m.sortino) ? `${fmtNum(m.sortino, 2)} is ${grade(m.sortino, 1.2, 0.7)} (above 1.0 shows solid reward for downside risk).` : ''],
            ['Calmar Ratio (5Y)', 'Annualized return ÷ 5Y max drawdown depth', fmtNum(m.calmar, 2), pct.calmar,
              'Yearly return compared to the worst crash over the last 5 years. Higher means smoother growth.',
              Number.isFinite(m.calmar) ? `${fmtNum(m.calmar, 2)} is ${grade(m.calmar, 1.0, 0.5)} (yearly return is ${fmtNum(m.calmar, 2)}× its worst 5Y drop).` : ''],
            ['Martin Ratio (UPI)', 'Excess return ÷ Ulcer Index (depth × duration)', fmtNum(m.martinRatio, 2), pct.martinRatio,
              'Reward earned relative to how deep AND how long the fund stayed stuck in a loss. Higher is calmer.',
              Number.isFinite(m.martinRatio) ? `${fmtNum(m.martinRatio, 2)} — higher means faster, less stressful recoveries after dips.` : ''],
            ['Pain Ratio', 'Excess return ÷ Pain Index (avg drawdown)', fmtNum(m.painRatio, 2), null,
              'Extra return earned above T-Bills divided by the average loss below peak. Higher is better.',
              Number.isFinite(m.painRatio) ? `${fmtNum(m.painRatio, 2)} — ${m.painRatio >= 0 ? 'higher means stronger reward relative to time spent below peak.' : 'negative because returns lagged safe T-Bills.'}` : ''],
            ['Omega Ratio', 'Probability-weighted gains ÷ losses above T-Bill', fmtNum(m.omegaRatio, 2), pct.omegaRatio,
              'Compares total winning months against losing months (relative to safe T-Bills). Above 1.0 is positive.',
              Number.isFinite(m.omegaRatio) ? `Roughly ₹${fmtNum(m.omegaRatio, 2)} of upside gain for every ₹1 of shortfall.` : ''],
            ['Modigliani M² Alpha', 'Volatility-matched Sharpe edge in %/yr vs TRI', fmtPct(m.mSquaredAlpha, 2, true), pct.mSquaredAlpha,
              'Extra yearly return vs. the index if both were scaled to the exact same risk level. Above 0% wins.',
              Number.isFinite(m.mSquaredAlpha) ? `${fmtPct(m.mSquaredAlpha, 2, true)}/yr ${m.mSquaredAlpha >= 0 ? 'ahead of' : 'behind'} the index at equal risk.` : ''],
            ['Treynor Ratio', 'Excess return ÷ Beta (shown when β≥0.25, R²≥0.40)', fmtPct(m.treynor, 2), pct.treynor,
              'Extra return earned per unit of broad market risk (Beta). Useful for diversified equity funds; higher is better.',
              Number.isFinite(m.treynor) ? `Earned ${fmtPct(m.treynor, 1)} extra return per 1.0 unit of market risk.` : 'Hidden when fund barely tracks the index (low Beta or R²).'],
          ],
        },
        {
          title: 'ALPHA, BENCHMARK & COST',
          rows: [
            ['Jensen Alpha', 'Annualized return above CAPM Beta expectation', fmtPct(m.jensenAlpha, 2, true), pct.jensenAlpha,
              'Extra yearly return the fund manager added beyond what simply riding the market would give.',
              Number.isFinite(m.jensenAlpha) ? `${fmtPct(m.jensenAlpha, 2, true)}/yr ${m.jensenAlpha >= 0 ? 'extra value added above' : 'lagging behind'} market risk.` : ''],
            ['Information Ratio', 'Active excess return ÷ Tracking Error', fmtNum(m.infoRatio, 2), pct.infoRatio,
              'How consistently the manager beats the benchmark, not just by one lucky bet. Higher is better.',
              Number.isFinite(m.infoRatio) ? `${fmtNum(m.infoRatio, 2)} (${m.infoRatio >= 0.75 ? 'exceptional' : m.infoRatio >= 0.4 ? 'good' : m.infoRatio >= 0 ? 'slight' : 'negative'} consistency; >0.5 is strong).` : ''],
            ['Tracking Error', 'Volatility of monthly return gap vs TRI', fmtPct(m.trackingError, 1), pct.trackingError,
              'How much the fund deviates from its benchmark each month. Low (<1%) is ideal for index funds; higher means bolder active bets.',
              Number.isFinite(m.trackingError) ? `Swings about ±${fmtPct(m.trackingError, 1)}/yr away from ${bench.name}.` : ''],
            ['Beta (5Y)', 'Sensitivity to benchmark swings (1.0 = market)', fmtNum(m.beta, 2), null,
              'How bouncy the fund is compared to the index. 1.0 = same; below 1.0 = calmer; above 1.0 = wilder.',
              Number.isFinite(m.beta) ? `When the index moves 10%, this fund typically moves ~${(m.beta * 10).toFixed(1)}%.` : ''],
            ['R² vs TRI', 'Share of variance explained by benchmark', fmtNum(m.rSquared, 2), pct.rSquared,
              'How closely the fund behaves like its benchmark (0 = totally different, 1 = identical copy).',
              Number.isFinite(m.rSquared) ? `About ${Math.round(m.rSquared * 100)}% of its ups and downs follow ${bench.name}.` : ''],
            ['Direct Base Fee (BER)', 'SEBI 2026 core AMC management fee', Number.isFinite(effFee) ? `${effFee.toFixed(2)}%` : 'Unverified', pct.feeForRank,
              'Yearly fee paid to the fund house, deducted quietly inside the NAV every day. Lower leaves more for you.',
              Number.isFinite(effFee) ? `Costs about ₹${Math.round(effFee * 1000).toLocaleString('en-IN')}/yr per ₹1,00,000 invested.` : 'Fee could not be verified from disclosures.'],
            ['Alpha / Fee Ratio', 'Jensen Alpha ÷ Direct BER', fmtNum(m.alphaToFeeRatio, 2), null,
              'Value-for-money check: how much extra return (Alpha) you get for every 1% of annual fee paid.',
              Number.isFinite(m.alphaToFeeRatio) ? (m.alphaToFeeRatio >= 0 ? `Delivered +${fmtNum(m.alphaToFeeRatio, 1)}% alpha for each 1% fee charged.` : 'Did not earn positive alpha to justify its active fee.') : ''],
          ],
        },
        {
          title: 'CAPTURE & CONSISTENCY',
          rows: [
            ['Upside Capture', '% of benchmark rally captured in up months', Number.isFinite(m.upsideCapture) ? `${m.upsideCapture.toFixed(0)}%` : '—', pct.upsideCapture,
              'How much of the market rally this fund keeps during rising months. Above 100% means it rose faster.',
              Number.isFinite(m.upsideCapture) ? `When the index rose 10%, this fund rose roughly ${(m.upsideCapture / 10).toFixed(1)}%.` : ''],
            ['Downside Capture', '% of benchmark fall suffered (lower = better)', fmtDownCap(m.downsideCapture, true), pct.downsideCapture,
              'How much of the market fall this fund suffers during bad months. Below 100% means better crash protection.',
              Number.isFinite(m.downsideCapture) ? (m.downsideCapture < 0 ? `When the index fell 10%, this fund actually gained ~${Math.abs(m.downsideCapture / 10).toFixed(1)}%.` : `When the index fell 10%, this fund fell roughly ${(m.downsideCapture / 10).toFixed(1)}%.`) : ''],
            ['Capture Ratio (Up/Down)', '> 1.0 indicates favorable convex asymmetry', fmtNum(m.captureRatio, 2), pct.captureRatio,
              'Upside Capture divided by Downside Capture. Above 1.0 means it grabs more of rallies than crashes.',
              Number.isFinite(m.captureRatio) ? (m.captureRatio > 1 ? `${fmtNum(m.captureRatio, 2)}× — favorable asymmetry (gains more in ups than it loses in downs).` : `${fmtNum(m.captureRatio, 2)}× — below 1.0 means it gave up more in drops than it captured in rallies.`) : ''],
            ['Capture Spread', 'Upside Capture minus Downside Capture', Number.isFinite(m.captureSpread) ? `${m.captureSpread >= 0 ? '+' : ''}${m.captureSpread.toFixed(0)}%` : '—', null,
              'Simple gap between Upside and Downside Capture. Positive (higher) means stronger net behavior across cycles.',
              Number.isFinite(m.captureSpread) ? `${m.captureSpread >= 0 ? '+' : ''}${m.captureSpread.toFixed(0)} percentage-point ${m.captureSpread >= 0 ? 'advantage' : 'gap'}.` : ''],
            ['Batting Average', '% of months beating benchmark', Number.isFinite(m.battingAvgPct) ? `${m.battingAvgPct.toFixed(0)}%` : '—', pct.battingAvgPct,
              'Out of all calendar months, how often this fund beat its benchmark. Above 50% means it wins more months than it loses.',
              Number.isFinite(m.battingAvgPct) ? `Beat the index in about ${Math.round(m.battingAvgPct / 10)} out of every 10 months.` : ''],
            ['Positive Months %', 'Share of calendar months ending positive', Number.isFinite(m.positiveMonthsPct) ? `${m.positiveMonthsPct.toFixed(0)}%` : '—', null,
              'How often a single month finished in the green (regardless of the benchmark). Higher feels steadier.',
              Number.isFinite(m.positiveMonthsPct) ? `Ended positive in ${Math.round(m.positiveMonthsPct)}% of months (~${Math.round((m.positiveMonthsPct / 100) * 12)} of 12 months/yr).` : ''],
            ['Gain / Loss Ratio', 'Avg winning month ÷ avg losing month', fmtNum(m.gainLossRatio, 2), null,
              'Compares the size of an average good month to an average bad month. Above 1.0 means wins are bigger than losses.',
              Number.isFinite(m.gainLossRatio) ? `Average up-month is ${fmtNum(m.gainLossRatio, 2)}× the size of an average down-month.` : ''],
            ['Roll 3Y Beat Rate', '% of all 3Y rolling windows beating TRI', m.roll3Y && Number.isFinite(m.roll3Y.beatRatePct) ? `${m.roll3Y.beatRatePct.toFixed(0)}%` : '—', pct.roll3YBeat,
              'How often the fund beat its benchmark over every 3-year stretch in history. Higher = repeatable consistency.',
              m.roll3Y && Number.isFinite(m.roll3Y.beatRatePct) ? `Beat the index in ${Math.round(m.roll3Y.beatRatePct / 10)} out of 10 three-year periods.` : ''],
          ],
        },
        {
          title: 'DRAWDOWN & TAIL RISK',
          rows: [
            ['Current DD vs Peak', 'Distance below prior monthly high today', fmtPct(m.currentDD), pct.currentDD,
              'How far today’s NAV is below its highest-ever monthly level. 0% means it is right at an all-time high.',
              Number.isFinite(m.currentDD) ? (m.currentDD > -0.005 ? 'Currently sitting at its all-time monthly peak.' : `Sitting ${fmtPct(Math.abs(m.currentDD))} below its previous peak.`) : ''],
            ['Max Drawdown (5Y)', 'Worst peak-to-trough fall over trailing 5Y', fmtPct(m.maxDD), pct.maxDD,
              'Biggest peak-to-bottom fall over the last 5 years (using month-end NAVs). Smaller drop is easier to hold.',
              Number.isFinite(m.maxDD) ? `At its worst 5Y point, ₹1,00,000 dipped to ~${fmtInr(100000 * (1 + m.maxDD))}.` : ''],
            ['Max Drawdown (Full)', 'Worst fall across entire tracked history', fmtPct(m.fullMaxDD), pct.fullMaxDD,
              'Biggest peak-to-bottom fall across the fund’s entire tracked history (including older crashes like 2020 if active).',
              Number.isFinite(m.fullMaxDD) ? `At its worst point ever tracked, ₹1,00,000 dipped to ~${fmtInr(100000 * (1 + m.fullMaxDD))}.` : ''],
            ['Annualized Volatility', 'Std. dev. of monthly returns × √12', fmtPct(m.annVol, 1), pct.annVol,
              'How wildly returns swing up and down over a year. Lower means a smoother, calmer ride.',
              Number.isFinite(m.annVol) ? `Returns typically bounce ±${fmtPct(m.annVol, 1)} around their average in a normal year.` : ''],
            ['Ulcer Index', 'RMS drawdown depth & duration (lower = calmer)', fmtNum(m.ulcerIndex, 2), pct.ulcerIndex,
              'Measures "stomach-ache risk" — combining how deep falls are AND how long they last. Lower is much calmer.',
              Number.isFinite(m.ulcerIndex) ? `${fmtNum(m.ulcerIndex, 1)} (${m.ulcerIndex < 5 ? 'very calm' : m.ulcerIndex < 10 ? 'moderate' : 'bumpy'} drawdown stress).` : ''],
            ['Pain Index', 'Mean drawdown depth across all months', fmtPct(m.painIndex, 1), pct.painIndex,
              'Average distance below its previous peak across all months (0% means it never dropped). Lower is better.',
              Number.isFinite(m.painIndex) ? `In a typical month, it sits ~${fmtPct(Math.abs(m.painIndex), 1)} below its prior peak.` : ''],
            ['Historical VaR 95%', '5th-percentile worst monthly return', fmtPct(m.var95, 1), null,
              'A rough-month boundary: 19 out of 20 months were better than this; 1 in 20 was worse.',
              Number.isFinite(m.var95) ? `About once every ~20 months, ₹1,00,000 can drop ~${fmtInr(Math.abs(m.var95) * 100000)} or more in a single month.` : ''],
            ['CVaR 95% (Exp. Shortfall)', 'Average return during worst 5% of months', fmtPct(m.cvar95, 1), pct.cvar95,
              'Average loss during the worst 1-in-20 crash months (shows how bad true bad months actually get).',
              Number.isFinite(m.cvar95) ? `In the worst 5% of months, ₹1,00,000 fell ~${fmtInr(Math.abs(m.cvar95) * 100000)} on average.` : ''],
            ['Tail Ratio (P95 / |P5|)', 'Right tail upside vs left tail downside', fmtNum(m.tailRatio, 2), null,
              'Compares the fund’s best 5% of months against its worst 5% of months. Above 1.0 means bigger jumps than crashes.',
              Number.isFinite(m.tailRatio) ? `Extreme good months are ${fmtNum(m.tailRatio, 2)}× the size of extreme bad months.` : ''],
            ['Recovery Factor', 'Cumulative full-history return ÷ |Full Max DD|', fmtNum(m.recoveryFactor, 2), null,
              'Total cumulative gain divided by the worst drop along the way. Higher shows strong bounce-back power.',
              Number.isFinite(m.recoveryFactor) ? (m.recoveryFactor >= 0 ? `Total tracked gain was ${fmtNum(m.recoveryFactor, 1)}× larger than its worst drop.` : 'Cumulative tracked return is negative so far.') : ''],
          ],
        },
      ];
      const out = [
        el('div', { class: 'drawer-score-head', style: { marginTop: '0' } }, [
          el('p', { class: 'micro-note', style: { margin: '0' } }, `Peer percentiles ranked inside ${fund.category} (${peers.length} active schemes; P100 = best, P0 = weakest).`),
          el('span', { class: 'drawer-tip-hint' }, 'Hover or tap any ratio or number to explain'),
        ]),
      ];
      for (const g of groups) {
        out.push(el('div', { class: 'pct-group' }, [
          el('div', { class: 'eyebrow-inline', style: { marginBottom: '4px' } }, g.title),
          ...g.rows.map(([name, help, val, pVal, tip, tipSub]) => {
            const hasP = Number.isFinite(pVal);
            const barColor = !hasP ? 'var(--border)' : pVal >= 70 ? 'var(--green)' : pVal >= 35 ? 'var(--accent)' : 'var(--amber)';
            const tipAttrs = {
              class: 'pct-row-info has-tip',
              tabindex: '0',
              'data-tip-title': `${name} · ${val}`,
              'data-tip': tip,
              'data-tip-sub': tipSub || null,
              'aria-label': `${name}: ${val}. ${tip}${tipSub ? ' ' + tipSub : ''}`,
            };
            const valAttrs = {
              class: 'mono pct-row-val has-tip',
              tabindex: '0',
              'data-tip-title': `${name} · ${val}`,
              'data-tip': tip,
              'data-tip-sub': tipSub || null,
              'aria-label': `${name} value ${val}. ${tip}${tipSub ? ' ' + tipSub : ''}`,
            };
            return el('div', { class: 'pct-row' }, [
              el('div', tipAttrs, [
                el('span', { class: 'pct-row-name' }, [name, el('span', { class: 'kv-tip-dot', 'aria-hidden': 'true' }, '?')]),
                el('span', { class: 'pct-row-help' }, help),
              ]),
              el('div', valAttrs, val),
              el('div', { class: `pct-bar-track${hasP ? ' has-tip' : ''}`, 'data-tip': hasP ? `Ranks better than ${pVal}% of ${peers.length} active ${fund.category} peers (P100 = best, P0 = weakest).` : null },
                hasP ? el('div', { class: 'pct-bar-fill', style: { width: `${Math.max(4, pVal)}%`, background: barColor } }) : null
              ),
              el('div', { class: `pct-rank${hasP ? ' has-tip' : ''}`, tabindex: hasP ? '0' : null, 'data-tip': hasP ? `Better than ${pVal}% of ${peers.length} active ${fund.category} peers.` : null }, hasP ? `P${pVal}` : '—'),
            ]);
          }),
        ]));
      }
      panel.replaceChildren(...out);
      return;
    }

    if (STATE.drawerTab === 'rolling') {
      const win = STATE.drawerRollWin;
      const rMode = STATE.drawerRollMode;
      const winSeg = el('div', { class: 'mini-seg' }, [12, 36, 60].map((w) =>
        el('button', {
          type: 'button', class: `mini-seg-btn${win === w ? ' active' : ''}`,
          onclick: () => { STATE.drawerRollWin = w; renderDrawerTabContent(ctx); },
        }, `${w / 12}Y`)
      ));
      const modeSeg = el('div', { class: 'mini-seg' }, [['lumpsum', 'Lump-Sum CAGR'], ['sip', 'Rolling SIP XIRR']].map(([id, lbl]) =>
        el('button', {
          type: 'button', class: `mini-seg-btn${rMode === id ? ' active' : ''}`,
          onclick: () => { STATE.drawerRollMode = id; renderDrawerTabContent(ctx); },
        }, lbl)
      ));
      const chartWrap = el('div', { class: 'chart-wrap', style: { marginTop: '10px' } });
      let stats = null;
      let series = [];
      if (rMode === 'sip') {
        stats = E.computeRollingSipStats(fund.navs, bench.navs, ds.dates, win, lastIdx);
        series = stats ? stats.series : [];
      } else {
        stats = m ? (win === 12 ? m.roll1Y : win === 60 ? m.roll5Y : m.roll3Y) : null;
        series = E.computeRollingSeries(fund.navs, bench.navs, ds.dates, win, lastIdx);
      }

      const nodes = [
        el('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } }, [winSeg, modeSeg]),
        chartWrap,
      ];
      if (stats) {
        const iqr = Number.isFinite(stats.p75) && Number.isFinite(stats.p25) ? stats.p75 - stats.p25 : NaN;
        const winCount = stats.windows || stats.count || series.length;
        const wLbl = `${win / 12}-year`;
        nodes.push(el('div', { class: 'drawer-kv-grid', style: { marginTop: '12px' } }, [
          kv('Windows Tested', String(winCount), '', false, `Total overlapping ${wLbl} holding stretches measured across this fund's history.`),
          kv('Beat TRI Rate', Number.isFinite(stats.beatRatePct) ? `${stats.beatRatePct.toFixed(0)}%` : '—', '', false, `Share of ${wLbl} stretches where the fund beat its benchmark. Higher = more reliable.`),
          kv('% Negative', Number.isFinite(stats.negRatePct) ? `${stats.negRatePct.toFixed(0)}%` : '—', stats.negRatePct > 10 ? 'val-neg' : '', false, `Share of ${wLbl} stretches that ended with a loss. Lower is safer.`),
          kv('Min (Worst)', fmtPct(stats.min), stats.min >= 0 ? 'val-pos' : 'val-neg', false, `Worst yearly return across every ${wLbl} stretch in history.`),
          kv('10th Percentile', fmtPct(stats.p10), '', false, `Unlucky outcome: 9 out of 10 ${wLbl} stretches did better than this.`),
          kv('25th Percentile', fmtPct(stats.p25), '', false, `Below-average outcome: 3 out of 4 ${wLbl} stretches did better than this.`),
          kv('Median (50th)', fmtPct(stats.median), stats.median >= 0 ? 'val-pos' : 'val-neg', false, `Typical middle outcome: half of all ${wLbl} stretches were higher, half lower.`),
          kv('75th Percentile', fmtPct(stats.p75), '', false, `Good outcome: top 25% of ${wLbl} stretches earned this or more.`),
          kv('90th Percentile', fmtPct(stats.p90), '', false, `Strong bull-market outcome: only 1 in 10 ${wLbl} stretches did better.`),
          kv('Max (Best)', fmtPct(stats.max), 'val-pos', false, `Best yearly return across every ${wLbl} stretch in history.`),
          kv('IQR (P75 − P25)', fmtPct(iqr), '', false, `Gap between a good and below-average ${wLbl} period. Smaller gap = steadier ride.`),
          kv('% Windows ≥ 12%', Number.isFinite(stats.pctAbove12) ? `${stats.pctAbove12.toFixed(0)}%` : '—', '', false, `Share of ${wLbl} stretches that delivered at least 12% per year.`),
        ]));
      }
      panel.replaceChildren(...nodes);
      if (series.length >= 2) {
        const fPts = series.filter((p) => Number.isFinite(p.fund)).map((p) => ({ date: p.date, value: p.fund }));
        const bPts = series.filter((p) => Number.isFinite(p.bench)).map((p) => ({ date: p.date, value: p.bench }));
        const sArr = [{ label: `${fund.name.split(' ').slice(0, 2).join(' ')} (${win / 12}Y ${rMode === 'sip' ? 'SIP' : 'CAGR'})`, color: 'var(--accent)', points: fPts }];
        if (bPts.length >= 2) sArr.push({ label: bench.name, color: 'var(--text-secondary)', dashed: true, points: bPts });
        C.renderLineChart(chartWrap, sArr, { format: 'pct', ariaLabel: `Rolling ${win / 12} year returns` });
      } else {
        chartWrap.replaceChildren(el('div', { class: 'micro-note' }, `Fund needs at least ${win / 12} year(s) of NAV history for rolling ${win / 12}Y ${rMode === 'sip' ? 'SIP XIRR' : 'CAGR'}.`));
      }
      return;
    }

    // Tab 4: Drawdown & Notes
    const dd = E.computeDrawdownSeries(fund.navs, bench.navs, ds.dates, lastIdx);
    const ddWrap = el('div', { class: 'chart-wrap' });
    const epRows = [];
    for (const ep of E.INDIA_CRASH_EPISODES || []) {
      const sI = ds.dates.findIndex((d) => d >= ep.start);
      const eI = ds.dates.findIndex((d) => d >= ep.end);
      if (sI === -1 || eI === -1) continue;
      const f0 = fund.navs[sI]; const f1 = fund.navs[eI];
      const b0 = bench.navs[sI]; const b1 = bench.navs[eI];
      if (!Number.isFinite(f0) || !Number.isFinite(f1) || f0 <= 0) continue;
      const fr = f1 / f0 - 1;
      const br = Number.isFinite(b0) && Number.isFinite(b1) && b0 > 0 ? b1 / b0 - 1 : NaN;
      const diff = Number.isFinite(br) ? fr - br : NaN;
      epRows.push(el('tr', null, [
        el('td', null, ep.name),
        el('td', { class: `num mono ${fr >= 0 ? 'val-pos' : 'val-neg'}` }, fmtPct(fr)),
        el('td', { class: 'num mono' }, fmtPct(br)),
        el('td', { class: `num mono ${Number.isFinite(diff) && diff >= 0 ? 'val-pos' : 'val-neg'}` }, fmtPct(diff, 1, true)),
      ]));
    }

    const noteObj = STATE.notes[fund.code] || { tag: '', text: '', updatedAt: '' };
    const statusEl = el('span', { class: 'micro-note', style: { margin: '0' } }, noteObj.updatedAt ? `Saved ${noteObj.updatedAt.slice(0, 10)}` : 'Stored locally in your browser only.');
    const saveNote = (nextTag, nextText) => {
      const cleaned = String(nextText || '').slice(0, 2000);
      const prevTag = (STATE.notes[fund.code] && STATE.notes[fund.code].tag) || '';
      if (!nextTag && !cleaned.trim()) {
        delete STATE.notes[fund.code];
        statusEl.textContent = 'Cleared.';
      } else {
        STATE.notes[fund.code] = { tag: nextTag, text: cleaned, updatedAt: new Date().toISOString() };
        statusEl.textContent = 'Saved locally.';
      }
      saveJsonStorage(NOTES_KEY, STATE.notes);
      if (prevTag !== nextTag && STATE.activeTab === 'tab-screener') renderScreener();
    };
    const tagBtns = ['Core', 'Satellite', 'Hold', 'Watch', 'Avoid'].map((tg) => {
      const b = el('button', {
        type: 'button', class: `substyle-pill${noteObj.tag === tg ? ' active' : ''}`,
        onclick: () => {
          const cur = (STATE.notes[fund.code] && STATE.notes[fund.code].tag) || '';
          const next = cur === tg ? '' : tg;
          tagBtns.forEach((x) => x.classList.toggle('active', x.textContent === next));
          saveNote(next, ta.value);
        },
      }, tg);
      return b;
    });
    const ta = el('textarea', {
      class: 'note-textarea', placeholder: 'Record thesis, conviction, exit triggers, or review reminders…',
      value: noteObj.text || '',
      oninput: () => saveNote((STATE.notes[fund.code] && STATE.notes[fund.code].tag) || '', ta.value),
    });

    panel.replaceChildren(
      el('div', { class: 'eyebrow-inline', style: { marginBottom: '6px' } }, 'UNDERWATER DRAWDOWN (% BELOW PRIOR PEAK)'),
      ddWrap,
      ...(m ? [el('div', { class: 'drawer-kv-grid', style: { marginTop: '12px' } }, [
        kv('Current DD', fmtPct(m.currentDD), m.currentDD < -0.05 ? 'val-neg' : '', false, 'How far the fund is currently sitting below its previous monthly high (0% = at peak).'),
        kv('Months Underwater', `${m.currentUnderwaterMonths || 0}m`, '', false, 'How many consecutive months the fund has been below its last high without making a new peak.'),
        kv('% Time Underwater', Number.isFinite(m.pctMonthsUnderwater) ? `${m.pctMonthsUnderwater.toFixed(0)}%` : '—', '', false, 'Share of all months spent waiting to recover to a previous high. Lower feels less stressful.'),
        kv('Max Recovery (5Y)', Number.isFinite(m.maxRecoveryMonths) ? `${Math.round(m.maxRecoveryMonths)}m` : 'Unrecovered', '', false, 'Longest number of months it took to climb back to a prior peak over the last 5 years.'),
        kv('Best / Worst Month', `${fmtPct(m.bestMonth, 1, true)} / ${fmtPct(m.worstMonth, 1)}`, '', true, 'Single highest gain and single sharpest drop in any calendar month over the risk window.'),
        kv('Win / Loss Streak', `${m.maxWinStreak || 0}m / ${m.maxLossStreak || 0}m`, '', false, 'Longest unbroken run of positive months vs. negative months in a row.'),
      ])] : []),
      el('div', { class: 'eyebrow-inline', style: { margin: '14px 0 6px' } }, 'INDIAN CRASH EPISODES VS. BENCHMARK'),
      epRows.length
        ? el('div', { class: 'table-scroll' }, el('table', { class: 'data-table' }, [
            el('thead', null, el('tr', null, [el('th', null, 'Episode'), el('th', { class: 'num' }, 'Fund'), el('th', { class: 'num' }, 'TRI'), el('th', { class: 'num' }, 'Diff')])),
            el('tbody', null, epRows),
          ]))
        : el('div', { class: 'micro-note' }, 'Fund launched after the tracked historical crash episodes.'),
      el('div', { style: { marginTop: '14px', paddingTop: '12px', borderTop: '1px solid var(--border)' } }, [
        el('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' } }, [
          el('span', { class: 'eyebrow-inline' }, 'PERSONAL RESEARCH NOTE & TAG'),
          statusEl,
        ]),
        el('div', { class: 'note-tag-row' }, tagBtns),
        ta,
      ])
    );
    C.renderDrawdownChart(ddWrap, dd.fund, dd.bench, {
      fundLabel: fund.name.split(' ').slice(0, 3).join(' '),
      benchLabel: bench.name,
      height: 220,
    });
  }

  function openFundDrawer(code) {
    const ds = STATE.dataset;
    if (!ds) return;
    const fund = ds.funds.find((f) => f.code === code);
    if (!fund) return;
    const catMeta = ds.categories.find((c) => c.id === fund.category);
    const bench = ds.benchmarks[catMeta.benchmarkId];
    const lastIdx = ds.dates.length - 1;
    const m = E.computeFundMetrics(fund, bench.navs, ds.dates, lastIdx);

    $('drawerEyebrow').textContent = `${fund.category.toUpperCase()} · ${fund.plan || 'DIRECT - GROWTH'}`;
    $('drawerFundTitle').textContent = fund.name;
    $('drawerFundSub').textContent = `${fund.amc} · AMFI #${fund.code}${fund.isin ? ` · ISIN ${fund.isin}` : ''}`;

    const isStarred = STATE.watchlist.has(fund.code);
    const isCompared = STATE.compareCodes.includes(fund.code);
    const starBtn = el('button', {
      id: 'drBtnStar', class: `star-btn${isStarred ? ' is-starred' : ''}`, type: 'button', title: 'Toggle Watchlist',
      onclick: () => {
        toggleWatchlist(fund.code);
        const s = STATE.watchlist.has(fund.code);
        starBtn.classList.toggle('is-starred', s);
        starBtn.textContent = s ? '★' : '☆';
      },
    }, isStarred ? '★' : '☆');
    const cmpBtn = el('button', {
      id: 'drBtnCmp', class: `btn btn-secondary btn-sm cmp-toggle-btn${isCompared ? ' is-picked' : ''}`, type: 'button',
      onclick: () => {
        toggleCompareCode(fund.code);
        const c = STATE.compareCodes.includes(fund.code);
        cmpBtn.classList.toggle('is-picked', c);
        cmpBtn.textContent = c ? '✓ In Compare' : '+ Compare';
      },
    }, isCompared ? '✓ In Compare' : '+ Compare');

    const actionsBar = el('div', { class: 'drawer-actions-bar' }, [
      el('button', {
        id: 'drBtnAudit', class: 'btn btn-primary btn-sm', type: 'button',
        onclick: () => {
          closeFundDrawer();
          $('btFundSelect').value = fund.code;
          populateBacktrackerEntryDates(fund.code);
          switchTab('tab-backtrack');
        },
      }, 'Open Full Audit in Backtracker →'),
      starBtn,
      cmpBtn,
      el('button', {
        id: 'drBtnStress', class: 'btn btn-secondary btn-sm', type: 'button',
        onclick: () => {
          if (!STATE.stressHoldings.some((h) => h.code === fund.code)) {
            if (STATE.stressHoldings.length >= 5) STATE.stressHoldings.pop();
            STATE.stressHoldings.push({ code: fund.code, weightPct: 25 });
          }
          closeFundDrawer();
          renderStressRows();
          switchTab('tab-backtest');
          switchTab3Sub('sub-stress');
        },
      }, '+ Stress Test'),
    ]);

    const panel = el('div', { id: 'drawerTabPanel' });
    const ctx = { ds, fund, catMeta, bench, m, lastIdx, panel };
    STATE.drawerTab = 'overview';
    const tabDefs = [
      ['overview', 'Overview'],
      ['ratios', 'All Ratios'],
      ['rolling', 'Rolling & SIP'],
      ['drawdown', 'Drawdown & Notes'],
    ];
    const tabBtns = tabDefs.map(([id, lbl]) =>
      el('button', {
        type: 'button', class: `drawer-tab-btn${id === 'overview' ? ' active' : ''}`, dataset: { dtab: id },
        onclick: () => {
          STATE.drawerTab = id;
          tabBtns.forEach((b) => b.classList.toggle('active', b.dataset.dtab === id));
          renderDrawerTabContent(ctx);
        },
      }, lbl)
    );

    $('drawerBody').replaceChildren(actionsBar, el('div', { class: 'drawer-tabs', role: 'tablist' }, tabBtns), panel);
    renderDrawerTabContent(ctx);

    STATE.openDrawerCode = fund.code;
    $('fundDrawerBackdrop').classList.remove('hidden');
    activateFocusTrap($('fundDrawer'));
    if ($('btnCloseDrawer')) $('btnCloseDrawer').focus();
    writeAppHash();
  }

  function closeFundDrawer() {
    hideGlobalTooltip();
    const wasOpen = $('fundDrawerBackdrop') && !$('fundDrawerBackdrop').classList.contains('hidden');
    if ($('fundDrawerBackdrop')) $('fundDrawerBackdrop').classList.add('hidden');
    STATE.openDrawerCode = '';
    if (wasOpen) {
      releaseFocusTrap(true);
      writeAppHash();
    }
  }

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
    const eps = 0.5 * Math.pow(10, -digits);
    const pct = Math.abs(v * 100) < eps ? 0 : v * 100;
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

  function fmtDownCap(v, compact = false) {
    if (!Number.isFinite(v)) return '—';
    if (v < 0) return compact ? 'Gained' : 'Gained in drops';
    return `${v.toFixed(0)}%`;
  }

  function $(id) {
    return document.getElementById(id);
  }

  // ---------- Smart Dataset Loader (R2 Function -> Retry -> R2 Public CDN -> Local Fallback) ----------
  async function fetchJsonWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.ok) return { ok: false, status: resp.status, reason: `HTTP ${resp.status}` };
      const sourceHeader = resp.headers.get('X-FundScope-Source') || '';
      const data = await resp.json();
      if (!data || !Array.isArray(data.funds) || !Array.isArray(data.dates)) {
        return { ok: false, reason: 'unexpected JSON shape' };
      }
      return { ok: true, data, sourceHeader };
    } catch (err) {
      const isAbort = err && err.name === 'AbortError';
      return {
        ok: false,
        aborted: isAbort,
        reason: isAbort ? `timed out after ${(timeoutMs / 1000).toFixed(0)}s` : (err && err.message ? err.message : 'network error'),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadUniverseDataset() {
    const attempts = [];
    const setStatus = (msg) => {
      const b = $('provenanceText');
      if (b) b.textContent = msg;
      const s = $('provenanceSummary');
      if (s) s.textContent = msg;
    };

    // 1. Cloudflare Pages Function / Local Server R2 endpoint (generous timeout for ~1 MB JSON on slower links)
    const fromApi = await fetchJsonWithTimeout('/api/universe', 12000);
    if (fromApi.ok) {
      STATE.dataOrigin = fromApi.sourceHeader || 'api-universe';
      return fromApi.data;
    }
    attempts.push(`/api/universe: ${fromApi.reason}`);

    // Retry /api/universe once if it timed out or hit a transient 5xx/network hiccup
    if (fromApi.aborted || !fromApi.status || fromApi.status >= 500) {
      setStatus('Live dataset is taking a moment — retrying…');
      const retryApi = await fetchJsonWithTimeout('/api/universe', 15000);
      if (retryApi.ok) {
        STATE.dataOrigin = retryApi.sourceHeader || 'api-universe';
        return retryApi.data;
      }
      attempts.push(`/api/universe (retry): ${retryApi.reason}`);
    }

    // 2. Direct Cloudflare R2 Custom Domain (only when running on a public web origin, never stall offline localhost)
    const host = window.location.hostname;
    const isLocalHost = host === '127.0.0.1' || host === 'localhost' || host.endsWith('.googlers.com');
    if (!isLocalHost && PUBLIC_R2_BASE) {
      setStatus('Primary endpoint unavailable — trying R2 CDN…');
      const fromR2 = await fetchJsonWithTimeout(`${PUBLIC_R2_BASE}/mf-universe.json`, 10000);
      if (fromR2.ok) {
        STATE.dataOrigin = 'cloudflare-r2-cdn';
        return fromR2.data;
      }
      attempts.push(`R2 CDN: ${fromR2.reason}`);
    }

    // 3. Bundled static fallback (56-fund sample)
    setStatus('Loading bundled offline sample dataset…');
    const staticUrl = new URL('data/mf-universe.json', document.baseURI).toString();
    const fromStatic = await fetchJsonWithTimeout(staticUrl, 12000);
    if (fromStatic.ok) {
      STATE.dataOrigin = 'bundled-static';
      return fromStatic.data;
    }
    attempts.push(`local fallback: ${fromStatic.reason}`);

    const err = new Error(`Unable to load mutual fund dataset (${attempts.join(' · ')}).`);
    err.attempts = attempts;
    throw err;
  }

  // ---------- Tab Navigation & Theme ----------
  function closeMobileNav() {
    const nav = $('workflowBar');
    const btn = $('btnMobileMenu');
    if (nav) nav.classList.remove('nav-open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function switchTab(tabId) {
    STATE.activeTab = tabId;
    closeMobileNav();
    closeBtPicker(false);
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
    if (tabId === 'tab-backtest') {
      if (STATE.tab3SubView === 'sub-stress') renderStressTest();
      else if (STATE.tab3SubView === 'sub-tax') renderTaxHarvester();
      else if (STATE.tab3SubView === 'sub-xray') { if (!STATE.xrayHoldings.length) loadIntoXRay('blueprint'); else renderXRay(); }
      else if (STATE.tab3SubView === 'sub-calc') { renderRegularVsDirect(); renderSWP(); }
      else renderWalkForward();
    }
    if (tabId === 'tab-backtrack') renderBacktracker();
    writeAppHash();
  }

  function switchTab3Sub(subId) {
    STATE.tab3SubView = subId;
    document.querySelectorAll('#tab3SubNav .sub-tab-btn').forEach((btn) => {
      const act = btn.dataset.sub === subId;
      btn.classList.toggle('active', act);
      btn.setAttribute('aria-selected', act ? 'true' : 'false');
    });
    document.querySelectorAll('#tab-backtest .sub-pane').forEach((pane) => {
      pane.classList.toggle('active', pane.id === subId);
    });
    if (subId === 'sub-wf') renderWalkForward();
    if (subId === 'sub-stress') {
      if (!STATE.stressHoldings.length) loadBlueprintIntoStress(false);
      renderStressTest();
    }
    if (subId === 'sub-tax') renderTaxHarvester();
    if (subId === 'sub-xray') {
      if (!STATE.xrayHoldings.length) loadIntoXRay('blueprint');
      else renderXRay();
    }
    if (subId === 'sub-calc') {
      renderRegularVsDirect();
      renderSWP();
    }
    writeAppHash();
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

  // ---------- Deep-link & Shareable URL State (every tab, sub-tab, fund & drawer) ----------
  function writeAppHash(guideInput) {
    const inp = guideInput || (STATE.lastGuideResult && STATE.lastGuideResult.input);
    const p = new URLSearchParams();
    if (inp) {
      p.set('y', String(inp.horizonYears));
      p.set('m', inp.mode);
      p.set('a', String(inp.amount));
      p.set('r', inp.riskComfort);
      p.set('t', String(inp.taxSlabPct));
      if (inp.stepUpPct > 0) p.set('su', String(inp.stepUpPct));
      if (STATE.guideGoalMode === 'target') {
        p.set('gm', 'target');
        p.set('tc', String(Math.round(parseFloat($('gdTargetCorpus').value) || 2500000)));
      }
    }
    if (STATE.activeTab && STATE.activeTab !== 'tab-guide') p.set('tab', STATE.activeTab);
    if (STATE.activeTab === 'tab-backtest' && STATE.tab3SubView !== 'sub-wf') p.set('sub', STATE.tab3SubView);
    if (STATE.activeTab === 'tab-screener' && STATE.screenerCategory) p.set('cat', STATE.screenerCategory);
    if (STATE.activeTab === 'tab-backtest' && STATE.wfCategory) p.set('cat', STATE.wfCategory);
    if (STATE.activeTab === 'tab-backtrack' && $('btFundSelect') && $('btFundSelect').value) {
      p.set('fund', $('btFundSelect').value);
    }
    if (STATE.openDrawerCode) p.set('drawer', STATE.openDrawerCode);
    if (STATE.compareCodes.length) p.set('cmp', STATE.compareCodes.join(','));
    const qs = p.toString();
    if (qs) history.replaceState(null, '', `#${qs}`);
  }

  function writeGuideHash(input) {
    writeAppHash(input);
  }

  function applyGuideHash() {
    const p = new URLSearchParams(window.location.hash.slice(1));
    const y = parseFloat(p.get('y'));
    if (Number.isFinite(y) && y >= 0.5 && y <= 12) $('gdYears').value = String(Math.round(y * 2) / 2);
    if (['sip', 'lumpsum'].includes(p.get('m'))) $('gdMode').value = p.get('m');
    const a = parseFloat(p.get('a'));
    if (Number.isFinite(a) && a >= 1000 && a <= 1e9) $('gdAmount').value = String(Math.round(a));
    if (['0', '5', '10', '15'].includes(p.get('su')) && $('gdStepUp')) $('gdStepUp').value = p.get('su');
    if (p.get('gm') === 'target') {
      STATE.guideGoalMode = 'target';
      const tc = parseFloat(p.get('tc'));
      if (Number.isFinite(tc) && tc >= 50000 && $('gdTargetCorpus')) $('gdTargetCorpus').value = String(Math.round(tc));
    }
    if (['low', 'moderate', 'high'].includes(p.get('r'))) {
      STATE.guideRisk = p.get('r');
      document.querySelectorAll('#gdRiskGroup .risk-opt').forEach((b) => {
        b.classList.toggle('active', b.dataset.risk === STATE.guideRisk);
      });
    }
    if (['0', '20', '30'].includes(p.get('t'))) $('gdTaxSlab').value = p.get('t');

    const catParam = p.get('cat');
    if (catParam === ALL_CATEGORIES_ID) {
      STATE.screenerCategory = ALL_CATEGORIES_ID;
      if ($('scrCategory')) $('scrCategory').value = ALL_CATEGORIES_ID;
    } else if (catParam && STATE.dataset && STATE.dataset.categories.some((c) => c.id === catParam)) {
      STATE.screenerCategory = catParam;
      STATE.wfCategory = catParam;
      if ($('scrCategory')) $('scrCategory').value = catParam;
      if ($('wfCategory')) $('wfCategory').value = catParam;
    }
    const cmpParam = p.get('cmp');
    if (cmpParam && STATE.dataset) {
      const validCmp = cmpParam.split(',').filter((c) => STATE.dataset.funds.some((f) => f.code === c)).slice(0, 4);
      if (validCmp.length) STATE.compareCodes = validCmp;
    }
    const fundParam = p.get('fund');
    if (fundParam && STATE.dataset && STATE.dataset.funds.some((f) => f.code === fundParam) && $('btFundSelect')) {
      STATE.btSelectedCode = fundParam;
      $('btFundSelect').value = fundParam;
      populateBacktrackerEntryDates(fundParam);
      syncBtPickerTrigger();
    }
    const subParam = p.get('sub');
    if (['sub-wf', 'sub-stress', 'sub-tax', 'sub-xray', 'sub-calc'].includes(subParam)) {
      STATE.tab3SubView = subParam;
    }
    const tabParam = p.get('tab');
    const validTabs = ['tab-guide', 'tab-screener', 'tab-backtest', 'tab-backtrack', 'tab-method'];
    return {
      tab: validTabs.includes(tabParam) ? tabParam : 'tab-guide',
      sub: STATE.tab3SubView,
      drawer: p.get('drawer') || '',
    };
  }

  // ---------- TAB 1: FIND MY FUNDS (PLAIN-ENGLISH GUIDE) ----------
  function renderGoalGuide() {
    const ds = STATE.dataset;
    if (!ds) return;

    const years = parseFloat($('gdYears').value);
    const mode = $('gdMode').value;
    const isTargetMode = STATE.guideGoalMode === 'target';
    const stepUpEl = $('gdStepUp');
    if (stepUpEl) {
      stepUpEl.disabled = mode !== 'sip';
      if (mode !== 'sip') stepUpEl.value = '0';
      const stepUpRow = stepUpEl.closest('.wizard-stepup-row');
      if (stepUpRow) stepUpRow.classList.toggle('is-disabled', mode !== 'sip');
    }
    const stepUpPct = mode === 'sip' && stepUpEl ? parseFloat(stepUpEl.value) || 0 : 0;
    const riskComfort = STATE.guideRisk;
    const taxSlabPct = parseFloat($('gdTaxSlab').value);

    // Sync Budget vs Target Goal input visibility
    document.querySelectorAll('#gdGoalModePills .mini-seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.goalMode === STATE.guideGoalMode);
    });
    $('gdAmount').classList.toggle('hidden', isTargetMode);
    $('gdTargetCorpus').classList.toggle('hidden', !isTargetMode);
    $('gdAmountLabel').textContent = isTargetMode
      ? 'Target post-tax corpus'
      : 'Investment';
    $('gdAmountHelp').textContent = isTargetMode
      ? 'Solves the starting Monthly SIP (or Lump Sum) needed to reach your target post-tax corpus across Unlucky, Typical, and Strong markets.'
      : 'Computes exact ₹ allocation split, optional annual SIP step-up, and post-tax outcome range.';

    let amount = readValidatedAmount(
      $('gdAmount'),
      isTargetMode ? null : $('gdAmountError'),
      1000,
      15000,
      mode === 'sip' ? 'Monthly SIP' : 'Lump Sum',
      false
    );
    if ($('gdAmountPreview')) {
      if (isTargetMode) {
        const tc = readValidatedAmount($('gdTargetCorpus'), $('gdAmountError'), 50000, 2500000, 'Target corpus', false);
        $('gdAmountPreview').textContent = `Target: ${fmtInr(tc)} (${C.fmtInrShort(tc)})`;
      } else {
        $('gdAmountPreview').textContent = `${mode === 'sip' ? 'Monthly SIP' : 'Lump Sum'}: ${fmtInr(amount)} (${C.fmtInrShort(amount)})`;
      }
    }
    const revBox = $('gdReverseBox');
    if (isTargetMode) {
      const targetCorpus = readValidatedAmount($('gdTargetCorpus'), $('gdAmountError'), 50000, 2500000, 'Target corpus', false);
      const rev = E.solveReverseGoal(ds, targetCorpus, {
        horizonYears: years,
        mode,
        stepUpPct,
        riskComfort,
        taxSlabPct,
      });
      amount = rev.requiredAmount.typical;
      const suffix = mode === 'sip' ? (stepUpPct > 0 ? `/mo (+${stepUpPct}%/yr)` : '/mo') : ' lump sum';
      revBox.classList.remove('hidden');
      revBox.innerHTML = `
        <div class="reverse-goal-head">
          <span class="eyebrow-inline">REVERSE GOAL SOLVER · TARGET ${fmtInr(targetCorpus)} IN ${years} YRS (POST-TAX)</span>
          <span class="meta-tag">ALLOCATION BELOW USES TYPICAL MARKET SIP</span>
        </div>
        <div class="reverse-goal-grid">
          <div class="rev-tile">
            <div class="rev-tile-k">If Markets Are Unlucky (10th %ile)</div>
            <div class="rev-tile-v">${fmtInr(rev.requiredAmount.conservative)}<span class="fund-cell-sub">${suffix}</span></div>
          </div>
          <div class="rev-tile is-typical">
            <div class="rev-tile-k">Typical Historical Market (Median)</div>
            <div class="rev-tile-v">${fmtInr(rev.requiredAmount.typical)}<span class="fund-cell-sub">${suffix}</span></div>
          </div>
          <div class="rev-tile">
            <div class="rev-tile-k">If Markets Are Strong (90th %ile)</div>
            <div class="rev-tile-v">${fmtInr(rev.requiredAmount.optimistic)}<span class="fund-cell-sub">${suffix}</span></div>
          </div>
        </div>
      `;
    } else if (revBox) {
      revBox.classList.add('hidden');
      revBox.innerHTML = '';
    }

    const horizonText = years < 1 ? `${Math.round(years * 12)} Months` : `${years} ${years === 1 ? 'Year' : 'Years'}`;
    $('gdYearsLabel').textContent = horizonText;

    // Keep range track fill aligned linearly with thumb (0.5 .. 12)
    const sliderPct = Math.max(0, Math.min(100, ((years - 0.5) / 11.5) * 100));
    $('gdYears').style.setProperty('--range-pct', `${sliderPct.toFixed(2)}%`);

    // Sync active pill highlight
    document.querySelectorAll('#gdHorizonPills .pill-btn').forEach((btn) => {
      const v = parseFloat(btn.dataset.years);
      btn.classList.toggle('active', Math.abs(v - years) < 0.01);
    });

    const rec = E.recommendForGoal(ds, {
      horizonYears: years,
      mode,
      amount,
      stepUpPct,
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

    const unitLabel = mode === 'sip' ? (stepUpPct > 0 ? `/mo yr 1 (+${stepUpPct}%/yr)` : '/mo') : ' lump sum';
    $('gdAllocLegend').replaceChildren(
      ...rec.recommendedCategories.map((c, i) =>
        el('div', { class: 'alloc-chip' }, [
          el('div', { class: 'alloc-chip-head' }, [
            el('span', { class: 'legend-dot', style: { background: ALLOC_COLORS[i % ALLOC_COLORS.length] } }),
            el('strong', null, c.category),
          ]),
          el('div', { class: 'alloc-chip-vals' }, [
            el('span', { class: 'alloc-pct mono' }, `${c.weightPct}%`),
            el('span', { class: 'card-sub alloc-amt' }, `${fmtInr(c.allocatedAmountInr)}${unitLabel}`),
          ]),
        ])
      )
    );

    // Realistic Post-Tax Rupee Projection Range
    const proj = rec.projection;
    const stepNote = mode === 'sip' && stepUpPct > 0 ? ` (+${stepUpPct}%/yr step-up)` : '';
    $('gdInvestedMeta').textContent = `Total Invested: ${fmtInr(proj.totalInvested)}${stepNote} · Tested across ${proj.windowsAnalyzed} real historical ${horizonText} stretches`;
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
              Net Gain: <strong class="${gain >= 0 ? 'val-pos' : 'val-neg'}">${gain >= 0 ? '▲ +' : '▼ '}${fmtInr(gain)}</strong> ·
              ${fmtPct(p.xirrNet)}/yr post-tax
            </div>
          </div>
        `;
      })
      .join('');

    // Recommended Categories & Plain-English Shortlisted Fund Cards
    C.renderFanChart($('gdGrowthChart'), proj.path);
    renderAccessibleTable(
      $('gdGrowthDataTable'),
      ['Month', 'Invested', 'Unlucky (10th %ile)', 'Typical (Median)', 'Strong (90th %ile)'],
      proj.path
        .filter((pt, i, arr) => i === 0 || i === arr.length - 1 || pt.month % 12 === 0)
        .map((pt) => [`M${pt.month}`, fmtInr(pt.invested), fmtInr(pt.p10), fmtInr(pt.median), fmtInr(pt.p90)])
    );
    writeGuideHash(rec.input);

    const stack = $('gdCategoriesStack');
    stack.innerHTML = rec.recommendedCategories
      .map((cat, idx) => {
        const color = ALLOC_COLORS[idx % ALLOC_COLORS.length];
        const catMetaObj = ds.categories.find((c) => c.id === cat.category);
        const benchObj = catMetaObj ? ds.benchmarks[catMetaObj.benchmarkId] : null;
        const isProxyBench = benchObj && benchObj.source !== 'official_nse_tri';
        const benchSourceBadge = isProxyBench
          ? '<span class="badge-proxy" title="Built from net-of-fee AMFI category/index funds; not a formal NSE TRI series">Proxy Benchmark</span>'
          : '<span class="badge-tri">Official NSE TRI</span>';
        const fundCards = cat.shortlistedFunds
          .map((f) => {
            const roleBadge = f.isIndex
              ? '<span class="badge badge-green">Low-Cost Index Anchor</span>'
              : `<span class="badge badge-blue">${esc(f.roleTag)}</span>`;
            const feeInfo = fmtFundFeeShort({ ...f, category: cat.category });
            let beatCell = '<span class="rec-stat-v">—</span>';
            if (f.isIndex) {
              beatCell = '<span class="rec-stat-v">Tracks</span>';
            } else if (Number.isFinite(f.roll3YBeatPct)) {
              const filled = Math.round(f.roll3YBeatPct / 10);
              const dots = Array.from({ length: 10 }, (_, k) => `<i class="${k < filled ? 'on' : ''}"></i>`).join('');
              beatCell = `<span class="beat-dots" title="Ahead of its benchmark in ${f.roll3YBeatPct.toFixed(0)}% of three-year periods">${dots}</span>`;
            }
            const dcStr = fmtDownCap(f.downsideCapture, true);

            return `
              <div class="rec-fund-card ${f.isIndex ? 'is-anchor' : ''}">
                <div class="rec-fund-top">
                  <div>
                    ${roleBadge}
                    <div class="rec-fund-name"><button type="button" class="fund-link-btn" data-open-fund="${esc(f.code)}">${esc(f.name)}</button></div>
                    <div class="rec-fund-meta" title="${esc(feeInfo.title)}">${esc(f.style)} · ${f.terVerified === false ? 'Fee not verified' : `Direct Fee ${esc(feeInfo.text)}`}</div>
                  </div>
                  <div class="score-pill" title="Process & Resilience Score (0-100)">${f.resilienceScore}/100</div>
                </div>
                <div class="rec-stats-strip">
                  <div>
                    <span class="rec-stat-k">Median 3Y</span>
                    <span class="rec-stat-v val-pos">${fmtPct(f.roll3YMedian)}</span>
                  </div>
                  <div>
                    <span class="rec-stat-k">Beat Index (/10)</span>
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
                  <div class="rec-fund-foot-left">
                    <button class="star-btn ${STATE.watchlist.has(f.code) ? 'is-starred' : ''}" data-star="${esc(f.code)}" type="button" title="${STATE.watchlist.has(f.code) ? 'Remove from Watchlist' : 'Add to Watchlist'}" aria-label="Toggle watchlist">${STATE.watchlist.has(f.code) ? '★' : '☆'}</button>
                    <button class="btn btn-secondary btn-sm cmp-toggle-btn ${STATE.compareCodes.includes(f.code) ? 'is-picked' : ''}" data-cmp="${esc(f.code)}" type="button">${STATE.compareCodes.includes(f.code) ? '✓ Compared' : '+ Compare'}</button>
                    <a class="btn btn-groww btn-sm" href="${esc(resolveGrowwLink(f).url)}" target="_blank" rel="noopener noreferrer" data-groww-code="${esc(f.code)}" data-groww-name="${esc(f.name)}" data-groww-label="Open on Groww ↗" title="Open ${esc(f.name)} on Groww">Open on Groww ↗</a>
                  </div>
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
                  ${benchSourceBadge}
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

    stack.querySelectorAll('.star-btn[data-star]').forEach((btn) => {
      btn.addEventListener('click', () => toggleWatchlist(btn.dataset.star));
    });

    stack.querySelectorAll('.cmp-toggle-btn[data-cmp]').forEach((btn) => {
      btn.addEventListener('click', () => toggleCompareCode(btn.dataset.cmp));
    });

    stack.querySelectorAll('.fund-link-btn[data-open-fund]').forEach((btn) => {
      btn.addEventListener('click', () => openFundDrawer(btn.dataset.openFund));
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
      ['infoAlpha', 'wInfoAlpha', 'wInfoAlphaVal'],
      ['calmarMartin', 'wCalmarMartin', 'wCalmarMartinVal'],
      ['captureRatio', 'wCaptureRatio', 'wCaptureRatioVal'],
    ];
    let sum = 0;
    for (const [k, inp] of keys) {
      STATE.customWeights[k] = $(inp) ? (parseFloat($(inp).value) || 0) : 0;
      sum += STATE.customWeights[k];
    }
    const denom = sum || 1;
    for (const [k, , lbl] of keys) {
      if ($(lbl)) $(lbl).textContent = `${Math.round((STATE.customWeights[k] / denom) * 100)}%`;
    }
  }

  function applyWeightPreset(preset) {
    const presets = {
      quality:   { rollBeat: 35, downCap: 25, sortino: 20, ter: 15, trail3Y: 5,   lowVol: 0,  infoAlpha: 0,  calmarMartin: 0,  captureRatio: 0 },
      chaser:    { rollBeat: 0,  downCap: 0,  sortino: 0,  ter: 0,  trail3Y: 100, lowVol: 0,  infoAlpha: 0,  calmarMartin: 0,  captureRatio: 0 },
      defensive: { rollBeat: 15, downCap: 30, sortino: 15, ter: 10, trail3Y: 0,   lowVol: 15, infoAlpha: 0,  calmarMartin: 15, captureRatio: 0 },
      risk_adj:  { rollBeat: 15, downCap: 10, sortino: 25, ter: 10, trail3Y: 0,   lowVol: 0,  infoAlpha: 0,  calmarMartin: 25, captureRatio: 15 },
      low_cost:  { rollBeat: 25, downCap: 15, sortino: 10, ter: 45, trail3Y: 0,   lowVol: 5,  infoAlpha: 0,  calmarMartin: 0,  captureRatio: 0 },
      alpha:     { rollBeat: 25, downCap: 10, sortino: 10, ter: 10, trail3Y: 0,   lowVol: 0,  infoAlpha: 30, calmarMartin: 0,  captureRatio: 15 },
    };
    const p = presets[preset];
    if (!p) return;
    const map = [
      ['wRollBeat', 'rollBeat'], ['wDownCap', 'downCap'], ['wSortino', 'sortino'],
      ['wTer', 'ter'], ['wTrail3Y', 'trail3Y'], ['wLowVol', 'lowVol'],
      ['wInfoAlpha', 'infoAlpha'], ['wCalmarMartin', 'calmarMartin'], ['wCaptureRatio', 'captureRatio'],
    ];
    for (const [id, k] of map) if ($(id)) $(id).value = p[k];
    syncWeightsFromSliders();
    renderScreener();
  }

  const SMART_RECIPES = [
    { id: 'all_weather', label: 'All-Weather Compounders', cfg: { minYears: '5', minBeat: '70', maxDownCap: '95', minCalmar: '0.8', hideCloset: true, sort: 'customScore', dir: 'desc', preset: 'quality', view: 'core' } },
    { id: 'sleep_well', label: 'Sleep-Well Defensive', cfg: { minYears: '5', maxDownCap: '90', maxBeta: '0.90', sort: 'martinRatio', dir: 'desc', preset: 'defensive', view: 'dd' } },
    { id: 'alpha_hunters', label: 'Alpha Hunters', cfg: { minYears: '3', activeType: 'active', minIR: '0.25', sort: 'infoRatio', dir: 'desc', preset: 'alpha', view: 'alpha' } },
    { id: 'index_anchors', label: 'True Index Anchors', cfg: { minYears: '', activeType: 'index', sort: 'ter', dir: 'asc', preset: 'low_cost', view: 'core' } },
    { id: 'on_sale', label: 'On Sale (Dip)', cfg: { minYears: '3', minDip: '-10', sort: 'currentDD', dir: 'asc', view: 'dd' } },
    { id: 'closet', label: 'Closet Indexers', cfg: { minYears: '3', activeType: 'closet', sort: 'ter', dir: 'desc', view: 'alpha' } },
    { id: 'watchlist', label: '★ Watchlist', cfg: { cat: ALL_CATEGORIES_ID, minYears: '', watchlistOnly: true, sort: 'customScore', dir: 'desc' } },
  ];

  const CUTOFF_SELECT_IDS = [
    ['maxTer', 'fltMaxTer'], ['minBeat', 'fltMinBeat'], ['maxDownCap', 'fltMaxDownCap'],
    ['minYears', 'fltMinYears'], ['minSharpe', 'fltMinSharpe'], ['minCalmar', 'fltMinCalmar'],
    ['minIR', 'fltMinIR'], ['maxBeta', 'fltMaxBeta'], ['minDip', 'fltMinDip'],
    ['aumTier', 'fltAumTier'], ['activeType', 'fltActiveType'], ['minPct12', 'fltMinPct12'],
  ];

  function clearScreenerCutoffs(defaultMinYears) {
    for (const [k, id] of CUTOFF_SELECT_IDS) {
      if ($(id)) $(id).value = k === 'minYears' && defaultMinYears !== undefined ? defaultMinYears : '';
    }
    if ($('fltHideCloset')) $('fltHideCloset').checked = false;
    if ($('fltWatchlistOnly')) $('fltWatchlistOnly').checked = false;
    if ($('scrSearchInput')) $('scrSearchInput').value = '';
    STATE.screenerSubStyle = '';
  }

  function applySmartRecipe(recipeId, customCfg) {
    const built = SMART_RECIPES.find((r) => r.id === recipeId);
    const cfg = customCfg || (built && built.cfg);
    if (!cfg) return;
    if (STATE.screenerActiveRecipe === recipeId && !customCfg) {
      STATE.screenerActiveRecipe = '';
      clearScreenerCutoffs('3');
      renderSmartScreenPills();
      renderScreener();
      return;
    }
    STATE.screenerActiveRecipe = recipeId;
    clearScreenerCutoffs('');
    if (cfg.cat && $('scrCategory')) $('scrCategory').value = cfg.cat;
    for (const [k, id] of CUTOFF_SELECT_IDS) {
      if (cfg[k] !== undefined && $(id)) $(id).value = String(cfg[k]);
    }
    if ($('fltHideCloset')) $('fltHideCloset').checked = Boolean(cfg.hideCloset);
    if ($('fltWatchlistOnly')) $('fltWatchlistOnly').checked = Boolean(cfg.watchlistOnly);
    if (cfg.view) STATE.screenerColView = cfg.view;
    if (cfg.sort) {
      STATE.screenerSortCol = cfg.sort;
      STATE.screenerSortDir = cfg.dir || SCREENER_DEFAULT_DIR[cfg.sort] || 'desc';
    }
    if (cfg.preset) {
      applyWeightPreset(cfg.preset);
      renderSmartScreenPills();
      return;
    }
    if (cfg.weights) {
      const wMap = [
        ['wRollBeat', 'rollBeat'], ['wDownCap', 'downCap'], ['wSortino', 'sortino'],
        ['wTer', 'ter'], ['wTrail3Y', 'trail3Y'], ['wLowVol', 'lowVol'],
        ['wInfoAlpha', 'infoAlpha'], ['wCalmarMartin', 'calmarMartin'], ['wCaptureRatio', 'captureRatio'],
      ];
      for (const [id, k] of wMap) if ($(id) && Number.isFinite(cfg.weights[k])) $(id).value = cfg.weights[k];
      syncWeightsFromSliders();
    }
    renderSmartScreenPills();
    renderScreener();
  }

  function renderSmartScreenPills() {
    const bar = $('smartScreenPills');
    if (!bar) return;
    const nodes = SMART_RECIPES.map((r) =>
      el('button', {
        type: 'button',
        class: `substyle-pill${STATE.screenerActiveRecipe === r.id ? ' active' : ''}`,
        onclick: () => applySmartRecipe(r.id),
      }, r.label)
    );
    for (const sc of STATE.savedScreens) {
      const rid = `saved:${sc.name}`;
      nodes.push(el('span', { class: 'saved-screen-chip' }, [
        el('button', {
          type: 'button',
          class: `substyle-pill${STATE.screenerActiveRecipe === rid ? ' active' : ''}`,
          onclick: () => applySmartRecipe(rid, sc.cfg),
        }, sc.name),
        el('button', {
          type: 'button', class: 'saved-screen-del', title: `Delete saved screen ${sc.name}`, 'aria-label': `Delete ${sc.name}`,
          onclick: () => {
            STATE.savedScreens = STATE.savedScreens.filter((x) => x.name !== sc.name);
            if (STATE.screenerActiveRecipe === rid) STATE.screenerActiveRecipe = '';
            saveJsonStorage(SCREENS_KEY, STATE.savedScreens);
            renderSmartScreenPills();
          },
        }, '×'),
      ]));
    }
    bar.replaceChildren(...nodes);
  }

  function compareNullable(av, bv, dir) {
    const aOk = Number.isFinite(av);
    const bOk = Number.isFinite(bv);
    if (!aOk && !bOk) return 0;
    if (!aOk) return 1;
    if (!bOk) return -1;
    return dir === 'asc' ? av - bv : bv - av;
  }

  function syncSortHeaders(tableId, activeCol, dir) {
    const tbl = $(tableId);
    if (!tbl) return;
    tbl.querySelectorAll('thead th.sortable').forEach((th) => {
      const isAct = th.dataset.sort === activeCol;
      th.classList.toggle('active-sort', isAct);
      th.setAttribute('aria-sort', isAct ? (dir === 'asc' ? 'ascending' : 'descending') : 'none');
      const ind = th.querySelector('.sort-ind');
      if (ind) ind.textContent = isAct ? (dir === 'asc' ? '↑' : '↓') : '↕';
    });
  }

  const SCREENER_DEFAULT_DIR = {
    name: 'asc', customScore: 'desc', ter: 'asc', aumCr: 'desc',
    roll3Beat: 'desc', roll3Median: 'desc', worst3Y: 'desc', roll3Iqr: 'asc', roll3Pct12: 'desc', roll5Median: 'desc',
    downsideCapture: 'asc', upsideCapture: 'desc', captureRatio: 'desc', battingAvgPct: 'desc',
    sharpe: 'desc', sortino: 'desc', calmar: 'desc', martinRatio: 'desc', omegaRatio: 'desc',
    mSquaredAlpha: 'desc', treynor: 'desc', annVol: 'asc',
    jensenAlpha: 'desc', infoRatio: 'desc', trackingError: 'asc', beta: 'asc', rSquared: 'asc',
    currentDD: 'asc', maxDD: 'desc', fullMaxDD: 'desc', maxRecoveryMonths: 'asc',
    ulcerIndex: 'asc', painIndex: 'asc', cvar95: 'desc', pctMonthsUnderwater: 'asc', worstMonth: 'desc',
    trail1Y: 'desc', trail3Y: 'desc', trail5Y: 'desc', sinceInception: 'desc', mom12Skip1: 'desc',
  };

  function getScreenerColumns(view) {
    const scoreCol = { key: 'customScore', label: 'Score', dir: 'desc', title: 'Weighted 0-100 score from your Custom Rule sliders', val: (r) => r.score, text: (r) => (r.score * 100).toFixed(0), bold: true };
    const sets = {
      core: [
        scoreCol,
        { key: 'ter', label: 'BER / TER', dir: 'asc', title: 'SEBI 2026 Base Expense Ratio (BER); hover for Total TER & Regular TER', val: (r) => (r.fund.terVerified === false ? NaN : (Number.isFinite(r.metrics.feeForRank) ? r.metrics.feeForRank : r.fund.ter)), text: (r) => fmtFundFeeShort(r.fund).text, cellTitle: (r) => fmtFundFeeShort(r.fund).title },
        { key: 'roll3Beat', label: 'Roll 3Y Beat', dir: 'desc', title: '% of 3-year rolling windows beating TRI benchmark', val: (r) => r.metrics.roll3Y ? r.metrics.roll3Y.beatRatePct : NaN, text: (r) => r.metrics.roll3Y && Number.isFinite(r.metrics.roll3Y.beatRatePct) ? `${r.metrics.roll3Y.beatRatePct.toFixed(0)}%` : '—' },
        { key: 'worst3Y', label: 'Worst 3Y', dir: 'desc', title: 'Worst annualized 3-year stretch in fund history', val: (r) => r.metrics.roll3Y ? r.metrics.roll3Y.min : NaN, text: (r) => r.metrics.roll3Y ? fmtPct(r.metrics.roll3Y.min) : '—', cls: (r) => (r.metrics.roll3Y && r.metrics.roll3Y.min >= 0 ? 'val-pos' : 'val-neg') },
        { key: 'downsideCapture', label: 'Down Cap.', dir: 'asc', title: '5Y monthly downside capture vs TRI (<90% = strong cushion)', val: (r) => r.metrics.downsideCapture, text: (r) => fmtDownCap(r.metrics.downsideCapture, true) },
        { key: 'sortino', label: 'Sortino', dir: 'desc', title: '5Y Sortino ratio above historical 91-day RBI T-Bill yields', val: (r) => r.metrics.sortino, text: (r) => fmtNum(r.metrics.sortino, 2) },
        { key: 'maxDD', label: 'Max DD (5Y)', dir: 'desc', title: 'Trailing 5Y peak-to-trough fall (monthly NAVs)', val: (r) => r.metrics.maxDD, text: (r) => fmtPct(r.metrics.maxDD), cls: () => 'val-neg', cellTitle: (r) => `5Y Max DD: ${fmtPct(r.metrics.maxDD)} | Full: ${fmtPct(r.metrics.fullMaxDD)}` },
        { key: 'rSquared', label: 'R² vs TRI', dir: 'asc', title: '5Y monthly R² vs TRI (>0.94 + high fee = Closet Indexer)', val: (r) => r.metrics.rSquared, text: (r) => fmtNum(r.metrics.rSquared, 2) },
        { key: 'trail3Y', label: 'Trail 3Y', dir: 'desc', title: 'Point-to-point trailing 3Y CAGR (use with caution)', val: (r) => r.metrics.trail3Y, text: (r) => fmtPct(r.metrics.trail3Y) },
      ],
      risk: [
        scoreCol,
        { key: 'sharpe', label: 'Sharpe', dir: 'desc', title: '5Y excess return ÷ total volatility (vs 91d T-Bill)', val: (r) => r.metrics.sharpe, text: (r) => fmtNum(r.metrics.sharpe, 2) },
        { key: 'sortino', label: 'Sortino', dir: 'desc', title: '5Y excess return ÷ downside volatility', val: (r) => r.metrics.sortino, text: (r) => fmtNum(r.metrics.sortino, 2) },
        { key: 'calmar', label: 'Calmar', dir: 'desc', title: '5Y annualized return ÷ |Max DD|', val: (r) => r.metrics.calmar, text: (r) => fmtNum(r.metrics.calmar, 2) },
        { key: 'martinRatio', label: 'Martin (UPI)', dir: 'desc', title: 'Excess return ÷ Ulcer Index', val: (r) => r.metrics.martinRatio, text: (r) => fmtNum(r.metrics.martinRatio, 2) },
        { key: 'omegaRatio', label: 'Omega', dir: 'desc', title: 'Probability-weighted gains ÷ losses vs T-Bill', val: (r) => r.metrics.omegaRatio, text: (r) => fmtNum(r.metrics.omegaRatio, 2) },
        { key: 'mSquaredAlpha', label: 'M² Alpha', dir: 'desc', title: 'Volatility-matched Sharpe edge (%/yr vs TRI)', val: (r) => r.metrics.mSquaredAlpha, text: (r) => fmtPct(r.metrics.mSquaredAlpha, 1, true), cls: (r) => (r.metrics.mSquaredAlpha >= 0 ? 'val-pos' : 'val-neg') },
        { key: 'treynor', label: 'Treynor', dir: 'desc', title: 'Excess return ÷ Beta (when β≥0.25 & R²≥0.40)', val: (r) => r.metrics.treynor, text: (r) => fmtPct(r.metrics.treynor, 1) },
        { key: 'annVol', label: 'Ann. Vol', dir: 'asc', title: '5Y annualized monthly volatility', val: (r) => r.metrics.annVol, text: (r) => fmtPct(r.metrics.annVol, 1) },
      ],
      alpha: [
        scoreCol,
        { key: 'jensenAlpha', label: 'Jensen Alpha', dir: 'desc', title: 'Annualized CAPM alpha vs TRI (5Y)', val: (r) => r.metrics.jensenAlpha, text: (r) => fmtPct(r.metrics.jensenAlpha, 1, true), cls: (r) => (r.metrics.jensenAlpha >= 0 ? 'val-pos' : 'val-neg') },
        { key: 'infoRatio', label: 'Info Ratio', dir: 'desc', title: 'Active excess return ÷ Tracking Error', val: (r) => r.metrics.infoRatio, text: (r) => fmtNum(r.metrics.infoRatio, 2), cls: (r) => (r.metrics.infoRatio >= 0 ? 'val-pos' : 'val-neg') },
        { key: 'trackingError', label: 'Track. Err.', dir: 'asc', title: 'Annualized volatility of active return gap', val: (r) => r.metrics.trackingError, text: (r) => fmtPct(r.metrics.trackingError, 1) },
        { key: 'beta', label: 'Beta', dir: 'asc', title: 'Sensitivity to TRI swings (1.0 = market)', val: (r) => r.metrics.beta, text: (r) => fmtNum(r.metrics.beta, 2) },
        { key: 'rSquared', label: 'R²', dir: 'asc', title: 'Correlation squared vs TRI', val: (r) => r.metrics.rSquared, text: (r) => fmtNum(r.metrics.rSquared, 2) },
        { key: 'upsideCapture', label: 'Up Cap.', dir: 'desc', title: '% of benchmark gains captured in up months', val: (r) => r.metrics.upsideCapture, text: (r) => Number.isFinite(r.metrics.upsideCapture) ? `${r.metrics.upsideCapture.toFixed(0)}%` : '—' },
        { key: 'downsideCapture', label: 'Down Cap.', dir: 'asc', title: '% of benchmark fall suffered in down months', val: (r) => r.metrics.downsideCapture, text: (r) => fmtDownCap(r.metrics.downsideCapture, true) },
        { key: 'captureRatio', label: 'Cap. Ratio', dir: 'desc', title: 'Upside Capture ÷ Downside Capture (>1 = convex)', val: (r) => r.metrics.captureRatio, text: (r) => fmtNum(r.metrics.captureRatio, 2) },
        { key: 'battingAvgPct', label: 'Batting %', dir: 'desc', title: '% of months outperforming TRI', val: (r) => r.metrics.battingAvgPct, text: (r) => Number.isFinite(r.metrics.battingAvgPct) ? `${r.metrics.battingAvgPct.toFixed(0)}%` : '—' },
      ],
      dd: [
        scoreCol,
        { key: 'currentDD', label: 'Now vs Peak', dir: 'asc', title: 'Current % drawdown below prior monthly high', val: (r) => r.metrics.currentDD, text: (r) => fmtPct(r.metrics.currentDD), cls: (r) => (r.metrics.currentDD <= -0.08 ? 'val-neg' : '') },
        { key: 'maxDD', label: 'Max DD 5Y', dir: 'desc', title: 'Worst 5Y monthly drawdown', val: (r) => r.metrics.maxDD, text: (r) => fmtPct(r.metrics.maxDD), cls: () => 'val-neg' },
        { key: 'fullMaxDD', label: 'Max DD Full', dir: 'desc', title: 'Worst full-history monthly drawdown', val: (r) => r.metrics.fullMaxDD, text: (r) => fmtPct(r.metrics.fullMaxDD), cls: () => 'val-neg' },
        { key: 'maxRecoveryMonths', label: 'Recov. (m)', dir: 'asc', title: 'Longest 5Y peak-to-recovery duration in months', val: (r) => r.metrics.maxRecoveryMonths, text: (r) => Number.isFinite(r.metrics.maxRecoveryMonths) ? `${Math.round(r.metrics.maxRecoveryMonths)}m` : '—' },
        { key: 'ulcerIndex', label: 'Ulcer Idx', dir: 'asc', title: 'RMS drawdown depth & duration (lower = calmer)', val: (r) => r.metrics.ulcerIndex, text: (r) => fmtNum(r.metrics.ulcerIndex, 1) },
        { key: 'painIndex', label: 'Pain Idx', dir: 'asc', title: 'Mean drawdown depth across all months', val: (r) => r.metrics.painIndex, text: (r) => fmtPct(r.metrics.painIndex, 1) },
        { key: 'cvar95', label: 'CVaR 95%', dir: 'desc', title: 'Avg return during worst 5% of months', val: (r) => r.metrics.cvar95, text: (r) => fmtPct(r.metrics.cvar95, 1), cls: () => 'val-neg' },
        { key: 'pctMonthsUnderwater', label: '% Underw.', dir: 'asc', title: '% of months spent below prior peak', val: (r) => r.metrics.pctMonthsUnderwater, text: (r) => Number.isFinite(r.metrics.pctMonthsUnderwater) ? `${r.metrics.pctMonthsUnderwater.toFixed(0)}%` : '—' },
      ],
      returns: [
        scoreCol,
        { key: 'trail1Y', label: 'Trail 1Y', dir: 'desc', title: 'Trailing 1-year return', val: (r) => r.metrics.trail1Y, text: (r) => fmtPct(r.metrics.trail1Y), cls: (r) => (r.metrics.trail1Y >= 0 ? 'val-pos' : 'val-neg') },
        { key: 'trail3Y', label: 'Trail 3Y', dir: 'desc', title: 'Trailing 3-year CAGR', val: (r) => r.metrics.trail3Y, text: (r) => fmtPct(r.metrics.trail3Y) },
        { key: 'trail5Y', label: 'Trail 5Y', dir: 'desc', title: 'Trailing 5-year CAGR', val: (r) => r.metrics.trail5Y, text: (r) => fmtPct(r.metrics.trail5Y) },
        { key: 'sinceInception', label: 'Inception', dir: 'desc', title: 'CAGR since first tracked NAV', val: (r) => r.metrics.sinceInception, text: (r) => fmtPct(r.metrics.sinceInception) },
        { key: 'roll3Median', label: 'Roll 3Y Med', dir: 'desc', title: 'Median rolling 3Y CAGR', val: (r) => r.metrics.roll3Y ? r.metrics.roll3Y.median : NaN, text: (r) => r.metrics.roll3Y ? fmtPct(r.metrics.roll3Y.median) : '—' },
        { key: 'roll5Median', label: 'Roll 5Y Med', dir: 'desc', title: 'Median rolling 5Y CAGR', val: (r) => r.metrics.roll5Y ? r.metrics.roll5Y.median : NaN, text: (r) => r.metrics.roll5Y ? fmtPct(r.metrics.roll5Y.median) : '—' },
        { key: 'roll3Iqr', label: '3Y IQR', dir: 'asc', title: 'P75 − P25 rolling 3Y spread (tighter = steadier)', val: (r) => r.metrics.roll3Y ? r.metrics.roll3Y.iqr : NaN, text: (r) => r.metrics.roll3Y ? fmtPct(r.metrics.roll3Y.iqr) : '—' },
        { key: 'roll3Pct12', label: '% 3Y ≥12%', dir: 'desc', title: '% of 3Y rolling windows delivering ≥ 12% CAGR', val: (r) => r.metrics.roll3Y ? r.metrics.roll3Y.pctAbove12 : NaN, text: (r) => r.metrics.roll3Y && Number.isFinite(r.metrics.roll3Y.pctAbove12) ? `${r.metrics.roll3Y.pctAbove12.toFixed(0)}%` : '—' },
        { key: 'mom12Skip1', label: 'Mom 12-1', dir: 'desc', title: '12-month momentum skipping most recent month', val: (r) => r.metrics.mom12Skip1, text: (r) => fmtPct(r.metrics.mom12Skip1) },
      ],
    };
    return sets[view] || sets.core;
  }

  function readScreenerSortVal(r, col) {
    if (col === 'customScore') return r.score;
    if (col === 'ter') return r.fund.terVerified === false ? NaN : (Number.isFinite(r.metrics.feeForRank) ? r.metrics.feeForRank : r.fund.ter);
    if (col === 'aumCr') return r.fund.aumCr > 0 ? r.fund.aumCr : NaN;
    if (col === 'roll3Beat') return r.metrics.roll3Y ? r.metrics.roll3Y.beatRatePct : NaN;
    if (col === 'roll3Median') return r.metrics.roll3Y ? r.metrics.roll3Y.median : NaN;
    if (col === 'worst3Y') return r.metrics.roll3Y ? r.metrics.roll3Y.min : NaN;
    if (col === 'roll3Iqr') return r.metrics.roll3Y ? r.metrics.roll3Y.iqr : NaN;
    if (col === 'roll3Pct12') return r.metrics.roll3Y ? r.metrics.roll3Y.pctAbove12 : NaN;
    if (col === 'roll5Median') return r.metrics.roll5Y ? r.metrics.roll5Y.median : NaN;
    return r.metrics ? r.metrics[col] : NaN;
  }

  function syncScreenerRowFocus() {
    const trs = document.querySelectorAll('#screenerTbody tr[data-code]');
    trs.forEach((tr, i) => {
      const act = i === STATE.screenerFocusIdx;
      tr.classList.toggle('row-kbd-focus', act);
      if (act) tr.scrollIntoView({ block: 'nearest' });
    });
  }

  function renderScreener() {
    const ds = STATE.dataset;
    if (!ds) return;
    syncWeightsFromSliders();

    const catId = $('scrCategory').value;
    const isAllCats = catId === ALL_CATEGORIES_ID;
    const catChanged = STATE.screenerCategory !== catId;
    STATE.screenerCategory = catId;
    if (catChanged) STATE.screenerSubStyle = '';
    const showDead = $('scrShowDead').checked;
    const searchQuery = ($('scrSearchInput') ? $('scrSearchInput').value : '').trim().toLowerCase();

    let bench = null;
    if (isAllCats) {
      $('scrCategoryNote').replaceChildren(
        el('span', { class: 'badge-tri' }, 'ALL CATEGORIES'),
        ' Each scheme is measured against its ',
        el('strong', null, 'own SEBI category TRI benchmark'),
        ' so Flexi Cap, Debt, and Arbitrage are never judged on the same yardstick.'
      );
    } else {
      const catMeta = ds.categories.find((c) => c.id === catId);
      bench = ds.benchmarks[catMeta.benchmarkId];
      const isProxyBench = bench.source !== 'official_nse_tri';
      $('scrCategoryNote').replaceChildren(
        isProxyBench
          ? el('span', { class: 'badge-proxy', title: 'Built from net-of-fee AMFI category/index funds; not an official NSE/CRISIL index' }, 'Proxy Benchmark')
          : el('span', { class: 'badge-tri' }, 'Official NSE TRI'),
        ' ', el('strong', null, 'SEBI Mandate: '), catMeta.sebiRule,
        el('br'), el('strong', null, 'Empirical Note: '), catMeta.activeEdgeNote
      );
    }

    const lastIdx = ds.dates.length - 1;
    const rawFundsAll = ds.funds.filter((f) => (isAllCats || f.category === catId) && (showDead || f.status === 'active'));

    // SEBI Sub-Style Peer Filter Pills
    const subBar = $('scrSubStyleBar');
    const buckets = isAllCats ? null : SUBSTYLE_BUCKETS[catId];
    if (subBar) {
      if (buckets && buckets.length) {
        const counts = new Map();
        for (const f of rawFundsAll) {
          const ss = resolveSubStyle(f);
          counts.set(ss, (counts.get(ss) || 0) + 1);
        }
        const availBuckets = buckets.filter((b) => (counts.get(b) || 0) > 0);
        if (availBuckets.length > 1) {
          if (STATE.screenerSubStyle && !availBuckets.includes(STATE.screenerSubStyle)) STATE.screenerSubStyle = '';
          subBar.classList.remove('hidden');
          subBar.replaceChildren(
            el('span', { class: 'substyle-label' }, 'SEBI Sub-Category Peers:'),
            el('button', { type: 'button', class: `substyle-pill${!STATE.screenerSubStyle ? ' active' : ''}`, onclick: () => { STATE.screenerSubStyle = ''; renderScreener(); } }, `All (${rawFundsAll.length})`),
            ...availBuckets.map((b) => el('button', { type: 'button', class: `substyle-pill${STATE.screenerSubStyle === b ? ' active' : ''}`, onclick: () => { STATE.screenerSubStyle = b; renderScreener(); } }, `${b} (${counts.get(b)})`))
          );
        } else { subBar.classList.add('hidden'); STATE.screenerSubStyle = ''; }
      } else { subBar.classList.add('hidden'); STATE.screenerSubStyle = ''; }
    }

    const rawFunds = STATE.screenerSubStyle
      ? rawFundsAll.filter((f) => resolveSubStyle(f) === STATE.screenerSubStyle)
      : rawFundsAll;

    const amcSel = $('scrAmcFilter');
    if (amcSel) {
      const prevAmc = catChanged ? '' : amcSel.value;
      const amcs = Array.from(new Set(rawFunds.map((f) => f.amc).filter(Boolean))).sort();
      amcSel.replaceChildren(
        el('option', { value: '' }, `All Fund Houses (${amcs.length})`),
        ...amcs.map((a) => el('option', { value: a }, a))
      );
      amcSel.value = amcs.includes(prevAmc) ? prevAmc : '';
    }
    const amcFilter = amcSel ? amcSel.value : '';

    const catBenchMap = new Map(ds.categories.map((c) => [c.id, ds.benchmarks[c.benchmarkId]]));
    const computed = rawFunds
      .map((fund) => {
        const fb = isAllCats ? catBenchMap.get(fund.category) : bench;
        if (!fb) return null;
        return { fund, metrics: E.computeFundMetrics(fund, fb.navs, ds.dates, lastIdx) };
      })
      .filter((x) => x && x.metrics);

    const ranked = E.rankCandidates(computed, 'custom', STATE.customWeights);

    const verifiedTerCount = ranked.filter((r) => r.fund.terVerified !== false).length;
    const terSel = $('fltMaxTer');
    const closetChk = $('fltHideCloset');
    if (terSel) {
      const noTer = verifiedTerCount === 0;
      terSel.disabled = noTer;
      if (noTer && terSel.value) terSel.value = '';
      if (terSel.options[0]) terSel.options[0].textContent = noTer ? 'TER verification pending (disabled)' : 'Any Fee';
    }
    if (closetChk) {
      const noTer = verifiedTerCount === 0;
      closetChk.disabled = noTer;
      if (noTer && closetChk.checked) closetChk.checked = false;
    }

    const numVal = (id) => parseFloat($(id) ? $(id).value : '');
    const strVal = (id) => ($(id) ? $(id).value : '');
    const maxTer = numVal('fltMaxTer');
    const minBeat = numVal('fltMinBeat');
    const maxDownCap = numVal('fltMaxDownCap');
    const minYears = numVal('fltMinYears');
    const minSharpe = numVal('fltMinSharpe');
    const minCalmar = numVal('fltMinCalmar');
    const minIR = numVal('fltMinIR');
    const maxBeta = numVal('fltMaxBeta');
    const minDip = numVal('fltMinDip');
    const aumTier = strVal('fltAumTier');
    const activeType = strVal('fltActiveType');
    const minPct12 = numVal('fltMinPct12');
    const hideCloset = $('fltHideCloset') ? $('fltHideCloset').checked : false;
    const watchlistOnly = $('fltWatchlistOnly') ? $('fltWatchlistOnly').checked : false;

    const activeCutoffs = [
      Number.isFinite(maxTer), Number.isFinite(minBeat), Number.isFinite(maxDownCap), Number.isFinite(minYears),
      Number.isFinite(minSharpe), Number.isFinite(minCalmar), Number.isFinite(minIR), Number.isFinite(maxBeta),
      Number.isFinite(minDip), Boolean(aumTier), Boolean(activeType), Number.isFinite(minPct12),
      hideCloset, watchlistOnly,
    ].filter(Boolean).length;
    if ($('fltActiveBadge')) {
      $('fltActiveBadge').textContent = activeCutoffs > 0
        ? `${activeCutoffs} CUTOFF${activeCutoffs === 1 ? '' : 'S'} ACTIVE`
        : 'NO CUTOFFS ACTIVE ↓';
    }

    const filtered = ranked.filter((r) => {
      const m = r.metrics; const f = r.fund;
      if (amcFilter && f.amc !== amcFilter) return false;
      if (searchQuery && !matchesFundQuery(f, searchQuery)) return false;
      if (Number.isFinite(maxTer)) {
        const effFee = Number.isFinite(m.feeForRank) ? m.feeForRank : f.ter;
        if (f.terVerified === false || effFee > maxTer + 1e-9) return false;
      }
      if (Number.isFinite(minBeat) && (!m.roll3Y || !Number.isFinite(m.roll3Y.beatRatePct) || m.roll3Y.beatRatePct < minBeat)) return false;
      if (Number.isFinite(maxDownCap) && (!Number.isFinite(m.downsideCapture) || m.downsideCapture > maxDownCap)) return false;
      if (Number.isFinite(minYears) && (!Number.isFinite(m.monthsAvailable) || m.monthsAvailable < minYears * 12)) return false;
      if (Number.isFinite(minSharpe) && (!Number.isFinite(m.sharpe) || m.sharpe < minSharpe)) return false;
      if (Number.isFinite(minCalmar) && (!Number.isFinite(m.calmar) || m.calmar < minCalmar)) return false;
      if (Number.isFinite(minIR) && (!Number.isFinite(m.infoRatio) || m.infoRatio < minIR)) return false;
      if (Number.isFinite(maxBeta) && (!Number.isFinite(m.beta) || m.beta > maxBeta)) return false;
      if (Number.isFinite(minDip) && (!Number.isFinite(m.currentDD) || m.currentDD * 100 > minDip)) return false;
      if (aumTier) {
        const a = f.aumCr || 0;
        if (a <= 0) return false;
        if (aumTier === 'under2k' && a >= 2000) return false;
        if (aumTier === '2k_15k' && (a < 2000 || a > 15000)) return false;
        if (aumTier === '15k_40k' && (a < 15000 || a > 40000)) return false;
        if (aumTier === 'over40k' && a <= 40000) return false;
        if (aumTier === 'min1k' && a < 1000) return false;
      }
      if (activeType === 'active' && f.isIndex) return false;
      if (activeType === 'index' && !f.isIndex) return false;
      if (activeType === 'closet' && !m.isClosetIndexer) return false;
      if (Number.isFinite(minPct12) && (!m.roll3Y || !Number.isFinite(m.roll3Y.pctAbove12) || m.roll3Y.pctAbove12 < minPct12)) return false;
      if (hideCloset && m.isClosetIndexer) return false;
      if (watchlistOnly && !STATE.watchlist.has(f.code)) return false;
      return true;
    });

    const sortCol = STATE.screenerSortCol;
    const sortDir = STATE.screenerSortDir;
    if ($('scrSortBy') && Array.from($('scrSortBy').options).some((o) => o.value === sortCol)) {
      $('scrSortBy').value = sortCol;
    }

    const sorted = filtered.slice().sort((a, b) => {
      if (sortCol === 'name') {
        const cmp = a.fund.name.localeCompare(b.fund.name);
        return sortDir === 'asc' ? cmp : -cmp;
      }
      return compareNullable(readScreenerSortVal(a, sortCol), readScreenerSortVal(b, sortCol), sortDir);
    });

    STATE.lastFilteredScreener = sorted;
    if (STATE.screenerFocusIdx >= sorted.length) STATE.screenerFocusIdx = sorted.length - 1;
    const deadCount = sorted.filter((r) => r.fund.status !== 'active').length;
    const subTag = STATE.screenerSubStyle ? ` · Peer Group: ${STATE.screenerSubStyle}` : '';
    const benchTag = isAllCats ? 'Own Category TRI' : bench.name;
    $('scrSummaryCount').textContent = `${sorted.length} schemes (${sorted.length - deadCount} active${deadCount ? `, ${deadCount} dead/merged` : ''})${subTag} · Benchmark: ${benchTag}`;

    // Scatter plot with configurable axis preset & click-to-drawer
    const presetKey = STATE.screenerScatterPreset || 'crash_return';
    const pSpec = C.SCATTER_PRESETS && C.SCATTER_PRESETS[presetKey];
    if (pSpec) {
      if ($('scrScatterTitle')) $('scrScatterTitle').textContent = pSpec.title;
      if ($('scrScatterTag')) $('scrScatterTag').textContent = pSpec.tag;
    }
    C.renderScatterChart($('screenerScatterChart'), sorted, {
      preset: presetKey,
      onPointClick: (code) => openFundDrawer(code),
    });
    renderAccessibleTable(
      $('scrScatterDataTable'),
      ['Scheme', 'Score', 'Roll 3Y Median', 'Downside Capture (5Y)', 'Sharpe', 'Fee'],
      sorted.slice(0, 20).map((r) => [
        r.fund.name,
        `${(r.score * 100).toFixed(0)}`,
        r.metrics.roll3Y ? fmtPct(r.metrics.roll3Y.median) : '—',
        fmtDownCap(r.metrics.downsideCapture, true),
        fmtNum(r.metrics.sharpe, 2),
        fmtFundFeeShort(r.fund).text,
      ])
    );

    // Sync column view switcher buttons
    document.querySelectorAll('#scrColViewBar .mini-seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === STATE.screenerColView);
    });

    // Build dynamic sortable header & body using strict safe DOM
    const cols = getScreenerColumns(STATE.screenerColView);
    const onSortClick = (colKey, defDir) => {
      if (STATE.screenerSortCol === colKey) STATE.screenerSortDir = STATE.screenerSortDir === 'asc' ? 'desc' : 'asc';
      else { STATE.screenerSortCol = colKey; STATE.screenerSortDir = defDir || 'desc'; }
      renderScreener();
    };
    const makeSortTh = (colKey, label, defDir, isNum, title, extraCls) => {
      const isAct = sortCol === colKey;
      const th = el('th', {
        class: `${isNum ? 'num ' : ''}sortable${extraCls ? ' ' + extraCls : ''}${isAct ? ' active-sort' : ''}`,
        dataset: { sort: colKey, defaultDir: defDir },
        'aria-sort': isAct ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none',
        title,
      }, el('button', { type: 'button', class: 'sort-th-btn', onclick: () => onSortClick(colKey, defDir) }, [
        `${label} `,
        el('span', { class: 'sort-ind', 'aria-hidden': 'true' }, isAct ? (sortDir === 'asc' ? '↑' : '↓') : '↕'),
      ]));
      return th;
    };

    const thead = $('screenerThead') || $('screenerTable').querySelector('thead');
    thead.replaceChildren(el('tr', null, [
      el('th', { class: 'cmp-col', title: 'Select 2 to 4 funds to compare side-by-side & check overlap' }, 'Cmp'),
      makeSortTh('name', 'Scheme & Mandate', 'asc', false, 'Sort alphabetically', 'sticky-col'),
      ...cols.map((c) => makeSortTh(c.key, c.label, c.dir, true, c.title)),
      el('th', null, 'Flags'),
      el('th', null, 'Audit'),
    ]));

    const tbody = $('screenerTbody');
    if (!sorted.length) {
      const emptyChildren = [
        el('div', null, 'No schemes match the active search & filter cutoffs in this view.'),
      ];
      if (searchQuery && !isAllCats) {
        const sameCatAllSub = STATE.screenerSubStyle
          ? rawFundsAll.filter((f) => matchesFundQuery(f, searchQuery)).length
          : 0;
        const otherCatMatches = ds.funds.filter((f) => f.category !== catId && (showDead || f.status === 'active') && matchesFundQuery(f, searchQuery)).length;
        if (sameCatAllSub > 0) {
          emptyChildren.push(el('div', { style: { marginTop: '10px' } }, el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            onclick: () => { STATE.screenerSubStyle = ''; renderScreener(); },
          }, `Found ${sameCatAllSub} match${sameCatAllSub === 1 ? '' : 'es'} in other ${catId} sub-categories — Show all ${catId} →`)));
        } else if (otherCatMatches > 0) {
          emptyChildren.push(el('div', { style: { marginTop: '10px' } }, el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            onclick: () => {
              if ($('scrCategory')) $('scrCategory').value = ALL_CATEGORIES_ID;
              STATE.screenerSubStyle = '';
              renderScreener();
            },
          }, `Found ${otherCatMatches} matching scheme${otherCatMatches === 1 ? '' : 's'} in other categories — Switch to All Categories →`)));
        }
      }
      tbody.replaceChildren(el('tr', null, el('td', {
        colspan: String(cols.length + 4), class: 'micro-note', style: { textAlign: 'center', padding: '20px' },
      }, emptyChildren)));
      return;
    }

    const trNodes = sorted.map((r, rowIdx) => {
      const m = r.metrics; const f = r.fund;
      const flagEls = [];
      const note = STATE.notes[f.code];
      if (note && note.tag) flagEls.push(el('span', { class: 'badge badge-blue', title: note.text ? `Note: ${note.text}` : 'Personal tag' }, note.tag));
      if (f.isIndex) flagEls.push(el('span', { class: 'badge badge-green' }, 'Direct Index'));
      if (f.status !== 'active') flagEls.push(el('span', { class: 'badge badge-red' }, f.status.replace('_', ' ')));
      if (m.creditEvents && m.creditEvents.length) {
        const worstEv = m.creditEvents.reduce((a, b) => (b.dropPct < a.dropPct ? b : a), m.creditEvents[0]);
        flagEls.push(el('span', { class: 'badge badge-credit', title: `Debt write-down: ${worstEv.dropPct}% in ${worstEv.date}` }, 'Credit Event'));
      }
      if (m.isClosetIndexer) flagEls.push(el('span', { class: 'badge badge-amber' }, 'Closet Indexer'));
      if (m.aumCapacityFlag !== 'Healthy') flagEls.push(el('span', { class: 'badge badge-amber' }, m.aumCapacityFlag));
      if (m.insufficientHistory) flagEls.push(el('span', { class: 'badge badge-muted', title: 'Less than 3 years of track record' }, '<3Y History'));
      if (!flagEls.length) flagEls.push(el('span', { class: 'badge badge-muted' }, 'Clean Active'));

      const rowCls = [
        f.status !== 'active' ? 'row-dead' : f.isIndex ? 'row-highlight' : '',
        rowIdx === STATE.screenerFocusIdx ? 'row-kbd-focus' : '',
      ].filter(Boolean).join(' ');
      const isStarred = STATE.watchlist.has(f.code);
      const isCompared = STATE.compareCodes.includes(f.code);
      const subParts = [];
      if (isAllCats) subParts.push(f.category);
      else subParts.push(f.style);
      subParts.push(f.aumCr > 0 ? `AUM ₹${f.aumCr.toLocaleString('en-IN')} Cr` : 'AUM n/a');
      if (f.stressTestDays50Pct) subParts.push(`50% Liq: ${f.stressTestDays50Pct}d`);

      return el('tr', { class: rowCls, dataset: { code: f.code } }, [
        el('td', { class: 'cmp-col' }, el('input', {
          type: 'checkbox', class: 'scr-cmp-chk', dataset: { code: f.code }, checked: isCompared,
          'aria-label': `Compare ${f.name}`, onchange: () => toggleCompareCode(f.code),
        })),
        el('td', { class: 'sticky-col' }, [
          el('div', { class: 'scheme-name-row' }, [
            el('button', {
              type: 'button', class: `star-btn star-inline${isStarred ? ' is-starred' : ''}`, dataset: { star: f.code },
              title: isStarred ? 'Remove from Watchlist' : 'Add to Watchlist', 'aria-label': `Watchlist ${f.name}`,
              onclick: () => toggleWatchlist(f.code),
            }, isStarred ? '★' : '☆'),
            el('button', {
              type: 'button', class: 'fund-link-btn fund-cell-name',
              onclick: () => openFundDrawer(f.code),
            }, f.name),
          ]),
          el('span', { class: 'fund-cell-sub' }, subParts.join(' · ')),
        ]),
        ...cols.map((c) => {
          const extra = c.cls ? c.cls(r) : '';
          const txt = c.text(r);
          const tdTitle = c.cellTitle ? c.cellTitle(r) : null;
          return el('td', { class: `num mono${extra ? ' ' + extra : ''}`, title: tdTitle }, c.bold ? el('strong', null, txt) : txt);
        }),
        el('td', null, flagEls.reduce((acc, node, i) => (i ? acc.concat(' ', node) : [node]), [])),
        el('td', null, el('button', {
          class: 'btn btn-secondary btn-sm', type: 'button',
          onclick: () => { $('btFundSelect').value = f.code; populateBacktrackerEntryDates(f.code); switchTab('tab-backtrack'); },
        }, 'Audit')),
      ]);
    });
    tbody.replaceChildren(...trNodes);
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
    const amount = readValidatedAmount($('wfAmount'), $('wfAmountError'), 1000, 10000, mode === 'sip' ? 'Monthly SIP' : 'Lump Sum', false);
    const topN = parseInt($('wfTopN').value, 10) || 2;
    const rebalanceFreqMonths = parseInt($('wfRebal').value, 10) || 0;
    const taxSlabPct = parseFloat($('wfTaxSlab').value);
    const taxRegime = $('wfTaxRegime') ? $('wfTaxRegime').value : 'current';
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
      taxRegime,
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
      taxRegime,
      includeDeadFunds: !includeDeadFunds,
      customWeights: STATE.customWeights,
    });
    const catDeadCount = ds.funds.filter((f) => f.category === categoryId && f.status !== 'active').length;
    const avgCur = res.summary.find((s) => s.id === 'category_median').meanXirrNet;
    const avgAlt = altRes.summary.find((s) => s.id === 'category_median').meanXirrNet;
    const survBiasPct = Math.abs(avgAlt - avgCur) * 100;

    // Prominent Survivor-Only & SEBI Reclassification caveat when live feed has few historical closures
    const caveatEl = $('wfSurvivorCaveat');
    if (caveatEl) {
      if (catDeadCount === 0 || (ds.meta.mode === 'live_amfi' && ds.meta.deadCount < 5)) {
        caveatEl.innerHTML = `<strong>Survivor-Only &amp; Reclassification Caveat:</strong> This category currently has <strong>${catDeadCount}</strong> closed/merged scheme${catDeadCount === 1 ? '' : 's'} on file (pre-tracking historical closures are not yet backfilled), and SEBI's 2017–18 recategorization / Nov 2020 Flexi Cap mandate mean earlier peer ranks reflect today's labels. Treat active-fund averages as slightly optimistic upper bounds.`;
        caveatEl.classList.remove('hidden');
      } else {
        caveatEl.classList.add('hidden');
      }
    }

    const byReturn = res.summary.slice().sort((a, b) => b.medianXirrNet - a.medianXirrNet);
    const best = byReturn[0];
    const idxStrat = res.summary.find((s) => s.id === 'index_baseline');
    const chaser = res.summary.find((s) => s.id === 'trailing_3y');
    const customStrat = res.summary.find((s) => s.id === 'custom');
    const topSignal = res.signalIC[0];

    const wfCol = STATE.wfSortCol;
    const wfDir = STATE.wfSortDir;
    syncSortHeaders('wfLeaderboardTable', wfCol, wfDir);
    const sorted = res.summary.slice().sort((a, b) => {
      if (wfCol === 'name') {
        const cmp = a.name.localeCompare(b.name);
        return wfDir === 'asc' ? cmp : -cmp;
      }
      if (wfCol === 'beatIndexPct') {
        const av = a.id === 'index_baseline' ? NaN : a.beatIndexPct;
        const bv = b.id === 'index_baseline' ? NaN : b.beatIndexPct;
        return compareNullable(av, bv, wfDir);
      }
      return compareNullable(a[wfCol], b[wfCol], wfDir);
    });

    const taxRegimeLabel = taxRegime === 'historical' ? 'Historical Indian tax rules (at exit)' : "Today's FY25–26 tax rules";
    const idxCostNote = res.config.indexAnnualDragPct > 0
      ? ` (deducting ~${res.config.indexAnnualDragPct.toFixed(2)}%/yr est. index TER + tracking diff)`
      : '';
    const sigConfidence = topSignal
      ? ` (${topSignal.isSignificant ? 'statistically significant' : 'low statistical power'}, t=${topSignal.icTStat >= 0 ? '+' : ''}${topSignal.icTStat})`
      : '';

    // Plain-English Bottom Line callout for non-technical readers
    $('wfPlainSummary').innerHTML = `
      <strong>Plain-English Bottom Line for ${esc(categoryId)} (${horizonYears}-Year ${mode === 'sip' ? 'SIP' : 'Lump Sum'} · ${esc(taxRegimeLabel)}):</strong>
      Across ${res.cohortRange.count} overlapping start dates (<strong>~${res.cohortRange.independentPeriods} independent ${horizonYears}Y periods</strong>), <strong>${esc(best.short)}</strong> delivered the strongest post-tax median return (<strong>${fmtPct(best.medianXirrNet)}/yr</strong> vs. <strong>${fmtPct(idxStrat.medianXirrNet)}/yr</strong> for an investable Direct Index fund${idxCostNote}).
      ${customStrat.medianXirrNet >= chaser.medianXirrNet
        ? `Focusing on process quality (your Custom Rule) beat naive 3Y return-chasing by <strong>${fmtPct(customStrat.medianXirrNet - chaser.medianXirrNet, 2, true)}/yr</strong>.`
        : `Return-chasing edged ahead in this specific window, though with deeper average drawdowns (${fmtPct(chaser.avgMaxDD)}).`}
      ${topSignal ? ` Strongest historical signal here: <strong>${esc(topSignal.label)}</strong>${sigConfidence}.` : ''}
    `;

    $('wfCohortMeta').textContent = `${res.cohortRange.count} overlapping quarterly starts (~${res.cohortRange.independentPeriods} independent ${horizonYears}Y periods · ${res.cohortRange.firstStart.slice(0, 7)} → ${res.cohortRange.lastStart.slice(0, 7)}) · ${res.config.indexBaselineName}`;

    $('wfVerdictBanner').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Top Out-of-Sample Path</div>
        <div class="kpi-value ${best.medianXirrNet >= 0 ? 'val-pos' : 'val-neg'}">${fmtPct(best.medianXirrNet)}</div>
        <div class="kpi-sub"><strong>${esc(best.short)}</strong> · Beat Index in ${best.beatIndexPct.toFixed(0)}% of cohorts (~${res.cohortRange.independentPeriods} indep. periods)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Investable Direct Index Baseline</div>
        <div class="kpi-value ${idxStrat.medianXirrNet < 0 ? 'val-neg' : ''}">${fmtPct(idxStrat.medianXirrNet)}</div>
        <div class="kpi-sub">Avg Max DD ${fmtPct(idxStrat.avgMaxDD)} · ${res.config.indexAnnualDragPct > 0 ? `Net of −${res.config.indexAnnualDragPct.toFixed(2)}%/yr est. index cost` : '0 switching churn'}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Custom Rule vs. Return Chaser</div>
        <div class="kpi-value ${customStrat.medianXirrNet >= chaser.medianXirrNet ? 'val-pos' : 'val-neg'}">${customStrat.medianXirrNet >= chaser.medianXirrNet ? '▲ ' : '▼ '}${fmtPct(customStrat.medianXirrNet - chaser.medianXirrNet, 2, true)}</div>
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
            <td class="sticky-col">
              <span class="fund-cell-name">${esc(s.name)} ${tag}</span>
              <span class="fund-cell-sub">${esc(s.desc)}</span>
            </td>
            <td class="num mono ${s.medianXirrNet < 0 ? 'val-neg' : s.medianXirrNet >= idxStrat.medianXirrNet - 1e-5 ? 'val-pos' : ''}"><strong>${fmtPct(s.medianXirrNet)}</strong></td>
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
    renderAccessibleTable(
      $('wfEquityDataTable'),
      ['Strategy', 'Start Value', 'End Value (Gross)'],
      series.map((s) => [
        s.label,
        s.points.length ? fmtInr(s.points[0].value) : '—',
        s.points.length ? fmtInr(s.points[s.points.length - 1].value) : '—',
      ])
    );
    $('wfCohortPicks').innerHTML = pickNotes.join(' &nbsp;|&nbsp; ');
  }

  // ---------- TAB 3 SUB-VIEW 02: PORTFOLIO BASKET STRESS TESTER ----------
  function buildAllFundsOptionsHtml(selectedCode) {
    const ds = STATE.dataset;
    const groups = new Map();
    for (const f of ds.funds) {
      if (f.status !== 'active') continue;
      if (!groups.has(f.category)) groups.set(f.category, []);
      groups.get(f.category).push(f);
    }
    let html = '';
    for (const [cat, list] of groups.entries()) {
      html += `<optgroup label="${esc(cat)}">`;
      for (const f of list) {
        html += `<option value="${esc(f.code)}" ${f.code === selectedCode ? 'selected' : ''}>${esc(f.name)}</option>`;
      }
      html += '</optgroup>';
    }
    return html;
  }

  function loadBlueprintIntoStress(renderNow = true) {
    const ds = STATE.dataset;
    if (!ds) return;
    const rec = STATE.lastGuideResult || E.recommendForGoal(ds, { horizonYears: 5, mode: 'sip', amount: 15000, riskComfort: 'moderate', taxSlabPct: 30 });
    const picks = [];
    for (const cat of rec.recommendedCategories) {
      // Pick the first resilient active or index option from each category
      const f = cat.shortlistedFunds.find((x) => !x.isIndex) || cat.shortlistedFunds[0];
      if (f) picks.push({ code: f.code, weightPct: cat.weightPct });
    }
    if (!picks.length && ds.funds.length >= 2) {
      picks.push({ code: ds.funds[0].code, weightPct: 50 }, { code: ds.funds[1].code, weightPct: 50 });
    }
    STATE.stressHoldings = picks.slice(0, 5);
    renderStressRows();
    if (renderNow) renderStressTest();
  }

  function loadCompareCodesIntoStress() {
    if (STATE.compareCodes.length < 2) return;
    const n = STATE.compareCodes.length;
    const baseW = Math.floor(100 / n);
    STATE.stressHoldings = STATE.compareCodes.map((code, i) => ({
      code,
      weightPct: i === 0 ? 100 - baseW * (n - 1) : baseW,
    }));
    renderStressRows();
    switchTab('tab-backtest');
    switchTab3Sub('sub-stress');
  }

  function renderStressRows() {
    const wrap = $('stressRows');
    if (!wrap || !STATE.dataset) return;
    const totalW = STATE.stressHoldings.reduce((s, h) => s + (Number(h.weightPct) || 0), 0);
    if ($('stressWeightSum')) {
      $('stressWeightSum').textContent = `TOTAL WEIGHT: ${totalW}%${totalW !== 100 ? ' (AUTO-NORMALIZED)' : ''}`;
    }

    wrap.innerHTML = STATE.stressHoldings
      .map(
        (h, idx) => `
        <div class="stress-row" data-row-idx="${idx}">
          <select class="st-fund-sel" aria-label="Portfolio fund ${idx + 1}">${buildAllFundsOptionsHtml(h.code)}</select>
          <input class="st-weight-inp" type="number" min="5" max="100" step="5" value="${h.weightPct}" aria-label="Allocation weight percent" />
          <button type="button" class="btn btn-secondary btn-sm st-rm-btn" ${STATE.stressHoldings.length <= 1 ? 'disabled' : ''} title="Remove fund">×</button>
        </div>
      `
      )
      .join('');

    wrap.querySelectorAll('.stress-row').forEach((rowEl) => {
      const idx = parseInt(rowEl.dataset.rowIdx, 10);
      rowEl.querySelector('.st-fund-sel').addEventListener('change', (e) => {
        STATE.stressHoldings[idx].code = e.target.value;
        renderStressTest();
      });
      rowEl.querySelector('.st-weight-inp').addEventListener('input', (e) => {
        STATE.stressHoldings[idx].weightPct = Math.max(0, parseFloat(e.target.value) || 0);
        const sum = STATE.stressHoldings.reduce((s, h) => s + (Number(h.weightPct) || 0), 0);
        if ($('stressWeightSum')) {
          $('stressWeightSum').textContent = `TOTAL WEIGHT: ${sum}%${sum !== 100 ? ' (AUTO-NORMALIZED)' : ''}`;
        }
        renderStressTest();
      });
      rowEl.querySelector('.st-rm-btn').addEventListener('click', () => {
        if (STATE.stressHoldings.length <= 1) return;
        STATE.stressHoldings.splice(idx, 1);
        renderStressRows();
        renderStressTest();
      });
    });
  }

  function renderStressTest() {
    const ds = STATE.dataset;
    if (!ds) return;
    if (!STATE.stressHoldings.length) loadBlueprintIntoStress(false);

    const mode = $('stMode').value;
    $('stAmountLabel').textContent = mode === 'sip' ? 'MONTHLY SIP (₹)' : 'ONE-TIME LUMP SUM (₹)';
    $('stStepUp').disabled = mode !== 'sip';
    if (mode !== 'sip') $('stStepUp').value = '0';

    const amount = Math.max(1000, parseFloat($('stAmount').value) || 15000);
    const stepUpPct = mode === 'sip' ? parseFloat($('stStepUp').value) || 0 : 0;
    const taxSlabPct = parseFloat($('stTaxSlab').value) || 30;
    const errEl = $('stressError');

    let res;
    try {
      res = E.stressTestPortfolio(ds, STATE.stressHoldings, {
        mode,
        amount,
        stepUpPct,
        taxSlabPct,
        applyTaxes: true,
      });
      errEl.classList.add('hidden');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
      return;
    }

    const xirrDiff = res.basketSim.xirrNet - res.benchSim.xirrNet;
    const divBenefit = res.diversificationBenefitDD; // positive = basket fell less than weighted standalone parts

    $('stKpiGrid').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Combined Post-Tax XIRR</div>
        <div class="kpi-value ${xirrDiff >= 0 ? 'val-pos' : 'val-neg'}">${fmtPct(res.basketSim.xirrNet)}</div>
        <div class="kpi-sub">vs. ${esc(res.benchmarkName)}: ${fmtPct(res.benchSim.xirrNet)} (${fmtPct(xirrDiff, 2, true)})</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Combined Max Drawdown</div>
        <div class="kpi-value val-neg">${fmtPct(res.basketSim.maxDD)}</div>
        <div class="kpi-sub">Benchmark Max DD: ${fmtPct(res.benchSim.maxDD)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Diversification Cushion</div>
        <div class="kpi-value ${divBenefit >= 0 ? 'val-pos' : ''}">${divBenefit >= 0 ? '+' : ''}${(divBenefit * 100).toFixed(1)}%</div>
        <div class="kpi-sub">Basket vs. weighted standalone DD (${fmtPct(res.weightedStandaloneDD)})</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Net Post-Tax Wealth</div>
        <div class="kpi-value">${fmtInr(res.basketSim.finalNetValue)}</div>
        <div class="kpi-sub">Invested: ${fmtInr(res.basketSim.totalInvested)} · Tax: ${fmtInr(res.basketSim.totalTaxPaid)}</div>
      </div>
    `;

    if ($('stRiskRatioStrip')) {
      const bm = res.basketMetrics;
      if (bm) {
        $('stRiskRatioStrip').replaceChildren(
          makeRatioChip('Sharpe (5Y)', fmtNum(bm.sharpe, 2), '', 'Extra return above safe govt T-Bills per unit of total ups & downs. Above 1.0 is strong.'),
          makeRatioChip('Sortino (5Y)', fmtNum(bm.sortino, 2), '', 'Extra return above govt T-Bills per unit of painful drops only. Above 1.0 is strong.'),
          makeRatioChip('Calmar (5Y)', fmtNum(bm.calmar, 2), '', 'Yearly return divided by the worst 5-year fall. Higher means better reward for crash risk.'),
          makeRatioChip('Martin (UPI)', fmtNum(bm.martinRatio, 2), '', 'Excess return divided by how deep and long drawdowns lasted. Higher = calmer ride.'),
          makeRatioChip('CVaR 95% (Mo)', fmtPct(bm.cvar95, 1), 'val-neg', 'Average monthly loss during the worst 5% of months (tail-risk gauge).'),
          makeRatioChip('Ann. Volatility', fmtPct(bm.annVol, 1), '', 'Typical yearly swing size up or down. Lower means a steadier portfolio.'),
          makeRatioChip('Info Ratio', fmtNum(bm.infoRatio, 2), '', 'How consistently the basket beat its blended benchmark. Above 0.5 is strong.')
        );
        $('stRiskRatioStrip').classList.remove('hidden');
      } else {
        $('stRiskRatioStrip').classList.add('hidden');
      }
    }

    if ($('stCrashBenchTag')) {
      $('stCrashBenchTag').textContent = `PEAK-TO-TROUGH FALL VS. ${res.benchmarkName.toUpperCase()}`;
    }
    if ($('stChartTitle')) {
      $('stChartTitle').textContent = `Blended Portfolio vs. ${res.benchmarkName} (₹)`;
    }

    $('stCrashGrid').innerHTML = res.crashScorecard.length
      ? res.crashScorecard
          .map((ep) => {
            const cushioned = ep.cushionDiff >= 0;
            return `
              <div class="crash-card">
                <div class="crash-title">${esc(ep.name)}</div>
                <div class="crash-period">${esc(ep.period)}</div>
                <div class="crash-nums">
                  <div>
                    <span class="rec-stat-k">Your Basket</span>
                    <span class="rec-stat-v ${ep.basketReturn >= 0 ? 'val-pos' : 'val-neg'}">${fmtPct(ep.basketReturn)}</span>
                  </div>
                  <div>
                    <span class="rec-stat-k">Blended Bench</span>
                    <span class="rec-stat-v ${ep.benchmarkReturn >= 0 ? 'val-pos' : 'val-neg'}">${fmtPct(ep.benchmarkReturn)}</span>
                  </div>
                </div>
                <div>
                  <span class="badge ${cushioned ? 'badge-green' : 'badge-red'}">${cushioned ? `▲ +${(ep.cushionDiff * 100).toFixed(1)}% cushion` : `▼ ${(ep.cushionDiff * 100).toFixed(1)}% deeper`}</span>
                </div>
              </div>
            `;
          })
          .join('')
      : '<div class="micro-note">Selected funds do not share enough history to overlap major historical Indian crash windows.</div>';

    $('stRangeMeta').textContent = `COMMON HISTORY: ${res.startDate.slice(0, 7)} → ${res.endDate.slice(0, 7)} (${res.months} MONTHS · ANNUAL REBALANCE)`;
    C.renderLineChart($('stWealthChart'), [
      { label: 'Your Combined Portfolio', color: 'var(--accent)', points: res.basketSim.equityCurve },
      { label: res.benchmarkName, color: 'var(--text-secondary)', dashed: true, points: res.benchSim.equityCurve },
    ], { ariaLabel: `Combined portfolio versus ${res.benchmarkName} wealth chart` });
  }

  // ---------- TAB 3 SUB-VIEW 03: INDIA ₹1.25L/FY LTCG TAX HARVESTER ----------
  function renderTaxHarvester() {
    const mode = $('txMode').value;
    $('txAmountLabel').textContent = mode === 'sip' ? 'MONTHLY SIP (₹)' : 'ONE-TIME LUMP SUM (₹)';
    $('txStepUp').disabled = mode !== 'sip';
    if (mode !== 'sip') $('txStepUp').value = '0';

    const modelMode = $('txModelMode') ? $('txModelMode').value : 'constant';
    const useHistory = modelMode === 'historical';
    if ($('txCagrField')) $('txCagrField').classList.toggle('hidden', useHistory);

    const amount = Math.max(1000, parseFloat($('txAmount').value) || 25000);
    const stepUpPct = mode === 'sip' ? parseFloat($('txStepUp').value) || 0 : 0;
    const horizonYears = parseInt($('txYears').value, 10) || 10;
    const expectedCagrPct = parseFloat($('txCagr').value) || 12;

    const histNavs = useHistory && STATE.dataset && STATE.dataset.benchmarks && STATE.dataset.benchmarks.NIFTY500_TRI
      ? STATE.dataset.benchmarks.NIFTY500_TRI.navs.filter((v) => Number.isFinite(v) && v > 0)
      : null;

    const res = E.simulateTaxHarvesting({
      mode,
      amount,
      stepUpPct,
      horizonYears,
      expectedCagrPct,
      stampDutyPct: 0.005,
      settlementDragPct: 0.05,
      historicalNavs: histNavs,
    });

    $('txYearsVal').textContent = `${res.yearsSimulated} Years`;
    $('txCagrVal').textContent = `${expectedCagrPct.toFixed(1)}%`;

    const modelTag = res.modeSource === 'historical_tri'
      ? `Real Nifty 500 TRI (${res.yearsSimulated}Y)`
      : `${res.yearsSimulated}Y @ ${expectedCagrPct.toFixed(1)}% CAGR`;

    $('txSummaryNote').innerHTML = `
      <strong>Tax-Harvesting Verdict (${esc(modelTag)}):</strong>
      By booking up to <strong>₹1,25,000</strong> of tax-free Long-Term Capital Gains each March (shared per PAN across all equity holdings) and reinvesting after <strong>${fmtInr(res.totalFrictionCost)}</strong> in est. stamp duty &amp; T+2 slippage, you net-save
      <strong class="val-pos">▲ ${fmtInr(res.taxSaved)}</strong> — raising post-tax wealth from <strong>${fmtInr(res.noHarvestNet)}</strong> to <strong>${fmtInr(res.harvestNet)}</strong>.
    `;

    $('txKpiGrid').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Tax Without Harvesting</div>
        <div class="kpi-value val-neg">${fmtInr(res.noHarvestTax)}</div>
        <div class="kpi-sub">All gains taxed at exit (only 1× ₹1.25L exemption)</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Tax With Annual Harvesting</div>
        <div class="kpi-value">${fmtInr(res.harvestTax)}</div>
        <div class="kpi-sub">Exempt LTCG harvested: ${fmtInr(res.totalHarvestedExempt)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Total Tax Legally Saved</div>
        <div class="kpi-value val-pos">${fmtInr(res.taxSaved)}</div>
        <div class="kpi-sub">Zero risk added · Same equity exposure</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Net Post-Tax Corpus</div>
        <div class="kpi-value">${fmtInr(res.harvestNet)}</div>
        <div class="kpi-sub">Total Invested: ${fmtInr(res.totalInvested)}</div>
      </div>
    `;

    $('txLedgerTbody').innerHTML = res.yearlyLedger
      .map(
        (row) => `
        <tr>
          <td class="mono"><strong>Year ${row.year}</strong> <span class="fund-cell-sub">(March)</span></td>
          <td class="num mono">${fmtInr(row.portfolioValue)}</td>
          <td class="num mono ${row.harvestedGain > 0 ? 'val-pos' : ''}">${fmtInr(row.harvestedGain)}</td>
          <td class="num mono ${row.taxSavedThatYear > 0 ? 'val-pos' : ''}">${fmtInr(row.taxSavedThatYear)}</td>
        </tr>
      `
      )
      .join('');
  }

  // ---------- TAB 3 SUB-VIEW 02b: SAVED PORTFOLIOS ----------
  function renderSavedPortfolioSelect() {
    const sel = $('stSavedSelect');
    if (!sel) return;
    sel.replaceChildren(
      el('option', { value: '' }, STATE.savedPortfolios.length ? `Saved Portfolios (${STATE.savedPortfolios.length})…` : 'Saved Portfolios…'),
      ...STATE.savedPortfolios.map((p, i) => el('option', { value: String(i) }, `${p.name} (${p.holdings.length})`))
    );
  }

  // ---------- TAB 3 SUB-VIEW 04: PORTFOLIO X-RAY ----------
  function loadIntoXRay(source) {
    const ds = STATE.dataset;
    if (!ds) return;
    let list = [];
    if (source === 'compare' && STATE.compareCodes.length) {
      const w = Math.round(100 / STATE.compareCodes.length);
      list = STATE.compareCodes.map((code) => ({ code, weightPct: w }));
    } else if (source === 'watchlist' && STATE.watchlist.size) {
      const codes = Array.from(STATE.watchlist).filter((c) => ds.funds.some((f) => f.code === c)).slice(0, 8);
      const w = Math.max(5, Math.round(100 / (codes.length || 1)));
      list = codes.map((code) => ({ code, weightPct: w }));
    } else if (source === 'stress' && STATE.stressHoldings.length) {
      list = STATE.stressHoldings.map((h) => ({ code: h.code, weightPct: h.weightPct }));
    } else {
      const rec = STATE.lastGuideResult || E.recommendForGoal(ds, { horizonYears: 5, mode: 'sip', amount: 15000, riskComfort: 'moderate', taxSlabPct: 30 });
      for (const cat of rec.recommendedCategories) {
        const f = cat.shortlistedFunds.find((x) => !x.isIndex) || cat.shortlistedFunds[0];
        if (f) list.push({ code: f.code, weightPct: cat.weightPct });
      }
    }
    if (!list.length && ds.funds.length >= 2) {
      list = [{ code: ds.funds[0].code, weightPct: 50 }, { code: ds.funds[1].code, weightPct: 50 }];
    }
    STATE.xrayHoldings = list.slice(0, 8);
    renderXRayRows();
    renderXRay();
  }

  function renderXRayRows() {
    const wrap = $('xrRows');
    if (!wrap || !STATE.dataset) return;
    const sum = STATE.xrayHoldings.reduce((s, h) => s + (Number(h.weightPct) || 0), 0);
    if ($('xrWeightSum')) {
      $('xrWeightSum').textContent = `TOTAL WEIGHT: ${Math.round(sum)}%${Math.abs(sum - 100) > 0.5 ? ' (AUTO-NORMALIZED)' : ''} · 100% CLIENT-SIDE`;
    }
    wrap.replaceChildren(...STATE.xrayHoldings.map((h, idx) => {
      const sel = el('select', { class: 'st-fund-sel', 'aria-label': `X-Ray fund ${idx + 1}`, onchange: (e) => { STATE.xrayHoldings[idx].code = e.target.value; renderXRay(); } });
      safePopulateFundSelect(sel, h.code, true);
      const inp = el('input', {
        class: 'st-weight-inp', type: 'number', min: '1', max: '100000000', step: '5', value: String(h.weightPct),
        'aria-label': 'Weight or amount',
        oninput: (e) => {
          STATE.xrayHoldings[idx].weightPct = Math.max(0, parseFloat(e.target.value) || 0);
          const s = STATE.xrayHoldings.reduce((acc, x) => acc + (Number(x.weightPct) || 0), 0);
          if ($('xrWeightSum')) $('xrWeightSum').textContent = `TOTAL: ${Math.round(s)}${Math.abs(s - 100) > 0.5 ? ' (AUTO-NORMALIZED)' : ''} · 100% CLIENT-SIDE`;
          renderXRay();
        },
      });
      const rm = el('button', {
        type: 'button', class: 'btn btn-secondary btn-sm', disabled: STATE.xrayHoldings.length <= 1, title: 'Remove fund',
        onclick: () => { STATE.xrayHoldings.splice(idx, 1); renderXRayRows(); renderXRay(); },
      }, '×');
      return el('div', { class: 'stress-row' }, [sel, inp, rm]);
    }));
  }

  function parseXRayCsv() {
    const raw = ($('xrPasteCsv') ? $('xrPasteCsv').value : '').trim();
    const errEl = $('xrError');
    if (!raw || !STATE.dataset) return;
    const tokens = raw.split(/[;\n]+/).map((s) => s.trim()).filter(Boolean);
    const parsed = [];
    let sumAmt = 0;
    for (const line of tokens) {
      const parts = line.split(',').map((s) => s.trim());
      if (!parts[0]) continue;
      const q = parts[0].toLowerCase();
      const wt = Math.max(1, parseFloat(parts[1]) || 10);
      let fund = STATE.dataset.funds.find((f) => f.code.toLowerCase() === q || (f.isin && f.isin.toLowerCase() === q));
      if (!fund) {
        let bestSc = 0;
        for (const cand of STATE.dataset.funds) {
          const sc = scoreFundQuery(cand, parts[0]);
          if (sc > bestSc) { bestSc = sc; fund = cand; }
        }
      }
      if (fund) {
        parsed.push({ code: fund.code, weightPct: wt });
        sumAmt += wt;
      }
    }
    if (!parsed.length) {
      errEl.textContent = 'No matching AMFI codes or scheme names found. Use format: 122639, 40; 118989, 30';
      errEl.classList.remove('hidden');
      return;
    }
    errEl.classList.add('hidden');
    STATE.xrayHoldings = parsed.slice(0, 8);
    if (sumAmt >= 10000 && $('xrTotalValue')) $('xrTotalValue').value = String(Math.round(sumAmt));
    renderXRayRows();
    renderXRay();
  }

  function renderXRay() {
    const ds = STATE.dataset;
    const out = $('xrResults');
    const errEl = $('xrError');
    if (!ds || !out) return;
    const totalVal = Math.max(10000, parseFloat($('xrTotalValue') ? $('xrTotalValue').value : '1000000') || 1000000);
    let res;
    try {
      res = E.analyzePortfolioXRay(ds, STATE.xrayHoldings, { totalValueInr: totalVal });
      errEl.classList.add('hidden');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
      out.replaceChildren();
      return;
    }

    const scoreCls = res.healthScore >= 80 ? 'is-good' : res.healthScore >= 60 ? 'is-mid' : 'is-bad';
    const kpi = (lbl, val, sub, cls) => el('div', { class: 'kpi-card' }, [
      el('div', { class: 'kpi-label' }, lbl),
      el('div', { class: `kpi-value${cls ? ' ' + cls : ''}` }, val),
      el('div', { class: 'kpi-sub' }, sub),
    ]);
    const scoreCard = el('div', { class: 'kpi-card xray-score-card' }, [
      el('div', { class: `xray-score-dial ${scoreCls}` }, String(res.healthScore)),
      el('div', null, [
        el('div', { class: 'kpi-label' }, 'Portfolio Health Score'),
        el('div', { class: 'kpi-sub', style: { marginTop: '4px' } }, `${res.items.length} fund${res.items.length === 1 ? '' : 's'} · ${fmtInr(res.totalValueInr)} · ${res.commonMonths}m overlap`),
      ]),
    ]);
    const annualFeeInr = Number.isFinite(res.weightedBer) ? res.totalValueInr * (res.weightedBer / 100) : NaN;
    const saveSub = Number.isFinite(res.annualCommissionSavedInr)
      ? `Saves ~${fmtInr(res.annualCommissionSavedInr)}/yr vs Regular (${res.weightedSpread.toFixed(2)}% spread)`
      : `Est. ~${fmtInr(res.totalValueInr * 0.0085)}/yr saved vs Regular (illustrative 0.85%)`;

    const kpiGrid = el('div', { class: 'kpi-grid' }, [
      scoreCard,
      kpi('Weighted Base Fee (BER)', Number.isFinite(res.weightedBer) ? `${res.weightedBer.toFixed(2)}%` : '—',
        Number.isFinite(annualFeeInr) ? `~${fmtInr(annualFeeInr)}/yr · Total TER ${Number.isFinite(res.weightedTer) ? res.weightedTer.toFixed(2) + '%' : '—'}` : 'Fee unverified'),
      kpi('Diversification Ratio', fmtNum(res.diversificationRatio, 2), `Effective independent bets: ${fmtNum(res.effectiveBets, 1)} of ${res.items.length}`),
      kpi('Direct-Plan Edge', Number.isFinite(res.annualCommissionSavedInr) ? `${fmtInr(res.annualCommissionSavedInr)}/yr` : 'Active', saveSub, 'val-pos'),
    ]);

    const barCard = (title, items) => el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, el('h3', null, title)),
      el('div', { class: 'xray-bar-list' }, items.map((it) => el('div', null, [
        el('div', { class: 'xray-bar-head' }, [el('span', null, it.label), el('strong', { class: 'mono' }, `${it.pct.toFixed(0)}%`)]),
        el('div', { class: 'xray-bar-track' }, el('div', { class: 'xray-bar-fill', style: { width: `${Math.min(100, it.pct)}%` } })),
      ]))),
    ]);

    const taxItems = [
      { label: 'Equity / Arbitrage / BAF (12.5% LTCG / 20% STCG)', pct: res.taxBreakdown.equity },
      { label: 'Debt / Liquid (Marginal Slab Rate)', pct: res.taxBreakdown.debt },
    ].filter((x) => x.pct > 0);

    const issuesCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-head' }, [el('h3', null, 'Diagnostic Action Checklist'), el('span', { class: 'meta-tag' }, `${res.issues.length} FINDING${res.issues.length === 1 ? '' : 'S'}`)]),
      el('div', { class: 'xray-issue-list' }, res.issues.map((iss) =>
        el('div', { class: `xray-issue sev-${iss.severity}` }, [
          el('div', { class: 'xray-issue-title' }, iss.title),
          el('div', null, iss.detail),
        ])
      )),
    ]);

    const nodes = [kpiGrid];
    if (res.portMetrics) {
      const pm = res.portMetrics;
      nodes.push(el('div', { class: 'ratio-strip' }, [
        makeRatioChip('Blended Sharpe', fmtNum(pm.sharpe, 2), '', 'Portfolio return above safe govt T-Bills per unit of total ups & downs. Above 1.0 is strong.'),
        makeRatioChip('Blended Sortino', fmtNum(pm.sortino, 2), '', 'Portfolio return above govt T-Bills per unit of downside drops only. Above 1.0 is strong.'),
        makeRatioChip('Blended Calmar', fmtNum(pm.calmar, 2), '', 'Yearly return divided by the worst 5-year fall. Higher is smoother.'),
        makeRatioChip('Blended Martin', fmtNum(pm.martinRatio, 2), '', 'Excess return divided by drawdown depth and duration. Higher = calmer recovery.'),
        makeRatioChip('Max DD (5Y)', fmtPct(pm.maxDD), 'val-neg', 'Biggest peak-to-bottom fall of this combined portfolio over the last 5 years.'),
        makeRatioChip('CVaR 95% (Mo)', fmtPct(pm.cvar95, 1), 'val-neg', 'Average monthly loss during the worst 5% of months.'),
        makeRatioChip('Ann. Volatility', fmtPct(pm.annVol, 1), '', 'Typical yearly swing size up or down. Lower means a steadier ride.'),
      ]));
    }
    nodes.push(issuesCard);
    nodes.push(el('div', { class: 'two-col-layout' }, [
      barCard('Category Allocation', res.categoryBreakdown),
      barCard('Fund House (AMC) Concentration', res.amcBreakdown),
    ]));
    nodes.push(barCard('Indian Tax-Class Split', taxItems));

    if (res.items.length >= 2) {
      const names = res.items.map((it) => it.fund.name.split(' ').slice(0, 3).join(' '));
      const tbl = el('table', { class: 'data-table corr-table' }, [
        el('thead', null, el('tr', null, [el('th', null, 'Fund'), ...names.map((n) => el('th', null, n))])),
        el('tbody', null, res.corrMatrix.map((row, i) => el('tr', null, [
          el('td', null, names[i]),
          ...row.map((v, j) => {
            if (i === j) return el('td', { class: 'corr-self' }, '100%');
            if (!Number.isFinite(v)) return el('td', null, '—');
            const cls = v >= 0.90 ? 'corr-high' : v >= 0.78 ? 'corr-mid' : 'corr-low';
            return el('td', { class: cls }, `${Math.round(v * 100)}%`);
          }),
        ]))),
      ]);
      nodes.push(el('div', { class: 'card' }, [
        el('div', { class: 'card-head' }, [el('h3', null, 'Pairwise Return Correlation Matrix'), el('span', { class: 'meta-tag' }, '≥90% = HIGH OVERLAP')]),
        el('div', { class: 'table-scroll' }, tbl),
      ]));
    }
    out.replaceChildren(...nodes);
  }

  // ---------- TAB 3 SUB-VIEW 05: REGULAR VS DIRECT & SWP ----------
  function populateCalcSelects() {
    const ds = STATE.dataset;
    if (!ds) return;
    const rdSel = $('rdFundPick');
    if (rdSel) {
      const opts = [el('option', { value: '' }, 'Manual TER inputs')];
      for (const f of ds.funds) {
        if (f.status !== 'active' || f.terVerified === false) continue;
        const baseDir = Number.isFinite(f.ber) && f.ber > 0 ? f.ber : f.ter;
        const dirLbl = Number.isFinite(f.ber) && f.ber > 0 && Math.abs(f.ter - f.ber) >= 0.05
          ? `${baseDir.toFixed(2)}% BER`
          : `${baseDir.toFixed(2)}% Dir`;
        const regRef = Number.isFinite(f.regBer) && f.regBer > baseDir ? f.regBer : f.regTer;
        opts.push(el('option', { value: f.code }, `${f.name} (${dirLbl}${Number.isFinite(regRef) ? ` / ${regRef.toFixed(2)}% Reg` : ''})`));
      }
      rdSel.replaceChildren(...opts);
    }
    const swpBench = $('swpBench');
    if (swpBench) {
      swpBench.replaceChildren(...ds.categories.map((c) => el('option', { value: c.benchmarkId }, `${c.id} (${ds.benchmarks[c.benchmarkId].name})`)));
      swpBench.value = 'NIFTY500_TRI';
    }
  }

  function renderRegularVsDirect() {
    if (!$('rdKpiGrid')) return;
    const mode = $('rdMode').value;
    if ($('rdAmountLabel')) $('rdAmountLabel').textContent = mode === 'sip' ? 'MONTHLY SIP (₹)' : 'ONE-TIME LUMP SUM (₹)';
    if ($('rdStepUp')) { $('rdStepUp').disabled = mode !== 'sip'; if (mode !== 'sip') $('rdStepUp').value = '0'; }
    const amount = Math.max(1000, parseFloat($('rdAmount').value) || 15000);
    const stepUpPct = mode === 'sip' ? parseFloat($('rdStepUp').value) || 0 : 0;
    const horizonYears = parseInt($('rdYears').value, 10) || 15;
    const directTerPct = Math.max(0, parseFloat($('rdDirectTer').value) || 0);
    const regularTerPct = Math.max(directTerPct, parseFloat($('rdRegularTer').value) || directTerPct);
    const grossCagrPct = parseFloat($('rdGrossCagr').value) || 13;
    if ($('rdYearsVal')) $('rdYearsVal').textContent = `${horizonYears} Years`;
    if ($('rdGrossCagrVal')) $('rdGrossCagrVal').textContent = `${grossCagrPct.toFixed(1)}%`;

    const res = E.simulateRegularVsDirect({ mode, amount, stepUpPct, horizonYears, grossCagrPct, directTerPct, regularTerPct });
    const kpi = (l, v, s, c) => el('div', { class: 'kpi-card' }, [el('div', { class: 'kpi-label' }, l), el('div', { class: `kpi-value${c ? ' ' + c : ''}` }, v), el('div', { class: 'kpi-sub' }, s)]);
    $('rdKpiGrid').replaceChildren(
      kpi('Direct Plan Value', fmtInr(res.directVal), `Invested: ${fmtInr(res.invested)} · TER ${directTerPct.toFixed(2)}%`, 'val-pos'),
      kpi('Regular Plan Value', fmtInr(res.regularVal), `TER ${regularTerPct.toFixed(2)}% (+${res.spreadPct.toFixed(2)}%/yr spread)`),
      kpi('Total Wealth Lost', fmtInr(res.wealthLost), `${res.pctOfFinalLost.toFixed(1)}% of your Direct-plan corpus`, 'val-neg'),
      kpi('Fees vs. Lost Growth', fmtInr(res.extraCommissionPaid), `Extra fees + ${fmtInr(res.lostCompounding)} lost compounding`)
    );
    C.renderLineChart($('rdChart'), [
      { label: 'Direct Plan', color: 'var(--green)', points: res.curveDir },
      { label: 'Regular Plan', color: 'var(--red)', dashed: true, points: res.curveReg },
    ], { ariaLabel: 'Regular versus Direct plan growth comparison' });
  }

  function renderSWP() {
    if (!$('swpKpiGrid')) return;
    const corpus = Math.max(100000, parseFloat($('swpCorpus').value) || 10000000);
    const monthlyWithdrawal = Math.max(1000, parseFloat($('swpMonthly').value) || 45000);
    const inflationPct = Math.max(0, parseFloat($('swpInflation').value) || 0);
    const horizonYears = parseInt($('swpYears').value, 10) || 15;
    const model = $('swpModel').value;
    const useHist = model === 'historical';
    if ($('swpCagrField')) $('swpCagrField').classList.toggle('hidden', useHist);
    if ($('swpBenchField')) $('swpBenchField').classList.toggle('hidden', !useHist);
    const expectedCagrPct = parseFloat($('swpCagr').value) || 10;
    const taxClass = $('swpTaxClass').value;
    const taxSlabPct = parseFloat($('swpTaxSlab').value) || 30;
    if ($('swpYearsVal')) $('swpYearsVal').textContent = `${horizonYears} Years`;

    let historicalNavs = null;
    if (useHist && STATE.dataset) {
      const bId = $('swpBench') ? $('swpBench').value : 'NIFTY500_TRI';
      const b = STATE.dataset.benchmarks[bId];
      if (b && Array.isArray(b.navs)) historicalNavs = b.navs.filter((v) => Number.isFinite(v) && v > 0);
    }
    const res = E.simulateSWP({ corpus, monthlyWithdrawal, inflationPct, horizonYears, expectedCagrPct, taxClass, taxSlabPct, applyTaxes: true, historicalNavs });
    const kpi = (l, v, s, c) => el('div', { class: 'kpi-card' }, [el('div', { class: 'kpi-label' }, l), el('div', { class: `kpi-value${c ? ' ' + c : ''}` }, v), el('div', { class: 'kpi-sub' }, s)]);
    const survCls = res.survivalRatePct >= 90 ? 'val-pos' : res.survivalRatePct >= 70 ? '' : 'val-neg';
    $('swpKpiGrid').replaceChildren(
      kpi('Survival Rate', `${res.survivalRatePct.toFixed(0)}%`, `${res.cohorts} path${res.cohorts === 1 ? '' : 's'} · ${res.yearsSimulated}Y · ${res.withdrawalRatePct.toFixed(1)}% yr-1 SWR`, survCls),
      kpi('Median Ending Corpus', fmtInr(res.medianEnding), res.mode === 'historical' ? `Worst cohort: ${fmtInr(res.worstEnding)}` : (res.depletedMonth ? `Depleted at month ${res.depletedMonth}` : 'Corpus intact')),
      kpi('Total Net Withdrawn', fmtInr(res.medianWithdrawn), `Inflation-indexed at +${inflationPct.toFixed(1)}%/yr`),
      kpi('Total FIFO Tax Paid', fmtInr(res.medianTax), taxClass === 'debt' ? `${taxSlabPct}% slab on gain portion` : '20% STCG / 12.5% LTCG (₹1.25L/FY exempt)')
    );
    const series = [{ label: res.mode === 'historical' ? 'Median Cohort' : 'Remaining Corpus', color: 'var(--accent)', points: res.medianCurve }];
    if (res.worstCurve && res.worstCurve.length >= 2) {
      series.push({ label: 'Worst Historical Cohort', color: 'var(--red)', dashed: true, points: res.worstCurve });
    }
    C.renderLineChart($('swpChart'), series, { ariaLabel: 'SWP remaining corpus trajectory' });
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
      const mo = ds.dates[i].slice(5, 7);
      if (Number.isFinite(fund.navs[i]) && (mo === '01' || mo === '04' || mo === '07' || mo === '10')) {
        opts.push(ds.dates[i]);
      }
    }
    if (!opts.length) {
      const first = fund.navs.findIndex((v) => Number.isFinite(v));
      if (first >= 0) opts.push(ds.dates[first]);
    }
    sel.replaceChildren(...opts.map((d) => el('option', { value: d }, d.slice(0, 7))));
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
    if (fundCode) STATE.btSelectedCode = fundCode;
    syncBtPickerTrigger();
    const entryDate = $('btEntryDate').value;
    const mode = $('btMode').value;
    $('btAmountLabel').textContent = mode === 'sip' ? 'Monthly SIP (₹)' : 'One-Time Lump Sum (₹)';
    if ($('btStepUp')) {
      $('btStepUp').disabled = mode !== 'sip';
      if (mode !== 'sip') $('btStepUp').value = '0';
    }
    const stepUpPct = mode === 'sip' && $('btStepUp') ? parseFloat($('btStepUp').value) || 0 : 0;
    const amount = readValidatedAmount($('btAmount'), $('btAmountError'), 1000, 15000, mode === 'sip' ? 'Monthly SIP' : 'Lump Sum', false);
    const exitTriggerAlphaPct = parseFloat($('btTriggerAlpha').value);
    const taxSlabPct = parseFloat($('btTaxSlab').value);
    const taxRegime = $('btTaxRegime') ? $('btTaxRegime').value : 'current';
    const applyTaxes = $('btApplyTaxes').checked;

    const bt = E.backtrackFund(ds, {
      fundCode,
      entryDate,
      mode,
      amount,
      stepUpPct,
      taxSlabPct,
      applyTaxes,
      applyExitLoad: applyTaxes,
      taxRegime,
      exitTriggerAlphaPct,
    });
    STATE.lastBtResult = bt;

    const diffVsIdx = bt.holdSim.finalNetValue - bt.idxSim.finalNetValue;
    const xirrDiff = bt.holdSim.xirrNet - bt.idxSim.xirrNet;
    const regimeTag = taxRegime === 'historical' ? 'Historical tax rules' : "Today's FY25–26 rules";
    const feeInfo = fmtFundFeeShort(bt.fund);

    const btActionBar = $('btFundActionBar');
    if (btActionBar) {
      const g = resolveGrowwLink(bt.fund);
      const growwLink = el('a', {
        class: 'btn btn-groww btn-sm',
        href: g.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        'data-groww-code': String(bt.fund.code || ''),
        'data-groww-name': bt.fund.name || '',
        'data-groww-label': 'Open on Groww (Direct) ↗',
        title: g.exact ? `Open ${bt.fund.name} Direct Growth on Groww` : `Find ${bt.fund.name} on Groww`,
      }, 'Open on Groww (Direct) ↗');
      if (!g.exact) hydrateGrowwAnchor(growwLink, bt.fund, 'Open on Groww (Direct) ↗');
      btActionBar.replaceChildren(
        growwLink,
        el('button', {
          class: 'btn btn-secondary btn-sm',
          type: 'button',
          onclick: () => openFundDrawer(bt.fund.code),
        }, 'Open Fund Overview & Disclosures'),
        el('span', { class: 'micro-note', style: { marginLeft: 'auto' } }, `${bt.fund.amc || 'AMFI'} · #${bt.fund.code}${bt.fund.isin ? ` · ${bt.fund.isin}` : ''}`)
      );
    }

    $('btKpiGrid').innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">Your Post-Tax XIRR</div>
        <div class="kpi-value ${bt.holdSim.xirrNet >= bt.idxSim.xirrNet ? 'val-pos' : 'val-neg'}">${fmtPct(bt.holdSim.xirrNet)}</div>
        <div class="kpi-sub">vs. Investable Index ${fmtPct(bt.idxSim.xirrNet)} (${xirrDiff >= 0 ? '▲ ' : '▼ '}${fmtPct(xirrDiff, 2, true)})</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Net Wealth (After Tax)</div>
        <div class="kpi-value">${fmtInr(bt.holdSim.finalNetValue)}</div>
        <div class="kpi-sub">Invested: ${fmtInr(bt.holdSim.totalInvested)} · ${bt.monthsHeld} months</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Gap vs. Direct Index</div>
        <div class="kpi-value ${diffVsIdx >= 0 ? 'val-pos' : 'val-neg'}">${diffVsIdx >= 0 ? '▲ +' : '▼ '}${fmtInr(diffVsIdx)}</div>
        <div class="kpi-sub">${esc(bt.indexBaselineName)}: ${fmtInr(bt.idxSim.finalNetValue)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Tax + Exit Load Paid</div>
        <div class="kpi-value">${fmtInr(bt.holdSim.totalTaxPaid + bt.holdSim.totalExitLoadPaid)}</div>
        <div class="kpi-sub">${esc(regimeTag)} · Max DD: <span class="val-neg">${fmtPct(bt.holdSim.maxDD)}</span></div>
      </div>
    `;

    if ($('btRatioStrip')) {
      const catMeta = ds.categories.find((c) => c.id === bt.fund.category);
      const benchObj = catMeta && ds.benchmarks[catMeta.benchmarkId];
      const fm = benchObj ? E.computeFundMetrics(bt.fund, benchObj.navs, ds.dates, ds.dates.length - 1) : null;
      if (fm) {
        $('btRatioStrip').replaceChildren(
          makeRatioChip('Sharpe (5Y)', fmtNum(fm.sharpe, 2), '', 'Extra return above govt T-Bills per unit of total ups & downs. Above 1.0 is strong.'),
          makeRatioChip('Sortino (5Y)', fmtNum(fm.sortino, 2), '', 'Extra return above govt T-Bills per unit of downside drops only. Above 1.0 is strong.'),
          makeRatioChip('Calmar (5Y)', fmtNum(fm.calmar, 2), '', 'Yearly return divided by worst 5-year fall. Higher = better crash resilience.'),
          makeRatioChip('Martin (UPI)', fmtNum(fm.martinRatio, 2), '', 'Excess return divided by drawdown depth & duration. Higher = calmer wait.'),
          makeRatioChip('M² Alpha', fmtPct(fm.mSquaredAlpha, 2, true), fm.mSquaredAlpha >= 0 ? 'val-pos' : 'val-neg', 'Extra yearly return vs. the index after scaling both to the exact same risk level.'),
          makeRatioChip('Max Recovery', Number.isFinite(fm.maxRecoveryMonths) ? `${Math.round(fm.maxRecoveryMonths)}m` : 'Unrecovered', '', 'Longest wait (in months) to climb back to a previous peak over the last 5 years.')
        );
        $('btRatioStrip').classList.remove('hidden');
      } else {
        $('btRatioStrip').classList.add('hidden');
      }
    }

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
          <div class="snap-tile-v">${em ? fmtDownCap(em.downsideCapture, true) : '—'}</div>
        </div>
        <div class="snap-tile">
          <div class="snap-tile-k">Direct Fee</div>
          <div class="snap-tile-v" title="${esc(feeInfo.title)}">${bt.fund.terVerified === false ? 'Unverified' : esc(feeInfo.text)}</div>
        </div>
        <div class="snap-tile">
          <div class="snap-tile-k">Scheme Status</div>
          <div class="snap-tile-v">${esc(bt.fund.status === 'active' ? 'Active' : bt.fund.status.toUpperCase())}</div>
        </div>
      </div>
      ${bt.fund.statusNote ? `<p class="micro-note"><strong>Lifecycle Note:</strong> ${esc(bt.fund.statusNote)}</p>` : ''}
    `;

    const tr = bt.triggerEvent;
    const lossNote = bt.triggerSim.totalLossesOffset > 0
      ? ` (${fmtInr(bt.triggerSim.totalLossesOffset)} capital losses offset under Sec 70/74)`
      : '';
    $('btTriggerVerdict').innerHTML = tr.triggered
      ? `
        <div class="insight-callout" style="margin-top:0">
          <strong>Exit Rule Triggered on ${esc(tr.switchDate.slice(0, 7))}:</strong>
          3Y rolling alpha fell below ${tr.thresholdAlphaPct}% for 4 consecutive quarters. Switching to Direct Index yielded
          <strong>${fmtInr(bt.triggerSim.finalNetValue)}</strong> (${fmtPct(bt.triggerSim.xirrNet)} net XIRR) — a net difference of
          <strong class="${tr.netBenefitInr >= 0 ? 'val-pos' : 'val-neg'}">${tr.netBenefitInr >= 0 ? '▲ +' : '▼ '}${fmtInr(tr.netBenefitInr)}</strong>
          after paying ${fmtInr(bt.triggerSim.totalTaxPaid + bt.triggerSim.totalExitLoadPaid)} in total taxes &amp; exit loads${lossNote}.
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
      { label: bt.indexBaselineName, color: 'var(--text-secondary)', dashed: true, points: bt.idxSim.equityCurve },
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
    renderAccessibleTable(
      $('btWealthDataTable'),
      ['Path', 'Total Invested', 'Final Net Wealth', 'Post-Tax XIRR', 'Tax + Load Paid'],
      [
        ['Fund (Hold)', fmtInr(bt.holdSim.totalInvested), fmtInr(bt.holdSim.finalNetValue), fmtPct(bt.holdSim.xirrNet), fmtInr(bt.holdSim.totalTaxPaid + bt.holdSim.totalExitLoadPaid)],
        [bt.indexBaselineName, fmtInr(bt.idxSim.totalInvested), fmtInr(bt.idxSim.finalNetValue), fmtPct(bt.idxSim.xirrNet), fmtInr(bt.idxSim.totalTaxPaid + bt.idxSim.totalExitLoadPaid)],
        ...(tr.triggered ? [['Objective Exit Trigger', fmtInr(bt.triggerSim.totalInvested), fmtInr(bt.triggerSim.finalNetValue), fmtPct(bt.triggerSim.xirrNet), fmtInr(bt.triggerSim.totalTaxPaid + bt.triggerSim.totalExitLoadPaid)]] : []),
      ]
    );

    const catMetaBt = ds.categories.find((c) => c.id === bt.fund.category);
    const benchBt = catMetaBt && ds.benchmarks[catMetaBt.benchmarkId];
    const rWin = STATE.btRollWin || 36;
    const rYrs = rWin / 12;
    document.querySelectorAll('#btRollWinPills .mini-seg-btn').forEach((b) => {
      b.classList.toggle('active', parseInt(b.dataset.win, 10) === rWin);
    });
    if ($('btRollingTitle')) $('btRollingTitle').textContent = `Rolling ${rYrs}-Year Returns: Fund vs. Benchmark`;
    if ($('btRollingMeta')) $('btRollingMeta').textContent = `EVERY ${rYrs}-YEAR STRETCH IN THE FUND'S HISTORY`;
    const roll = rWin === 36
      ? bt.rollingSeries
      : E.computeRollingSeries(bt.fund.navs, benchBt ? benchBt.navs : null, ds.dates, rWin, ds.dates.length - 1);
    const rollSeries = [{ label: `Fund, ${rYrs}Y return`, color: 'var(--accent)', points: roll.filter((p) => Number.isFinite(p.fund)).map((p) => ({ date: p.date, value: p.fund })) }];
    const rollBenchPts = roll.filter((p) => Number.isFinite(p.bench)).map((p) => ({ date: p.date, value: p.bench }));
    if (rollBenchPts.length >= 2) rollSeries.push({ label: `Benchmark, ${rYrs}Y return`, color: 'var(--text-secondary)', dashed: true, points: rollBenchPts });
    C.renderLineChart($('btRollingChart'), rollSeries, {
      format: 'pct',
      ariaLabel: `Rolling ${rYrs}-year returns, fund versus benchmark`,
      marker: roll.length && bt.entryDate >= roll[0].date ? { date: bt.entryDate, label: `Entry ${bt.entryDate.slice(0, 7)}` } : null,
    });
    if ($('btDrawdownChart') && benchBt) {
      const dd = E.computeDrawdownSeries(bt.fund.navs, benchBt.navs, ds.dates, ds.dates.length - 1);
      C.renderDrawdownChart($('btDrawdownChart'), dd.fund, dd.bench, {
        fundLabel: bt.fund.name.split(' ').slice(0, 3).join(' '),
        benchLabel: benchBt.name,
      });
    }

    const qTextMap = { Q1: 'Top 25%', Q2: 'Above Avg', Q3: 'Below Avg', Q4: 'Bottom 25%' };
    $('btQuartileStrip').innerHTML = bt.yearlyAudit
      .map(
        (y) => `
        <div class="q-tile q-${y.quartile}">
          <div class="q-year">${y.year}</div>
          <div class="q-badge">${y.quartile} · ${qTextMap[y.quartile] || ''}</div>
          <div class="q-ret">${y.fundReturn >= 0 ? '▲ ' : '▼ '}${fmtPct(y.fundReturn, 1, true)}</div>
          <div class="q-ret">vs TRI ${y.excess >= 0 ? '▲ ' : '▼ '}${fmtPct(y.excess, 1, true)}</div>
        </div>
      `
      )
      .join('');
    if (STATE.activeTab === 'tab-backtrack') writeAppHash();
  }

  // ---------- Import & Live AMFI Lookup Modal ----------
  function initImportModal() {
    const modal = $('importModal');
    const closeImp = () => {
      const wasOpen = !modal.classList.contains('hidden');
      modal.classList.add('hidden');
      if (wasOpen) releaseFocusTrap(true);
    };
    $('btnOpenImport').addEventListener('click', () => {
      modal.classList.remove('hidden');
      $('impError').classList.add('hidden');
      activateFocusTrap(modal);
      if ($('liveSearchInput')) $('liveSearchInput').focus();
    });
    $('btnCloseImport').addEventListener('click', closeImp);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeImp();
    });

    $('impFile').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      if (file.size > 2 * 1024 * 1024) {
        $('impError').textContent = 'File exceeds 2 MB limit. Please upload a smaller JSON or CSV file.';
        $('impError').classList.remove('hidden');
        e.target.value = '';
        return;
      }
      $('impError').classList.add('hidden');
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
    STATE.btSelectedCode = fund.code;
    $('btFundSelect').value = fund.code;
    populateBacktrackerEntryDates(fund.code);
    syncBtPickerTrigger();
    recordBtRecent(fund.code);
  }

  // ---------- Backtracker Smart Fund Finder ----------
  const AMC_MONO_OVERRIDES = [
    ['parag parikh', 'PP'], ['ppfas', 'PP'],
    ['aditya birla', 'AB'], ['birla sun', 'AB'],
    ['icici prudential', 'IC'], ['hdfc', 'HD'],
    ['sbi', 'SB'], ['kotak', 'KM'], ['axis', 'AX'],
    ['nippon', 'NI'], ['motilal oswal', 'MO'],
    ['mirae', 'MA'], ['uti', 'UT'], ['dsp', 'DS'],
    ['tata', 'TA'], ['quant', 'QN'], ['quantum', 'QM'],
    ['canara robeco', 'CR'], ['edelweiss', 'ED'],
    ['franklin', 'FT'], ['bandhan', 'BD'], ['invesco', 'IN'],
    ['hsbc', 'HS'], ['pgim', 'PG'], ['sundaram', 'SU'],
    ['baroda bnp', 'BB'], ['whiteoak', 'WO'], ['zerodha', 'ZR'],
    ['navi', 'NV'], ['lic', 'LC'], ['mahindra', 'MM'],
    ['360 one', '36'], ['union', 'UN'], ['jm', 'JM'],
    ['helios', 'HE'], ['groww', 'GR'], ['bajaj', 'BJ'],
  ];

  function getFundMonogram(f) {
    const raw = String((f && (f.amc || f.name)) || 'FS').trim();
    const low = raw.toLowerCase();
    for (let i = 0; i < AMC_MONO_OVERRIDES.length; i++) {
      if (low.includes(AMC_MONO_OVERRIDES[i][0])) return AMC_MONO_OVERRIDES[i][1];
    }
    const words = raw.replace(/[^A-Za-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
    if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
    return raw.slice(0, 2).toUpperCase() || 'FS';
  }

  function getMonogramTone(code) {
    const s = String(code || '');
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
    return h % 6;
  }

  function recordBtRecent(code) {
    if (!code) return;
    const c = String(code);
    STATE.btRecentCodes = [c, ...STATE.btRecentCodes.filter((x) => x !== c)].slice(0, 5);
    saveJsonStorage(RECENT_BT_KEY, STATE.btRecentCodes);
  }

  function clearBtRecent() {
    STATE.btRecentCodes = [];
    saveJsonStorage(RECENT_BT_KEY, []);
    renderBtPickerList();
  }

  function getCommittedBtFund() {
    const ds = STATE.dataset;
    if (!ds || !ds.funds.length) return null;
    const sel = $('btFundSelect');
    const code = (sel && sel.value) || STATE.btSelectedCode;
    return (code && ds.funds.find((f) => f.code === code)) || null;
  }

  function syncBtPickerTrigger() {
    const f = getCommittedBtFund();
    const monoEl = $('btPickerTrigMono');
    const nameEl = $('btPickerTrigName');
    const metaEl = $('btPickerTrigMeta');
    if (!nameEl || !metaEl) return;
    if (!f) {
      if (monoEl) {
        monoEl.textContent = 'FS';
        monoEl.dataset.tone = '0';
      }
      nameEl.textContent = 'Select a mutual fund…';
      metaEl.replaceChildren();
      return;
    }
    if (monoEl) {
      monoEl.textContent = getFundMonogram(f);
      monoEl.dataset.tone = String(getMonogramTone(f.amc || f.name || f.code));
    }
    nameEl.textContent = f.name;
    const parts = [];
    if (f.amc) parts.push(f.amc);
    if (f.category) parts.push(f.category);
    if (f.code) parts.push(`#${f.code}`);
    const nodes = [parts.join(' · ')];
    if (f.status && f.status !== 'active') {
      nodes.push(' ', el('span', { class: 'bt-inline-tag is-warn' }, f.status));
    } else if (f.isIndex) {
      nodes.push(' ', el('span', { class: 'bt-inline-tag is-idx' }, 'Index'));
    }
    metaEl.replaceChildren(...nodes);
  }

  function highlightMatchesSafe(text, rawQuery) {
    const str = String(text || '');
    const tokens = tokenizeFundQuery(rawQuery).filter((t) => t.length >= 2);
    if (!tokens.length) return [str];
    const low = str.toLowerCase();
    const ranges = [];
    for (const tok of tokens) {
      let from = 0;
      while (from < low.length) {
        const idx = low.indexOf(tok, from);
        if (idx === -1) break;
        ranges.push([idx, idx + tok.length]);
        from = idx + tok.length;
      }
    }
    if (!ranges.length) return [str];
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [ranges[0]];
    for (let i = 1; i < ranges.length; i++) {
      const prev = merged[merged.length - 1];
      if (ranges[i][0] <= prev[1]) prev[1] = Math.max(prev[1], ranges[i][1]);
      else merged.push(ranges[i]);
    }
    const out = [];
    let cursor = 0;
    for (const [s, e] of merged) {
      if (s > cursor) out.push(str.slice(cursor, s));
      out.push(el('mark', { class: 'bt-hl' }, str.slice(s, e)));
      cursor = e;
    }
    if (cursor < str.length) out.push(str.slice(cursor));
    return out;
  }

  function findFuzzyFundSuggestions(pool, rawQuery, limit) {
    const tokens = tokenizeFundQuery(rawQuery).filter((t) => t.length >= 3);
    if (!tokens.length) return [];
    const scored = [];
    for (let i = 0; i < pool.length; i++) {
      const f = pool[i];
      const hayWords = buildFundSearchHaystack(f).split(' ').filter((w) => w.length >= 3);
      let totalDist = 0;
      let ok = true;
      for (const tok of tokens) {
        const maxD = tok.length >= 6 ? 2 : 1;
        let best = maxD + 1;
        for (let j = 0; j < hayWords.length; j++) {
          const w = hayWords[j];
          if (w.includes(tok)) { best = 0; break; }
          const d = editDistance(tok, w, maxD);
          if (d < best) {
            best = d;
            if (best === 0) break;
          }
        }
        if (best > maxD) { ok = false; break; }
        totalDist += best;
      }
      if (ok) {
        scored.push({ f, dist: totalDist, active: f.status === 'active' ? 0 : 1 });
      }
    }
    scored.sort((a, b) => a.dist - b.dist || a.active - b.active || a.f.name.localeCompare(b.f.name));
    return scored.slice(0, limit || 3).map((x) => x.f);
  }

  function renderBtPickerCategories() {
    const wrap = $('btPickerCats');
    const ds = STATE.dataset;
    if (!wrap || !ds) return;
    const cats = [{ id: '', label: 'All' }, ...ds.categories.map((c) => ({ id: c.id, label: c.id }))];
    wrap.replaceChildren(...cats.map((c) =>
      el('button', {
        type: 'button',
        class: `bt-cat-chip${STATE.btPickerCat === c.id ? ' active' : ''}`,
        dataset: { cat: c.id },
        'aria-pressed': STATE.btPickerCat === c.id ? 'true' : 'false',
        onclick: () => {
          STATE.btPickerCat = c.id;
          renderBtPickerCategories();
          renderBtPickerList();
          if ($('btFundSearch')) $('btFundSearch').focus({ preventScroll: true });
        },
      }, c.label)
    ));
  }

  function buildBtOptionRow(f, idx, rawQuery, committedCode) {
    const isSelected = f.code === committedCode;
    const isActive = idx === STATE.btPickerIdx;
    const isStarred = STATE.watchlist.has(f.code);
    const metaParts = [];
    if (f.category) metaParts.push(f.category);
    if (f.amc) metaParts.push(f.amc);
    if (f.code) metaParts.push(`#${f.code}`);

    const tags = [];
    if (f.status && f.status !== 'active') {
      tags.push(el('span', { class: 'bt-inline-tag is-warn' }, f.status));
    } else if (f.isIndex) {
      tags.push(el('span', { class: 'bt-inline-tag is-idx' }, 'Index'));
    }
    if (isStarred) {
      tags.push(el('span', { class: 'bt-inline-star', title: 'In watchlist', 'aria-label': 'In watchlist' }, '★'));
    }

    return el('div', {
      id: `btOpt-${idx}`,
      class: `bt-opt${isActive ? ' is-active' : ''}${isSelected ? ' is-selected' : ''}`,
      role: 'option',
      'aria-selected': isSelected ? 'true' : 'false',
      dataset: { code: f.code, idx: String(idx) },
      onmousedown: (e) => { e.preventDefault(); },
      onmouseenter: () => {
        if (STATE.btPickerIdx !== idx) {
          STATE.btPickerIdx = idx;
          syncBtPickerActiveRow(false);
        }
      },
      onclick: () => selectBtFund(f.code, true),
    }, [
      el('span', { class: 'bt-mono-badge bt-opt-mono', 'data-tone': String(getMonogramTone(f.amc || f.name || f.code)), 'aria-hidden': 'true' }, getFundMonogram(f)),
      el('span', { class: 'bt-opt-body' }, [
        el('span', { class: 'bt-opt-name' }, [
          ...highlightMatchesSafe(f.name, rawQuery),
          ...(tags.length ? [' ', ...tags] : []),
        ]),
        el('span', { class: 'bt-opt-meta' }, highlightMatchesSafe(metaParts.join(' · '), rawQuery)),
      ]),
      isSelected ? el('span', { class: 'bt-opt-check', 'aria-hidden': 'true' }, '✓') : null,
    ]);
  }

  function syncBtPickerActiveRow(shouldScroll) {
    const listEl = $('btPickerList');
    const inp = $('btFundSearch');
    if (!listEl) return;
    listEl.querySelectorAll('.bt-opt.is-active').forEach((n) => n.classList.remove('is-active'));
    if (STATE.btPickerIdx >= 0 && STATE.btPickerIdx < STATE.btPickerItems.length) {
      const target = $(`btOpt-${STATE.btPickerIdx}`);
      if (target) {
        target.classList.add('is-active');
        if (inp) inp.setAttribute('aria-activedescendant', target.id);
        if (shouldScroll) target.scrollIntoView({ block: 'nearest' });
        return;
      }
    }
    if (inp) inp.removeAttribute('aria-activedescendant');
  }

  function syncBtScopeCounts() {
    const ds = STATE.dataset;
    if (!ds) return;
    const validCodes = new Set(ds.funds.map((f) => f.code));
    const watchCnt = Array.from(STATE.watchlist).filter((c) => validCodes.has(c)).length;
    const recentCnt = STATE.btRecentCodes.filter((c) => validCodes.has(c)).length;
    if ($('btScopeWatchCount')) $('btScopeWatchCount').textContent = String(watchCnt);
    if ($('btScopeRecentCount')) $('btScopeRecentCount').textContent = String(recentCnt);
    document.querySelectorAll('#btPickerScope .bt-scope-btn').forEach((btn) => {
      const on = btn.dataset.scope === STATE.btPickerScope;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function renderBtPickerList() {
    const ds = STATE.dataset;
    const listEl = $('btPickerList');
    const inp = $('btFundSearch');
    const clearBtn = $('btFundClear');
    if (!ds || !listEl) return;

    const rawQ = inp ? inp.value : '';
    const q = rawQ.trim();
    if (clearBtn) clearBtn.classList.toggle('hidden', !q);
    syncBtScopeCounts();

    const committed = getCommittedBtFund();
    const committedCode = committed ? committed.code : '';
    const byCode = new Map(ds.funds.map((f) => [f.code, f]));

    // Narrow base pool by scope & category
    let pool = ds.funds;
    if (STATE.btPickerScope === 'watchlist') {
      pool = ds.funds.filter((f) => STATE.watchlist.has(f.code));
    } else if (STATE.btPickerScope === 'recent') {
      pool = STATE.btRecentCodes.map((c) => byCode.get(c)).filter(Boolean);
    }
    if (STATE.btPickerCat) {
      pool = pool.filter((f) => f.category === STATE.btPickerCat);
    }

    const mobCount = $('btPickerMobCount');
    if (mobCount) {
      mobCount.textContent = `${ds.funds.length} funds`;
    }

    const nodes = [];
    const flatItems = [];
    const pushSection = (title, items, rightNode) => {
      if (!items.length) return;
      nodes.push(el('div', { class: 'bt-sec-head' }, [
        el('span', null, title),
        rightNode || null,
      ]));
      for (const f of items) {
        const idx = flatItems.length;
        flatItems.push(f);
        nodes.push(buildBtOptionRow(f, idx, q, committedCode));
      }
    };

    const isDefaultBrowse = !q && STATE.btPickerScope === 'all' && !STATE.btPickerCat;
    if (isDefaultBrowse) {
      if (committed) {
        pushSection('Currently selected', [committed]);
      }
      const recentFunds = STATE.btRecentCodes
        .map((c) => byCode.get(c))
        .filter((f) => f && f.code !== committedCode)
        .slice(0, 5);
      if (recentFunds.length) {
        pushSection('Recently viewed', recentFunds, el('button', {
          type: 'button',
          class: 'bt-sec-action',
          onmousedown: (e) => e.preventDefault(),
          onclick: () => clearBtRecent(),
        }, 'Clear'));
      }
      const watchFunds = ds.funds
        .filter((f) => STATE.watchlist.has(f.code) && f.code !== committedCode)
        .slice(0, 6);
      if (watchFunds.length) {
        pushSection('★ Watchlist', watchFunds);
      }
      const shownCodes = new Set(flatItems.map((f) => f.code));
      const browseAll = ds.funds
        .filter((f) => f.status === 'active' && !shownCodes.has(f.code))
        .slice(0, 24);
      pushSection(`All funds (${ds.funds.length})`, browseAll);
      if (ds.funds.length > shownCodes.size + browseAll.length) {
        nodes.push(el('div', { class: 'bt-list-more' }, `Showing ${shownCodes.size + browseAll.length} of ${ds.funds.length} funds — type a name, AMC, or AMFI code to search all schemes.`));
      }
    } else {
      let ranked;
      if (q) {
        const scored = [];
        for (let i = 0; i < pool.length; i++) {
          const f = pool[i];
          const sc = scoreFundQuery(f, q);
          if (sc > 0) scored.push({ f, sc });
        }
        scored.sort((a, b) => (b.sc - a.sc) || a.f.name.localeCompare(b.f.name));
        ranked = scored.map((x) => x.f);
      } else {
        ranked = STATE.btPickerScope === 'recent'
          ? pool.slice()
          : pool.slice().sort((a, b) => (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1) || a.name.localeCompare(b.name));
      }

      if (ranked.length) {
        const cap = 40;
        const shown = ranked.slice(0, cap);
        const label = ranked.length === 1
          ? '1 matching fund'
          : ranked.length > cap
            ? `${ranked.length} matching funds · top ${cap}`
            : `${ranked.length} matching funds`;
        pushSection(label, shown);
        if (ranked.length > cap) {
          nodes.push(el('div', { class: 'bt-list-more' }, `Refine your search or pick a category to narrow the remaining ${ranked.length - cap} schemes.`));
        }
      } else {
        const emptyWrap = [
          el('div', { class: 'bt-empty-title' },
            q
              ? `No exact matches for “${q}”`
              : STATE.btPickerScope === 'watchlist'
                ? 'No starred funds in this filter'
                : STATE.btPickerScope === 'recent'
                  ? 'No recently viewed funds yet'
                  : 'No funds in this category'
          ),
          el('div', { class: 'bt-empty-sub' },
            q
              ? 'Check spelling, try a shorter keyword, or clear active category/scope filters.'
              : 'Your currently selected fund and backtest remain unchanged.'
          ),
        ];

        if (q && q.length >= 3) {
          const suggestions = findFuzzyFundSuggestions(ds.funds, q, 3);
          if (suggestions.length) {
            emptyWrap.push(el('div', { class: 'bt-dym-label' }, 'Did you mean?'));
            for (const sf of suggestions) {
              const idx = flatItems.length;
              flatItems.push(sf);
              emptyWrap.push(buildBtOptionRow(sf, idx, '', committedCode));
            }
          }
        }

        const actions = [];
        if (q) {
          actions.push(el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            onmousedown: (e) => e.preventDefault(),
            onclick: () => {
              if ($('btFundSearch')) $('btFundSearch').value = '';
              populateFundSelect('');
              renderBtPickerList();
              if ($('btFundSearch')) $('btFundSearch').focus({ preventScroll: true });
            },
          }, 'Clear search'));
        }
        if (STATE.btPickerScope !== 'all' || STATE.btPickerCat) {
          actions.push(el('button', {
            type: 'button',
            class: 'btn btn-secondary btn-sm',
            onmousedown: (e) => e.preventDefault(),
            onclick: () => {
              STATE.btPickerScope = 'all';
              STATE.btPickerCat = '';
              renderBtPickerCategories();
              renderBtPickerList();
              if ($('btFundSearch')) $('btFundSearch').focus({ preventScroll: true });
            },
          }, 'Show all funds'));
        }
        if (actions.length) emptyWrap.push(el('div', { class: 'bt-empty-actions' }, actions));
        nodes.push(el('div', { class: 'bt-empty-state' }, emptyWrap));
      }
    }

    STATE.btPickerItems = flatItems;
    STATE.btPickerIdx = q && flatItems.length ? 0 : (flatItems.findIndex((f) => f.code === committedCode));
    listEl.replaceChildren(...nodes);
    syncBtPickerActiveRow(false);
  }

  function openBtPicker() {
    const pop = $('btPickerPopover');
    const trig = $('btPickerTrigger');
    const inp = $('btFundSearch');
    if (!pop || !trig) return;
    STATE.btPickerOpen = true;
    STATE.btPickerScope = 'all';
    STATE.btPickerCat = '';
    if (inp) {
      inp.value = '';
      inp.setAttribute('aria-expanded', 'true');
    }
    populateFundSelect('');
    renderBtPickerCategories();
    renderBtPickerList();
    pop.classList.remove('hidden');
    trig.setAttribute('aria-expanded', 'true');
    const isMobile = window.matchMedia && window.matchMedia('(max-width: 720px)').matches;
    pop.setAttribute('aria-modal', isMobile ? 'true' : 'false');
    if (isMobile) {
      pop.style.maxHeight = '';
      document.body.classList.add('bt-picker-open');
    } else {
      const trigRect = trig.getBoundingClientRect();
      const avail = Math.floor(window.innerHeight - trigRect.bottom - 18);
      pop.style.maxHeight = `${Math.max(280, Math.min(540, avail))}px`;
    }
    if (inp) {
      requestAnimationFrame(() => inp.focus({ preventScroll: true }));
    }
  }

  function closeBtPicker(restoreFocus) {
    const pop = $('btPickerPopover');
    const trig = $('btPickerTrigger');
    const inp = $('btFundSearch');
    if (!STATE.btPickerOpen && (!pop || pop.classList.contains('hidden'))) return;
    STATE.btPickerOpen = false;
    if (pop) {
      pop.classList.add('hidden');
      pop.style.maxHeight = '';
    }
    if (trig) trig.setAttribute('aria-expanded', 'false');
    if (inp) {
      inp.setAttribute('aria-expanded', 'false');
      inp.removeAttribute('aria-activedescendant');
      if (inp.value) {
        inp.value = '';
        populateFundSelect('');
      }
    }
    document.body.classList.remove('bt-picker-open');
    if (restoreFocus && trig) {
      try { trig.focus({ preventScroll: true }); } catch (_) {}
    }
  }

  function selectBtFund(code, isExplicit) {
    const ds = STATE.dataset;
    const sel = $('btFundSelect');
    if (!ds || !sel || !code) return;
    const exists = ds.funds.some((f) => f.code === code);
    if (!exists) return;
    const prev = STATE.btSelectedCode || sel.value;
    STATE.btSelectedCode = code;
    if (!Array.from(sel.options).some((o) => o.value === code)) {
      const f = ds.funds.find((x) => x.code === code);
      sel.appendChild(el('option', { value: code }, f ? f.name : code));
    }
    sel.value = code;
    if (isExplicit) recordBtRecent(code);
    closeBtPicker(true);
    syncBtPickerTrigger();
    if (code !== prev) {
      populateBacktrackerEntryDates(code);
      renderBacktracker();
    }
  }

  function populateFundSelect(filterText) {
    const ds = STATE.dataset;
    const sel = $('btFundSelect');
    if (!ds || !sel) return;
    const prev = STATE.btSelectedCode || sel.value;
    const q = (filterText || '').trim();
    const matched = q
      ? ds.funds.filter((f) => matchesFundQuery(f, q))
      : ds.funds;

    const countEl = $('btFundMatchCount');
    if (countEl) {
      countEl.textContent = q
        ? `(${matched.length} match${matched.length === 1 ? '' : 'es'})`
        : `(${ds.funds.length} funds)`;
    }

    // Never silently fall back to all 787 funds on 0 matches, and never auto-switch the active selection while typing.
    const groups = new Map();
    for (const f of matched) {
      if (!groups.has(f.category)) groups.set(f.category, []);
      groups.get(f.category).push(f);
    }
    const optNodes = [];
    for (const [cat, list] of groups.entries()) {
      optNodes.push(el('optgroup', { label: cat }, list.map((f) => el('option', { value: f.code }, `${f.name}${f.status !== 'active' ? ` [${f.status}]` : ''}`))));
    }

    let keepCode = prev && ds.funds.some((f) => f.code === prev) ? prev : '';
    if (!keepCode && ds.funds.length) {
      const def = ds.funds.find((f) => f.code === 'FC_ACT_01') || ds.funds[0];
      keepCode = def ? def.code : '';
    }
    if (keepCode && !matched.some((f) => f.code === keepCode)) {
      const keepFund = ds.funds.find((f) => f.code === keepCode);
      if (keepFund) {
        optNodes.unshift(el('option', { value: keepCode, hidden: true, disabled: false }, keepFund.name));
      }
    }
    sel.replaceChildren(...optNodes);
    if (keepCode) {
      sel.value = keepCode;
      STATE.btSelectedCode = keepCode;
    }
    syncBtPickerTrigger();
  }

  // ---------- Export JSON Report ----------
  function exportReport() {
    const payload = {
      exportedAt: new Date().toISOString(),
      dataOrigin: STATE.dataOrigin,
      datasetMeta: STATE.dataset ? STATE.dataset.meta : null,
      goalRecommendation: STATE.lastGuideResult,
      customWeights: STATE.customWeights,
      watchlist: Array.from(STATE.watchlist),
      notes: STATE.notes,
      savedScreens: STATE.savedScreens,
      savedPortfolios: STATE.savedPortfolios,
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
    initGlobalTooltip();
    initImportModal();
    loadWatchlist();

    // Wire brand home button, Compare Modal, Sticky Compare Tray, Global Search (⌘K), Fund Drawer & Escape key
    const btnBrandHome = $('btnBrandHome');
    if (btnBrandHome) {
      btnBrandHome.addEventListener('click', () => {
        hideGlobalTooltip();
        closeFundDrawer();
        closeGlobalSearch();
        closeShortcutsModal();
        if ($('compareModal') && !$('compareModal').classList.contains('hidden')) closeCompareModal();
        if ($('importModal') && !$('importModal').classList.contains('hidden')) {
          $('importModal').classList.add('hidden');
          releaseFocusTrap(false);
        }
        closeMobileNav();
        switchTab('tab-guide');
        if (document.activeElement && document.activeElement !== btnBrandHome) {
          try { btnBrandHome.focus({ preventScroll: true }); } catch (_) {}
        }
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    }
    $('btnOpenCompare').addEventListener('click', openCompareModal);
    $('btnCloseCompare').addEventListener('click', closeCompareModal);
    $('compareModal').addEventListener('click', (e) => {
      if (e.target === $('compareModal')) closeCompareModal();
    });
    if ($('btnGlobalSearch')) $('btnGlobalSearch').addEventListener('click', openGlobalSearch);
    if ($('btnCloseGlobalSearch')) $('btnCloseGlobalSearch').addEventListener('click', closeGlobalSearch);
    if ($('globalSearchModal')) {
      $('globalSearchModal').addEventListener('click', (e) => {
        if (e.target === $('globalSearchModal')) closeGlobalSearch();
      });
    }
    if ($('globalSearchInput')) {
      $('globalSearchInput').addEventListener('input', (e) => renderGlobalSearchResults(e.target.value));
      $('globalSearchInput').addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); updateCmdSelection(1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); updateCmdSelection(-1); }
        else if (e.key === 'Enter') { e.preventDefault(); runActiveCommand(); }
      });
    }
    if ($('btnShortcutsHelp')) $('btnShortcutsHelp').addEventListener('click', openShortcutsModal);
    if ($('btnCloseShortcuts')) $('btnCloseShortcuts').addEventListener('click', closeShortcutsModal);
    if ($('shortcutsModal')) {
      $('shortcutsModal').addEventListener('click', (e) => {
        if (e.target === $('shortcutsModal')) closeShortcutsModal();
      });
    }
    document.querySelectorAll('#cmpMetricMode .mini-seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        STATE.cmpMetricMode = btn.dataset.cmode || 'key';
        renderCompareModalContent(STATE.lastCompareResult);
      });
    });
    document.querySelectorAll('#cmpChartMode .mini-seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        STATE.cmpChartMode = btn.dataset.cchart || 'growth';
        renderCompareModalContent(STATE.lastCompareResult);
      });
    });
    if ($('btnCopyCompareMd')) {
      $('btnCopyCompareMd').addEventListener('click', (e) => copyCompareMarkdown(e.currentTarget));
    }
    if ($('btnCloseDrawer')) $('btnCloseDrawer').addEventListener('click', closeFundDrawer);
    if ($('fundDrawerBackdrop')) {
      $('fundDrawerBackdrop').addEventListener('click', (e) => {
        if (e.target === $('fundDrawerBackdrop')) closeFundDrawer();
      });
    }
    document.addEventListener('keydown', (e) => {
      const key = e.key;
      const lower = key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && lower === 'k') {
        e.preventDefault();
        openGlobalSearch();
        return;
      }
      if (key === 'Escape') {
        hideGlobalTooltip();
        if (STATE.btPickerOpen) {
          closeBtPicker(true);
          return;
        }
        closeFundDrawer();
        closeGlobalSearch();
        closeShortcutsModal();
        if ($('compareModal') && !$('compareModal').classList.contains('hidden')) closeCompareModal();
        if ($('importModal') && !$('importModal').classList.contains('hidden')) {
          $('importModal').classList.add('hidden');
          releaseFocusTrap(true);
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = document.activeElement ? document.activeElement.tagName : '';
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (document.activeElement && document.activeElement.isContentEditable);
      if (typing) return;
      const modalOpen = STATE.btPickerOpen || ['globalSearchModal', 'shortcutsModal', 'compareModal', 'importModal', 'fundDrawerBackdrop']
        .some((id) => $(id) && !$(id).classList.contains('hidden'));
      if (modalOpen) return;

      if (key === '/') { e.preventDefault(); openGlobalSearch(); return; }
      if (key === '?') { e.preventDefault(); openShortcutsModal(); return; }
      if (lower === 'd') { e.preventDefault(); if ($('btnThemeToggle')) $('btnThemeToggle').click(); return; }
      const tabMap = { '1': 'tab-guide', '2': 'tab-screener', '3': 'tab-backtest', '4': 'tab-backtrack', '5': 'tab-method' };
      if (tabMap[key]) { e.preventDefault(); switchTab(tabMap[key]); return; }

      if (STATE.activeTab === 'tab-screener' && STATE.lastFilteredScreener.length) {
        const len = STATE.lastFilteredScreener.length;
        if (lower === 'j') {
          e.preventDefault();
          STATE.screenerFocusIdx = Math.min(len - 1, STATE.screenerFocusIdx + 1);
          syncScreenerRowFocus();
        } else if (lower === 'k') {
          e.preventDefault();
          STATE.screenerFocusIdx = Math.max(0, STATE.screenerFocusIdx <= 0 ? 0 : STATE.screenerFocusIdx - 1);
          syncScreenerRowFocus();
        } else if (STATE.screenerFocusIdx >= 0 && STATE.screenerFocusIdx < len) {
          const code = STATE.lastFilteredScreener[STATE.screenerFocusIdx].fund.code;
          if (key === 'Enter') { e.preventDefault(); openFundDrawer(code); }
          else if (lower === 's') { e.preventDefault(); toggleWatchlist(code); }
          else if (lower === 'c') { e.preventDefault(); toggleCompareCode(code); }
        }
      }
    });
    $('btnClearCompare').addEventListener('click', () => {
      STATE.compareCodes = [];
      saveJsonStorage(COMPARE_KEY, STATE.compareCodes);
      renderCompareTray();
      writeAppHash();
      if (STATE.activeTab === 'tab-guide') renderGoalGuide();
      if (STATE.activeTab === 'tab-screener') renderScreener();
    });
    $('btnCompareToStress').addEventListener('click', loadCompareCodesIntoStress);

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    if ($('btnMobileMenu')) {
      $('btnMobileMenu').addEventListener('click', () => {
        const nav = $('workflowBar');
        if (!nav) return;
        const next = !nav.classList.contains('nav-open');
        nav.classList.toggle('nav-open', next);
        $('btnMobileMenu').setAttribute('aria-expanded', next ? 'true' : 'false');
      });
    }
    if ($('btnMobileImport')) {
      $('btnMobileImport').addEventListener('click', () => {
        closeMobileNav();
        if ($('btnOpenImport')) $('btnOpenImport').click();
      });
    }
    if ($('btnMobileExport')) {
      $('btnMobileExport').addEventListener('click', () => {
        closeMobileNav();
        exportReport();
      });
    }

    const subNav = $('tab3SubNav');
    const subNavWrap = $('tab3SubNavWrap');
    if (subNav && subNavWrap) {
      const syncSubNavFade = () => {
        const scrollable = subNav.scrollWidth > subNav.clientWidth + 4;
        const atEnd = subNav.scrollLeft + subNav.clientWidth >= subNav.scrollWidth - 4;
        subNavWrap.classList.toggle('is-scrollable', scrollable);
        subNavWrap.classList.toggle('at-end', !scrollable || atEnd);
      };
      subNav.addEventListener('scroll', syncSubNavFade, { passive: true });
      window.addEventListener('resize', syncSubNavFade, { passive: true });
      if (typeof ResizeObserver === 'function') new ResizeObserver(syncSubNavFade).observe(subNav);
      syncSubNavFade();
    }

    if ($('btnFooterChangelog')) {
      $('btnFooterChangelog').addEventListener('click', () => {
        switchTab('tab-method');
        const el = $('methodChangelog');
        if (el) setTimeout(() => el.scrollIntoView({ behavior: 'smooth', block: 'start' }), 40);
      });
    }

    $('btnCloseBanner').addEventListener('click', () => {
      $('provenanceBanner').classList.add('hidden');
    });
    $('btnExportReport').addEventListener('click', exportReport);

    void loadGrowwMap();
    STATE.dataset = await loadUniverseDataset();

    const meta = STATE.dataset.meta;
    const isLive = meta.mode === 'live_amfi';
    const badge = $('dataModeBadge');
    badge.className = 'meta-tag';
    const syncedPart = meta.latestNavDate ? ` · NAVS AS OF ${meta.latestNavDate}` : (meta.generatedAt ? ` · SYNCED ${meta.generatedAt}` : '');
    const partialTag = meta.isPartialFinalMonth ? ' (MTD)' : '';
    badge.textContent = isLive
      ? `LIVE AMFI · MONTHLY NAVS THROUGH ${fmtMonthYear(meta.endDate).toUpperCase()}${partialTag}${syncedPart}`
      : `OFFLINE PLACEHOLDER SAMPLE · MONTHLY NAVS THROUGH ${fmtMonthYear(meta.endDate).toUpperCase()}`;

    const banner = $('provenanceBanner');
    banner.classList.toggle('is-live', isLive);
    banner.classList.toggle('is-sample', !isLive);
    const summaryEl = $('provenanceSummary');
    if (summaryEl) {
      const dateStr = meta.latestNavDate || meta.generatedAt || fmtMonthYear(meta.endDate);
      const compactLabel = isLive ? 'AMFI data' : 'Offline sample';
      summaryEl.replaceChildren(
        el('strong', null, compactLabel),
        el('span', { class: 'prov-scheme-count' }, ` · ${meta.schemeCount} schemes`),
        ' · ',
        el('span', { class: 'prov-date-prefix' }, isLive ? 'NAVs as of ' : 'NAVs through '),
        el('span', { class: 'prov-date-val' }, isLive ? `${dateStr}${partialTag}` : fmtMonthYear(meta.endDate))
      );
    }
    const metaCounts = [];
    if (Number.isFinite(meta.terVerifiedCount) && meta.terVerifiedCount > 0) {
      metaCounts.push(`Verified TER: ${meta.terVerifiedCount}/${meta.schemeCount}`);
    }
    if (Number.isFinite(meta.aumVerifiedCount) && meta.aumVerifiedCount > 0) {
      metaCounts.push(`AUM: ${meta.aumVerifiedCount}/${meta.schemeCount}`);
    }
    if (Number.isFinite(meta.dailyStatsCount) && meta.dailyStatsCount > 0) {
      metaCounts.push(`Daily Stats: ${meta.dailyStatsCount}/${meta.schemeCount}`);
    }
    const metaExtra = metaCounts.length ? ` · ${metaCounts.join(' · ')} (synced ${meta.generatedAt || meta.endDate})` : '';
    const partialNote = meta.isPartialFinalMonth
      ? ` · Final month ${fmtMonthYear(meta.endDate)} is MTD (partial month through ${meta.latestNavDate || meta.generatedAt || 'latest NAV'}).`
      : '';
    $('provenanceText').replaceChildren(
      el('strong', null, `${meta.modeLabel}:`),
      ` ${meta.schemeCount} schemes (${meta.activeCount} active, ${meta.deadCount} merged/wound-up) · Monthly NAVs ${fmtMonthYear(meta.startDate)} → ${fmtMonthYear(meta.endDate)}${metaExtra}${partialNote} ${meta.sourceNote || ''}`
    );

    // Populate Category Selects (incl. "All Categories" in Screener)
    $('scrCategory').replaceChildren(
      el('option', { value: ALL_CATEGORIES_ID }, 'All Categories (Own-TRI Ranked)'),
      ...STATE.dataset.categories.map((c) => el('option', { value: c.id }, c.id))
    );
    $('wfCategory').replaceChildren(...STATE.dataset.categories.map((c) => el('option', { value: c.id }, c.id)));
    $('impCategory').replaceChildren(...STATE.dataset.categories.map((c) => el('option', { value: c.id }, c.id)));
    $('scrCategory').value = STATE.screenerCategory;
    $('wfCategory').value = STATE.wfCategory;
    $('impCategory').value = 'Flexi Cap';
    renderSmartScreenPills();
    renderSavedPortfolioSelect();
    populateCalcSelects();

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
        btn.textContent = 'Copy from address bar';
      }
      setTimeout(() => {
        btn.textContent = 'Copy link';
      }, 2500);
    });
    $('btnPrintMemo').addEventListener('click', () => window.print());
    $('btnStressTestBlueprint').addEventListener('click', () => {
      loadBlueprintIntoStress(false);
      switchTab('tab-backtest');
      switchTab3Sub('sub-stress');
    });
    document.querySelectorAll('#gdGoalModePills .mini-seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        STATE.guideGoalMode = btn.dataset.goalMode;
        renderGoalGuide();
      });
    });
    ['gdYears', 'gdMode', 'gdAmount', 'gdTargetCorpus', 'gdStepUp', 'gdTaxSlab'].forEach((id) => {
      if ($(id)) {
        $(id).addEventListener('input', renderGoalGuide);
        $(id).addEventListener('change', renderGoalGuide);
      }
    });
    // Sync clamped value visibly on blur so displayed input always matches computed value
    if ($('gdAmount')) {
      $('gdAmount').addEventListener('blur', () => {
        readValidatedAmount($('gdAmount'), $('gdAmountError'), 1000, 15000, 'Amount', true);
        renderGoalGuide();
      });
    }
    if ($('gdTargetCorpus')) {
      $('gdTargetCorpus').addEventListener('blur', () => {
        readValidatedAmount($('gdTargetCorpus'), $('gdAmountError'), 50000, 2500000, 'Target corpus', true);
        renderGoalGuide();
      });
    }

    // Wire Tab 2 listeners (Hard Filter Cutoffs, Views, Scatter Presets, Saved Screens, CSV/MD Export)
    const onManualFilterChange = () => {
      if (STATE.screenerActiveRecipe) { STATE.screenerActiveRecipe = ''; renderSmartScreenPills(); }
      renderScreener();
    };
    ['scrCategory', 'scrShowDead', 'scrAmcFilter', 'fltHideCloset', 'fltWatchlistOnly', ...CUTOFF_SELECT_IDS.map((x) => x[1])].forEach((id) => {
      if ($(id)) $(id).addEventListener('change', onManualFilterChange);
    });
    if ($('scrScatterPreset')) {
      $('scrScatterPreset').addEventListener('change', (e) => {
        STATE.screenerScatterPreset = e.target.value || 'crash_return';
        renderScreener();
      });
    }
    document.querySelectorAll('#scrColViewBar .mini-seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        STATE.screenerColView = btn.dataset.view || 'core';
        renderScreener();
      });
    });
    if ($('btnCopyScreenerMd')) {
      $('btnCopyScreenerMd').addEventListener('click', (e) => copyScreenerMarkdown(e.currentTarget));
    }
    if ($('btnExportScreenerCsv')) {
      $('btnExportScreenerCsv').addEventListener('click', exportScreenerCsv);
    }
    if ($('btnSaveScreen') && $('saveScreenName')) {
      const commitSaveScreen = () => {
        const inp = $('saveScreenName');
        const btn = $('btnSaveScreen');
        if (inp.classList.contains('hidden')) {
          inp.classList.remove('hidden');
          inp.value = '';
          inp.focus();
          btn.textContent = 'Save';
          return;
        }
        const name = inp.value.trim().slice(0, 32);
        inp.classList.add('hidden');
        btn.textContent = '+ Save Screen';
        if (!name) return;
        const cfg = {
          cat: $('scrCategory').value,
          hideCloset: Boolean($('fltHideCloset') && $('fltHideCloset').checked),
          watchlistOnly: Boolean($('fltWatchlistOnly') && $('fltWatchlistOnly').checked),
          sort: STATE.screenerSortCol,
          dir: STATE.screenerSortDir,
          view: STATE.screenerColView,
          weights: { ...STATE.customWeights },
        };
        for (const [k, id] of CUTOFF_SELECT_IDS) cfg[k] = $(id) ? $(id).value : '';
        STATE.savedScreens = STATE.savedScreens.filter((s) => s.name !== name);
        STATE.savedScreens.push({ name, cfg });
        STATE.screenerActiveRecipe = `saved:${name}`;
        saveJsonStorage(SCREENS_KEY, STATE.savedScreens);
        renderSmartScreenPills();
      };
      $('btnSaveScreen').addEventListener('click', commitSaveScreen);
      $('saveScreenName').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commitSaveScreen(); }
        if (e.key === 'Escape') { $('saveScreenName').classList.add('hidden'); $('btnSaveScreen').textContent = '+ Save Screen'; }
      });
    }
    if ($('btnResetFilters')) {
      $('btnResetFilters').addEventListener('click', () => {
        STATE.screenerActiveRecipe = '';
        clearScreenerCutoffs('');
        renderSmartScreenPills();
        renderScreener();
      });
    }
    $('scrSortBy').addEventListener('change', () => {
      const col = $('scrSortBy').value;
      STATE.screenerSortCol = col;
      STATE.screenerSortDir = SCREENER_DEFAULT_DIR[col] || 'desc';
      renderScreener();
    });
    document.querySelectorAll('#screenerTable thead th.sortable .sort-th-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const th = btn.closest('th');
        const col = th.dataset.sort;
        if (STATE.screenerSortCol === col) {
          STATE.screenerSortDir = STATE.screenerSortDir === 'asc' ? 'desc' : 'asc';
        } else {
          STATE.screenerSortCol = col;
          STATE.screenerSortDir = th.dataset.defaultDir || 'desc';
        }
        renderScreener();
      });
    });
    document.querySelectorAll('#wfLeaderboardTable thead th.sortable .sort-th-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const th = btn.closest('th');
        const col = th.dataset.sort;
        if (STATE.wfSortCol === col) {
          STATE.wfSortDir = STATE.wfSortDir === 'asc' ? 'desc' : 'asc';
        } else {
          STATE.wfSortCol = col;
          STATE.wfSortDir = th.dataset.defaultDir || 'desc';
        }
        renderWalkForward();
      });
    });
    if ($('scrSearchInput')) {
      $('scrSearchInput').addEventListener('input', renderScreener);
    }
    ['wRollBeat', 'wDownCap', 'wSortino', 'wTer', 'wTrail3Y', 'wLowVol', 'wInfoAlpha', 'wCalmarMartin', 'wCaptureRatio'].forEach((id) => {
      if ($(id)) $(id).addEventListener('input', renderScreener);
    });
    document.querySelectorAll('.chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => applyWeightPreset(btn.dataset.preset));
    });
    $('btnSendRuleToBacktest').addEventListener('click', () => {
      const picked = $('scrCategory').value;
      $('wfCategory').value = picked === ALL_CATEGORIES_ID ? 'Flexi Cap' : picked;
      STATE.tab3SubView = 'sub-wf';
      switchTab('tab-backtest');
      switchTab3Sub('sub-wf');
    });

    // Wire Tab 3 sub-nav & listeners (Walk-Forward, Portfolio Stress Test, LTCG Tax Harvester)
    document.querySelectorAll('#tab3SubNav .sub-tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab3Sub(btn.dataset.sub));
    });
    ['wfCategory', 'wfHorizon', 'wfMode', 'wfAmount', 'wfTopN', 'wfRebal', 'wfTaxSlab', 'wfTaxRegime', 'wfApplyTaxes', 'wfIncludeDead'].forEach((id) => {
      if ($(id)) $(id).addEventListener('change', renderWalkForward);
    });
    if ($('wfAmount')) {
      $('wfAmount').addEventListener('blur', () => {
        readValidatedAmount($('wfAmount'), $('wfAmountError'), 1000, 10000, 'Amount', true);
        renderWalkForward();
      });
    }
    $('wfCohortSelect').addEventListener('change', renderWalkForwardCohortChart);

    $('btnLoadBlueprint').addEventListener('click', () => loadBlueprintIntoStress(true));
    $('btnLoadCompareBasket').addEventListener('click', () => {
      if (STATE.compareCodes.length >= 2) loadCompareCodesIntoStress();
    });
    $('btnAddStressRow').addEventListener('click', () => {
      if (STATE.stressHoldings.length >= 5) return;
      const used = new Set(STATE.stressHoldings.map((h) => h.code));
      const nextFund = STATE.dataset.funds.find((f) => f.status === 'active' && !used.has(f.code)) || STATE.dataset.funds[0];
      if (!nextFund) return;
      STATE.stressHoldings.push({ code: nextFund.code, weightPct: 20 });
      renderStressRows();
      renderStressTest();
    });
    if ($('stSavedSelect')) {
      $('stSavedSelect').addEventListener('change', (e) => {
        const idx = parseInt(e.target.value, 10);
        if (!Number.isFinite(idx) || !STATE.savedPortfolios[idx]) return;
        STATE.stressHoldings = STATE.savedPortfolios[idx].holdings.map((h) => ({ ...h }));
        renderStressRows();
        renderStressTest();
      });
    }
    if ($('btnSaveStressPort') && $('stSaveName')) {
      const commitSavePort = () => {
        const inp = $('stSaveName'); const btn = $('btnSaveStressPort');
        if (inp.classList.contains('hidden')) {
          inp.classList.remove('hidden'); inp.value = ''; inp.focus(); btn.textContent = 'Save'; return;
        }
        const name = inp.value.trim().slice(0, 32);
        inp.classList.add('hidden'); btn.textContent = 'Save Basket';
        if (!name || !STATE.stressHoldings.length) return;
        STATE.savedPortfolios = STATE.savedPortfolios.filter((p) => p.name !== name);
        STATE.savedPortfolios.push({ name, holdings: STATE.stressHoldings.map((h) => ({ code: h.code, weightPct: h.weightPct })) });
        saveJsonStorage(PORTFOLIOS_KEY, STATE.savedPortfolios);
        renderSavedPortfolioSelect();
      };
      $('btnSaveStressPort').addEventListener('click', commitSavePort);
      $('stSaveName').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); commitSavePort(); }
        if (e.key === 'Escape') { $('stSaveName').classList.add('hidden'); $('btnSaveStressPort').textContent = 'Save Basket'; }
      });
    }
    // Wire Tab 3 Sub-View 04 (Portfolio X-Ray)
    if ($('btnXrLoadBlueprint')) $('btnXrLoadBlueprint').addEventListener('click', () => loadIntoXRay('blueprint'));
    if ($('btnXrLoadCompare')) $('btnXrLoadCompare').addEventListener('click', () => loadIntoXRay('compare'));
    if ($('btnXrLoadWatchlist')) $('btnXrLoadWatchlist').addEventListener('click', () => loadIntoXRay('watchlist'));
    if ($('btnXrLoadStress')) $('btnXrLoadStress').addEventListener('click', () => loadIntoXRay('stress'));
    if ($('btnXrAddRow')) {
      $('btnXrAddRow').addEventListener('click', () => {
        if (STATE.xrayHoldings.length >= 8) return;
        const used = new Set(STATE.xrayHoldings.map((h) => h.code));
        const nextF = STATE.dataset.funds.find((f) => f.status === 'active' && !used.has(f.code)) || STATE.dataset.funds[0];
        if (!nextF) return;
        STATE.xrayHoldings.push({ code: nextF.code, weightPct: 15 });
        renderXRayRows();
        renderXRay();
      });
    }
    if ($('xrTotalValue')) $('xrTotalValue').addEventListener('input', renderXRay);
    if ($('btnXrParseCsv')) $('btnXrParseCsv').addEventListener('click', parseXRayCsv);

    // Wire Tab 3 Sub-View 05 (Regular vs Direct & SWP)
    if ($('rdFundPick')) {
      $('rdFundPick').addEventListener('change', (e) => {
        const f = STATE.dataset.funds.find((x) => x.code === e.target.value);
        if (!f) return;
        const baseDir = Number.isFinite(f.ber) && f.ber > 0 ? f.ber : f.ter;
        const baseReg = Number.isFinite(f.regBer) && f.regBer > baseDir
          ? f.regBer
          : Number.isFinite(f.regTer) && f.regTer > f.ter
            ? baseDir + (f.regTer - f.ter)
            : baseDir + (f.isIndex ? 0.35 : 0.85);
        $('rdDirectTer').value = baseDir.toFixed(2);
        $('rdRegularTer').value = baseReg.toFixed(2);
        renderRegularVsDirect();
      });
    }
    ['rdMode', 'rdAmount', 'rdStepUp', 'rdYears', 'rdDirectTer', 'rdRegularTer', 'rdGrossCagr'].forEach((id) => {
      if ($(id)) { $(id).addEventListener('input', renderRegularVsDirect); $(id).addEventListener('change', renderRegularVsDirect); }
    });
    ['swpCorpus', 'swpMonthly', 'swpInflation', 'swpYears', 'swpModel', 'swpCagr', 'swpBench', 'swpTaxClass', 'swpTaxSlab'].forEach((id) => {
      if ($(id)) { $(id).addEventListener('input', renderSWP); $(id).addEventListener('change', renderSWP); }
    });

    // Wire Tab 4 Backtracker 1Y/3Y/5Y rolling window pills
    document.querySelectorAll('#btRollWinPills .mini-seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        STATE.btRollWin = parseInt(btn.dataset.win, 10) || 36;
        renderBacktracker();
      });
    });
    ['stMode', 'stAmount', 'stStepUp', 'stTaxSlab'].forEach((id) => {
      $(id).addEventListener('input', renderStressTest);
      $(id).addEventListener('change', renderStressTest);
    });
    ['txMode', 'txAmount', 'txStepUp', 'txModelMode', 'txYears', 'txCagr'].forEach((id) => {
      if ($(id)) {
        $(id).addEventListener('input', renderTaxHarvester);
        $(id).addEventListener('change', renderTaxHarvester);
      }
    });

    // Wire Tab 4 listeners (Smart Fund Finder — decoupled filtering vs. explicit selection)
    if ($('btPickerTrigger')) {
      $('btPickerTrigger').addEventListener('click', () => {
        if (STATE.btPickerOpen) closeBtPicker(true);
        else openBtPicker();
      });
      $('btPickerTrigger').addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (!STATE.btPickerOpen) openBtPicker();
        }
      });
    }
    if ($('btPickerCloseMob')) {
      $('btPickerCloseMob').addEventListener('click', () => closeBtPicker(true));
    }
    if ($('btFundClear')) {
      $('btFundClear').addEventListener('click', () => {
        if ($('btFundSearch')) $('btFundSearch').value = '';
        populateFundSelect('');
        renderBtPickerList();
        if ($('btFundSearch')) $('btFundSearch').focus({ preventScroll: true });
      });
    }
    document.querySelectorAll('#btPickerScope .bt-scope-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        STATE.btPickerScope = btn.dataset.scope || 'all';
        renderBtPickerList();
        if ($('btFundSearch')) $('btFundSearch').focus({ preventScroll: true });
      });
    });
    document.addEventListener('pointerdown', (e) => {
      if (!STATE.btPickerOpen) return;
      const wrap = $('btPickerWrap');
      if (wrap && !wrap.contains(e.target)) closeBtPicker(false);
    });
    if ($('btFundSearch')) {
      $('btFundSearch').addEventListener('input', () => {
        // Filter options & update match count WITHOUT changing the active fund or recalculating the backtest.
        populateFundSelect($('btFundSearch').value);
        if (STATE.btPickerOpen) renderBtPickerList();
      });
      $('btFundSearch').addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (!STATE.btPickerOpen) { openBtPicker(); return; }
          if (!STATE.btPickerItems.length) return;
          STATE.btPickerIdx = (STATE.btPickerIdx + 1) % STATE.btPickerItems.length;
          syncBtPickerActiveRow(true);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (!STATE.btPickerItems.length) return;
          STATE.btPickerIdx = STATE.btPickerIdx <= 0 ? STATE.btPickerItems.length - 1 : STATE.btPickerIdx - 1;
          syncBtPickerActiveRow(true);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          const chosen = STATE.btPickerItems[STATE.btPickerIdx];
          if (chosen) selectBtFund(chosen.code, true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeBtPicker(true);
        }
      });
    }
    $('btFundSelect').addEventListener('change', () => {
      STATE.btSelectedCode = $('btFundSelect').value;
      syncBtPickerTrigger();
      populateBacktrackerEntryDates($('btFundSelect').value);
      renderBacktracker();
    });
    ['btEntryDate', 'btMode', 'btAmount', 'btStepUp', 'btTriggerAlpha', 'btTaxSlab', 'btTaxRegime', 'btApplyTaxes'].forEach((id) => {
      if ($(id)) {
        $(id).addEventListener('change', renderBacktracker);
        if (id === 'btAmount') $(id).addEventListener('input', renderBacktracker);
      }
    });
    if ($('btAmount')) {
      $('btAmount').addEventListener('blur', () => {
        readValidatedAmount($('btAmount'), $('btAmountError'), 1000, 15000, 'Amount', true);
        renderBacktracker();
      });
    }

    const restored = applyGuideHash();
    // Initial render + deep-link restoration
    renderGoalGuide();
    renderCompareTray();
    if (restored.tab && restored.tab !== 'tab-guide') {
      switchTab(restored.tab);
      if (restored.tab === 'tab-backtest' && restored.sub) {
        switchTab3Sub(restored.sub);
      }
    }
    if (restored.drawer && STATE.dataset.funds.some((f) => f.code === restored.drawer)) {
      openFundDrawer(restored.drawer);
    }

    window.addEventListener('hashchange', () => {
      const next = applyGuideHash();
      if (next.tab && next.tab !== STATE.activeTab) switchTab(next.tab);
      if (next.tab === 'tab-backtest' && next.sub && next.sub !== STATE.tab3SubView) switchTab3Sub(next.sub);
      if (next.drawer && next.drawer !== STATE.openDrawerCode && STATE.dataset.funds.some((f) => f.code === next.drawer)) {
        openFundDrawer(next.drawer);
      } else if (!next.drawer && STATE.openDrawerCode) {
        closeFundDrawer();
      }
    });

    window.FundScopeApp = {
      getState: () => STATE,
      switchTab,
      switchTab3Sub,
      applyWeightPreset,
      renderGoalGuide,
      renderScreener,
      renderWalkForward,
      renderStressTest,
      renderTaxHarvester,
      renderXRay,
      renderRegularVsDirect,
      renderSWP,
      renderBacktracker,
      applySmartRecipe,
      openCompareModal,
      closeCompareModal,
      openGlobalSearch,
      openShortcutsModal,
      openFundDrawer,
      toggleCompareCode,
      toggleWatchlist,
    };
  }

  document.addEventListener('DOMContentLoaded', () => {
    init().catch((err) => {
      console.error(err);
      const badge = $('dataModeBadge');
      if (badge) badge.textContent = 'DATASET LOAD FAILED';
      const banner = $('provenanceBanner');
      if (banner) {
        banner.classList.remove('is-live', 'is-sample');
        banner.classList.add('is-error');
      }
      const details = $('provenanceDetails');
      if (details) details.open = true;
      const summary = $('provenanceSummary');
      if (summary) summary.textContent = 'Dataset load failed — see details below';
      const b = $('provenanceText');
      if (b) {
        const retryBtn = el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          style: { marginLeft: '10px', verticalAlign: 'middle' },
          onclick: () => window.location.reload(),
        }, 'Retry');
        b.replaceChildren(`Initialization error: ${err.message} `, retryBtn);
      }
    });
  });
})();
