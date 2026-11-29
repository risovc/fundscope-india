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
    tab3SubView: 'sub-wf',
    guideRisk: 'moderate',
    guideGoalMode: 'invest',
    screenerCategory: 'Flexi Cap',
    screenerSubStyle: '',
    screenerSortCol: 'customScore',
    screenerSortDir: 'desc',
    wfCategory: 'Flexi Cap',
    wfSortCol: 'medianXirrNet',
    wfSortDir: 'desc',
    openDrawerCode: '',
    watchlist: new Set(),
    compareCodes: [],
    stressHoldings: [],
    lastFilteredScreener: [],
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

  const WATCHLIST_KEY = 'fundscope_watchlist_v1';

  function loadWatchlist() {
    try {
      const raw = JSON.parse(localStorage.getItem(WATCHLIST_KEY) || '[]');
      if (Array.isArray(raw)) STATE.watchlist = new Set(raw.map(String));
    } catch (_) {
      STATE.watchlist = new Set();
    }
    syncWatchlistCount();
  }

  function saveWatchlist() {
    try {
      localStorage.setItem(WATCHLIST_KEY, JSON.stringify(Array.from(STATE.watchlist)));
    } catch (_) {}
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
    renderCompareTray();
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

  function openCompareModal() {
    if (!STATE.dataset || STATE.compareCodes.length < 2) return;
    const res = E.compareFunds(STATE.dataset, STATE.compareCodes);
    $('cmpWindowMeta').textContent = res.commonStartDate
      ? `COMMON OVERLAP: ${res.commonStartDate.slice(0, 7)} → ${res.commonEndDate.slice(0, 7)} (${res.commonMonths} MONTHS)`
      : 'LIMITED OVERLAP WINDOW';

    const items = res.items;
    const headerCols = items
      .map((it) => `<th>${esc(it.fund.name.split(' ').slice(0, 4).join(' '))}<br/><span class="fund-cell-sub">${esc(it.fund.category)}</span></th>`)
      .join('');

    const rows = [
      { label: 'Direct TER', vals: items.map((it) => (it.fund.terVerified === false ? 'Unverified' : `${it.fund.ter.toFixed(2)}%`)) },
      { label: 'AUM (₹ Cr)', vals: items.map((it) => (it.fund.aumCr > 0 ? `₹${it.fund.aumCr.toLocaleString('en-IN')}` : '—')) },
      { label: 'Rolling 3Y Median', vals: items.map((it) => (it.metrics && it.metrics.roll3Y ? fmtPct(it.metrics.roll3Y.median) : '—')) },
      { label: 'Rolling 3Y Beat %', vals: items.map((it) => (it.metrics && it.metrics.roll3Y ? `${it.metrics.roll3Y.beatRatePct.toFixed(0)}%` : '—')) },
      { label: 'Worst 3Y Stretch', vals: items.map((it) => (it.metrics && it.metrics.roll3Y ? fmtPct(it.metrics.roll3Y.min) : '—')) },
      { label: 'Downside Capture', vals: items.map((it) => (it.metrics ? fmtDownCap(it.metrics.downsideCapture) : '—')) },
      { label: 'Sortino Ratio', vals: items.map((it) => (it.metrics ? fmtNum(it.metrics.sortino, 2) : '—')) },
      { label: 'Max Drawdown', vals: items.map((it) => (it.metrics ? fmtPct(it.metrics.maxDD) : '—')) },
      { label: 'R² vs Benchmark', vals: items.map((it) => (it.metrics ? fmtNum(it.metrics.rSquared, 2) : '—')) },
      { label: 'Trailing 3Y CAGR', vals: items.map((it) => (it.metrics ? fmtPct(it.metrics.trail3Y) : '—')) },
    ];

    $('cmpMetricTable').innerHTML = `
      <thead><tr><th>Metric</th>${headerCols}</tr></thead>
      <tbody>
        ${rows.map((r) => `<tr><td><strong>${esc(r.label)}</strong></td>${r.vals.map((v) => `<td class="mono">${esc(v)}</td>`).join('')}</tr>`).join('')}
      </tbody>
    `;

    // Normalized ₹1,00,000 growth chart
    const colors = ['var(--accent)', 'var(--green)', 'var(--amber)', 'var(--purple)'];
    const series = items
      .filter((it) => it.growthCurve.length >= 2)
      .map((it, i) => ({
        label: it.fund.name.split(' ').slice(0, 3).join(' '),
        color: colors[i % colors.length],
        points: it.growthCurve,
      }));
    C.renderLineChart($('cmpGrowthChart'), series, {
      ariaLabel: 'Normalized 1 Lakh growth comparison chart',
    });

    // Pairwise Return Correlation Matrix
    $('cmpOverlapVerdict').innerHTML = `<strong>Diversification Check:</strong> ${esc(res.overlapVerdict)}`;
    const shortNames = items.map((it) => it.fund.name.split(' ').slice(0, 3).join(' '));
    const corrRows = res.correlationMatrix
      .map((row, i) => {
        const cells = row
          .map((v, j) => {
            if (i === j) return '<td class="corr-self">100%</td>';
            if (!Number.isFinite(v)) return '<td>—</td>';
            const cls = v >= 0.92 ? 'corr-high' : v >= 0.78 ? 'corr-mid' : 'corr-low';
            return `<td class="${cls}">${Math.round(v * 100)}%</td>`;
          })
          .join('');
        return `<tr><td>${esc(shortNames[i])}</td>${cells}</tr>`;
      })
      .join('');
    $('cmpCorrMatrix').innerHTML = `
      <table class="data-table corr-table">
        <thead><tr><th>Fund</th>${shortNames.map((n) => `<th>${esc(n)}</th>`).join('')}</tr></thead>
        <tbody>${corrRows}</tbody>
      </table>
    `;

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

  function renderGlobalSearchResults(rawQ) {
    const ds = STATE.dataset;
    const listEl = $('globalSearchResults');
    const metaEl = $('globalSearchMeta');
    if (!ds || !listEl) return;
    const q = (rawQ || '').trim().toLowerCase();
    const matches = q
      ? ds.funds.filter((f) => `${f.name} ${f.amc} ${f.category} ${f.code} ${f.isin || ''}`.toLowerCase().includes(q))
      : ds.funds.filter((f) => f.status === 'active');
    const top = matches.slice(0, 15);
    metaEl.textContent = q
      ? `Showing ${top.length} of ${matches.length} matching schemes across all categories.`
      : `Showing ${top.length} of ${ds.funds.length} Direct-Growth schemes. Type name, AMC, category, or AMFI code.`;

    listEl.innerHTML = top.length
      ? top
          .map(
            (f) => `
            <div class="search-result-item">
              <div style="min-width:0;">
                <button type="button" class="fund-link-btn gs-pick-btn" data-code="${esc(f.code)}">${esc(f.name)}</button>
                <div class="fund-cell-sub">${esc(f.category)} · ${esc(f.amc)} · #${esc(f.code)} · ${f.terVerified === false ? 'Fee unverified' : `TER ${f.ter.toFixed(2)}%`}</div>
              </div>
              <button class="btn btn-secondary btn-sm gs-pick-btn" data-code="${esc(f.code)}" type="button">Overview →</button>
            </div>
          `
          )
          .join('')
      : '<div class="micro-note" style="padding:12px 0;">No schemes matched your search.</div>';

    listEl.querySelectorAll('.gs-pick-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        closeGlobalSearch();
        openFundDrawer(btn.dataset.code);
      });
    });
  }

  const AMC_FACTSHEET_PORTALS = [
    ['ppfas', 'https://amc.ppfas.com/downloads/factsheet/'],
    ['parag parikh', 'https://amc.ppfas.com/downloads/factsheet/'],
    ['hdfc', 'https://www.hdfcfund.com/statutory-disclosure/factsheets'],
    ['icici', 'https://www.icicipruamc.com/downloads/factsheets'],
    ['sbi', 'https://www.sbimf.com/en-us/factsheets'],
    ['kotak', 'https://www.kotakmf.com/Information/forms-and-downloads'],
    ['uti', 'https://www.utimf.com/forms-and-downloads/'],
    ['nippon', 'https://mf.nipponindiaim.com/investor-services/downloads/factsheets'],
    ['mirae', 'https://www.miraeassetmf.co.in/downloads/factsheet'],
    ['axis', 'https://www.axismf.com/downloads'],
    ['tata', 'https://www.tatamutualfund.com/downloads/factsheet'],
    ['motilal', 'https://www.motilaloswalmf.com/downloads/mutual-fund/Factsheet'],
    ['canara', 'https://www.canararobeco.com/forms-downloads/factsheet'],
    ['quant', 'https://quantmutual.com/downloads/factsheet'],
    ['dsp', 'https://www.dspim.com/downloads'],
    ['franklin', 'https://www.franklintempletonindia.com/downloads/fund-literature'],
    ['edelweiss', 'https://www.edelweissmf.com/downloads/factsheets'],
    ['aditya birla', 'https://mutualfund.adityabirlacapital.com/forms-and-downloads/factsheets'],
    ['bandhan', 'https://bandhanmutual.com/downloads/factsheets'],
    ['invesco', 'https://invescomutualfund.com/literature-and-form'],
    ['whiteoak', 'https://mf.whiteoakamc.com/regulatory-disclosures/factsheets'],
  ];

  function resolveAmcFactsheetUrl(amc, schemeName) {
    const hay = `${amc || ''} ${schemeName || ''}`.toLowerCase();
    for (const [kw, url] of AMC_FACTSHEET_PORTALS) {
      if (hay.includes(kw)) return url;
    }
    return 'https://www.amfiindia.com/investor-corner/online-center/scheme-details';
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
    'Hybrid / BAF': ['Aggressive Hybrid', 'BAF / Dynamic', 'Multi Asset', 'Equity Savings'],
    'Short Duration Debt': ['Short Duration', 'Corporate Bond', 'Banking & PSU'],
    'Liquid & Arbitrage': ['Arbitrage', 'Liquid', 'Overnight'],
  };

  function resolveSubStyle(fund) {
    const hay = `${fund.style || ''} ${fund.name || ''}`.toLowerCase();
    if (fund.category === 'Hybrid / BAF') {
      if (hay.includes('equity savings')) return 'Equity Savings';
      if (hay.includes('multi asset') || hay.includes('multi-asset')) return 'Multi Asset';
      if (hay.includes('balanced advantage') || hay.includes('dynamic asset') || hay.includes('baf')) return 'BAF / Dynamic';
      return 'Aggressive Hybrid';
    }
    if (fund.category === 'Short Duration Debt') {
      if (hay.includes('banking') && hay.includes('psu')) return 'Banking & PSU';
      if (hay.includes('corporate bond')) return 'Corporate Bond';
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
      const diverged = (fund.ter - fund.ber) >= 0.35;
      return {
        text: diverged ? `${fund.ber.toFixed(2)}% BER` : `${fund.ber.toFixed(2)}%`,
        title: `SEBI 2026 Base Expense Ratio (BER): ${fund.ber.toFixed(2)}% | Total TER (incl. brokerage & STT/GST): ${fund.ter.toFixed(2)}%`,
      };
    }
    return { text: `${fund.ter.toFixed(2)}%`, title: `Direct Plan TER: ${fund.ter.toFixed(2)}%` };
  }

  function exportScreenerCsv() {
    const rows = STATE.lastFilteredScreener || [];
    if (!rows.length) return;
    const csvCell = (v) => {
      const s = String(v == null ? '' : v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const headers = [
      'AMFI Code', 'ISIN', 'Scheme Name', 'AMC', 'Category', 'Sub-Style', 'Status',
      'Score (0-100)', 'Direct TER (%)', 'Base BER (%)', 'AUM (Cr)',
      'Roll 3Y Beat (%)', 'Worst 3Y (%)', 'Downside Capture (5Y %)', 'Sortino (5Y)',
      'Max DD 5Y (%)', 'Max DD Full (%)', 'R2 vs TRI (5Y)', 'Trail 3Y (%)', 'Flags',
    ];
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
        f.code,
        f.isin || '',
        f.name,
        f.amc,
        f.category,
        resolveSubStyle(f) || f.style || '',
        f.status,
        (r.score * 100).toFixed(0),
        f.terVerified === false ? '' : f.ter.toFixed(2),
        Number.isFinite(f.ber) ? f.ber.toFixed(2) : '',
        f.aumCr > 0 ? Math.round(f.aumCr) : '',
        m.roll3Y && Number.isFinite(m.roll3Y.beatRatePct) ? m.roll3Y.beatRatePct.toFixed(1) : '',
        m.roll3Y && Number.isFinite(m.roll3Y.min) ? (m.roll3Y.min * 100).toFixed(2) : '',
        Number.isFinite(m.downsideCapture) ? m.downsideCapture.toFixed(1) : '',
        Number.isFinite(m.sortino) ? m.sortino.toFixed(2) : '',
        Number.isFinite(m.maxDD) ? (m.maxDD * 100).toFixed(2) : '',
        Number.isFinite(m.fullMaxDD) ? (m.fullMaxDD * 100).toFixed(2) : '',
        Number.isFinite(m.rSquared) ? m.rSquared.toFixed(3) : '',
        Number.isFinite(m.trail3Y) ? (m.trail3Y * 100).toFixed(2) : '',
        flags.join(' | ') || 'Clean Active',
      ].map(csvCell).join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const slug = (STATE.screenerCategory || 'funds').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    a.href = url;
    a.download = `fundscope-${slug}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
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

    // Build normalized ₹1,00,000 growth curve vs category TRI benchmark over fund's history
    const fCurve = [];
    const bCurve = [];
    const firstValid = fund.navs.findIndex((v) => Number.isFinite(v) && v > 0);
    if (firstValid >= 0 && Number.isFinite(bench.navs[firstValid]) && bench.navs[firstValid] > 0) {
      const fBase = fund.navs[firstValid];
      const bBase = bench.navs[firstValid];
      for (let i = firstValid; i <= lastIdx; i++) {
        if (Number.isFinite(fund.navs[i]) && Number.isFinite(bench.navs[i])) {
          fCurve.push({ date: ds.dates[i], value: 100000 * (fund.navs[i] / fBase) });
          bCurve.push({ date: ds.dates[i], value: 100000 * (bench.navs[i] / bBase) });
        }
      }
    }

    const hasBerSplit = fund.terVerified !== false && Number.isFinite(fund.ber) && fund.ber > 0 && (fund.ter - fund.ber) >= 0.40;
    const terLabel = fund.terVerified === false
      ? 'Unverified'
      : hasBerSplit
        ? `${fund.ber.toFixed(2)}% BER (${fund.ter.toFixed(2)}% Total)`
        : `${fund.ter.toFixed(2)}%${fund.terAsOf ? ` (${fund.terAsOf})` : ''}`;
    const aumLabel = fund.aumCr > 0
      ? `₹${fund.aumCr.toLocaleString('en-IN')} Cr${fund.aumAsOf ? ` (${fund.aumAsOf})` : ''}`
      : 'Not available';
    const amcFactsheetUrl = resolveAmcFactsheetUrl(fund.amc, fund.name);
    const idCopyText = fund.isin ? `${fund.code} / ${fund.isin}` : String(fund.code);
    const riskWinLbl = m && m.riskWindowMonths ? `${(m.riskWindowMonths / 12).toFixed(m.riskWindowMonths >= 60 ? 0 : 1)}Y MONTHLY` : '5Y MONTHLY';
    const creditEventHtml = m && m.creditEvents && m.creditEvents.length
      ? `<div class="survivor-caveat" style="margin-top:8px; border-color:var(--red); background:var(--red-soft);"><strong>Debt Credit Write-Down History:</strong> Single-month NAV drop detected (${m.creditEvents.map((ev) => `${ev.dropPct}% in ${ev.date}`).join(', ')}). Check current portfolio credit quality before allocating safe debt capital.</div>`
      : '';

    $('drawerBody').innerHTML = `
      <div class="drawer-actions-bar">
        <button id="drBtnAudit" class="btn btn-primary btn-sm" type="button">Open Full Audit in Backtracker →</button>
        <button id="drBtnStar" class="star-btn ${isStarred ? 'is-starred' : ''}" type="button" title="Toggle Watchlist">${isStarred ? '★' : '☆'}</button>
        <button id="drBtnCmp" class="btn btn-secondary btn-sm cmp-toggle-btn ${isCompared ? 'is-picked' : ''}" type="button">${isCompared ? '✓ In Compare' : '+ Compare'}</button>
        <button id="drBtnStress" class="btn btn-secondary btn-sm" type="button">+ Stress Test</button>
      </div>

      <div>
        <div class="eyebrow-inline" style="margin-bottom:8px;">FUND FUNDAMENTALS &amp; STRUCTURE</div>
        <div class="drawer-kv-grid">
          <div class="drawer-kv"><span class="drawer-kv-k">${hasBerSplit ? 'Direct BER / Total TER' : 'Direct TER'}</span><span class="drawer-kv-v" style="${hasBerSplit ? 'font-size:11.5px;' : ''}">${esc(terLabel)}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Fund Size (AUM)</span><span class="drawer-kv-v">${esc(aumLabel)}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Style / Mandate</span><span class="drawer-kv-v" style="font-size:12px;">${esc(fund.style || fund.category)}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Tax Treatment</span><span class="drawer-kv-v" style="font-size:11.5px;">${esc(taxDesc)}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Exit Load</span><span class="drawer-kv-v" style="font-size:11.5px;">${esc(exitDesc)}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Tracked History</span><span class="drawer-kv-v" style="font-size:12px;">${esc(histSpan)}</span></div>
        </div>
        ${hasBerSplit ? `<p class="micro-note" style="margin-top:6px;">Under SEBI's April 2026 disclosure norms, <strong>${fund.ber.toFixed(2)}% BER</strong> is the core AMC management fee; Total TER (${fund.ter.toFixed(2)}%) adds annualized STT &amp; futures/equity brokerage.</p>` : ''}
        ${fund.manager ? `<p class="micro-note" style="margin-top:8px;"><strong>Fund Manager:</strong> ${esc(fund.manager)}</p>` : ''}
        ${creditEventHtml}
      </div>

      <div>
        <div class="eyebrow-inline" style="margin-bottom:8px;">QUANTITATIVE SCORECARD VS. ${esc(bench.name.toUpperCase())} (${riskWinLbl} RISK STATS)</div>
        <div class="drawer-kv-grid">
          <div class="drawer-kv"><span class="drawer-kv-k">Roll 3Y Median (Full)</span><span class="drawer-kv-v ${m && m.roll3Y && m.roll3Y.median >= 0 ? 'val-pos' : 'val-neg'}">${m && m.roll3Y ? fmtPct(m.roll3Y.median) : '—'}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Roll 3Y Beat % (Full)</span><span class="drawer-kv-v">${m && m.roll3Y && Number.isFinite(m.roll3Y.beatRatePct) ? `${m.roll3Y.beatRatePct.toFixed(0)}%` : '—'}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Worst 3Y Stretch</span><span class="drawer-kv-v ${m && m.roll3Y && m.roll3Y.min >= 0 ? 'val-pos' : 'val-neg'}">${m && m.roll3Y ? fmtPct(m.roll3Y.min) : '—'}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Downside Cap. (5Y)</span><span class="drawer-kv-v">${m ? fmtDownCap(m.downsideCapture, true) : '—'}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Sortino (5Y, T-Bill)</span><span class="drawer-kv-v">${m ? fmtNum(m.sortino, 2) : '—'}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Max DD (5Y / Full)</span><span class="drawer-kv-v val-neg" style="font-size:12px;">${m ? `${fmtPct(m.maxDD)} / ${fmtPct(m.fullMaxDD)}` : '—'}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Trailing 1Y</span><span class="drawer-kv-v">${m ? fmtPct(m.trail1Y) : '—'}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">Trailing 3Y</span><span class="drawer-kv-v">${m ? fmtPct(m.trail3Y) : '—'}</span></div>
          <div class="drawer-kv"><span class="drawer-kv-k">R² vs TRI (5Y)</span><span class="drawer-kv-v">${m ? fmtNum(m.rSquared, 2) : '—'}</span></div>
        </div>
        <p class="micro-note" style="margin-top:6px;">Risk metrics (Downside Capture, Sortino, R², 5Y Max DD) use trailing ${riskWinLbl.toLowerCase()} NAVs; Full-History Max DD covers ${esc(histSpan)} (monthly points can appear shallower than intra-month troughs like 23 Mar 2020).</p>
      </div>

      <div>
        <div class="eyebrow-inline" style="margin-bottom:8px;">NORMALIZED ₹1,00,000 GROWTH VS. BENCHMARK</div>
        <div id="drawerGrowthChart" class="chart-wrap"></div>
      </div>

      <div class="drawer-bridge-box">
        <div class="eyebrow-inline" style="margin-bottom:6px;">OFFICIAL DISCLOSURES &amp; HOLDINGS BRIDGE</div>
        <p class="micro-note" style="margin:0 0 10px;">Verify monthly stock holdings, sector weights, riskometer, and Scheme Information Document (SID) directly from official filings:</p>
        <div class="drawer-actions-bar">
          <a class="btn btn-secondary btn-sm" href="${esc(amcFactsheetUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">AMC Factsheet &amp; Holdings ↗</a>
          <a class="btn btn-secondary btn-sm" href="https://www.amfiindia.com/investor-corner/online-center/scheme-details" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">AMFI / SID Portal ↗</a>
          <button id="drBtnCopyId" class="btn btn-secondary btn-sm" type="button">Copy ${fund.isin ? 'Code &amp; ISIN' : 'AMFI Code'}</button>
        </div>
      </div>
    `;

    if (fCurve.length >= 2) {
      C.renderLineChart($('drawerGrowthChart'), [
        { label: fund.name.split(' ').slice(0, 3).join(' '), color: 'var(--accent)', points: fCurve },
        { label: bench.name, color: 'var(--text-secondary)', dashed: true, points: bCurve },
      ], { ariaLabel: `${fund.name} normalized 1 Lakh growth versus benchmark` });
    } else {
      $('drawerGrowthChart').innerHTML = '<div class="micro-note">Insufficient history to plot growth curve.</div>';
    }

    $('drBtnAudit').addEventListener('click', () => {
      closeFundDrawer();
      $('btFundSelect').value = fund.code;
      populateBacktrackerEntryDates(fund.code);
      switchTab('tab-backtrack');
    });
    $('drBtnStar').addEventListener('click', () => {
      toggleWatchlist(fund.code);
      const s = STATE.watchlist.has(fund.code);
      $('drBtnStar').classList.toggle('is-starred', s);
      $('drBtnStar').textContent = s ? '★' : '☆';
    });
    $('drBtnCmp').addEventListener('click', () => {
      toggleCompareCode(fund.code);
      const c = STATE.compareCodes.includes(fund.code);
      $('drBtnCmp').classList.toggle('is-picked', c);
      $('drBtnCmp').textContent = c ? '✓ In Compare' : '+ Compare';
    });
    $('drBtnStress').addEventListener('click', () => {
      if (!STATE.stressHoldings.some((h) => h.code === fund.code)) {
        if (STATE.stressHoldings.length >= 5) STATE.stressHoldings.pop();
        STATE.stressHoldings.push({ code: fund.code, weightPct: 25 });
      }
      closeFundDrawer();
      renderStressRows();
      switchTab('tab-backtest');
      switchTab3Sub('sub-stress');
    });
    if ($('drBtnCopyId')) {
      $('drBtnCopyId').addEventListener('click', async () => {
        const btn = $('drBtnCopyId');
        try {
          await navigator.clipboard.writeText(idCopyText);
          btn.textContent = 'Copied!';
        } catch (_) {
          btn.textContent = idCopyText;
        }
        setTimeout(() => {
          btn.textContent = fund.isin ? 'Copy Code & ISIN' : 'Copy AMFI Code';
        }, 2000);
      });
    }

    STATE.openDrawerCode = fund.code;
    $('fundDrawerBackdrop').classList.remove('hidden');
    activateFocusTrap($('fundDrawer'));
    if ($('btnCloseDrawer')) $('btnCloseDrawer').focus();
    writeAppHash();
  }

  function closeFundDrawer() {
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

  function fmtDownCap(v, compact = false) {
    if (!Number.isFinite(v)) return '—';
    if (v < 0) return compact ? 'Gained' : 'Gained in drops';
    return `${v.toFixed(0)}%`;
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
  function closeMobileNav() {
    const nav = $('workflowBar');
    const btn = $('btnMobileMenu');
    if (nav) nav.classList.remove('nav-open');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function switchTab(tabId) {
    STATE.activeTab = tabId;
    closeMobileNav();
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
    if (catParam && STATE.dataset && STATE.dataset.categories.some((c) => c.id === catParam)) {
      STATE.screenerCategory = catParam;
      STATE.wfCategory = catParam;
      if ($('scrCategory')) $('scrCategory').value = catParam;
      if ($('wfCategory')) $('wfCategory').value = catParam;
    }
    const fundParam = p.get('fund');
    if (fundParam && STATE.dataset && STATE.dataset.funds.some((f) => f.code === fundParam) && $('btFundSelect')) {
      $('btFundSelect').value = fundParam;
      populateBacktrackerEntryDates(fundParam);
    }
    const subParam = p.get('sub');
    if (['sub-wf', 'sub-stress', 'sub-tax'].includes(subParam)) {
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
      ? '02 · TARGET POST-TAX CORPUS (₹)'
      : '02 · INVESTMENT SCHEDULE & AMOUNT (₹)';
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

  function compareNullable(av, bv, dir) {
    const aOk = Number.isFinite(av);
    const bOk = Number.isFinite(bv);
    if (!aOk && !bOk) return 0;
    if (!aOk) return 1; // missing / unverified values always sink to the bottom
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
    name: 'asc',
    customScore: 'desc',
    ter: 'asc',
    roll3Beat: 'desc',
    worst3Y: 'desc',
    downsideCapture: 'asc',
    sortino: 'desc',
    maxDD: 'desc',
    rSquared: 'asc',
    trail3Y: 'desc',
  };

  function renderScreener() {
    const ds = STATE.dataset;
    if (!ds) return;
    syncWeightsFromSliders();

    const catId = $('scrCategory').value;
    const catChanged = STATE.screenerCategory !== catId;
    STATE.screenerCategory = catId;
    if (catChanged) STATE.screenerSubStyle = '';
    const sortBy = $('scrSortBy').value;
    const showDead = $('scrShowDead').checked;
    const searchQuery = ($('scrSearchInput') ? $('scrSearchInput').value : '').trim().toLowerCase();

    const catMeta = ds.categories.find((c) => c.id === catId);
    const bench = ds.benchmarks[catMeta.benchmarkId];
    const isProxyBench = bench.source !== 'official_nse_tri';
    const benchBadge = isProxyBench
      ? '<span class="badge-proxy" title="Built from net-of-fee AMFI category/index funds; not an official NSE/CRISIL index">Proxy Benchmark</span>'
      : '<span class="badge-tri">Official NSE TRI</span>';
    $('scrCategoryNote').innerHTML = `${benchBadge} <strong>SEBI Mandate:</strong> ${esc(catMeta.sebiRule)} <br/><strong>Empirical Note:</strong> ${esc(catMeta.activeEdgeNote)}`;

    const lastIdx = ds.dates.length - 1;
    const rawFundsAll = ds.funds.filter((f) => f.category === catId && (showDead || f.status === 'active'));

    // SEBI Sub-Style Peer Filter Pills for broad categories (Hybrid / BAF, Short Duration Debt, Liquid & Arbitrage)
    const subBar = $('scrSubStyleBar');
    const buckets = SUBSTYLE_BUCKETS[catId];
    if (subBar) {
      if (buckets && buckets.length) {
        const counts = new Map();
        for (const f of rawFundsAll) {
          const ss = resolveSubStyle(f);
          counts.set(ss, (counts.get(ss) || 0) + 1);
        }
        const availBuckets = buckets.filter((b) => (counts.get(b) || 0) > 0);
        if (availBuckets.length > 1) {
          if (STATE.screenerSubStyle && !availBuckets.includes(STATE.screenerSubStyle)) {
            STATE.screenerSubStyle = '';
          }
          subBar.classList.remove('hidden');
          subBar.innerHTML =
            `<span class="substyle-label">SEBI Sub-Category Peers:</span>` +
            `<button type="button" class="substyle-pill ${!STATE.screenerSubStyle ? 'active' : ''}" data-substyle="">All (${rawFundsAll.length})</button>` +
            availBuckets
              .map(
                (b) =>
                  `<button type="button" class="substyle-pill ${STATE.screenerSubStyle === b ? 'active' : ''}" data-substyle="${esc(b)}">${esc(b)} (${counts.get(b)})</button>`
              )
              .join('');
          subBar.querySelectorAll('.substyle-pill').forEach((btn) => {
            btn.addEventListener('click', () => {
              STATE.screenerSubStyle = btn.dataset.substyle || '';
              renderScreener();
            });
          });
        } else {
          subBar.classList.add('hidden');
          STATE.screenerSubStyle = '';
        }
      } else {
        subBar.classList.add('hidden');
        STATE.screenerSubStyle = '';
      }
    }

    const rawFunds = STATE.screenerSubStyle
      ? rawFundsAll.filter((f) => resolveSubStyle(f) === STATE.screenerSubStyle)
      : rawFundsAll;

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

    // Disable TER-dependent cutoffs gracefully when 0 schemes in this category have verified TER
    const verifiedTerCount = ranked.filter((r) => r.fund.terVerified !== false).length;
    const terSel = $('fltMaxTer');
    const closetChk = $('fltHideCloset');
    if (terSel) {
      const noTer = verifiedTerCount === 0;
      terSel.disabled = noTer;
      if (noTer && terSel.value) terSel.value = '';
      if (terSel.options[0]) {
        terSel.options[0].textContent = noTer ? 'TER verification pending (disabled)' : 'Any Fee';
      }
    }
    if (closetChk) {
      const noTer = verifiedTerCount === 0;
      closetChk.disabled = noTer;
      if (noTer && closetChk.checked) closetChk.checked = false;
    }

    // Tickertape-style Hard Filter Cutoffs
    const maxTer = parseFloat($('fltMaxTer') ? $('fltMaxTer').value : '');
    const minBeat = parseFloat($('fltMinBeat') ? $('fltMinBeat').value : '');
    const maxDownCap = parseFloat($('fltMaxDownCap') ? $('fltMaxDownCap').value : '');
    const minYears = parseFloat($('fltMinYears') ? $('fltMinYears').value : '');
    const hideCloset = $('fltHideCloset') ? $('fltHideCloset').checked : false;
    const watchlistOnly = $('fltWatchlistOnly') ? $('fltWatchlistOnly').checked : false;

    let activeCutoffs = 0;
    if (Number.isFinite(maxTer)) activeCutoffs++;
    if (Number.isFinite(minBeat)) activeCutoffs++;
    if (Number.isFinite(maxDownCap)) activeCutoffs++;
    if (Number.isFinite(minYears)) activeCutoffs++;
    if (hideCloset) activeCutoffs++;
    if (watchlistOnly) activeCutoffs++;
    if ($('fltActiveBadge')) {
      $('fltActiveBadge').textContent = activeCutoffs > 0
        ? `${activeCutoffs} CUTOFF${activeCutoffs === 1 ? '' : 'S'} ACTIVE`
        : 'NO CUTOFFS ACTIVE ↓';
    }

    const filtered = ranked.filter((r) => {
      if (amcFilter && r.fund.amc !== amcFilter) return false;
      if (searchQuery) {
        const hay = `${r.fund.name} ${r.fund.amc} ${r.fund.code} ${r.fund.style}`.toLowerCase();
        if (!hay.includes(searchQuery)) return false;
      }
      if (Number.isFinite(maxTer)) {
        const effFee = Number.isFinite(r.metrics.feeForRank) ? r.metrics.feeForRank : r.fund.ter;
        if (r.fund.terVerified === false || effFee > maxTer + 1e-9) return false;
      }
      if (Number.isFinite(minBeat)) {
        if (!r.metrics.roll3Y || !Number.isFinite(r.metrics.roll3Y.beatRatePct) || r.metrics.roll3Y.beatRatePct < minBeat) return false;
      }
      if (Number.isFinite(maxDownCap)) {
        if (!Number.isFinite(r.metrics.downsideCapture) || r.metrics.downsideCapture > maxDownCap) return false;
      }
      if (Number.isFinite(minYears)) {
        if (!Number.isFinite(r.metrics.monthsAvailable) || r.metrics.monthsAvailable < minYears * 12) return false;
      }
      if (hideCloset && r.metrics.isClosetIndexer) return false;
      if (watchlistOnly && !STATE.watchlist.has(r.fund.code)) return false;
      return true;
    });

    const sortCol = STATE.screenerSortCol;
    const sortDir = STATE.screenerSortDir;
    if ($('scrSortBy').value !== sortCol && SCREENER_DEFAULT_DIR[sortCol]) {
      $('scrSortBy').value = sortCol;
    }
    syncSortHeaders('screenerTable', sortCol, sortDir);

    const sorted = filtered.slice().sort((a, b) => {
      if (sortCol === 'name') {
        const cmp = a.fund.name.localeCompare(b.fund.name);
        return sortDir === 'asc' ? cmp : -cmp;
      }
      if (sortCol === 'customScore') return compareNullable(a.score, b.score, sortDir);
      if (sortCol === 'ter') {
        const av = a.fund.terVerified === false ? NaN : (Number.isFinite(a.metrics.feeForRank) ? a.metrics.feeForRank : a.fund.ter);
        const bv = b.fund.terVerified === false ? NaN : (Number.isFinite(b.metrics.feeForRank) ? b.metrics.feeForRank : b.fund.ter);
        return compareNullable(av, bv, sortDir);
      }
      if (sortCol === 'roll3Beat') {
        return compareNullable(
          a.metrics.roll3Y ? a.metrics.roll3Y.beatRatePct : NaN,
          b.metrics.roll3Y ? b.metrics.roll3Y.beatRatePct : NaN,
          sortDir
        );
      }
      if (sortCol === 'worst3Y') {
        return compareNullable(
          a.metrics.roll3Y ? a.metrics.roll3Y.min : NaN,
          b.metrics.roll3Y ? b.metrics.roll3Y.min : NaN,
          sortDir
        );
      }
      if (sortCol === 'downsideCapture') return compareNullable(a.metrics.downsideCapture, b.metrics.downsideCapture, sortDir);
      if (sortCol === 'sortino') return compareNullable(a.metrics.sortino, b.metrics.sortino, sortDir);
      if (sortCol === 'maxDD') return compareNullable(a.metrics.maxDD, b.metrics.maxDD, sortDir);
      if (sortCol === 'rSquared') return compareNullable(a.metrics.rSquared, b.metrics.rSquared, sortDir);
      if (sortCol === 'trail3Y') return compareNullable(a.metrics.trail3Y, b.metrics.trail3Y, sortDir);
      return 0;
    });

    STATE.lastFilteredScreener = sorted;
    const deadCount = sorted.filter((r) => r.fund.status !== 'active').length;
    const subTag = STATE.screenerSubStyle ? ` · Peer Group: ${STATE.screenerSubStyle}` : '';
    $('scrSummaryCount').textContent = `${sorted.length} schemes (${sorted.length - deadCount} active${deadCount ? `, ${deadCount} dead/merged` : ''})${subTag} · Benchmark: ${bench.name}`;

    C.renderScatterChart($('screenerScatterChart'), sorted);
    renderAccessibleTable(
      $('scrScatterDataTable'),
      ['Scheme', 'Score', 'Roll 3Y Median', 'Downside Capture (5Y)', 'Roll 3Y Beat %', 'Fee'],
      sorted.slice(0, 20).map((r) => [
        r.fund.name,
        `${(r.score * 100).toFixed(0)}`,
        r.metrics.roll3Y ? fmtPct(r.metrics.roll3Y.median) : '—',
        fmtDownCap(r.metrics.downsideCapture, true),
        r.metrics.roll3Y && Number.isFinite(r.metrics.roll3Y.beatRatePct) ? `${r.metrics.roll3Y.beatRatePct.toFixed(0)}%` : '—',
        fmtFundFeeShort(r.fund).text,
      ])
    );

    const tbody = $('screenerTbody');
    tbody.innerHTML = sorted
      .map((r) => {
        const m = r.metrics;
        const f = r.fund;
        const flags = [];
        if (f.isIndex) flags.push('<span class="badge badge-green">Direct Index</span>');
        if (f.status !== 'active') flags.push(`<span class="badge badge-red">${esc(f.status.replace('_', ' '))}</span>`);
        if (m.creditEvents && m.creditEvents.length) {
          const worstEv = m.creditEvents.reduce((a, b) => (b.dropPct < a.dropPct ? b : a), m.creditEvents[0]);
          flags.push(`<span class="badge badge-credit" title="Debt write-down: ${esc(worstEv.dropPct)}% in ${esc(worstEv.date)}">Credit Event</span>`);
        }
        if (m.isClosetIndexer) flags.push('<span class="badge badge-amber">Closet Indexer</span>');
        if (m.aumCapacityFlag !== 'Healthy') flags.push(`<span class="badge badge-amber">${esc(m.aumCapacityFlag)}</span>`);
        if (m.insufficientHistory) flags.push('<span class="badge badge-muted" title="Less than 3 years of track record">&lt;3Y History</span>');
        if (!flags.length) flags.push('<span class="badge badge-muted">Clean Active</span>');

        const rollBeat = m.roll3Y ? `${m.roll3Y.beatRatePct.toFixed(0)}%` : '—';
        const worst3Y = m.roll3Y ? fmtPct(m.roll3Y.min) : '—';
        const downCap = fmtDownCap(m.downsideCapture, true);
        const feeInfo = fmtFundFeeShort(f);
        const rowCls = f.status !== 'active' ? 'row-dead' : f.isIndex ? 'row-highlight' : '';
        const isStarred = STATE.watchlist.has(f.code);
        const isCompared = STATE.compareCodes.includes(f.code);

        return `
          <tr class="${rowCls}">
            <td class="cmp-col">
              <input type="checkbox" class="scr-cmp-chk" data-code="${esc(f.code)}" ${isCompared ? 'checked' : ''} aria-label="Compare ${esc(f.name)}" />
            </td>
            <td class="sticky-col">
              <div class="scheme-name-row">
                <button type="button" class="star-btn star-inline ${isStarred ? 'is-starred' : ''}" data-star="${esc(f.code)}" title="${isStarred ? 'Remove from Watchlist' : 'Add to Watchlist'}" aria-label="Watchlist ${esc(f.name)}">${isStarred ? '★' : '☆'}</button>
                <button type="button" class="fund-link-btn fund-cell-name" data-open-fund="${esc(f.code)}">${esc(f.name)}</button>
              </div>
              <span class="fund-cell-sub">${esc(f.style)} · ${f.aumCr > 0 ? `AUM ₹${f.aumCr.toLocaleString('en-IN')} Cr` : 'AUM not available'}${f.stressTestDays50Pct ? ` · 50% Liq: ${f.stressTestDays50Pct}d` : ''}</span>
            </td>
            <td class="num mono"><strong>${(r.score * 100).toFixed(0)}</strong></td>
            <td class="num mono"><span title="${esc(feeInfo.title)}">${esc(feeInfo.text)}</span></td>
            <td class="num mono">${rollBeat}</td>
            <td class="num mono ${m.roll3Y && m.roll3Y.min >= 0 ? 'val-pos' : 'val-neg'}">${worst3Y}</td>
            <td class="num mono">${downCap}</td>
            <td class="num mono">${fmtNum(m.sortino, 2)}</td>
            <td class="num mono val-neg" title="5Y monthly Max DD: ${fmtPct(m.maxDD)} | Full-history Max DD: ${fmtPct(m.fullMaxDD)}">${fmtPct(m.maxDD)}</td>
            <td class="num mono">${fmtNum(m.rSquared, 2)}</td>
            <td class="num mono">${fmtPct(m.trail3Y)}</td>
            <td>${flags.join(' ')}</td>
            <td>
              <button class="btn btn-secondary btn-sm bt-jump-btn" data-code="${esc(f.code)}" type="button">Audit</button>
            </td>
          </tr>
        `;
      })
      .join('');

    if (!sorted.length) {
      tbody.innerHTML = '<tr><td colspan="13" class="micro-note" style="text-align:center; padding:20px;">No schemes match the active search &amp; filter cutoffs. Try loosening or resetting your cutoffs above.</td></tr>';
    }

    tbody.querySelectorAll('.bt-jump-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('btFundSelect').value = btn.dataset.code;
        populateBacktrackerEntryDates(btn.dataset.code);
        switchTab('tab-backtrack');
      });
    });

    tbody.querySelectorAll('.scr-cmp-chk').forEach((chk) => {
      chk.addEventListener('change', () => toggleCompareCode(chk.dataset.code));
    });

    tbody.querySelectorAll('.star-btn[data-star]').forEach((btn) => {
      btn.addEventListener('click', () => toggleWatchlist(btn.dataset.star));
    });

    tbody.querySelectorAll('.fund-link-btn[data-open-fund]').forEach((btn) => {
      btn.addEventListener('click', () => openFundDrawer(btn.dataset.openFund));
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
    loadWatchlist();

    // Wire Compare Modal, Sticky Compare Tray, Global Search (⌘K), Fund Drawer & Escape key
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
    }
    if ($('btnCloseDrawer')) $('btnCloseDrawer').addEventListener('click', closeFundDrawer);
    if ($('fundDrawerBackdrop')) {
      $('fundDrawerBackdrop').addEventListener('click', (e) => {
        if (e.target === $('fundDrawerBackdrop')) closeFundDrawer();
      });
    }
    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openGlobalSearch();
        return;
      }
      if (e.key === 'Escape') {
        closeFundDrawer();
        closeGlobalSearch();
        if ($('compareModal') && !$('compareModal').classList.contains('hidden')) closeCompareModal();
        if ($('importModal') && !$('importModal').classList.contains('hidden')) $('importModal').classList.add('hidden');
      }
    });
    $('btnClearCompare').addEventListener('click', () => {
      STATE.compareCodes = [];
      renderCompareTray();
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

    STATE.dataset = await loadUniverseDataset();

    const meta = STATE.dataset.meta;
    const isLive = meta.mode === 'live_amfi';
    const badge = $('dataModeBadge');
    badge.className = 'meta-tag';
    const syncedPart = meta.generatedAt ? ` · SYNCED ${meta.generatedAt}` : '';
    badge.textContent = isLive
      ? `LIVE AMFI · MONTHLY NAVS THROUGH ${fmtMonthYear(meta.endDate).toUpperCase()}${syncedPart}`
      : `OFFLINE PLACEHOLDER SAMPLE · MONTHLY NAVS THROUGH ${fmtMonthYear(meta.endDate).toUpperCase()}`;

    const banner = $('provenanceBanner');
    if (isLive) banner.classList.add('is-live');
    const metaCounts = [];
    if (Number.isFinite(meta.terVerifiedCount) && meta.terVerifiedCount > 0) {
      metaCounts.push(`Verified TER: ${meta.terVerifiedCount}/${meta.schemeCount}`);
    }
    if (Number.isFinite(meta.aumVerifiedCount) && meta.aumVerifiedCount > 0) {
      metaCounts.push(`AUM: ${meta.aumVerifiedCount}/${meta.schemeCount}`);
    }
    const metaExtra = metaCounts.length ? ` · ${metaCounts.join(' · ')} (synced ${esc(meta.generatedAt || meta.endDate)})` : '';
    $('provenanceText').innerHTML = `<strong>${esc(meta.modeLabel)}:</strong> ${esc(meta.schemeCount)} schemes (${esc(meta.activeCount)} active, ${esc(meta.deadCount)} merged/wound-up) · Monthly NAVs ${esc(fmtMonthYear(meta.startDate))} → ${esc(fmtMonthYear(meta.endDate))}${metaExtra}. ${esc(meta.sourceNote)}`;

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

    // Wire Tab 2 listeners (including Tickertape Hard Filter Cutoffs & CSV Export)
    ['scrCategory', 'scrShowDead', 'scrAmcFilter', 'fltMaxTer', 'fltMinBeat', 'fltMaxDownCap', 'fltMinYears', 'fltHideCloset', 'fltWatchlistOnly'].forEach((id) => {
      if ($(id)) $(id).addEventListener('change', renderScreener);
    });
    if ($('btnExportScreenerCsv')) {
      $('btnExportScreenerCsv').addEventListener('click', exportScreenerCsv);
    }
    if ($('btnResetFilters')) {
      $('btnResetFilters').addEventListener('click', () => {
        ['fltMaxTer', 'fltMinBeat', 'fltMaxDownCap', 'fltMinYears'].forEach((id) => {
          if ($(id)) $(id).value = '';
        });
        if ($('fltHideCloset')) $('fltHideCloset').checked = false;
        if ($('fltWatchlistOnly')) $('fltWatchlistOnly').checked = false;
        STATE.screenerSubStyle = '';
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
    ['wRollBeat', 'wDownCap', 'wSortino', 'wTer', 'wTrail3Y', 'wLowVol'].forEach((id) => {
      $(id).addEventListener('input', renderScreener);
    });
    document.querySelectorAll('.chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => applyWeightPreset(btn.dataset.preset));
    });
    $('btnSendRuleToBacktest').addEventListener('click', () => {
      $('wfCategory').value = $('scrCategory').value;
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
      renderBacktracker,
      openCompareModal,
      closeCompareModal,
      openGlobalSearch,
      openFundDrawer,
      toggleCompareCode,
      toggleWatchlist,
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
