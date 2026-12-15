#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const E = require('../engine.js');

const DATA_PATH = path.join(__dirname, '..', 'data', 'mf-universe.json');
const dataset = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

console.log('=== FundScope India Engine Verification ===');

check('Dataset integrity: 7 categories, 56 schemes, 8 dead/merged', () => {
  assert.strictEqual(dataset.categories.length, 7);
  assert.strictEqual(dataset.funds.length, 56);
  const dead = dataset.funds.filter((f) => f.status !== 'active');
  assert.strictEqual(dead.length, 8);
  assert.ok(dataset.dates.length >= 160);
});

check('XIRR exact match on 3-year 15% CAGR lump sum', () => {
  const cf = [
    { date: '2020-01-01', amount: -100000 },
    { date: '2023-01-01', amount: 100000 * Math.pow(1.15, 3) },
  ];
  const r = E.computeXIRR(cf);
  assert.ok(Math.abs(r - 0.15) < 0.0005, `Expected ~0.15, got ${r}`);
});

check('XIRR exact match on 12-month monthly SIP at known rate', () => {
  const rTrue = 0.12;
  const cf = [];
  let fv = 0;
  for (let m = 0; m < 12; m++) {
    const dt = `2024-${String(m + 1).padStart(2, '0')}-01`;
    cf.push({ date: dt, amount: -10000 });
    const yrs = (Date.UTC(2025, 0, 1) - Date.UTC(2024, m, 1)) / (365.25 * 86400000);
    fv += 10000 * Math.pow(1 + rTrue, yrs);
  }
  cf.push({ date: '2025-01-01', amount: fv });
  const r = E.computeXIRR(cf);
  assert.ok(Math.abs(r - rTrue) < 1e-5, `Expected ${rTrue}, got ${r}`);
});

check('Spearman rank correlation: monotonic +1, anti-monotonic -1, ties handled', () => {
  assert.ok(Math.abs(E.spearmanRankCorrelation([1, 2, 3, 4, 5], [10, 20, 30, 40, 50]) - 1) < 1e-9);
  assert.ok(Math.abs(E.spearmanRankCorrelation([1, 2, 3, 4, 5], [50, 40, 30, 20, 10]) + 1) < 1e-9);
  const tied = E.spearmanRankCorrelation([1, 2, 2, 4, 5], [1, 2, 3, 4, 5]);
  assert.ok(tied > 0.95 && tied <= 1.0);
});

check('STRICT NO-LOOKAHEAD: mutating future NAVs after asOfIdx leaves metrics bit-identical', () => {
  const f1 = JSON.parse(JSON.stringify(dataset.funds.find((f) => f.code === 'FC_ACT_01')));
  const f2 = JSON.parse(JSON.stringify(f1));
  const bench = dataset.benchmarks.NIFTY500_TRI.navs;
  const t = 84; // Jan 2020
  for (let i = t + 1; i < f2.navs.length; i++) {
    f2.navs[i] = f2.navs[i] * 5.0; // Extreme future mutation
  }
  const m1 = E.computeFundMetrics(f1, bench, dataset.dates, t);
  const m2 = E.computeFundMetrics(f2, bench, dataset.dates, t);
  assert.deepStrictEqual(m1, m2);
});

check('Indian Equity LTCG tax exactness: 12.5% above Rs 1,25,000 FY exemption', () => {
  const fakeDates = [];
  const navs = [];
  for (let m = 0; m <= 24; m++) {
    const y = 2022 + Math.floor(m / 12);
    const mo = (m % 12) + 1;
    fakeDates.push(`${y}-${String(mo).padStart(2, '0')}-01`);
    navs.push(m === 24 ? 140 : 100); // +40% gain over 24m
  }
  const fund = { code: 'TEST_EQ', taxClass: 'equity', navs };
  const sim = E.simulatePortfolioPath({
    dates: fakeDates,
    startIdx: 0,
    endIdx: 24,
    schedule: Array.from({ length: 25 }, () => [fund]),
    mode: 'lumpsum',
    amount: 1000000, // 10L -> 14L gross (4L gain)
    taxSlabPct: 30,
    applyTaxes: true,
    applyExitLoad: true,
    exitLoadPct: 1.0,
    exitLoadMonths: 12,
  });
  // Gain = 4,00,000; Exempt = 1,25,000; Taxable = 2,75,000; Tax = 12.5% = 34,375; Exit load = 0
  assert.strictEqual(sim.totalExitLoadPaid, 0);
  assert.ok(Math.abs(sim.totalTaxPaid - 34375) < 0.01, `Expected 34375, got ${sim.totalTaxPaid}`);
  assert.ok(Math.abs(sim.finalNetValue - (1400000 - 34375)) < 0.01);
});

check('Indian Equity STCG + 1% Exit Load exactness (< 12 months)', () => {
  const fakeDates = [];
  const navs = [];
  for (let m = 0; m <= 6; m++) {
    fakeDates.push(`2024-${String(m + 1).padStart(2, '0')}-01`);
    navs.push(m === 6 ? 120 : 100); // +20% in 6m
  }
  const fund = { code: 'TEST_EQ_ST', taxClass: 'equity', navs };
  const sim = E.simulatePortfolioPath({
    dates: fakeDates,
    startIdx: 0,
    endIdx: 6,
    schedule: Array.from({ length: 7 }, () => [fund]),
    mode: 'lumpsum',
    amount: 100000, // 1L -> 1.2L gross
    taxSlabPct: 30,
    applyTaxes: true,
    applyExitLoad: true,
    exitLoadPct: 1.0,
    exitLoadMonths: 12,
  });
  // Exit load = 1% of 120,000 = 1,200; Gain after load = 18,800; STCG 20% = 3,760
  assert.ok(Math.abs(sim.totalExitLoadPaid - 1200) < 0.01);
  assert.ok(Math.abs(sim.totalTaxPaid - 3760) < 0.01);
  assert.ok(Math.abs(sim.finalNetValue - (120000 - 1200 - 3760)) < 0.01);
});

check('Indian Debt taxation exactness: taxed at marginal slab (30%) even after 36m', () => {
  const fakeDates = [];
  const navs = [];
  for (let m = 0; m <= 36; m++) {
    const y = 2021 + Math.floor(m / 12);
    const mo = (m % 12) + 1;
    fakeDates.push(`${y}-${String(mo).padStart(2, '0')}-01`);
    navs.push(m === 36 ? 125 : 100);
  }
  const fund = { code: 'TEST_DEBT', taxClass: 'debt', navs };
  const sim = E.simulatePortfolioPath({
    dates: fakeDates,
    startIdx: 0,
    endIdx: 36,
    schedule: Array.from({ length: 37 }, () => [fund]),
    mode: 'lumpsum',
    amount: 200000, // 2L -> 2.5L (50k gain)
    taxSlabPct: 30,
    applyTaxes: true,
    applyExitLoad: false,
    exitLoadPct: 0,
    exitLoadMonths: 0,
  });
  // Tax = 30% of 50,000 = 15,000
  assert.ok(Math.abs(sim.totalTaxPaid - 15000) < 0.01, `Expected 15000, got ${sim.totalTaxPaid}`);
});

check('Horizon Analyzer classifies 1Y Small Cap as Avoid and 10Y Flexi Cap as Strong Fit', () => {
  const h1 = E.analyzeHorizon(dataset, 1, 30, 'moderate');
  const sc1 = h1.find((x) => x.category === 'Small Cap');
  const liq1 = h1.find((x) => x.category === 'Liquid & Arbitrage');
  assert.strictEqual(sc1.fit, 'Avoid');
  assert.strictEqual(liq1.fit, 'Strong Fit');

  const h10 = E.analyzeHorizon(dataset, 10, 30, 'moderate');
  const fc10 = h10.find((x) => x.category === 'Flexi Cap');
  assert.strictEqual(fc10.fit, 'Strong Fit');
});

check('Walk-Forward Backtest runs cleanly across ALL 7 categories (SIP & Lump Sum)', () => {
  for (const cat of dataset.categories) {
    const res = E.runWalkForwardBacktest(dataset, {
      categoryId: cat.id,
      horizonYears: 5,
      topN: 2,
      mode: 'sip',
      amount: 10000,
      rebalanceFreqMonths: 12,
      taxSlabPct: 30,
      applyTaxes: true,
      applyExitLoad: true,
      includeDeadFunds: true,
    });
    assert.strictEqual(res.summary.length, E.STRATEGY_CATALOG.length);
    for (const s of res.summary) {
      assert.ok(Number.isFinite(s.medianXirrNet), `${cat.id}/${s.id} XIRR NaN`);
      assert.ok(s.medianFinalValue > 0, `${cat.id}/${s.id} final value <= 0`);
    }
    assert.strictEqual(res.signalIC.length, 15, `Expected 15 signals, got ${res.signalIC.length}`);
  }
});

check('Survivorship Bias proof: including dead/merged schemes lowers category-average return', () => {
  const withDead = E.runWalkForwardBacktest(dataset, {
    categoryId: 'Small Cap',
    horizonYears: 5,
    mode: 'lumpsum',
    amount: 500000,
    includeDeadFunds: true,
  });
  const withoutDead = E.runWalkForwardBacktest(dataset, {
    categoryId: 'Small Cap',
    horizonYears: 5,
    mode: 'lumpsum',
    amount: 500000,
    includeDeadFunds: false,
  });
  const avgWith = withDead.summary.find((s) => s.id === 'category_median').meanXirrNet;
  const avgWithout = withoutDead.summary.find((s) => s.id === 'category_median').meanXirrNet;
  assert.ok(avgWithout > avgWith, `Expected survivorship bias (withoutDead ${avgWithout} > withDead ${avgWith})`);
});

check('Forensic Fund Backtracker audits past pick + counterfactual review trigger cleanly', () => {
  const bt = E.backtrackFund(dataset, {
    fundCode: 'FC_ACT_05', // Closet indexer
    entryDate: '2017-01-01',
    mode: 'sip',
    amount: 15000,
    taxSlabPct: 30,
    applyTaxes: true,
    applyExitLoad: true,
    exitTriggerAlphaPct: -0.5,
  });
  assert.ok(Number.isFinite(bt.holdSim.xirrNet));
  assert.ok(Number.isFinite(bt.idxSim.xirrNet));
  assert.ok(bt.yearlyAudit.length >= 8);
  assert.ok(bt.entrySnapshot.rank3Y >= 1);
});

check('Import Parser ingests mfapi.in JSON and CSV formats onto monthly timeline', () => {
  const sampleJson = JSON.stringify({
    meta: { scheme_code: 122639, scheme_name: 'Parag Parikh Flexi Cap Direct Growth' },
    data: Array.from({ length: 24 }, (_, k) => {
      const y = 2023 + Math.floor(k / 12);
      const m = (k % 12) + 1;
      return { date: `15-${String(m).padStart(2, '0')}-${y}`, nav: (50 + k * 1.4).toFixed(4) };
    }),
  });
  const parsedJson = E.parseImportedFund(sampleJson, { category: 'Flexi Cap', ter: 0.62 }, dataset.dates);
  assert.strictEqual(parsedJson.code, '122639');
  assert.strictEqual(parsedJson.navs.filter((v) => v !== null).length, 24);

  const sampleCsv = ['date,nav']
    .concat(
      Array.from({ length: 18 }, (_, k) => {
        const y = 2024 + Math.floor(k / 12);
        const m = (k % 12) + 1;
        return `${y}-${String(m).padStart(2, '0')}-10,${(20 + k * 0.5).toFixed(2)}`;
      })
    )
    .join('\n');
  const parsedCsv = E.parseImportedFund(sampleCsv, { name: 'Custom CSV Fund', category: 'Mid Cap' }, dataset.dates);
  assert.strictEqual(parsedCsv.navs.filter((v) => v !== null).length, 18);
});

check('Growth path: one point per month, lower edge <= typical <= upper edge, amount put in matches', () => {
  for (const mode of ['sip', 'lumpsum']) {
    const rec = E.recommendForGoal(dataset, { horizonYears: 5, mode, amount: 10000, riskComfort: 'moderate', taxSlabPct: 30 });
    const p = rec.projection.path;
    assert.strictEqual(p.length, 61);
    for (const pt of p) {
      assert.ok(pt.p10 <= pt.median + 1e-6 && pt.median <= pt.p90 + 1e-6, `Band out of order at month ${pt.month}`);
    }
    assert.strictEqual(p[0].invested, 10000);
    assert.strictEqual(p[p.length - 1].invested, rec.projection.totalInvested);
  }
});

check('Backtracker rolling 3-year series matches an independent calculation', () => {
  const bt = E.backtrackFund(dataset, { fundCode: 'FC_ACT_01', entryDate: '2018-01-01' });
  const fund = dataset.funds.find((f) => f.code === 'FC_ACT_01');
  assert.strictEqual(bt.rollingSeries.length, dataset.dates.length - 36);
  const first = bt.rollingSeries[0];
  const i = dataset.dates.indexOf(first.date);
  const expected = Math.pow(fund.navs[i] / fund.navs[i - 36], 1 / 3) - 1;
  assert.ok(Math.abs(first.fund - expected) < 1e-12, `Expected ${expected}, got ${first.fund}`);
});

check('Unverified fee: kept out of ranking and the closet-indexer flag, and called out on the fund card', () => {
  const copy = JSON.parse(JSON.stringify(dataset));
  const closet = copy.funds.find((f) => f.code === 'FC_ACT_05');
  const bench = copy.benchmarks.NIFTY500_TRI.navs;
  const last = copy.dates.length - 1;
  assert.strictEqual(E.computeFundMetrics(closet, bench, copy.dates, last).isClosetIndexer, true);
  closet.terVerified = false;
  const after = E.computeFundMetrics(closet, bench, copy.dates, last);
  assert.ok(Number.isNaN(after.ter));
  assert.strictEqual(after.isClosetIndexer, false);

  for (const f of copy.funds) f.terVerified = false;
  const rec = E.recommendForGoal(copy, { horizonYears: 6, mode: 'sip', amount: 10000, riskComfort: 'moderate', taxSlabPct: 30 });
  for (const c of rec.recommendedCategories) {
    for (const f of c.shortlistedFunds) {
      assert.strictEqual(f.terVerified, false);
      assert.ok(/could not be verified/.test(f.watchOuts[0]), `Missing fee warning on ${f.code}`);
      assert.ok(!f.whyPoints.some((pt) => /fee|cost \(/i.test(pt)), `Fee claim on unverified ${f.code}`);
    }
  }
});

check('Goal Advisor: allocations sum to 100%, Arbitrage prioritized at 30% slab for <1Y, Small Cap excluded at <=5Y', () => {
  for (const yrs of [0.5, 2, 4, 6, 10]) {
    for (const risk of ['low', 'moderate', 'high']) {
      const rec = E.recommendForGoal(dataset, {
        horizonYears: yrs,
        mode: 'sip',
        amount: 15000,
        riskComfort: risk,
        taxSlabPct: 30,
      });
      const totalW = rec.recommendedCategories.reduce((s, c) => s + c.weightPct, 0);
      assert.strictEqual(totalW, 100, `Weights did not sum to 100 for ${yrs}Y/${risk}: ${totalW}`);
      assert.ok(rec.strategyHeadline.length > 10);
      assert.ok(rec.projection.conservative.netValue <= rec.projection.typical.netValue + 1);
      assert.ok(rec.projection.typical.netValue <= rec.projection.optimistic.netValue + 1);
      for (const c of rec.recommendedCategories) {
        assert.ok(c.shortlistedFunds.length >= 2, `Expected >=2 funds for ${c.category}`);
        for (const f of c.shortlistedFunds) {
          assert.ok(f.whyPoints.length >= 1, `Missing plain-English whyPoints on ${f.code}`);
          assert.ok(f.watchOuts.length >= 1, `Missing watchOuts on ${f.code}`);
        }
      }
      if (yrs <= 4 || risk === 'low') {
        assert.ok(
          !rec.recommendedCategories.some((c) => c.category === 'Small Cap'),
          `Small Cap should not be recommended for ${yrs}Y/${risk}`
        );
      }
    }
  }
  const short30 = E.recommendForGoal(dataset, { horizonYears: 0.5, mode: 'lumpsum', amount: 200000, riskComfort: 'low', taxSlabPct: 30 });
  const topShortFund = short30.recommendedCategories[0].shortlistedFunds[0];
  assert.ok(/arbitrage/i.test(topShortFund.name), `Expected Arbitrage first for 30% slab <1Y, got ${topShortFund.name}`);
});

check('Tier 1 Step-Up SIP: +10%/yr step-up increases invested capital & final wealth over flat SIP', () => {
  const flat = E.recommendForGoal(dataset, { horizonYears: 5, mode: 'sip', amount: 10000, stepUpPct: 0, riskComfort: 'moderate', taxSlabPct: 30 });
  const step = E.recommendForGoal(dataset, { horizonYears: 5, mode: 'sip', amount: 10000, stepUpPct: 10, riskComfort: 'moderate', taxSlabPct: 30 });
  // Year 1: 1.2L, Y2: 1.32L, Y3: 1.452L, Y4: 1.5972L, Y5: 1.75692L = 7,32,612
  assert.ok(Math.abs(flat.projection.totalInvested - 600000) < 1);
  assert.ok(Math.abs(step.projection.totalInvested - 732612) < 2, `Expected ~732612, got ${step.projection.totalInvested}`);
  assert.ok(step.projection.typical.netValue > flat.projection.typical.netValue);
  assert.strictEqual(step.projection.path[step.projection.path.length - 1].invested, step.projection.totalInvested);
});

check('Tier 1 Reverse Goal Solver: solves required SIP accurately (Unlucky >= Typical >= Strong)', () => {
  const rev = E.solveReverseGoal(dataset, 2500000, { horizonYears: 7, mode: 'sip', stepUpPct: 10, riskComfort: 'moderate', taxSlabPct: 30 });
  assert.ok(rev.requiredAmount.conservative >= rev.requiredAmount.typical);
  assert.ok(rev.requiredAmount.typical >= rev.requiredAmount.optimistic);
  // Plug typical SIP back into recommendForGoal -> median net value should meet or closely exceed 25L
  const verify = E.recommendForGoal(dataset, {
    horizonYears: 7,
    mode: 'sip',
    amount: rev.requiredAmount.typical,
    stepUpPct: 10,
    riskComfort: 'moderate',
    taxSlabPct: 30,
  });
  assert.ok(verify.projection.typical.netValue >= 2450000, `Expected >=24.5L, got ${verify.projection.typical.netValue}`);
});

check('Tier 1 Side-by-Side Compare: normalized 1L curve & symmetric Pearson correlation matrix', () => {
  const cmp = E.compareFunds(dataset, ['FC_ACT_01', 'FC_ACT_05', 'LC_IDX_01']);
  assert.strictEqual(cmp.items.length, 3);
  assert.strictEqual(cmp.correlationMatrix.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.strictEqual(cmp.correlationMatrix[i][i], 1.0);
    for (let j = 0; j < 3; j++) {
      assert.ok(Math.abs(cmp.correlationMatrix[i][j] - cmp.correlationMatrix[j][i]) < 1e-12);
      assert.ok(cmp.correlationMatrix[i][j] >= -1 && cmp.correlationMatrix[i][j] <= 1);
    }
  }
  assert.ok(Math.abs(cmp.items[0].growthCurve[0].value - 100000) < 0.01);
  assert.ok(cmp.overlapVerdict.length > 20);
});

check('Tier 1 Whole-Portfolio Basket Stress Tester: blended XIRR, diversification benefit & Indian crash scorecard', () => {
  const st = E.stressTestPortfolio(
    dataset,
    [
      { code: 'FC_ACT_01', weightPct: 50 },
      { code: 'MC_ACT_01', weightPct: 30 },
      { code: 'SD_ACT_01', weightPct: 20 },
    ],
    { mode: 'sip', amount: 15000, stepUpPct: 10, taxSlabPct: 30, applyTaxes: true }
  );
  assert.ok(Number.isFinite(st.basketSim.xirrNet));
  assert.ok(st.basketSim.finalNetValue > 0);
  assert.ok(st.crashScorecard.length >= 3, `Expected >=3 crash episodes, got ${st.crashScorecard.length}`);
  const covid = st.crashScorecard.find((c) => c.id === 'covid_2020');
  assert.ok(covid && covid.basketReturn < 0 && covid.benchmarkReturn < 0);
  // Adding 20% Short Duration Debt should cushion COVID crash vs Nifty 500 TRI
  assert.ok(covid.cushionDiff > 0, `Expected positive COVID cushion with 20% debt, got ${covid.cushionDiff}`);
});

check('Tier 1 India ₹1.25L/FY LTCG Tax Harvester: legally saves significant LTCG tax on 10Y equity SIP', () => {
  const tx = E.simulateTaxHarvesting({
    mode: 'sip',
    amount: 25000,
    stepUpPct: 10,
    horizonYears: 10,
    expectedCagrPct: 12.0,
  });
  assert.ok(tx.totalHarvestedExempt > 400000, `Expected >4L exempt LTCG harvested over 10Y, got ${tx.totalHarvestedExempt}`);
  assert.ok(tx.taxSaved > 50000, `Expected >50k tax saved over 10Y, got ${tx.taxSaved}`);
  assert.ok(tx.harvestNet > tx.noHarvestNet);
  assert.strictEqual(tx.yearlyLedger.length, 9);
});

check('Backtracker index baseline never flat-lines at 0 when category index fund launched after entryDate', () => {
  const copy = JSON.parse(JSON.stringify(dataset));
  // Simulate a newly-launched 2024 Flexi Cap Direct Index fund (null NAVs before 2024)
  for (const f of copy.funds) {
    if (f.category === 'Flexi Cap' && f.isIndex) {
      f.navs = f.navs.map((v, i) => (copy.dates[i] < '2024-10-01' ? null : v));
    }
  }
  const bt = E.backtrackFund(copy, {
    fundCode: 'FC_ACT_01',
    entryDate: '2020-01-01',
    mode: 'sip',
    amount: 15000,
  });
  // Direct index curve must start compounding immediately at entryDate (never flat at 0)
  assert.ok(bt.idxSim.equityCurve[0].value > 10000, `Expected >10k on month 0, got ${bt.idxSim.equityCurve[0].value}`);
  assert.ok(bt.idxSim.equityCurve[12].value > 150000, `Expected >1.5L after 12m SIP, got ${bt.idxSim.equityCurve[12].value}`);
});

check('Liquid & Arbitrage outlier guard: 100x face-value consolidation spike cannot produce 417% CAGR', () => {
  const copy = JSON.parse(JSON.stringify(dataset));
  const liqCat = copy.categories.find((c) => c.id === 'Liquid & Arbitrage');
  const liqBench = copy.benchmarks[liqCat.benchmarkId];
  // Inject a 100x face-value consolidation jump at month 60
  for (let i = 60; i < liqBench.navs.length; i++) {
    liqBench.navs[i] *= 100;
  }
  const hz = E.analyzeHorizon(copy, 0.5, 30, 'low');
  const liqRow = hz.find((r) => r.category === 'Liquid & Arbitrage');
  assert.ok(liqRow.medianReturn < 0.10, `Expected <10% 6M return after scrub, got ${liqRow.medianReturn}`);
  const rec = E.recommendForGoal(copy, { horizonYears: 0.5, mode: 'sip', amount: 15000, riskComfort: 'low', taxSlabPct: 30 });
  assert.ok(rec.projection.optimistic.xirrNet < 0.15, `Expected sane <15% post-tax XIRR, got ${rec.projection.optimistic.xirrNet}`);
});

check('P0 #2: Investable Direct Index baseline deducts realistic annual cost drag from raw Official NSE TRI', () => {
  const copy = JSON.parse(JSON.stringify(dataset));
  const fcCat = copy.categories.find((c) => c.id === 'Flexi Cap');
  copy.benchmarks[fcCat.benchmarkId].source = 'official_nse_tri';
  const wf = E.runWalkForwardBacktest(copy, {
    categoryId: 'Flexi Cap',
    horizonYears: 5,
    mode: 'lumpsum',
    amount: 500000,
    applyTaxes: false,
  });
  assert.ok(wf.config.indexAnnualDragPct >= 0.20 && wf.config.indexAnnualDragPct <= 0.85, `Expected realistic drag, got ${wf.config.indexAnnualDragPct}`);
  assert.ok(wf.cohortRange.independentPeriods >= 1 && wf.cohortRange.independentPeriods < wf.cohortRange.count);
  assert.ok(wf.signalIC.every((s) => Number.isFinite(s.icTStat)));
});

check('P0 #3 & P3 #3: computeFundMetrics exposes both 5Y and Full-History Max DD + Debt Credit Events', () => {
  const copy = JSON.parse(JSON.stringify(dataset));
  const debtFund = copy.funds.find((f) => f.category === 'Short Duration Debt');
  const debtCat = copy.categories.find((c) => c.id === 'Short Duration Debt');
  const debtBench = copy.benchmarks[debtCat.benchmarkId];
  // Inject a -6.5% IL&FS-style credit write-down in month 24 (more than 5Y ago!)
  for (let i = 24; i < debtFund.navs.length; i++) {
    if (Number.isFinite(debtFund.navs[i])) debtFund.navs[i] *= 0.935;
  }
  const m = E.computeFundMetrics(debtFund, debtBench.navs, copy.dates, copy.dates.length - 1);
  assert.ok(m.fullMaxDD <= m.maxDD + 1e-9, `Full MaxDD (${m.fullMaxDD}) should be <= 5Y MaxDD (${m.maxDD})`);
  assert.ok(m.creditEvents.length >= 1, `Expected credit event detected for -6.5% write-down`);
  assert.ok(m.creditEvents[0].dropPct <= -3.0);
});

check('P0 #4: Historical Indian tax regime applies pre-2018 tax-free equity LTCG & 10% pre-Jul 2024 vs 12.5% current', () => {
  const dates = [];
  const navs = [];
  for (let y = 2014; y <= 2017; y++) {
    for (let m = 1; m <= 12; m++) {
      dates.push(`${y}-${String(m).padStart(2, '0')}-01`);
      navs.push(100 * Math.pow(1.015, dates.length - 1));
    }
  }
  const f = { code: 'EQ1', taxClass: 'equity', isIndex: false, navs };
  const sched = Array.from({ length: dates.length }, () => [f]);
  const curSim = E.simulatePortfolioPath({
    dates, startIdx: 0, endIdx: dates.length - 1, schedule: sched,
    mode: 'lumpsum', amount: 1000000, taxSlabPct: 30, applyTaxes: true, applyExitLoad: false,
    exitLoadPct: 0, exitLoadMonths: 0, taxRegime: 'current',
  });
  const histSim = E.simulatePortfolioPath({
    dates, startIdx: 0, endIdx: dates.length - 1, schedule: sched,
    mode: 'lumpsum', amount: 1000000, taxSlabPct: 30, applyTaxes: true, applyExitLoad: false,
    exitLoadPct: 0, exitLoadMonths: 0, taxRegime: 'historical',
  });
  assert.ok(curSim.totalTaxPaid > 50000, `Expected significant FY25-26 LTCG tax, got ${curSim.totalTaxPaid}`);
  assert.strictEqual(histSim.totalTaxPaid, 0, `Expected 0 pre-Apr 2018 equity LTCG tax, got ${histSim.totalTaxPaid}`);
});

check('P0 #5 & #7: Section 70/74 capital loss offset reduces switching tax & Direct Index respects 0% exit load', () => {
  const dates = [];
  for (let m = 0; m < 18; m++) {
    const y = 2024 + Math.floor(m / 12);
    const mo = (m % 12) + 1;
    dates.push(`${y}-${String(mo).padStart(2, '0')}-01`);
  }
  // Fund A drops 20% in month 4 (loss realized on switch), Fund B gains 30% by month 10 (STCG)
  const navA = dates.map((_, i) => (i < 4 ? 100 : 80));
  const navB = dates.map((_, i) => (i <= 4 ? 100 : 100 + (i - 4) * 5));
  const fA = { code: 'A', taxClass: 'equity', isIndex: true, exitLoadPct: 0, exitLoadMonths: 0, navs: navA };
  const fB = { code: 'B', taxClass: 'equity', isIndex: true, exitLoadPct: 0, exitLoadMonths: 0, navs: navB };
  const sched = dates.map((_, i) => (i < 4 ? [fA] : [fB]));
  const sim = E.simulatePortfolioPath({
    dates, startIdx: 0, endIdx: 10, schedule: sched,
    mode: 'lumpsum', amount: 500000, taxSlabPct: 30, applyTaxes: true, applyExitLoad: true,
    exitLoadPct: 1, exitLoadMonths: 12, taxRegime: 'current',
  });
  assert.strictEqual(sim.totalExitLoadPaid, 0, `Direct Index must pay 0 exit load, got ${sim.totalExitLoadPaid}`);
  assert.ok(sim.totalLossesOffset > 90000, `Expected ~Rs 1L STCL offset against subsequent STCG, got ${sim.totalLossesOffset}`);
});

check('P1 #15: Tax Harvester supports Real Historical Nifty 500 TRI mode & accounts for stamp duty / T+2 friction', () => {
  const n500 = dataset.benchmarks.NIFTY500_TRI.navs.filter((v) => Number.isFinite(v) && v > 0);
  const tx = E.simulateTaxHarvesting({
    mode: 'sip',
    amount: 25000,
    stepUpPct: 10,
    horizonYears: 10,
    historicalNavs: n500,
    stampDutyPct: 0.005,
    settlementDragPct: 0.05,
  });
  assert.strictEqual(tx.modeSource, 'historical_tri');
  assert.ok(tx.totalFrictionCost > 0, 'Expected positive stamp duty + settlement drag');
  assert.ok(tx.taxSaved > 20000, `Expected real historical tax savings, got ${tx.taxSaved}`);
});

check('Sec 112A 31 Jan 2018 grandfathering applies to 2026 equity exits under BOTH current and historical regimes', () => {
  const dates = [];
  const navs = [];
  for (let y = 2014; y <= 2026; y++) {
    for (let m = 1; m <= 12; m++) {
      dates.push(`${y}-${String(m).padStart(2, '0')}-01`);
      // Doubles by Jan 2018 (100 -> 200), then doubles again by Dec 2026 (200 -> 400)
      const idx = dates.length - 1;
      const nav = idx <= 48 ? 100 + (idx / 48) * 100 : 200 + ((idx - 48) / 107) * 200;
      navs.push(nav);
    }
  }
  const f = { code: 'GF_EQ', taxClass: 'equity', isIndex: false, navs };
  const sched = Array.from({ length: dates.length }, () => [f]);
  // Invest Rs 10,00,000 lump sum in 2014-01 (NAV 100 -> 10,000 units), Jan 2018 NAV = 200, final NAV = 400.
  // True Sec 112A grandfathered gain = 10,000 * (400 - 200) = Rs 20,00,000; tax = (20L - 1.25L) * 12.5% = Rs 2,34,375
  // Without grandfathering gain would be Rs 30,00,000 -> tax = Rs 3,59,375!
  const expectedTax = (2000000 - 125000) * 0.125;
  for (const regime of ['current', 'historical']) {
    const sim = E.simulatePortfolioPath({
      dates, startIdx: 0, endIdx: dates.length - 1, schedule: sched,
      mode: 'lumpsum', amount: 1000000, taxSlabPct: 30, applyTaxes: true, applyExitLoad: false,
      exitLoadPct: 0, exitLoadMonths: 0, taxRegime: regime,
    });
    assert.ok(Math.abs(sim.totalTaxPaid - expectedTax) < 50, `${regime}: expected ~${expectedTax}, got ${sim.totalTaxPaid}`);
  }
});

check('Historical Debt bought < Apr 2023 & sold >= 23 Jul 2024 (>24m) taxed at 12.5% flat (not slab rate)', () => {
  const dates = [];
  const navs = [];
  for (let y = 2022; y <= 2025; y++) {
    for (let m = 1; m <= 12; m++) {
      dates.push(`${y}-${String(m).padStart(2, '0')}-01`);
      navs.push(100 + (dates.length - 1) * 1.0);
    }
  }
  const f = { code: 'DEBT_PRE23', taxClass: 'debt', isIndex: false, navs };
  const sched = Array.from({ length: dates.length }, () => [f]);
  // Bought 2022-01 (NAV 100), sold 2025-12 (NAV 147, held 47m > 24m, sold post 23 Jul 2024)
  // Gain on Rs 10L = Rs 4,70,000. Historical Budget 2024 rule: 12.5% = Rs 58,750 (vs 30% slab = Rs 1,41,000)
  const histSim = E.simulatePortfolioPath({
    dates, startIdx: 0, endIdx: dates.length - 1, schedule: sched,
    mode: 'lumpsum', amount: 1000000, taxSlabPct: 30, applyTaxes: true, applyExitLoad: false,
    exitLoadPct: 0, exitLoadMonths: 0, taxRegime: 'historical',
  });
  const curSim = E.simulatePortfolioPath({
    dates, startIdx: 0, endIdx: dates.length - 1, schedule: sched,
    mode: 'lumpsum', amount: 1000000, taxSlabPct: 30, applyTaxes: true, applyExitLoad: false,
    exitLoadPct: 0, exitLoadMonths: 0, taxRegime: 'current',
  });
  assert.ok(Math.abs(histSim.totalTaxPaid - 58750) < 50, `Expected 12.5% tax (~58750), got ${histSim.totalTaxPaid}`);
  assert.ok(Math.abs(curSim.totalTaxPaid - 141000) < 50, `Expected 30% slab tax (~141000), got ${curSim.totalTaxPaid}`);
});

check('Consistent BER fee measure across ALL categories + realistic Small Cap index cost drag (>=0.70%/yr)', () => {
  const copy = JSON.parse(JSON.stringify(dataset));
  const fc = copy.funds.find((f) => f.code === 'FC_ACT_01');
  fc.ter = 1.10;
  fc.ber = 0.55;
  fc.terVerified = true;
  const fcBench = copy.benchmarks[copy.categories.find((c) => c.id === 'Flexi Cap').benchmarkId];
  const m = E.computeFundMetrics(fc, fcBench.navs, copy.dates, copy.dates.length - 1);
  assert.strictEqual(m.feeForRank, 0.55, `Expected Flexi Cap feeForRank to use BER 0.55, got ${m.feeForRank}`);

  const scCat = copy.categories.find((c) => c.id === 'Small Cap');
  copy.benchmarks[scCat.benchmarkId].source = 'official_nse_tri';
  const wfSc = E.runWalkForwardBacktest(copy, { categoryId: 'Small Cap', horizonYears: 5, applyTaxes: false });
  assert.ok(wfSc.config.indexAnnualDragPct >= 0.70, `Expected Small Cap index drag >=0.70%/yr, got ${wfSc.config.indexAnnualDragPct}`);
});

check('v3.0 Institutional ratios: Calmar, Martin, Pain, Omega, Treynor, M², Tail, Capture, Consistency & Rolling IQR', () => {
  const fc = dataset.funds.find((f) => f.code === 'FC_ACT_01');
  const bench = dataset.benchmarks.NIFTY500_TRI.navs;
  const m = E.computeFundMetrics(fc, bench, dataset.dates, dataset.dates.length - 1);
  for (const k of [
    'calmar', 'calmarFull', 'martinRatio', 'painIndex', 'painRatio', 'omegaRatio',
    'treynor', 'mSquared', 'mSquaredAlpha', 'captureRatio', 'captureSpread',
    'var95', 'cvar95', 'tailRatio', 'battingAvgPct', 'positiveMonthsPct',
    'gainLossRatio', 'worstMonth', 'bestMonth', 'maxWinStreak', 'maxLossStreak',
    'currentDD', 'currentUnderwaterMonths', 'pctMonthsUnderwater', 'recoveryFactor',
  ]) {
    assert.ok(Number.isFinite(m[k]), `Expected finite ${k}, got ${m[k]}`);
  }
  assert.ok(m.cvar95 <= m.var95 + 1e-12, `CVaR (${m.cvar95}) must be <= VaR (${m.var95})`);
  assert.ok(m.currentDD <= 0, `currentDD must be <= 0, got ${m.currentDD}`);
  assert.ok(m.omegaRatio > 0, `omegaRatio must be > 0, got ${m.omegaRatio}`);
  assert.ok(m.battingAvgPct >= 0 && m.battingAvgPct <= 100);
  assert.ok(Number.isFinite(m.roll3Y.iqr) && m.roll3Y.iqr >= 0);
  assert.ok(Number.isFinite(m.roll3Y.pctAbove12) && m.roll3Y.pctAbove12 >= 0 && m.roll3Y.pctAbove12 <= 100);
});

check('v3.0 Rolling SIP XIRR matches computeXIRR closely across positive & negative 3Y windows', () => {
  const fc = dataset.funds.find((f) => f.code === 'FC_ACT_01');
  const bench = dataset.benchmarks.NIFTY500_TRI.navs;
  const sip = E.computeRollingSipStats(fc.navs, bench, dataset.dates, 36, dataset.dates.length - 1);
  assert.ok(sip && sip.windows >= 50 && sip.series.length === sip.windows);
  // Cross-check the last 3Y SIP window against exact computeXIRR
  const lastPt = sip.series[sip.series.length - 1];
  const endIdx = dataset.dates.indexOf(lastPt.date);
  const startIdx = endIdx - 36;
  const cf = [];
  let units = 0;
  for (let k = startIdx; k < endIdx; k++) {
    cf.push({ date: dataset.dates[k], amount: -10000 });
    units += 10000 / fc.navs[k];
  }
  cf.push({ date: dataset.dates[endIdx], amount: units * fc.navs[endIdx] });
  const exact = E.computeXIRR(cf);
  assert.ok(Math.abs(lastPt.fund - exact) < 0.0025, `fastSip ${lastPt.fund} vs exact ${exact}`);
});

check('v3.0 Drawdown series starts at 0 and stays <= 0; peer percentiles stay in [0, 100]', () => {
  const fc = dataset.funds.find((f) => f.code === 'FC_ACT_01');
  const bench = dataset.benchmarks.NIFTY500_TRI.navs;
  const last = dataset.dates.length - 1;
  const dd = E.computeDrawdownSeries(fc.navs, bench, dataset.dates, last);
  assert.strictEqual(dd.fund[0].value, 0);
  assert.ok(dd.fund.every((p) => p.value <= 1e-12 && p.value > -1));

  const peers = dataset.funds
    .filter((f) => f.category === 'Flexi Cap')
    .map((f) => E.computeFundMetrics(f, bench, dataset.dates, last))
    .filter(Boolean);
  const pct = E.computePeerPercentiles(peers[0], peers);
  for (const [k, v] of Object.entries(pct)) {
    if (v !== null) assert.ok(v >= 0 && v <= 100, `Percentile ${k}=${v} out of bounds`);
  }
});

check('v3.0 Regular vs. Direct calculator & SWP sustainability simulator', () => {
  const rd = E.simulateRegularVsDirect({
    mode: 'sip', amount: 15000, stepUpPct: 10, horizonYears: 15,
    grossCagrPct: 13, directTerPct: 0.6, regularTerPct: 1.6,
  });
  assert.ok(rd.directVal > rd.regularVal && rd.wealthLost > 500000, `Expected >5L lost, got ${rd.wealthLost}`);
  assert.ok(Math.abs(rd.wealthLost - (rd.extraCommissionPaid + rd.lostCompounding)) < 1);

  const rdLs = E.simulateRegularVsDirect({ mode: 'lumpsum', amount: 500000, horizonYears: 10, directTerPct: 0.5, regularTerPct: 1.5 });
  assert.strictEqual(rdLs.curveDir[0].value, 500000);

  const swpSafe = E.simulateSWP({ corpus: 10000000, monthlyWithdrawal: 35000, inflationPct: 6, horizonYears: 15, expectedCagrPct: 10, taxClass: 'equity' });
  assert.strictEqual(swpSafe.survivalRatePct, 100);
  assert.ok(swpSafe.medianEnding > 0 && swpSafe.medianTax > 0);

  const n500 = dataset.benchmarks.NIFTY500_TRI.navs.filter((v) => Number.isFinite(v) && v > 0);
  const swpHist = E.simulateSWP({ corpus: 10000000, monthlyWithdrawal: 60000, inflationPct: 6, horizonYears: 8, historicalNavs: n500 });
  assert.strictEqual(swpHist.mode, 'historical');
  assert.ok(swpHist.cohorts >= 10 && swpHist.survivalRatePct >= 0 && swpHist.survivalRatePct <= 100);
});

check('v3.0 Portfolio X-Ray & proxyFrom benchmark drag avoidance & Sec 50AA debt loss', () => {
  const xray = E.analyzePortfolioXRay(dataset, [
    { code: 'FC_ACT_05', weightPct: 50 }, // closet indexer
    { code: 'LC_IDX_01', weightPct: 30 },
    { code: 'SD_ACT_01', weightPct: 20 },
  ], { totalValueInr: 1000000 });
  assert.ok(xray.healthScore >= 15 && xray.healthScore <= 100);
  assert.ok(Number.isFinite(xray.weightedBer) && xray.weightedBer > 0);
  assert.ok(Number.isFinite(xray.diversificationRatio) && xray.diversificationRatio >= 0.99);
  assert.ok(Number.isFinite(xray.effectiveBets) && xray.effectiveBets >= 1);
  assert.ok(xray.issues.some((i) => /Closet Indexer/i.test(i.title)));

  // proxyFrom stops deducting annual index drag on trailing bridged months
  const copy = JSON.parse(JSON.stringify(dataset));
  const fcCat = copy.categories.find((c) => c.id === 'Flexi Cap');
  for (const f of copy.funds) { if (f.category === 'Flexi Cap' && f.isIndex) f.navs = f.navs.map(() => null); }
  const bNoProxy = copy.benchmarks[fcCat.benchmarkId];
  bNoProxy.source = 'official_nse_tri';
  delete bNoProxy.proxyFrom;
  const bt1 = E.backtrackFund(copy, { fundCode: 'FC_ACT_01', entryDate: '2020-01-01', mode: 'lumpsum', amount: 100000, applyTaxes: false });
  bNoProxy.proxyFrom = '2020-01-01';
  const bt2 = E.backtrackFund(copy, { fundCode: 'FC_ACT_01', entryDate: '2020-01-01', mode: 'lumpsum', amount: 100000, applyTaxes: false });
  assert.ok(bt2.idxSim.finalNetValue > bt1.idxSim.finalNetValue, 'proxyFrom should avoid double-deducting drag');

  // Sec 50AA: debt bought >= 2023-04-01 held 30m realizing a loss is STCL and offsets subsequent STCG!
  const dates = [];
  for (let m = 0; m <= 36; m++) {
    const y = 2023 + Math.floor((m + 4) / 12);
    const mo = ((m + 4) % 12) + 1;
    dates.push(`${y}-${String(mo).padStart(2, '0')}-01`); // starts 2023-05-01
  }
  const debtNav = dates.map((_, i) => (i < 30 ? 100 : 80)); // -20% after 30m
  const eqNav = dates.map((_, i) => (i <= 30 ? 100 : 100 + (i - 30) * 5)); // +30% in 6m (STCG)
  const fD = { code: 'D50', taxClass: 'debt', isIndex: false, exitLoadPct: 0, exitLoadMonths: 0, navs: debtNav };
  const fE = { code: 'E50', taxClass: 'equity', isIndex: true, exitLoadPct: 0, exitLoadMonths: 0, navs: eqNav };
  const sched = dates.map((_, i) => (i < 30 ? [fD] : [fE]));
  const sim = E.simulatePortfolioPath({
    dates, startIdx: 0, endIdx: 36, schedule: sched,
    mode: 'lumpsum', amount: 100000, taxSlabPct: 30, applyTaxes: true, applyExitLoad: false,
    exitLoadPct: 0, exitLoadMonths: 0, taxRegime: 'current',
  });
  assert.ok(sim.totalLossesOffset > 15000, `Expected Sec 50AA STCL offset against STCG (>15k), got ${sim.totalLossesOffset}`);
});

console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
process.exit(failed > 0 ? 1 : 0);
