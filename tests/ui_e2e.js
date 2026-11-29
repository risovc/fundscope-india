#!/usr/bin/env node
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const URL_TARGET = process.argv[2] || 'http://127.0.0.1:8088/';
const SHOT_DIR = process.argv[3] || '';
const CDP_PORT = Number(process.env.CDP_PORT) || 9339;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForCdp(port) {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (r.ok) {
        const list = await r.json();
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch (_) {}
    await sleep(250);
  }
  throw new Error(`Chrome CDP did not become ready on port ${port}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.errors = [];
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.errors.push(`Exception: ${msg.params.exceptionDetails.text}`);
      } else if (msg.method === 'Console.messageAdded' && msg.params.message.level === 'error') {
        this.errors.push(`Console error: ${msg.params.message.text}`);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalJs(expr) {
    const res = await this.send('Runtime.evaluate', {
      expression: `(() => { ${expr} })()`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`JS Eval Error: ${res.exceptionDetails.text} ${JSON.stringify(res.exceptionDetails.exception || {})}`);
    }
    return res.result ? res.result.value : undefined;
  }
  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width < 500,
    });
  }
  async screenshot(outFile) {
    if (!SHOT_DIR) return;
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOT_DIR, outFile), Buffer.from(res.data, 'base64'));
  }
  close() {
    try { this.ws.close(); } catch (_) {}
  }
}

async function run() {
  if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });
  const tmpProfile = `/tmp/fundscope-cdp-${CDP_PORT}`;
  const chrome = spawn('/usr/bin/google-chrome', [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${tmpProfile}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  let passed = 0;
  let failed = 0;

  async function check(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      failed++;
      console.error(`  [FAIL] ${name}: ${err.message}`);
    }
  }

  try {
    const wsUrl = await waitForCdp(CDP_PORT);
    cdp = new CdpClient(wsUrl);
    await cdp.open();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Console.enable');
    await cdp.setViewport(1440, 1080);

    await cdp.send('Page.navigate', { url: URL_TARGET });
    await sleep(1200);

    console.log('=== FundScope India v2 Headless Chrome E2E ===');

    await check('Tab 1 (Find My Funds) loads via /api/universe with allocation bar, P10/Median/P90 range & plain-English fund cards', async () => {
      const info = await cdp.evalJs(`
        return {
          origin: window.FundScopeApp.getState().dataOrigin,
          segs: document.querySelectorAll('#gdAllocBar .alloc-seg').length,
          projs: document.querySelectorAll('#gdProjectionGrid .proj-tile').length,
          recFunds: document.querySelectorAll('#gdCategoriesStack .rec-fund-card').length,
          excluded: document.querySelectorAll('#gdExcludedGrid .excluded-item').length,
          hasNaN: /\\bNaN\\b/.test(document.getElementById('tab-guide').innerText),
        };
      `);
      if (info.segs < 1) throw new Error('Missing allocation segments');
      if (info.projs !== 3) throw new Error(`Expected 3 projection tiles, got ${info.projs}`);
      if (info.recFunds < 3) throw new Error(`Expected >=3 recommended fund cards, got ${info.recFunds}`);
      if (info.excluded < 1) throw new Error('Expected excluded category explanations');
      if (info.hasNaN) throw new Error('Found NaN in Tab 1');
      await cdp.screenshot('v2_01_guide_light.png');
    });

    await check('Tab 1 interactive wizard: switching to 10Y + High Risk updates blueprint & adds Small/Mid Cap', async () => {
      const info = await cdp.evalJs(`
        document.querySelector('#gdHorizonPills [data-years="10"]').click();
        document.querySelector('#gdRiskGroup [data-risk="high"]').click();
        const cats = Array.from(document.querySelectorAll('#gdAllocLegend strong')).map(el => el.textContent);
        const headline = document.getElementById('gdHeadline').textContent;
        return { cats, headline };
      `);
      if (!info.cats.includes('Small Cap') || !info.cats.includes('Mid Cap')) {
        throw new Error(`Expected Small Cap & Mid Cap for 10Y High Risk, got ${JSON.stringify(info.cats)}`);
      }
      await sleep(100);
      await cdp.screenshot('v2_02_guide_10y_high.png');
    });

    await check('Tab 1 -> 1-click "Check Historically" jumps to Tab 4 (Fund Backtracker) preloaded', async () => {
      const info = await cdp.evalJs(`
        const btn = document.querySelector('#gdCategoriesStack .gd-bt-btn');
        const code = btn.dataset.code;
        btn.click();
        return {
          code,
          activeTab: window.FundScopeApp.getState().activeTab,
          selected: document.getElementById('btFundSelect').value,
          hasSvg: !!document.querySelector('#btWealthChart svg path'),
        };
      `);
      if (info.activeTab !== 'tab-backtrack' || info.selected !== info.code || !info.hasSvg) {
        throw new Error(`Backtracker jump failed: ${JSON.stringify(info)}`);
      }
    });

    await check('Tab 2 (Compare & Screen): scatter SVG, custom weights, & handoff to Strategy Lab', async () => {
      const info = await cdp.evalJs(`
        window.FundScopeApp.switchTab('tab-screener');
        window.FundScopeApp.applyWeightPreset('quality');
        return {
          rows: document.querySelectorAll('#screenerTbody tr').length,
          hasSvg: !!document.querySelector('#screenerScatterChart svg'),
          hasNaN: /\\bNaN\\b/.test(document.getElementById('tab-screener').innerText),
        };
      `);
      if (info.rows < 5 || !info.hasSvg || info.hasNaN) throw new Error(`Tab 2 check failed: ${JSON.stringify(info)}`);
    });

    await check('Tab 3 (Test Strategies): plain-English verdict, 8 strategies, equity curve & Rank IC SVG', async () => {
      const info = await cdp.evalJs(`
        document.getElementById('btnSendRuleToBacktest').click();
        return {
          plainLen: document.getElementById('wfPlainSummary').innerText.length,
          rows: document.querySelectorAll('#wfLeaderboardTbody tr').length,
          eqSvg: !!document.querySelector('#wfEquityChart svg path'),
          icSvg: !!document.querySelector('#wfSignalIcChart svg rect'),
          hasNaN: /\\bNaN\\b/.test(document.getElementById('tab-backtest').innerText),
        };
      `);
      if (info.plainLen < 40 || info.rows !== 8 || !info.eqSvg || !info.icSvg || info.hasNaN) {
        throw new Error(`Tab 3 check failed: ${JSON.stringify(info)}`);
      }
    });

    await check('Tab 5 (How It Works): explains 4-step fund selection, scoring weights, Indian taxes & glossary with zero hosting jargon', async () => {
      const info = await cdp.evalJs(`
        window.FundScopeApp.switchTab('tab-method');
        const txt = document.getElementById('tab-method').innerText;
        return {
          steps: document.querySelectorAll('#tab-method .method-step').length,
          gloss: document.querySelectorAll('#tab-method .gloss-item').length,
          hasInfraLeak: /Cloudflare R2|wrangler|sync_amfi|GitHub Actions/i.test(txt),
        };
      `);
      if (info.steps !== 4 || info.gloss < 6 || info.hasInfraLeak) {
        throw new Error(`Tab 5 check failed: ${JSON.stringify(info)}`);
      }
      await sleep(100);
      await cdp.screenshot('v2_04_how_it_works.png');
    });

    await check('Dark Theme on Tab 1 (Find My Funds) renders cleanly', async () => {
      await cdp.evalJs(`
        document.getElementById('btnThemeToggle').click();
        window.FundScopeApp.switchTab('tab-guide');
      `);
      await sleep(150);
      await cdp.screenshot('v2_03_guide_dark.png');
    });

    await check('Zero horizontal overflow at Desktop (1440px) & Mobile (390px) across all 5 tabs', async () => {
      for (const vp of [{ w: 1440, h: 900 }, { w: 390, h: 844 }]) {
        await cdp.setViewport(vp.w, vp.h);
        await sleep(120);
        for (const tab of ['tab-guide', 'tab-screener', 'tab-backtest', 'tab-backtrack', 'tab-method']) {
          const ov = await cdp.evalJs(`
            window.FundScopeApp.switchTab('${tab}');
            return {
              scrollW: document.documentElement.scrollWidth,
              clientW: document.documentElement.clientWidth,
            };
          `);
          if (ov.scrollW > ov.clientW + 2) {
            throw new Error(`Overflow on ${tab} at ${vp.w}px: scrollWidth=${ov.scrollW} > clientWidth=${ov.clientW}`);
          }
        }
      }
    });

    await check('Tab 1 shows the growth range chart and beat dots, and writes the plan into the page address', async () => {
      await cdp.setViewport(1440, 1080);
      const info = await cdp.evalJs(`
        document.getElementById('btnThemeToggle').click();
        window.FundScopeApp.switchTab('tab-guide');
        document.querySelector('#gdHorizonPills [data-years="7"]').click();
        document.getElementById('gdGrowthChart').scrollIntoView({ block: 'center' });
        return {
          band: !!document.querySelector('#gdGrowthChart svg polygon'),
          lines: document.querySelectorAll('#gdGrowthChart svg path').length,
          dots: document.querySelectorAll('#gdCategoriesStack .beat-dots').length,
          hash: window.location.hash,
          hasNaN: /\\bNaN\\b/.test(document.getElementById('tab-guide').innerText),
        };
      `);
      if (!info.band || info.lines !== 2 || info.dots < 1 || !info.hash.includes('y=7') || info.hasNaN) {
        throw new Error(`Growth chart check failed: ${JSON.stringify(info)}`);
      }
      await sleep(150);
      await cdp.screenshot('v3_01_growth_range.png');
    });

    await check('Backtracker shows rolling 3-year returns, fund versus benchmark, in percent', async () => {
      const info = await cdp.evalJs(`
        window.FundScopeApp.switchTab('tab-backtrack');
        const sel = document.getElementById('btFundSelect');
        sel.value = 'FC_ACT_05';
        sel.dispatchEvent(new Event('change'));
        document.getElementById('btRollingChart').scrollIntoView({ block: 'center' });
        return {
          paths: document.querySelectorAll('#btRollingChart svg path').length,
          legend: document.querySelector('#btRollingChart .chart-legend').innerText,
        };
      `);
      if (info.paths !== 2 || !/%/.test(info.legend) || /NaN|₹/.test(info.legend)) {
        throw new Error(`Rolling chart check failed: ${JSON.stringify(info)}`);
      }
      await sleep(150);
      await cdp.screenshot('v3_02_rolling_returns.png');
    });

    await check('Instant fund search filters Tab 2 screener & Tab 4 backtracker selector cleanly', async () => {
      const info = await cdp.evalJs(`
        window.FundScopeApp.switchTab('tab-screener');
        const s2 = document.getElementById('scrSearchInput');
        s2.value = 'Pragati';
        s2.dispatchEvent(new Event('input'));
        const rowsFiltered = document.querySelectorAll('#screenerTbody tr').length;
        s2.value = '';
        s2.dispatchEvent(new Event('input'));

        window.FundScopeApp.switchTab('tab-backtrack');
        const s4 = document.getElementById('btFundSearch');
        s4.value = 'Arbitrage';
        s4.dispatchEvent(new Event('input'));
        const opts = document.querySelectorAll('#btFundSelect option').length;
        const matchLabel = document.getElementById('btFundMatchCount').textContent;
        s4.value = '';
        s4.dispatchEvent(new Event('input'));
        return { rowsFiltered, opts, matchLabel };
      `);
      if (info.rowsFiltered !== 1 || info.opts < 2 || !/match/.test(info.matchLabel)) {
        throw new Error(`Search check failed: ${JSON.stringify(info)}`);
      }
    });

    await check('Clickable column headers sort Compare & Strategy tables ascending and descending', async () => {
      await cdp.setViewport(1440, 1080);
      const info = await cdp.evalJs(`
        window.FundScopeApp.switchTab('tab-screener');
        const terBtn = document.querySelector('#screenerTable th[data-sort="ter"] .sort-th-btn');
        terBtn.click(); // asc (lowest TER first)
        const firstAsc = parseFloat(document.querySelector('#screenerTbody tr td:nth-child(4)').textContent);
        const lastAsc = parseFloat(document.querySelector('#screenerTbody tr:last-child td:nth-child(4)').textContent);
        const dirAsc = document.querySelector('#screenerTable th[data-sort="ter"]').getAttribute('aria-sort');
        terBtn.click(); // desc (highest TER first)
        const firstDesc = parseFloat(document.querySelector('#screenerTbody tr td:nth-child(4)').textContent);
        const dirDesc = document.querySelector('#screenerTable th[data-sort="ter"]').getAttribute('aria-sort');
        const syncedDrop = document.getElementById('scrSortBy').value;

        // Also click Worst 3Y header and verify indicator + table update
        document.querySelector('#screenerTable th[data-sort="worst3Y"] .sort-th-btn').click();
        const worstSort = document.querySelector('#screenerTable th[data-sort="worst3Y"]').getAttribute('aria-sort');
        document.getElementById('screenerTable').scrollIntoView({ block: 'center' });

        // Test Tab 3 Strategy Leaderboard column sort too
        window.FundScopeApp.switchTab('tab-backtest');
        const ddBtn = document.querySelector('#wfLeaderboardTable th[data-sort="avgMaxDD"] .sort-th-btn');
        ddBtn.click();
        const wfSort = document.querySelector('#wfLeaderboardTable th[data-sort="avgMaxDD"]').getAttribute('aria-sort');

        window.FundScopeApp.switchTab('tab-screener');
        document.getElementById('screenerTable').closest('.card').scrollIntoView({ block: 'start' });
        window.scrollBy(0, -70);
        return { firstAsc, lastAsc, firstDesc, dirAsc, dirDesc, syncedDrop, worstSort, wfSort };
      `);
      if (
        !(info.firstAsc <= info.lastAsc) ||
        !(info.firstDesc >= info.firstAsc) ||
        info.dirAsc !== 'ascending' ||
        info.dirDesc !== 'descending' ||
        info.syncedDrop !== 'ter' ||
        info.worstSort !== 'descending' ||
        info.wfSort !== 'descending'
      ) {
        throw new Error(`Column sort check failed: ${JSON.stringify(info)}`);
      }
      await sleep(120);
      await cdp.screenshot('v4_screener_column_sort.png');
    });

    await check('Opening a shared plan link restores the same four answers', async () => {
      await cdp.send('Page.navigate', { url: 'about:blank' });
      await sleep(200);
      await cdp.send('Page.navigate', { url: `${URL_TARGET}#y=3&m=lumpsum&a=250000&r=low&t=20` });
      await sleep(1200);
      const info = await cdp.evalJs(`
        return {
          y: document.getElementById('gdYears').value,
          m: document.getElementById('gdMode').value,
          a: document.getElementById('gdAmount').value,
          t: document.getElementById('gdTaxSlab').value,
          r: document.querySelector('#gdRiskGroup .risk-opt.active').dataset.risk,
          invested: document.getElementById('gdInvestedMeta').textContent,
        };
      `);
      if (info.y !== '3' || info.m !== 'lumpsum' || info.a !== '250000' || info.t !== '20' || info.r !== 'low' || !info.invested.includes('2,50,000')) {
        throw new Error(`Plan link restore failed: ${JSON.stringify(info)}`);
      }
    });

    await check('Tier 1: Step-Up SIP & Reverse Goal Target Solver work cleanly on Tab 1', async () => {
      await cdp.setViewport(1440, 1080);
      const info = await cdp.evalJs(`
        window.FundScopeApp.switchTab('tab-guide');
        document.querySelector('#gdHorizonPills [data-years="7"]').click();
        document.getElementById('gdMode').value = 'sip';
        document.getElementById('gdMode').dispatchEvent(new Event('change'));
        document.getElementById('gdStepUp').value = '10';
        document.getElementById('gdStepUp').dispatchEvent(new Event('change'));
        document.querySelector('#gdGoalModePills [data-goal-mode="target"]').click();
        document.getElementById('gdTargetCorpus').value = '3000000';
        document.getElementById('gdTargetCorpus').dispatchEvent(new Event('input'));
        const revTiles = document.querySelectorAll('#gdReverseBox .rev-tile').length;
        const revText = document.getElementById('gdReverseBox').innerText;
        const hash = window.location.hash;
        document.querySelector('#gdGoalModePills [data-goal-mode="invest"]').click();
        return { revTiles, revText, hash, hasNaN: /\\bNaN\\b/.test(revText) };
      `);
      if (info.revTiles !== 3 || info.hasNaN || !info.hash.includes('su=10') || !info.hash.includes('gm=target')) {
        throw new Error(`Reverse goal / Step-Up check failed: ${JSON.stringify(info)}`);
      }
    });

    await check('Tier 1: Hard Filter Cutoffs, Watchlist & Side-by-Side Compare + Correlation Matrix on Tab 2', async () => {
      const info = await cdp.evalJs(`
        window.FundScopeApp.switchTab('tab-screener');
        document.getElementById('scrAdvancedFilters').open = true;
        const allRows = document.querySelectorAll('#screenerTbody tr').length;
        document.getElementById('fltMaxTer').value = '0.85';
        document.getElementById('fltMaxTer').dispatchEvent(new Event('change'));
        const afterTer = document.querySelectorAll('#screenerTbody tr').length;
        document.getElementById('btnResetFilters').click();

        // Watchlist star toggle + Watchlist-Only filter
        const firstStar = document.querySelector('#screenerTbody .star-btn');
        firstStar.click();
        document.getElementById('fltWatchlistOnly').checked = true;
        document.getElementById('fltWatchlistOnly').dispatchEvent(new Event('change'));
        const watchRows = document.querySelectorAll('#screenerTbody tr').length;
        document.getElementById('btnResetFilters').click();

        // Select 3 funds into Compare Tray & open Compare Modal
        const chks = Array.from(document.querySelectorAll('#screenerTbody .scr-cmp-chk')).slice(0, 3);
        chks.forEach((c) => c.click());
        document.getElementById('btnOpenCompare').click();
        return {
          allRows,
          afterTer,
          watchRows,
          modalVisible: !document.getElementById('compareModal').classList.contains('hidden'),
          cmpSvgPaths: document.querySelectorAll('#cmpGrowthChart svg path').length,
          corrRows: document.querySelectorAll('#cmpCorrMatrix tbody tr').length,
          verdictLen: document.getElementById('cmpOverlapVerdict').innerText.length,
          hasNaN: /\\bNaN\\b/.test(document.getElementById('compareModal').innerText),
        };
      `);
      if (
        !(info.afterTer <= info.allRows) ||
        info.watchRows !== 1 ||
        !info.modalVisible ||
        info.cmpSvgPaths < 2 ||
        info.corrRows !== 3 ||
        info.verdictLen < 20 ||
        info.hasNaN
      ) {
        throw new Error(`Compare / Cutoffs / Watchlist check failed: ${JSON.stringify(info)}`);
      }
      await sleep(120);
      await cdp.screenshot('v5_compare_overlap_modal.png');
      await cdp.evalJs(`document.getElementById('btnCloseCompare').click(); document.getElementById('btnClearCompare').click();`);
    });

    await check('Tier 1: Tab 3 Portfolio Stress Tester & Indian Crash Scorecard', async () => {
      const info = await cdp.evalJs(`
        window.FundScopeApp.switchTab('tab-backtest');
        window.FundScopeApp.switchTab3Sub('sub-stress');
        document.getElementById('btnLoadBlueprint').click();
        return {
          kpis: document.querySelectorAll('#stKpiGrid .kpi-card').length,
          crashes: document.querySelectorAll('#stCrashGrid .crash-card').length,
          svgPaths: document.querySelectorAll('#stWealthChart svg path').length,
          hasNaN: /\\bNaN\\b/.test(document.getElementById('sub-stress').innerText),
        };
      `);
      if (info.kpis !== 4 || info.crashes < 3 || info.svgPaths !== 2 || info.hasNaN) {
        throw new Error(`Stress tester check failed: ${JSON.stringify(info)}`);
      }
      await sleep(120);
      await cdp.screenshot('v5_portfolio_stress_test.png');
    });

    await check('Tier 1: Tab 3 India ₹1.25L/FY LTCG Tax Harvester', async () => {
      const info = await cdp.evalJs(`
        window.FundScopeApp.switchTab3Sub('sub-tax');
        return {
          kpis: document.querySelectorAll('#txKpiGrid .kpi-card').length,
          ledgerRows: document.querySelectorAll('#txLedgerTbody tr').length,
          summary: document.getElementById('txSummaryNote').innerText,
          hasNaN: /\\bNaN\\b/.test(document.getElementById('sub-tax').innerText),
        };
      `);
      if (info.kpis !== 4 || info.ledgerRows < 8 || !/₹/.test(info.summary) || info.hasNaN) {
        throw new Error(`Tax harvester check failed: ${JSON.stringify(info)}`);
      }
      await sleep(120);
      await cdp.screenshot('v5_ltcg_tax_harvester.png');
    });

    await check('Interactive crosshair cursor & live tooltip work across Line, Fan & Scatter charts', async () => {
      await cdp.setViewport(1440, 1080);
      const info = await cdp.evalJs(`
        // 1. Test Backtracker Wealth Line Chart hover crosshair + tooltip
        window.FundScopeApp.switchTab('tab-backtrack');
        const hit = document.querySelector('#btWealthChart .chart-hit');
        const rect = hit.getBoundingClientRect();
        hit.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: rect.left + rect.width * 0.65, clientY: rect.top + rect.height * 0.45 }));
        const lineTipVisible = !document.querySelector('#btWealthChart .chart-tooltip').classList.contains('hidden');
        const lineTipText = document.querySelector('#btWealthChart .chart-tooltip').innerText;
        const crossVisible = document.querySelector('#btWealthChart .chart-crosshair').style.display !== 'none';
        document.getElementById('btWealthChart').closest('.card').scrollIntoView({ block: 'center' });

        // 2. Test Tab 1 Fan Chart hover crosshair + tooltip
        const fanCheck = (() => {
          window.FundScopeApp.switchTab('tab-guide');
          const fh = document.querySelector('#gdGrowthChart .chart-hit');
          const fr = fh.getBoundingClientRect();
          fh.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: fr.left + fr.width * 0.5, clientY: fr.top + fr.height * 0.5 }));
          const vis = !document.querySelector('#gdGrowthChart .chart-tooltip').classList.contains('hidden');
          const txt = document.querySelector('#gdGrowthChart .chart-tooltip').innerText;
          fh.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }));
          return { vis, txt };
        })();

        // Re-focus Backtracker with active crosshair for visual screenshot
        window.FundScopeApp.switchTab('tab-backtrack');
        const hit2 = document.querySelector('#btWealthChart .chart-hit');
        const rect2 = hit2.getBoundingClientRect();
        hit2.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: rect2.left + rect2.width * 0.65, clientY: rect2.top + rect2.height * 0.45 }));
        document.getElementById('btWealthChart').closest('.card').scrollIntoView({ block: 'center' });

        return { lineTipVisible, lineTipText, crossVisible, fanVis: fanCheck.vis, fanTxt: fanCheck.txt };
      `);
      if (!info.lineTipVisible || !info.crossVisible || !/₹/.test(info.lineTipText) || !info.fanVis || !/Typical/.test(info.fanTxt)) {
        throw new Error(`Interactive crosshair check failed: ${JSON.stringify(info)}`);
      }
      await sleep(120);
      await cdp.screenshot('v6_crosshair_tooltip.png');
    });

    await check('P2/P3: 1280px single-row header, Global Search (⌘K), Clickable Fund Drawer & Escape close', async () => {
      await cdp.setViewport(1280, 900);
      await sleep(120);
      const layout1280 = await cdp.evalJs(`
        window.FundScopeApp.switchTab('tab-screener');
        const headerH = document.querySelector('.app-header').getBoundingClientRect().height;
        const scrTbl = document.getElementById('screenerTable');
        const scrWrap = scrTbl.closest('.table-scroll');
        const scrClipped = scrTbl.scrollWidth > scrWrap.clientWidth + 4;
        const xTicks = Array.from(document.querySelectorAll('#screenerScatterChart svg text')).filter(t => /%$/.test(t.textContent.trim())).length;

        // Open Global Search via header button, filter, click first result -> Fund Overview Drawer
        document.getElementById('btnGlobalSearch').click();
        const gsOpen = !document.getElementById('globalSearchModal').classList.contains('hidden');
        const gsInp = document.getElementById('globalSearchInput');
        gsInp.value = 'Pragati';
        gsInp.dispatchEvent(new Event('input'));
        document.querySelector('#globalSearchResults .gs-pick-btn').click();
        const drawerOpen = !document.getElementById('fundDrawerBackdrop').classList.contains('hidden');
        const drawerSvg = !!document.querySelector('#drawerGrowthChart svg path');
        return { headerH, scrClipped, xTicks, gsOpen, drawerOpen, drawerSvg };
      `);
      if (
        layout1280.headerH > 64 ||
        layout1280.scrClipped ||
        layout1280.xTicks < 5 ||
        !layout1280.gsOpen ||
        !layout1280.drawerOpen ||
        !layout1280.drawerSvg
      ) {
        throw new Error(`1280px / Drawer / Global Search check failed: ${JSON.stringify(layout1280)}`);
      }
      await sleep(120);
      await cdp.screenshot('v7_1280_fund_drawer.png');

      // Test Escape closes Fund Drawer
      const escClosed = await cdp.evalJs(`
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const closed = document.getElementById('fundDrawerBackdrop').classList.contains('hidden');
        document.getElementById('screenerTable').closest('.card').scrollIntoView({ block: 'start' });
        window.scrollBy(0, -64);
        return closed;
      `);
      if (!escClosed) throw new Error('Escape key did not close Fund Overview Drawer');
      await sleep(100);
      await cdp.screenshot('v7_1280_screener_clean.png');
    });

    await check('SEO Quick Win Pack, single-line Beat Index (/10), zero scatter label overlaps & AMC Factsheet drawer bridge', async () => {
      await cdp.setViewport(1280, 900);
      const info = await cdp.evalJs(`
        // 1. Verify favicon, og:image, WebSite + WebApplication + FAQPage JSON-LD
        const fav = document.querySelector('link[rel="icon"]')?.getAttribute('href');
        const ogImg = document.querySelector('meta[property="og:image"]')?.getAttribute('content');
        const ld = JSON.parse(document.querySelector('script[type="application/ld+json"]').textContent);
        const ldTypes = Array.isArray(ld) ? ld.map((x) => x['@type']) : [ld['@type']];

        // 2. Verify Tab 1 'Beat Index (/10)' stays strictly single-line (no wrap above dots)
        window.FundScopeApp.switchTab('tab-guide');
        const beatHeaders = Array.from(document.querySelectorAll('#gdCategoriesStack .rec-stat-k'))
          .filter((el) => /Beat Index/i.test(el.textContent));
        const maxBeatH = Math.max(0, ...beatHeaders.map((el) => el.getBoundingClientRect().height));
        if (beatHeaders[0]) beatHeaders[0].closest('.rec-fund-card').scrollIntoView({ block: 'center' });

        // 3. Stress-test dense 50-fund Process Map cluster for zero overlapping SVG label bounding boxes
        window.FundScopeApp.switchTab('tab-screener');
        const synthetic = Array.from({ length: 50 }, (_, i) => ({
          fund: { code: 'S' + i, name: 'Cluster ' + i + ' Flexi Cap Direct', status: 'active', isIndex: i === 0, ter: 0.65, terVerified: true },
          metrics: { downsideCapture: 91 + (i % 6) * 0.7, roll3Y: { median: 0.14 + (i % 7) * 0.004, beatRatePct: 70 }, isClosetIndexer: false },
        }));
        window.MFCharts.renderScatterChart(document.getElementById('screenerScatterChart'), synthetic);
        const labelBoxes = Array.from(document.querySelectorAll('#screenerScatterChart svg text.scatter-label'))
          .map((el) => el.getBoundingClientRect());
        let overlapCount = 0;
        for (let i = 0; i < labelBoxes.length; i++) {
          for (let j = i + 1; j < labelBoxes.length; j++) {
            const a = labelBoxes[i], b = labelBoxes[j];
            if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) overlapCount++;
          }
        }
        window.FundScopeApp.renderScreener();

        // 4. Verify Fund Overview Drawer Official AMC Factsheet + SID + Copy Code bridge
        window.FundScopeApp.openFundDrawer('FC_ACT_01');
        const bridgeLinks = document.querySelectorAll('#drawerBody .drawer-bridge-box a').length;
        const copyBtn = !!document.getElementById('drBtnCopyId');
        return { fav, ogImg, ldTypes, beatCount: beatHeaders.length, maxBeatH, denseLabels: labelBoxes.length, overlapCount, bridgeLinks, copyBtn };
      `);
      if (
        info.fav !== '/favicon.svg' ||
        !info.ogImg || !info.ogImg.endsWith('/og-card.png') ||
        !info.ldTypes.includes('WebSite') || !info.ldTypes.includes('FAQPage') ||
        info.beatCount < 1 || info.maxBeatH > 20 ||
        info.overlapCount > 0 ||
        info.bridgeLinks < 2 || !info.copyBtn
      ) {
        throw new Error(`SEO / Polish / Drawer Bridge check failed: ${JSON.stringify(info)}`);
      }
      await sleep(120);
      await cdp.screenshot('v8_drawer_factsheet_bridge.png');
      await cdp.evalJs(`
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        window.FundScopeApp.switchTab('tab-guide');
        const card = document.querySelector('#gdCategoriesStack .rec-fund-card');
        if (card) card.scrollIntoView({ block: 'center' });
      `);
      await sleep(120);
      await cdp.screenshot('v8_tab1_beat_label_clean.png');
    });

    await check('v2.4 Deep Audit: Tablet (768px) & Mobile (390px) header/nav, validation, deep-link, sub-styles & focus trap', async () => {
      // 1. Tablet 768px: single-row header does NOT overlap provenance banner
      await cdp.setViewport(768, 1024);
      await sleep(120);
      const tab768 = await cdp.evalJs(`
        window.FundScopeApp.switchTab('tab-guide');
        document.getElementById('provenanceBanner').classList.remove('hidden');
        window.scrollTo(0, 0);
        const hRect = document.querySelector('.app-header').getBoundingClientRect();
        const bRect = document.getElementById('provenanceBanner').getBoundingClientRect();
        const ov = document.documentElement.scrollWidth - window.innerWidth;
        return { headerH: hRect.height, headerBottom: hRect.bottom, bannerTop: bRect.top, ov };
      `);
      if (tab768.headerH > 64 || tab768.bannerTop < tab768.headerBottom - 2 || tab768.ov > 2) {
        throw new Error(`Tablet 768px layout check failed: ${JSON.stringify(tab768)}`);
      }
      await cdp.screenshot('v9_tablet_768_clean.png');

      // 2. Mobile 390px: hamburger menu opens full non-clipped nav ("How It Works" intact!)
      await cdp.setViewport(390, 844);
      await sleep(120);
      const mob390 = await cdp.evalJs(`
        document.getElementById('btnMobileMenu').click();
        const navOpen = document.getElementById('workflowBar').classList.contains('nav-open');
        const howBtn = Array.from(document.querySelectorAll('#workflowBar .tab-btn')).find((b) => /How It Works/i.test(b.textContent));
        const howRect = howBtn ? howBtn.getBoundingClientRect() : null;
        const ov = document.documentElement.scrollWidth - window.innerWidth;
        return { navOpen, howVisible: !!howRect && howRect.width > 120 && howRect.right <= 392, ov };
      `);
      if (!mob390.navOpen || !mob390.howVisible || mob390.ov > 2) {
        throw new Error(`Mobile 390px nav check failed: ${JSON.stringify(mob390)}`);
      }
      await cdp.screenshot('v9_mobile_390_menu.png');
      await cdp.evalJs(`document.getElementById('btnMobileMenu').click();`);

      // 3. Desktop 1280px: inline validation, handoff to sub-wf, SEBI sub-style pills, CSV export, Tax Regime, Skip link & Focus trap
      await cdp.setViewport(1280, 900);
      await sleep(120);
      const v24 = await cdp.evalJs(`
        // Skip link present
        const hasSkip = !!document.querySelector('a.skip-link[href="#mainContent"]');

        // Inline input validation on -5000 SIP -> shows error, blur syncs displayed value
        window.FundScopeApp.switchTab('tab-guide');
        const amtInp = document.getElementById('gdAmount');
        amtInp.value = '-5000';
        amtInp.dispatchEvent(new Event('input'));
        const errShown = !document.getElementById('gdAmountError').classList.contains('hidden');
        amtInp.dispatchEvent(new Event('blur'));
        const syncedVal = parseFloat(amtInp.value);

        // Tab 2: default Min Track Record option is 3Y, SEBI sub-style pills on Hybrid / BAF, CSV export button
        window.FundScopeApp.switchTab('tab-screener');
        const defaultMinYrsAttr = document.querySelector('#fltMinYears option[selected]')?.value || '';
        document.getElementById('scrCategory').value = 'Hybrid / BAF';
        document.getElementById('scrCategory').dispatchEvent(new Event('change'));
        const subPills = document.querySelectorAll('#scrSubStyleBar .substyle-pill').length;
        const hasCsvBtn = !!document.getElementById('btnExportScreenerCsv');

        // Handoff bug fix: open sub-stress first, go back to Compare, click "Test Custom Rule Out-of-Sample" -> MUST land on sub-wf!
        window.FundScopeApp.switchTab('tab-backtest');
        window.FundScopeApp.switchTab3Sub('sub-stress');
        window.FundScopeApp.switchTab('tab-screener');
        document.getElementById('btnSendRuleToBacktest').click();
        const landedOnWf = document.getElementById('sub-wf').classList.contains('active');

        // Tax regime toggle on Strategies & Backtracker + Historical TRI on Tax Harvester
        const wfTaxRegimeOk = !!document.getElementById('wfTaxRegime') && document.getElementById('wfTaxRegime').options.length === 2;
        const btTaxRegimeOk = !!document.getElementById('btTaxRegime') && document.getElementById('btTaxRegime').options.length === 2;
        const txHistOk = !!document.getElementById('txModelMode') && document.getElementById('txModelMode').options.length === 2;
        const cohortMeta = document.getElementById('wfCohortMeta').textContent;

        // Focus trap inside Global Search modal on Shift+Tab
        window.FundScopeApp.openGlobalSearch();
        const modal = document.getElementById('globalSearchModal');
        document.getElementById('btnCloseGlobalSearch').focus();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
        const focusInside = modal.contains(document.activeElement);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

        return {
          hasSkip, errShown, syncedVal, defaultMinYrsAttr, subPills, hasCsvBtn,
          landedOnWf, wfTaxRegimeOk, btTaxRegimeOk, txHistOk,
          hasIndepPeriods: /independent/i.test(cohortMeta), focusInside,
          hashHasTab: /tab=/.test(window.location.hash),
        };
      `);
      if (
        !v24.hasSkip || !v24.errShown || v24.syncedVal < 1000 ||
        v24.defaultMinYrsAttr !== '3' || v24.subPills < 2 || !v24.hasCsvBtn ||
        !v24.landedOnWf || !v24.wfTaxRegimeOk || !v24.btTaxRegimeOk || !v24.txHistOk ||
        !v24.hasIndepPeriods || !v24.focusInside || !v24.hashHasTab
      ) {
        throw new Error(`v2.4 Deep Audit UI check failed: ${JSON.stringify(v24)}`);
      }
      await sleep(100);
      await cdp.screenshot('v9_desktop_1280_strategies_v24.png');

      // 4. Deep-link full reload test: set hash + hard reload and verify restoration + fresh default Min Track Record = 3
      await cdp.evalJs(`window.location.hash = 'tab=tab-screener&cat=Flexi+Cap&drawer=FC_ACT_01';`);
      await cdp.send('Page.reload', { ignoreCache: true });
      await sleep(1600);
      const deepRestored = await cdp.evalJs(`
        return {
          scrActive: document.getElementById('tab-screener').classList.contains('active'),
          drawerOpen: !document.getElementById('fundDrawerBackdrop').classList.contains('hidden'),
          drawerHasFullDd: /Max DD \\(5Y \\/ Full\\)/i.test(document.getElementById('drawerBody').innerText),
          freshMinYrs: document.getElementById('fltMinYears').value,
        };
      `);
      if (!deepRestored.scrActive || !deepRestored.drawerOpen || !deepRestored.drawerHasFullDd || deepRestored.freshMinYrs !== '3') {
        throw new Error(`Deep-link reload check failed: ${JSON.stringify(deepRestored)}`);
      }
    });

    await check('Zero console errors or uncaught JS exceptions', async () => {
      if (cdp.errors.length) throw new Error(cdp.errors.join(' | '));
    });

    console.log(`\nE2E Summary: ${passed} passed, ${failed} failed.`);
  } finally {
    if (cdp) cdp.close();
    chrome.kill('SIGKILL');
  }
  process.exit(failed > 0 ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
