/**
 * FundScope India — Quantitative Mutual Fund Research & Walk-Forward Engine
 * Pure zero-dependency UMD module (Browser: window.MFEngine, Node: module.exports)
 *
 * Strict guarantees:
 *  1. Zero look-ahead bias: all walk-forward decisions at month index `t`
 *     consume strictly `navs[0..t]`.
 *  2. Point-in-time survivorship handling: dead/merged funds that existed at `t`
 *     are eligible when `includeDeadFunds === true` and liquidate on their last
 *     valid NAV date.
 *  3. Indian tax & exit-load realism (Post-Budget 2024):
 *     - Equity (>=65% equity, incl. Arbitrage): STCG (<12m) 20%, LTCG (>=12m) 12.5%
 *       above Rs 1,25,000 annual exemption per financial year; typical 1% exit load <12m.
 *     - Debt: taxed at investor's marginal slab rate (0/10/20/30%) regardless of holding period.
 *  4. Exact FIFO lot accounting & Newton-Raphson / Bisection XIRR solver.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.MFEngine = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const RISK_FREE_ANNUAL = 0.065; // Fallback India T-Bill baseline
  const LTCG_EXEMPTION_INR = 125000;
  const LTCG_EXEMPTION_HIST_INR = 100000;
  const STCG_RATE_EQUITY = 0.20;
  const LTCG_RATE_EQUITY = 0.125;

  // Historical RBI 91-Day Treasury Bill average annual yields (2013-2026)
  // Prevents artificial negative Sortino on Liquid funds during low-rate regimes (e.g. 3.4% in 2020-21)
  const INDIA_TBILL_91D_ANNUAL = {
    2013: 0.088, 2014: 0.086, 2015: 0.077, 2016: 0.068, 2017: 0.062,
    2018: 0.066, 2019: 0.059, 2020: 0.036, 2021: 0.034, 2022: 0.052,
    2023: 0.069, 2024: 0.068, 2025: 0.063, 2026: 0.060,
  };

  // Official CBDT Cost Inflation Index (keyed by FY start year, e.g. 2023 = FY2023-24)
  const INDIA_CII_BY_FY = {
    2012: 200, 2013: 220, 2014: 240, 2015: 254, 2016: 264, 2017: 272,
    2018: 280, 2019: 289, 2020: 301, 2021: 317, 2022: 331, 2023: 348,
    2024: 363, 2025: 376, 2026: 390,
  };

  // Realistic annual Direct Index cost drag (cheapest Direct Index TER + median tracking difference)
  // Calibrated to empirical Indian Direct Index shortfalls vs Official NSE TRI:
  // Large ~0.35%, Flexi ~0.40%, Mid ~0.55%, Small ~0.85% (observed 0.74-1.09%/yr)
  const CATEGORY_INDEX_DRAG_ANNUAL = {
    'Large Cap': 0.0035,
    'Flexi Cap': 0.0042,
    'Mid Cap': 0.0055,
    'Small Cap': 0.0085,
    'Hybrid / BAF': 0.0,
    'Short Duration Debt': 0.0,
    'Liquid & Arbitrage': 0.0,
  };

  function riskFreeAnnualForDate(iso, overrideAnnual) {
    if (isNum(overrideAnnual)) return overrideAnnual;
    if (!iso || iso.length < 4) return RISK_FREE_ANNUAL;
    const yr = Number(iso.slice(0, 4));
    if (yr <= 2013) return INDIA_TBILL_91D_ANNUAL[2013];
    if (yr >= 2026) return INDIA_TBILL_91D_ANNUAL[2026];
    return INDIA_TBILL_91D_ANNUAL[yr] || RISK_FREE_ANNUAL;
  }

  function financialYearStartYear(iso) {
    const y = Number(iso.slice(0, 4));
    const m = Number(iso.slice(5, 7));
    return m >= 4 ? y : y - 1;
  }

  function ciiForFyStart(fyStart) {
    if (fyStart <= 2012) return INDIA_CII_BY_FY[2012];
    if (fyStart >= 2026) return INDIA_CII_BY_FY[2026];
    return INDIA_CII_BY_FY[fyStart] || 363;
  }

  /**
   * Return true only for plain cap-weighted Direct Index funds tracking the category's core TRI benchmark
   * (excludes Nifty Next 50, Sensex, Equal-Weight, and factor/smart-beta indices from proxy & anchor defaults).
   */
  function isCoreBenchmarkIndex(fund, catId) {
    if (!fund || !fund.isIndex) return false;
    const raw = String(fund.name || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!raw) return true;
    const nc = raw.replace(/\b(nifty|sensex|midcap|smallcap|microcap|midsmallcap|largemidcap|bse)(\d)/g, '$1 $2');
    if (/\b(equal\s+weight|momentum|quality|low\s+vol|low[\-\s]volatility|value\s+\d+|alpha|flexicap\s+quality|multicap\s+\d+)\b/.test(nc)) {
      return false;
    }
    if (/(next\s+50|sensex|\bbse\b|multicap|largemid|large\s+mid|midsmall|mid\s+small|total\s+market|microcap|\bselect\b|\b1000\b|\b400\b|\b200\b)/.test(nc)) {
      return false;
    }
    if (catId === 'Large Cap') return /\b(nifty\s+50|nifty\s+index\s+fund)\b/.test(nc) && !/\b(100|500)\b/.test(nc);
    if (catId === 'Flexi Cap') return /\bnifty\s+500\b/.test(nc);
    if (catId === 'Mid Cap') return /\bmidcap\s+150\b/.test(nc);
    if (catId === 'Small Cap') return /\bsmallcap\s+250\b/.test(nc);
    return true;
  }

  /**
   * Build a realistic investable Direct Index baseline fund from an Official NSE TRI or proxy benchmark.
   * Raw NSE TRI has 0.00% TER and 0.00% tracking error; subtracting realistic Direct Index TER + tracking
   * difference prevents tilting every beat-rate and Strategy Lab verdict against active funds.
   */
  function buildInvestableIndexFund(bench, catMeta, indexFunds, earliestNeededIdx, lastIdx, dates) {
    const catId = catMeta.id;
    const coreIndexFunds = Array.isArray(indexFunds)
      ? indexFunds.filter((f) => isCoreBenchmarkIndex(f, catId))
      : [];
    const preferredIndexFunds = coreIndexFunds.length ? coreIndexFunds : (indexFunds || []);
    const fullHistoryReal =
      bench.source !== 'official_nse_tri' && preferredIndexFunds.length
        ? preferredIndexFunds.find((f) => isNum(f.navs[earliestNeededIdx]) && isNum(f.navs[lastIdx]))
        : null;
    if (fullHistoryReal) {
      return {
        ...fullHistoryReal,
        exitLoadPct: isNum(fullHistoryReal.exitLoadPct) ? fullHistoryReal.exitLoadPct : 0,
        exitLoadMonths: isNum(fullHistoryReal.exitLoadMonths) ? fullHistoryReal.exitLoadMonths : 0,
        annualDragPct: isNum(fullHistoryReal.ter) ? fullHistoryReal.ter : 0.25,
      };
    }

    // Calibrate realistic annual drag for raw Official NSE TRI from category cheapest verified Direct Index TER + empirical tracking diff
    let annualDrag = CATEGORY_INDEX_DRAG_ANNUAL[catId] || 0;
    if (bench.source === 'official_nse_tri') {
      const verifiedIdxTers = preferredIndexFunds
        .filter((f) => f.terVerified !== false && isNum(f.ter) && f.ter > 0 && f.ter < 1.0)
        .map((f) => f.ter / 100);
      if (verifiedIdxTers.length) {
        const cheapestTer = Math.min(...verifiedIdxTers);
        const estTd = catId === 'Small Cap' ? 0.0040 : catId === 'Mid Cap' ? 0.0020 : 0.0012;
        annualDrag = Math.max(0.0025, Math.min(0.0110, cheapestTer + estTd));
      }
    }

    const monthlyFactor = annualDrag > 0 ? Math.pow(1 - annualDrag, 1 / 12) : 1.0;
    const proxyFromYm = typeof bench.proxyFrom === 'string' && bench.proxyFrom ? bench.proxyFrom : null;
    let cumDrag = 1.0;
    const netNavs = bench.navs.map((v, i) => {
      if (!isNum(v)) return null;
      const ym = Array.isArray(dates) && dates[i] ? dates[i].slice(0, 7) : null;
      // Do not double-deduct index drag on trailing months already bridged from net-of-fee index funds
      const isAlreadyProxy = proxyFromYm && ym && ym >= proxyFromYm;
      if (i > 0 && !isAlreadyProxy) cumDrag *= monthlyFactor;
      return +(v * cumDrag).toFixed(4);
    });

    const dragLabel = annualDrag > 0 ? ` (net −${(annualDrag * 100).toFixed(2)}%/yr est. index cost)` : '';
    return {
      code: bench.id,
      name: `${bench.name.replace(/\s*\(Official NSE TRI\)\s*/i, '')} Direct Index${dragLabel}`,
      category: catId,
      taxClass: catMeta.taxClass === 'mixed' ? 'equity' : catMeta.taxClass,
      isIndex: true,
      ter: +(annualDrag * 100).toFixed(2),
      annualDragPct: +(annualDrag * 100).toFixed(2),
      exitLoadPct: 0,
      exitLoadMonths: 0,
      navs: netNavs,
    };
  }

  // ---------- Low-level Math Helpers ----------
  function isNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function mean(arr) {
    if (!arr.length) return NaN;
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i];
    return s / arr.length;
  }

  function median(arr) {
    if (!arr.length) return NaN;
    const sorted = arr.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
  }

  function percentile(arr, p) {
    if (!arr.length) return NaN;
    const sorted = arr.slice().sort((a, b) => a - b);
    const idx = Math.max(0, Math.min(sorted.length - 1, (p / 100) * (sorted.length - 1)));
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (idx - lo) * (sorted[hi] - sorted[lo]);
  }

  function stddev(arr, sample) {
    if (arr.length < 2) return 0;
    const m = mean(arr);
    let ss = 0;
    for (let i = 0; i < arr.length; i++) {
      const d = arr[i] - m;
      ss += d * d;
    }
    return Math.sqrt(ss / (sample === false ? arr.length : arr.length - 1));
  }

  function parseDateMs(iso) {
    // YYYY-MM-DD -> UTC ms
    const parts = iso.split('-');
    return Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2] || 1));
  }

  function financialYearKey(iso) {
    // India FY: April to March (e.g., 2024-05-01 -> FY2024-25)
    const y = Number(iso.slice(0, 4));
    const m = Number(iso.slice(5, 7));
    const fyStart = m >= 4 ? y : y - 1;
    return `FY${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`;
  }

  function cagrFromValues(startVal, endVal, months) {
    if (!isNum(startVal) || !isNum(endVal) || startVal <= 0 || endVal <= 0 || months <= 0) return NaN;
    return Math.pow(endVal / startVal, 12 / months) - 1;
  }

  /**
   * Exact XIRR given cashflows: [{ date: 'YYYY-MM-DD', amount: number }]
   * Negative = investor outflow (investment); Positive = investor inflow (redemption).
   */
  function computeXIRR(cashflows) {
    if (!cashflows || cashflows.length < 2) return NaN;
    let hasNeg = false;
    let hasPos = false;
    for (const cf of cashflows) {
      if (cf.amount < 0) hasNeg = true;
      if (cf.amount > 0) hasPos = true;
    }
    if (!hasNeg || !hasPos) return NaN;

    const t0 = parseDateMs(cashflows[0].date);
    const pts = cashflows.map((cf) => ({
      amt: cf.amount,
      yrs: (parseDateMs(cf.date) - t0) / (365.25 * 86400000),
    }));
    const maxYrs = pts[pts.length - 1].yrs;
    if (maxYrs <= 0) return NaN;

    function npv(r) {
      let s = 0;
      const base = 1 + r;
      if (base <= 0) return NaN;
      for (let i = 0; i < pts.length; i++) {
        s += pts[i].amt / Math.pow(base, pts[i].yrs);
      }
      return s;
    }

    function dnpv(r) {
      let s = 0;
      const base = 1 + r;
      if (base <= 0) return NaN;
      for (let i = 0; i < pts.length; i++) {
        s -= (pts[i].yrs * pts[i].amt) / Math.pow(base, pts[i].yrs + 1);
      }
      return s;
    }

    // Try Newton-Raphson first
    let r = 0.12;
    for (let iter = 0; iter < 50; iter++) {
      const f = npv(r);
      const df = dnpv(r);
      if (!isNum(f) || !isNum(df) || Math.abs(df) < 1e-12) break;
      const next = r - f / df;
      if (next <= -0.999 || next > 50) break;
      if (Math.abs(next - r) < 1e-9) return next;
      r = next;
    }

    // Fallback bracketed bisection
    let lo = -0.95;
    let hi = 5.0;
    let fLo = npv(lo);
    let fHi = npv(hi);
    if (!isNum(fLo) || !isNum(fHi) || fLo * fHi > 0) {
      // Expand upper bound if huge return
      hi = 20.0;
      fHi = npv(hi);
      if (!isNum(fHi) || fLo * fHi > 0) return NaN;
    }
    for (let iter = 0; iter < 100; iter++) {
      const mid = 0.5 * (lo + hi);
      const fMid = npv(mid);
      if (Math.abs(fMid) < 1e-8 || Math.abs(hi - lo) < 1e-9) return mid;
      if (fLo * fMid <= 0) {
        hi = mid;
        fHi = fMid;
      } else {
        lo = mid;
        fLo = fMid;
      }
    }
    return 0.5 * (lo + hi);
  }

  /**
   * Spearman Rank Correlation between two equal-length numeric arrays.
   */
  function spearmanRankCorrelation(xs, ys) {
    const pairs = [];
    for (let i = 0; i < xs.length; i++) {
      if (isNum(xs[i]) && isNum(ys[i])) pairs.push([xs[i], ys[i]]);
    }
    const n = pairs.length;
    if (n < 4) return NaN;

    function ranks(vals) {
      const indexed = vals.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
      const out = new Array(vals.length);
      let k = 0;
      while (k < indexed.length) {
        let j = k;
        while (j + 1 < indexed.length && indexed[j + 1].v === indexed[k].v) j++;
        const avgRank = 0.5 * (k + j) + 1;
        for (let m = k; m <= j; m++) out[indexed[m].i] = avgRank;
        k = j + 1;
      }
      return out;
    }

    const rx = ranks(pairs.map((p) => p[0]));
    const ry = ranks(pairs.map((p) => p[1]));
    const mx = mean(rx);
    const my = mean(ry);
    let num = 0;
    let dx2 = 0;
    let dy2 = 0;
    for (let i = 0; i < n; i++) {
      const a = rx[i] - mx;
      const b = ry[i] - my;
      num += a * b;
      dx2 += a * a;
      dy2 += b * b;
    }
    if (dx2 === 0 || dy2 === 0) return 0;
    return num / Math.sqrt(dx2 * dy2);
  }

  // ---------- Series Utilities ----------
  function validBounds(navs, maxIdx) {
    const endCap = isNum(maxIdx) ? Math.min(maxIdx, navs.length - 1) : navs.length - 1;
    let first = -1;
    let last = -1;
    for (let i = 0; i <= endCap; i++) {
      if (isNum(navs[i]) && navs[i] > 0) {
        if (first === -1) first = i;
        last = i;
      }
    }
    return { first, last };
  }

  function monthlyReturns(navs, startIdx, endIdx) {
    const out = [];
    for (let i = startIdx + 1; i <= endIdx; i++) {
      const prev = navs[i - 1];
      const curr = navs[i];
      if (isNum(prev) && isNum(curr) && prev > 0) {
        out.push(curr / prev - 1);
      }
    }
    return out;
  }

  /**
   * Compute full point-in-time quantitative metrics for a fund strictly up to `asOfIdx`.
   * Zero look-ahead: `navs[asOfIdx + 1 ...]` is never read.
   */
  function computeFundMetrics(fund, benchNavs, dates, asOfIdx, riskFreeAnnual) {
    const hasFixedRf = isNum(riskFreeAnnual);
    const navs = fund.navs;
    const endCap = isNum(asOfIdx) ? Math.min(asOfIdx, navs.length - 1) : navs.length - 1;
    const { first, last } = validBounds(navs, endCap);
    if (first === -1 || last <= first) return null;

    // Must be alive at `asOfIdx` to be considered active point-in-time
    const isAliveAtAsOf = last === endCap;
    const monthsAvailable = last - first;

    const endNav = navs[last];
    const trail1Y = last - 12 >= first ? cagrFromValues(navs[last - 12], endNav, 12) : NaN;
    const trail3Y = last - 36 >= first ? cagrFromValues(navs[last - 36], endNav, 36) : NaN;
    const trail5Y = last - 60 >= first ? cagrFromValues(navs[last - 60], endNav, 60) : NaN;
    const sinceInception = cagrFromValues(navs[first], endNav, monthsAvailable);

    // 12M-skip-1M momentum (classic institutional momentum avoiding 1M reversal)
    const mom12Skip1 =
      last - 12 >= first && last - 1 >= first
        ? navs[last - 1] / navs[last - 12] - 1
        : NaN;

    // Lookback window for trailing risk stats (up to 60 months = 5Y monthly)
    const riskStart = Math.max(first, last - 60);
    const riskWindowMonths = last - riskStart;
    const fRets = [];
    const bRets = [];
    const rfMonthlies = [];
    for (let i = riskStart + 1; i <= last; i++) {
      if (isNum(navs[i - 1]) && isNum(navs[i]) && isNum(benchNavs[i - 1]) && isNum(benchNavs[i])) {
        fRets.push(navs[i] / navs[i - 1] - 1);
        bRets.push(benchNavs[i] / benchNavs[i - 1] - 1);
        const rfAnnI = riskFreeAnnualForDate(dates[i], hasFixedRf ? riskFreeAnnual : NaN);
        rfMonthlies.push(Math.pow(1 + rfAnnI, 1 / 12) - 1);
      }
    }

    // Time-varying average 91-day T-Bill annualized risk-free rate over this exact risk window
    const rfAvgAnn = rfMonthlies.length
      ? Math.pow(1 + mean(rfMonthlies), 12) - 1
      : riskFreeAnnualForDate(dates[last], hasFixedRf ? riskFreeAnnual : NaN);
    const annVol = stddev(fRets, true) * Math.sqrt(12);
    const annRetRiskWin = cagrFromValues(navs[riskStart], navs[last], last - riskStart);
    const sharpe = annVol > 1e-9 ? (annRetRiskWin - rfAvgAnn) / annVol : NaN;

    // Downside deviation relative to month-matched 91-day T-Bill rate
    let downSqSum = 0;
    for (let i = 0; i < fRets.length; i++) {
      const diff = fRets[i] - rfMonthlies[i];
      if (diff < 0) downSqSum += diff * diff;
    }
    const downDev = fRets.length > 1 ? Math.sqrt(downSqSum / fRets.length) * Math.sqrt(12) : 0;
    const sortino = downDev > 1e-9 ? (annRetRiskWin - rfAvgAnn) / downDev : (annRetRiskWin > rfAvgAnn ? 4.0 : 0);

    // Helper: compute Max Drawdown, Recovery Months, Ulcer Index on any [winStart .. last] slice
    function computeDrawdownStats(winStart) {
      let pk = navs[winStart];
      let pkIdx = winStart;
      let mdd = 0;
      let maxRec = 0;
      let uSq = 0;
      let absDdSum = 0;
      let underwaterCnt = 0;
      let uCnt = 0;
      let ddStart = -1;
      let lastDd = 0;
      for (let i = winStart; i <= last; i++) {
        const v = navs[i];
        if (!isNum(v)) continue;
        if (v >= pk) {
          if (ddStart !== -1) {
            const rec = i - ddStart;
            if (rec > maxRec) maxRec = rec;
            ddStart = -1;
          }
          pk = v;
          pkIdx = i;
          lastDd = 0;
        } else {
          if (ddStart === -1) ddStart = pkIdx;
          const dd = v / pk - 1;
          if (dd < mdd) mdd = dd;
          lastDd = dd;
          absDdSum += -dd;
          underwaterCnt++;
          const ddPct = dd * 100;
          uSq += ddPct * ddPct;
          const ongoingRec = i - ddStart;
          if (ongoingRec > maxRec) maxRec = ongoingRec;
        }
        uCnt++;
      }
      return {
        maxDD: mdd,
        maxRecoveryMonths: maxRec,
        ulcerIndex: uCnt > 0 ? Math.sqrt(uSq / uCnt) : 0,
        painIndex: uCnt > 0 ? absDdSum / uCnt : 0,
        pctUnderwater: uCnt > 0 ? (underwaterCnt / uCnt) * 100 : 0,
        currentDD: lastDd,
        currentUnderwaterMonths: ddStart !== -1 ? last - ddStart : 0,
      };
    }

    const dd5Y = computeDrawdownStats(riskStart);
    const ddFull = riskStart > first ? computeDrawdownStats(first) : dd5Y;
    const maxDD = dd5Y.maxDD;
    const maxRecoveryMonths = dd5Y.maxRecoveryMonths;
    const ulcerIndex = dd5Y.ulcerIndex;
    const painIndex = dd5Y.painIndex;
    const fullMaxDD = ddFull.maxDD;
    const fullMaxRecoveryMonths = ddFull.maxRecoveryMonths;
    const currentDD = ddFull.currentDD;
    const currentUnderwaterMonths = ddFull.currentUnderwaterMonths;
    const pctMonthsUnderwater = ddFull.pctUnderwater;

    // Debt Credit-Event Detection: flag single-month NAV write-downs <= -3.0% on debt schemes (e.g. IL&FS, DHFL, Franklin)
    const creditEvents = [];
    if (fund.taxClass === 'debt' || fund.category === 'Short Duration Debt') {
      for (let i = first + 1; i <= last; i++) {
        const p0 = navs[i - 1];
        const p1 = navs[i];
        if (isNum(p0) && isNum(p1) && p0 > 0) {
          const r = p1 / p0 - 1;
          if (r <= -0.03 && r > -0.80) {
            creditEvents.push({ date: dates[i].slice(0, 7), dropPct: +(r * 100).toFixed(1) });
          }
        }
      }
    }

    // Beta, R-squared, Tracking Error, Information Ratio, Upside/Downside Capture
    let beta = NaN;
    let rSquared = NaN;
    let trackingError = NaN;
    let infoRatio = NaN;
    let jensenAlpha = NaN;
    let upsideCapture = NaN;
    let downsideCapture = NaN;
    let captureRatio = NaN;
    let captureSpread = NaN;
    let treynor = NaN;
    let mSquared = NaN;
    let mSquaredAlpha = NaN;
    let battingAvgPct = NaN;
    let benchAnnVol = NaN;

    if (fRets.length >= 12) {
      const mf = mean(fRets);
      const mb = mean(bRets);
      let cov = 0;
      let varF = 0;
      let varB = 0;
      const activeRets = [];
      let beatMoCount = 0;
      let upF = 1;
      let upB = 1;
      let upN = 0;
      let dnF = 1;
      let dnB = 1;
      let dnN = 0;

      for (let i = 0; i < fRets.length; i++) {
        const df = fRets[i] - mf;
        const db = bRets[i] - mb;
        cov += df * db;
        varF += df * df;
        varB += db * db;
        const ar = fRets[i] - bRets[i];
        activeRets.push(ar);
        if (ar >= 0) beatMoCount++;
        if (bRets[i] > 0) {
          upF *= 1 + fRets[i];
          upB *= 1 + bRets[i];
          upN++;
        } else if (bRets[i] < 0) {
          dnF *= 1 + fRets[i];
          dnB *= 1 + bRets[i];
          dnN++;
        }
      }
      battingAvgPct = (beatMoCount / fRets.length) * 100;
      if (varB > 1e-12) {
        beta = cov / varB;
        rSquared = varF > 1e-12 ? (cov * cov) / (varF * varB) : 1;
      }
      benchAnnVol = stddev(bRets, true) * Math.sqrt(12);
      trackingError = stddev(activeRets, true) * Math.sqrt(12);
      const bAnnRet = cagrFromValues(benchNavs[riskStart], benchNavs[last], last - riskStart);
      if (isNum(beta) && isNum(bAnnRet)) {
        jensenAlpha = annRetRiskWin - (rfAvgAnn + beta * (bAnnRet - rfAvgAnn));
      }
      if (trackingError > 1e-9 && isNum(bAnnRet)) {
        infoRatio = (annRetRiskWin - bAnnRet) / trackingError;
      }
      if (isNum(beta) && beta >= 0.25 && isNum(rSquared) && rSquared >= 0.40 && isNum(annRetRiskWin)) {
        treynor = (annRetRiskWin - rfAvgAnn) / beta;
      }
      if (isNum(sharpe) && isNum(benchAnnVol) && isNum(bAnnRet)) {
        mSquared = rfAvgAnn + sharpe * benchAnnVol;
        mSquaredAlpha = mSquared - bAnnRet;
      }
      if (upN > 0 && upB !== 1) {
        const upFAnn = Math.pow(upF, 12 / upN) - 1;
        const upBAnn = Math.pow(upB, 12 / upN) - 1;
        upsideCapture = Math.abs(upBAnn) > 1e-6 ? (upFAnn / upBAnn) * 100 : 100;
      }
      if (dnN >= 4 && dnB < 0.985) {
        const dnFAnn = Math.pow(dnF, 12 / dnN) - 1;
        const dnBAnn = Math.pow(dnB, 12 / dnN) - 1;
        downsideCapture = Math.abs(dnBAnn) > 1e-4 ? (dnFAnn / dnBAnn) * 100 : NaN;
      }
      if (isNum(upsideCapture) && isNum(downsideCapture)) {
        captureSpread = upsideCapture - downsideCapture;
        if (downsideCapture > 1.0) {
          captureRatio = Math.min(10.0, upsideCapture / downsideCapture);
        }
      }
    }

    // Drawdown-adjusted, distribution-free, tail-risk & streak ratios (strictly <= last)
    const calmar = isNum(annRetRiskWin) && maxDD < -0.005 ? annRetRiskWin / Math.abs(maxDD) : NaN;
    const calmarFull = isNum(sinceInception) && fullMaxDD < -0.005 ? sinceInception / Math.abs(fullMaxDD) : NaN;
    const martinRatio = isNum(annRetRiskWin) && ulcerIndex > 0.15 ? (annRetRiskWin - rfAvgAnn) / (ulcerIndex / 100) : NaN;
    const painRatio = isNum(annRetRiskWin) && painIndex > 0.0015 ? (annRetRiskWin - rfAvgAnn) / painIndex : NaN;
    const cumRetFull = isNum(navs[first]) && navs[first] > 0 && isNum(endNav) ? endNav / navs[first] - 1 : NaN;
    const recoveryFactor = isNum(cumRetFull) && fullMaxDD < -0.005 ? cumRetFull / Math.abs(fullMaxDD) : NaN;

    // Omega Ratio (MAR = month-matched 91-day T-Bill) over risk window
    let omegaRatio = NaN;
    if (fRets.length >= 12) {
      let gainAbove = 0;
      let lossBelow = 0;
      for (let i = 0; i < fRets.length; i++) {
        const ex = fRets[i] - rfMonthlies[i];
        if (ex > 0) gainAbove += ex;
        else lossBelow += -ex;
      }
      omegaRatio = lossBelow > 1e-9 ? Math.min(9.99, gainAbove / lossBelow) : (gainAbove > 0 ? 9.99 : 1.0);
    }

    // Full-history monthly return distribution stats (VaR/CVaR 95%, Tail Ratio, Gain/Loss, Streaks)
    const allRets = monthlyReturns(navs, first, last);
    let var95 = NaN;
    let cvar95 = NaN;
    let tailRatio = NaN;
    let positiveMonthsPct = NaN;
    let gainLossRatio = NaN;
    let worstMonth = NaN;
    let bestMonth = NaN;
    let maxWinStreak = 0;
    let maxLossStreak = 0;
    if (allRets.length >= 6) {
      const sortedR = allRets.slice().sort((a, b) => a - b);
      worstMonth = sortedR[0];
      bestMonth = sortedR[sortedR.length - 1];
      if (allRets.length >= 12) {
        var95 = percentile(sortedR, 5);
        const tailN = Math.max(1, Math.ceil(sortedR.length * 0.05));
        cvar95 = mean(sortedR.slice(0, tailN));
        const p95 = percentile(sortedR, 95);
        if (var95 < -0.001 && isNum(p95)) {
          tailRatio = Math.min(9.99, Math.abs(p95) / Math.abs(var95));
        }
      }
      const posR = [];
      const negR = [];
      let curW = 0;
      let curL = 0;
      for (const r of allRets) {
        if (r > 0) {
          posR.push(r);
          curW++;
          curL = 0;
          if (curW > maxWinStreak) maxWinStreak = curW;
        } else if (r < 0) {
          negR.push(-r);
          curL++;
          curW = 0;
          if (curL > maxLossStreak) maxLossStreak = curL;
        } else {
          curW = 0;
          curL = 0;
        }
      }
      positiveMonthsPct = (posR.length / allRets.length) * 100;
      if (posR.length && negR.length) {
        gainLossRatio = Math.min(9.99, mean(posR) / mean(negR));
      }
    }

    // Rolling return distributions (1Y, 3Y, 5Y) strictly <= last
    function rollingStats(winMonths) {
      const fRoll = [];
      const excessRoll = [];
      let beatCount = 0;
      let negCount = 0;
      for (let i = first + winMonths; i <= last; i++) {
        const fr = cagrFromValues(navs[i - winMonths], navs[i], winMonths);
        const br = cagrFromValues(benchNavs[i - winMonths], benchNavs[i], winMonths);
        if (isNum(fr)) {
          fRoll.push(fr);
          if (fr < 0) negCount++;
          if (isNum(br)) {
            excessRoll.push(fr - br);
            if (fr >= br) beatCount++;
          }
        }
      }
      if (!fRoll.length) return null;
      const p10 = percentile(fRoll, 10);
      const p25 = percentile(fRoll, 25);
      const p75 = percentile(fRoll, 75);
      const p90 = percentile(fRoll, 90);
      const above8 = fRoll.filter((v) => v >= 0.08).length;
      const above12 = fRoll.filter((v) => v >= 0.12).length;
      const above15 = fRoll.filter((v) => v >= 0.15).length;
      return {
        windows: fRoll.length,
        median: median(fRoll),
        min: Math.min(...fRoll),
        max: Math.max(...fRoll),
        p10,
        p25,
        p75,
        p90,
        iqr: p75 - p25,
        spread: p90 - p10,
        pctAbove8: (above8 / fRoll.length) * 100,
        pctAbove12: (above12 / fRoll.length) * 100,
        pctAbove15: (above15 / fRoll.length) * 100,
        beatRatePct: excessRoll.length ? (beatCount / excessRoll.length) * 100 : NaN,
        negRatePct: (negCount / fRoll.length) * 100,
        medianExcess: excessRoll.length ? median(excessRoll) : NaN,
      };
    }

    const roll1Y = rollingStats(12);
    const roll3Y = rollingStats(36);
    const roll5Y = rollingStats(60);

    // Consistent SEBI 2026 fee measure across ALL categories:
    // Use Base Expense Ratio (`ber`, core AMC management fee excluding trading/STT noise already net of NAV)
    // whenever verified BER is available, falling back cleanly to `ter` when BER is unavailable.
    const verifiedFee = fund.terVerified === false ? NaN : fund.ter;
    const berVal = fund.terVerified === false ? NaN : (isNum(fund.ber) && fund.ber > 0 ? fund.ber : NaN);
    const feeForRank = isNum(berVal) ? berVal : verifiedFee;

    // Active-Fee Closet Indexer detection (P1 #16):
    // Catches closet indexers with R² > 0.94 & low tracking error (<3.2%) charging >=0.50% Direct fee
    // OR an excessive fee per unit of active tracking risk (activeFeeRatio >= 15%).
    const indexBaseTer = (CATEGORY_INDEX_DRAG_ANNUAL[fund.category] || 0.0025) * 100;
    const activeFeeRatio =
      isNum(feeForRank) && isNum(trackingError) && trackingError > 0.002
        ? ((feeForRank - indexBaseTer) / (trackingError * 100)) * 100
        : NaN;
    const isClosetIndexer =
      fund.terVerified !== false &&
      !fund.isIndex &&
      fund.taxClass === 'equity' &&
      isNum(rSquared) &&
      rSquared > 0.94 &&
      isNum(trackingError) &&
      trackingError < 0.032 &&
      (feeForRank >= 0.50 || (isNum(activeFeeRatio) && activeFeeRatio >= 15));

    const regTer = isNum(fund.regTer) && fund.regTer > 0 ? fund.regTer : NaN;
    const regBer = isNum(fund.regBer) && fund.regBer > 0 ? fund.regBer : NaN;
    const brokerage = isNum(fund.brokerage) && fund.brokerage >= 0 ? fund.brokerage : NaN;
    const txCost = isNum(fund.txCost) && fund.txCost >= 0 ? fund.txCost : NaN;
    const levies = isNum(fund.levies) && fund.levies >= 0 ? fund.levies : NaN;
    const commissionSpread = isNum(regTer) && isNum(verifiedFee) && regTer >= verifiedFee ? +(regTer - verifiedFee).toFixed(2) : NaN;
    const tradingCost = isNum(brokerage) || isNum(txCost) || isNum(levies)
      ? +((isNum(brokerage) ? brokerage : 0) + (isNum(txCost) ? txCost : 0) + (isNum(levies) ? levies : 0)).toFixed(2)
      : (isNum(verifiedFee) && isNum(berVal) && verifiedFee >= berVal ? +(verifiedFee - berVal).toFixed(2) : NaN);
    const alphaToFeeRatio = isNum(jensenAlpha) && isNum(feeForRank) && feeForRank >= 0.05
      ? jensenAlpha / (feeForRank / 100)
      : NaN;

    const aumCapacityFlag =
      (fund.category === 'Small Cap' && fund.aumCr >= 30000) ||
      (fund.category === 'Mid Cap' && fund.aumCr >= 42000)
        ? 'High AUM Capacity Risk'
        : fund.category === 'Small Cap' && fund.aumCr >= 20000
          ? 'Watch AUM'
          : 'Healthy';

    return {
      code: fund.code,
      name: fund.name,
      amc: fund.amc,
      category: fund.category,
      style: fund.style,
      isIndex: fund.isIndex,
      status: fund.status,
      isAliveAtAsOf,
      // An unverified fee is an assumed default, so it must not take part in ranking.
      ter: verifiedFee,
      ber: berVal,
      regTer,
      regBer,
      brokerage,
      txCost,
      levies,
      commissionSpread,
      tradingCost,
      feeForRank,
      terVerified: fund.terVerified !== false,
      aumCr: fund.aumCr,
      managerTenureYrs: fund.managerTenureYrs,
      stressTestDays50Pct: fund.stressTestDays50Pct,
      taxClass: fund.taxClass,
      monthsAvailable,
      insufficientHistory: monthsAvailable < 36,
      riskWindowMonths,
      rfAvgAnn,
      asOfDate: dates[last],
      trail1Y,
      trail3Y,
      trail5Y,
      sinceInception,
      annRetRiskWin,
      mom12Skip1,
      annVol,
      benchAnnVol,
      sharpe,
      sortino,
      calmar,
      calmarFull,
      martinRatio,
      painIndex,
      painRatio,
      omegaRatio,
      treynor,
      mSquared,
      mSquaredAlpha,
      maxDD,
      maxRecoveryMonths,
      fullMaxDD,
      fullMaxRecoveryMonths,
      currentDD,
      currentUnderwaterMonths,
      pctMonthsUnderwater,
      recoveryFactor,
      ulcerIndex,
      var95,
      cvar95,
      tailRatio,
      battingAvgPct,
      positiveMonthsPct,
      gainLossRatio,
      worstMonth,
      bestMonth,
      maxWinStreak,
      maxLossStreak,
      creditEvents,
      beta,
      rSquared,
      trackingError,
      activeFeeRatio,
      alphaToFeeRatio,
      infoRatio,
      jensenAlpha,
      upsideCapture,
      downsideCapture,
      captureRatio,
      captureSpread,
      roll1Y,
      roll3Y,
      roll5Y,
      isClosetIndexer,
      aumCapacityFlag,
    };
  }

  /**
   * Defensive runtime sanitizer for proxy benchmark series: clamps impossible single-month
   * face-value consolidation spikes (e.g. a Liquid fund jumping 100x from Rs 10 to Rs 1000).
   */
  function sanitizeSeriesForCategory(navs, categoryId) {
    if (!Array.isArray(navs) || navs.length < 2) return navs;
    const isUltraStable = categoryId === 'Liquid & Arbitrage';
    const isShortDebt = categoryId === 'Short Duration Debt';
    if (!isUltraStable && !isShortDebt) return navs;
    const maxMo = isUltraStable ? 0.035 : 0.06;
    const minMo = isUltraStable ? -0.035 : -0.06;
    const out = [navs[0]];
    for (let i = 1; i < navs.length; i++) {
      const prev = navs[i - 1];
      const cur = navs[i];
      if (!isNum(prev) || !isNum(cur) || prev <= 0) {
        out.push(out[out.length - 1]);
        continue;
      }
      let r = cur / prev - 1;
      if (r > maxMo || r < minMo) {
        // Replace impossible split/data-corruption spike with steady category carry
        r = isUltraStable ? 0.0052 : 0.0058;
      }
      out.push(out[out.length - 1] * (1 + r));
    }
    return out;
  }

  /**
   * Horizon Analyzer: Empirical probability of loss, median/worst rolling CAGR,
   * and tax guidance for every SEBI category given a user's target horizon (in years) & tax slab.
   */
  function analyzeHorizon(dataset, horizonYears, taxSlabPct, riskComfort) {
    const winMonths = Math.max(3, Math.round(horizonYears * 12));
    const results = [];

    for (const cat of dataset.categories) {
      const bench = dataset.benchmarks[cat.benchmarkId];
      const navs = sanitizeSeriesForCategory(bench.navs, cat.id);
      const rollRets = [];
      let negCount = 0;

      for (let i = winMonths; i < navs.length; i++) {
        const r =
          winMonths < 12
            ? navs[i] / navs[i - winMonths] - 1 // absolute for <1Y
            : cagrFromValues(navs[i - winMonths], navs[i], winMonths);
        if (isNum(r)) {
          rollRets.push(r);
          if (r < 0) negCount++;
        }
      }

      // Compute benchmark max drawdown across full history
      let pk = navs[0];
      let maxDD = 0;
      for (let i = 0; i < navs.length; i++) {
        if (navs[i] > pk) pk = navs[i];
        const dd = navs[i] / pk - 1;
        if (dd < maxDD) maxDD = dd;
      }

      const negProbPct = rollRets.length ? (negCount / rollRets.length) * 100 : 0;
      const medRet = median(rollRets);
      const worstRet = rollRets.length ? Math.min(...rollRets) : NaN;
      const bestRet = rollRets.length ? Math.max(...rollRets) : NaN;

      // Post-tax effective annualized estimate
      let taxRate = 0;
      if (cat.taxClass === 'debt') {
        taxRate = taxSlabPct / 100;
      } else if (cat.taxClass === 'equity') {
        taxRate = horizonYears < 1 ? STCG_RATE_EQUITY : LTCG_RATE_EQUITY;
      } else {
        // Liquid & Arbitrage: if 30% slab, Arbitrage wins at 20% STCG / 12.5% LTCG
        taxRate = taxSlabPct >= 20 ? (horizonYears < 1 ? STCG_RATE_EQUITY : LTCG_RATE_EQUITY) : taxSlabPct / 100;
      }

      // Fit classification
      let fit = 'Suitable';
      let reason = '';
      const riskMultiplier = riskComfort === 'low' ? 1.4 : riskComfort === 'high' ? 0.8 : 1.0;
      const effectiveMin = cat.minHorizonYears * riskMultiplier;

      if (horizonYears < cat.minHorizonYears * 0.7 || (negProbPct > 15 && riskComfort === 'low')) {
        fit = 'Avoid';
        reason = `Horizon (${horizonYears}Y) is too short for ${cat.id}; historical loss probability is ${negProbPct.toFixed(0)}% with worst drawdown ${(maxDD * 100).toFixed(0)}%.`;
      } else if (horizonYears < effectiveMin || negProbPct > 8) {
        fit = 'Caution';
        reason = `Borderline fit for ${horizonYears}Y — consider SIP + staggered exit or pair with debt/hybrid.`;
      } else if (horizonYears >= 5 && (cat.id === 'Liquid & Arbitrage' || cat.id === 'Short Duration Debt')) {
        fit = 'Parking Only';
        reason = `Safe for capital preservation / rebalancing bucket, but loses purchasing power vs equity over ${horizonYears}Y.`;
      } else {
        fit = 'Strong Fit';
        reason = `Horizon matches recovery cycle; ${negProbPct.toFixed(1)}% historical negative rolling windows.`;
      }

      results.push({
        category: cat.id,
        benchmarkName: bench.name,
        taxClass: cat.taxClass,
        idealHorizonYears: cat.idealHorizonYears,
        sebiRule: cat.sebiRule,
        activeEdgeNote: cat.activeEdgeNote,
        fit,
        reason,
        windowsTested: rollRets.length,
        negProbPct,
        medianReturn: medRet,
        worstReturn: worstRet,
        bestReturn: bestRet,
        maxDD,
        estTaxRatePct: taxRate * 100,
        isAbsoluteReturn: winMonths < 12,
      });
    }
    return results;
  }

  // ---------- Scoring / Selection Rules ----------
  /**
   * Score candidate funds strictly from their point-in-time metrics at month `t`.
   * Returns sorted array [{ fund, metrics, score }] descending by score.
   */
  function rankCandidates(candidates, ruleId, customWeights) {
    if (!candidates.length) return [];

    // Helper: cross-sectional percentile rank (0..1); returns NaN for missing metrics
    // so young (<3Y) or unverified-fee funds do NOT receive a free neutral 0.5 median score.
    function pctRank(values, higherIsBetter) {
      const valid = values.map((v, i) => ({ v, i })).filter((x) => isNum(x.v));
      const out = new Array(values.length).fill(NaN);
      if (valid.length === 1) {
        out[valid[0].i] = 0.5;
        return out;
      }
      if (valid.length <= 1) return out;
      valid.sort((a, b) => (higherIsBetter ? a.v - b.v : b.v - a.v));
      for (let k = 0; k < valid.length; k++) {
        out[valid[k].i] = k / (valid.length - 1);
      }
      return out;
    }

    // Weighted average over ONLY available (finite) components so missing data is never silently padded with 0.5
    function weightedAvailable(terms) {
      let num = 0;
      let den = 0;
      for (const [w, val] of terms) {
        if (w > 0 && isNum(val)) {
          num += w * val;
          den += w;
        }
      }
      return den > 0 ? num / den : 0;
    }

    const rTrail3Y = pctRank(candidates.map((c) => c.metrics.trail3Y), true);
    const rTrail1Y = pctRank(candidates.map((c) => c.metrics.trail1Y), true);
    const rRollBeat = pctRank(
      candidates.map((c) => (c.metrics.roll3Y ? c.metrics.roll3Y.beatRatePct : NaN)),
      true
    );
    const rRollWorst = pctRank(
      candidates.map((c) => (c.metrics.roll3Y ? c.metrics.roll3Y.min : NaN)),
      true
    );
    const rSortino = pctRank(candidates.map((c) => c.metrics.sortino), true);
    const rDownCap = pctRank(candidates.map((c) => c.metrics.downsideCapture), false);
    const rVol = pctRank(candidates.map((c) => c.metrics.annVol), false);
    const rMaxDD = pctRank(candidates.map((c) => c.metrics.maxDD), true); // less negative is higher
    const rTer = pctRank(
      candidates.map((c) => (isNum(c.metrics.feeForRank) ? c.metrics.feeForRank : c.metrics.ter)),
      false
    );
    const rMom = pctRank(candidates.map((c) => c.metrics.mom12Skip1), true);
    const rCalmar = pctRank(candidates.map((c) => c.metrics.calmar), true);
    const rMartin = pctRank(candidates.map((c) => c.metrics.martinRatio), true);
    const rInfo = pctRank(candidates.map((c) => c.metrics.infoRatio), true);
    const rAlpha = pctRank(candidates.map((c) => c.metrics.jensenAlpha), true);
    const rCapRatio = pctRank(candidates.map((c) => c.metrics.captureRatio), true);

    const scored = candidates.map((c, i) => {
      let score = 0;
      const isComposite = ruleId !== 'trailing_3y' && ruleId !== 'momentum_regime';
      if (ruleId === 'trailing_3y') {
        score = isNum(c.metrics.trail3Y) ? c.metrics.trail3Y : -999;
      } else if (ruleId === 'rolling_consistency') {
        score = weightedAvailable([
          [0.50, rRollBeat[i]],
          [0.35, rRollWorst[i]],
          [0.15, rTer[i]],
        ]);
      } else if (ruleId === 'downside_protector') {
        score = weightedAvailable([
          [0.45, rDownCap[i]],
          [0.35, rSortino[i]],
          [0.20, rTer[i]],
        ]);
      } else if (ruleId === 'low_vol') {
        score = weightedAvailable([
          [0.50, rVol[i]],
          [0.35, rMaxDD[i]],
          [0.15, rTer[i]],
        ]);
      } else if (ruleId === 'momentum_regime') {
        score = isNum(c.metrics.mom12Skip1) ? c.metrics.mom12Skip1 : -999;
      } else if (ruleId === 'custom') {
        const w = customWeights || {
          rollBeat: 35,
          downCap: 25,
          sortino: 20,
          ter: 15,
          trail3Y: 5,
          lowVol: 0,
        };
        const rollScore = weightedAvailable([
          [0.65, rRollBeat[i]],
          [0.35, rRollWorst[i]],
        ]);
        const hasRoll = isNum(rRollBeat[i]) || isNum(rRollWorst[i]);
        const trailScore = weightedAvailable([
          [0.7, rTrail3Y[i]],
          [0.3, rTrail1Y[i]],
        ]);
        const hasTrail = isNum(rTrail3Y[i]) || isNum(rTrail1Y[i]);
        const lowVolScore = weightedAvailable([
          [0.5, rVol[i]],
          [0.5, rMaxDD[i]],
        ]);
        const hasLowVol = isNum(rVol[i]) || isNum(rMaxDD[i]);
        const alphaScore = weightedAvailable([
          [0.55, rInfo[i]],
          [0.45, rAlpha[i]],
        ]);
        const hasAlpha = isNum(rInfo[i]) || isNum(rAlpha[i]);
        const calmarScore = weightedAvailable([
          [0.5, rCalmar[i]],
          [0.5, rMartin[i]],
        ]);
        const hasCalmar = isNum(rCalmar[i]) || isNum(rMartin[i]);
        score = weightedAvailable([
          [w.rollBeat || 0, hasRoll ? rollScore : NaN],
          [w.downCap || 0, rDownCap[i]],
          [w.sortino || 0, rSortino[i]],
          [w.ter || 0, rTer[i]],
          [w.trail3Y || 0, hasTrail ? trailScore : NaN],
          [w.lowVol || 0, hasLowVol ? lowVolScore : NaN],
          [w.infoAlpha || 0, hasAlpha ? alphaScore : NaN],
          [w.calmarMartin || 0, hasCalmar ? calmarScore : NaN],
          [w.captureRatio || 0, rCapRatio[i]],
        ]);
      } else {
        score = weightedAvailable([
          [0.5, rRollBeat[i]],
          [0.5, rSortino[i]],
        ]);
      }
      // Apply modest confidence discount for <3Y track records in composite rankings
      // so newly-launched schemes without rolling 3Y evidence do not outrank proven peers.
      if (isComposite && c.metrics.insufficientHistory) {
        score *= 0.85;
      }
      return { fund: c.fund, metrics: c.metrics, score };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  // ---------- Indian FIFO Tax + Exit Load Simulator ----------
  /**
   * Simulates investing (Lump Sum or Monthly SIP) over [startIdx .. endIdx] with optional
   * switching between schemes, applying exact FIFO exit loads and Indian Capital Gains Taxes.
   *
   * `schedule`: array of length (endIdx - startIdx + 1), where schedule[k] is the array of
   *   target scheme objects to hold during month `startIdx + k` (equal-weighted across targets).
   */
  function simulatePortfolioPath(options) {
    const {
      dates,
      startIdx,
      endIdx,
      schedule, // Array<Array<FundLike | { fund: FundLike, weight: number }>>
      mode, // 'lumpsum' | 'sip'
      amount, // Lump sum INR or initial Monthly SIP INR
      stepUpPct = 0, // Annual SIP step-up % (e.g., 10 = +10% every 12 months)
      taxSlabPct,
      applyTaxes,
      applyExitLoad,
      exitLoadPct,
      exitLoadMonths,
      taxRegime = 'current', // 'current' (FY25-26 rules throughout) | 'historical' (rules at redemption date)
      rebalanceAnnualWeights = false, // If true, rebalance multi-holding basket annually with real tax on trims
    } = options;

    // Normalize target schedule entries into [{ fund, weight }] summing to 1.0
    function normalizeTargets(rawTargets) {
      if (!rawTargets || !rawTargets.length) return [];
      const items = rawTargets.map((t) =>
        t && t.fund ? { fund: t.fund, weight: Math.max(0, Number(t.weight) || 0) } : { fund: t, weight: 1 }
      ).filter((x) => x.fund && x.weight > 0);
      const sumW = items.reduce((s, x) => s + x.weight, 0) || 1;
      return items.map((x) => ({ fund: x.fund, weight: x.weight / sumW }));
    }

    // Portfolio holdings: Map<code, Array<{ buyIdx, units, nav, taxClass }>>
    const lotsByCode = new Map();
    const cashflows = [];
    const equityCurve = [];
    const fyLtcgUsed = new Map(); // FY -> cumulative net equity LTCG applied against exemption in that FY

    // Indian IT Act Section 70/74 Capital Loss Carry-Forward Queues (up to 8 FYs):
    // STCL offsets BOTH STCG and LTCG; LTCL offsets ONLY LTCG.
    const stclQueue = []; // [{ fyStart, amount }]
    const ltclQueue = []; // [{ fyStart, amount }]
    const fyTaxCredit = new Map(); // FY -> { stcgTaxPaid, stcgGainTaxed, ltcgTaxPaid, ltcgGainTaxed } for same-FY loss offset

    // Locate Jan 2018 index once for 31 Jan 2018 Equity LTCG grandfathering (historical regime)
    const jan2018Idx = dates.findIndex((d) => d >= '2018-01-01');

    let totalInvested = 0;
    let totalTaxPaid = 0;
    let totalExitLoadPaid = 0;
    let totalLossesOffset = 0;
    let switchCount = 0;
    let cash = 0;

    function getNavAt(fund, idx) {
      if (isNum(fund.navs[idx]) && fund.navs[idx] > 0) return fund.navs[idx];
      // If fund merged/wound up before idx, use last valid NAV <= idx
      for (let j = idx; j >= 0; j--) {
        if (isNum(fund.navs[j]) && fund.navs[j] > 0) return fund.navs[j];
      }
      return NaN;
    }

    function isFundDeadAt(fund, idx) {
      return !isNum(fund.navs[idx]);
    }

    function consumeLossQueue(queue, curFyStart, gainRemaining) {
      let rem = gainRemaining;
      let used = 0;
      for (let i = 0; i < queue.length && rem > 1e-6; ) {
        // Carry-forward expires after 8 assessment years
        if (curFyStart - queue[i].fyStart > 8) {
          queue.splice(i, 1);
          continue;
        }
        const take = Math.min(queue[i].amount, rem);
        queue[i].amount -= take;
        rem -= take;
        used += take;
        if (queue[i].amount <= 1e-6) queue.splice(i, 1);
        else i++;
      }
      totalLossesOffset += used;
      return rem;
    }

    function redeemCode(code, fundObj, idx, fraction) {
      const lots = lotsByCode.get(code);
      if (!lots || !lots.length) return 0;
      const nav = getNavAt(fundObj, idx);
      if (!isNum(nav) || nav <= 0) return 0;

      const totalUnits = lots.reduce((s, l) => s + l.units, 0);
      let unitsToSell = fraction >= 0.999999 ? totalUnits : totalUnits * fraction;
      let netProceeds = 0;
      const sellDate = dates[idx];
      const fy = financialYearKey(sellDate);
      const curFyStart = financialYearStartYear(sellDate);

      // Per-scheme exit load (overrides category default; Direct Index defaults to 0%)
      const effExitPct = isNum(fundObj.exitLoadPct)
        ? fundObj.exitLoadPct
        : fundObj.isIndex
          ? 0
          : exitLoadPct;
      const effExitMonths = isNum(fundObj.exitLoadMonths)
        ? fundObj.exitLoadMonths
        : fundObj.isIndex
          ? 0
          : exitLoadMonths;

      while (unitsToSell > 1e-10 && lots.length > 0) {
        const lot = lots[0];
        const take = Math.min(lot.units, unitsToSell);
        const heldMonths = idx - lot.buyIdx;
        const gross = take * nav;
        const buyDate = dates[lot.buyIdx];
        let cost = take * lot.nav;

        // Exit load check (waived if forced liquidation due to scheme closure/merger)
        const forcedExit = isFundDeadAt(fundObj, idx);
        const load =
          applyExitLoad && !forcedExit && effExitPct > 0 && heldMonths < effExitMonths
            ? gross * (effExitPct / 100)
            : 0;
        totalExitLoadPaid += load;

        let effectiveGain = gross - load - cost;
        // Debt holding period under Sec 50AA (Finance Act 2023) & Budget 2024:
        // Debt bought on/after 1 Apr 2023 is ALWAYS deemed short-term (gains at slab, losses STCL).
        // Pre-Apr 2023 debt sold >= 23 Jul 2024 uses 24m (12.5% under historical rules); earlier used 36m.
        let isLongTerm;
        if (lot.taxClass === 'debt') {
          if (buyDate >= '2023-04-01') {
            isLongTerm = false;
          } else {
            const debtLtcgMonths =
              taxRegime === 'historical' && sellDate >= '2024-07-23' ? 24 : 36;
            isLongTerm = heldMonths >= debtLtcgMonths;
          }
        } else {
          isLongTerm = heldMonths >= 12;
        }
        let tax = 0;

        if (applyTaxes) {
          let stcgRate = STCG_RATE_EQUITY;
          let ltcgRate = LTCG_RATE_EQUITY;
          let ltcgExemption = LTCG_EXEMPTION_INR;
          let debtTaxMode = 'slab'; // 'slab' | 'indexed_20' | 'flat_12_5'

          // Section 112A 31 Jan 2018 Equity LTCG Grandfathering (still current law in FY2025-26!):
          // Applies to ANY equity lot bought before 1 Feb 2018 and sold as LTCG on/after 1 Apr 2018,
          // under BOTH 'current' and 'historical' tax regimes.
          // Note: On our monthly NAV grid, '2018-01-01' stores the month-end closing NAV of Jan 2018 (31 Jan 2018).
          if (
            lot.taxClass !== 'debt' &&
            isLongTerm &&
            buyDate < '2018-02-01' &&
            sellDate >= '2018-04-01' &&
            jan2018Idx >= 0 &&
            isNum(fundObj.navs[jan2018Idx])
          ) {
            const fmvJan18 = fundObj.navs[jan2018Idx];
            const grandfatheredNav = Math.max(lot.nav, Math.min(fmvJan18, nav));
            effectiveGain = gross - load - take * grandfatheredNav;
          }

          if (taxRegime === 'historical') {
            if (lot.taxClass !== 'debt') {
              if (sellDate < '2018-04-01') {
                stcgRate = 0.15;
                ltcgRate = 0.0; // Equity LTCG was tax-free before April 2018
                ltcgExemption = Infinity;
              } else if (sellDate < '2024-07-23') {
                stcgRate = 0.15;
                ltcgRate = 0.10;
                ltcgExemption = LTCG_EXEMPTION_HIST_INR;
              }
            } else if (buyDate < '2023-04-01') {
              if (sellDate < '2024-07-23' && heldMonths >= 36) {
                // Pre-Budget 2024: 20% LTCG with CBDT CII indexation after 36m
                debtTaxMode = 'indexed_20';
                const ciiBuy = ciiForFyStart(financialYearStartYear(buyDate));
                const ciiSell = ciiForFyStart(curFyStart);
                const indexedCost = cost * (ciiSell / ciiBuy);
                effectiveGain = gross - load - indexedCost;
              } else if (sellDate >= '2024-07-23' && heldMonths >= 24) {
                // Post-Budget 2024 (23 Jul 2024+): pre-Apr 2023 debt held >24m is taxed at 12.5% flat (no indexation)
                debtTaxMode = 'flat_12_5';
              }
            }
          }

          if (effectiveGain < -1e-6) {
            // Capital loss realized -> record for same-FY & up to 8-FY carry-forward offset
            let lossAmt = Math.abs(effectiveGain);
            const fyRec = fyTaxCredit.get(fy);
            if (fyRec) {
              // Immediate same-FY set-off against taxes already paid earlier in the same FY
              if (!isLongTerm && fyRec.stcgTaxPaid > 0 && fyRec.stcgGainTaxed > 0) {
                const effRate = fyRec.stcgTaxPaid / fyRec.stcgGainTaxed;
                const off = Math.min(lossAmt, fyRec.stcgGainTaxed);
                const refund = off * effRate;
                tax -= refund;
                fyRec.stcgGainTaxed -= off;
                fyRec.stcgTaxPaid -= refund;
                lossAmt -= off;
                totalLossesOffset += off;
              }
              if (lossAmt > 1e-6 && fyRec.ltcgTaxPaid > 0 && fyRec.ltcgGainTaxed > 0) {
                const effRate = fyRec.ltcgTaxPaid / fyRec.ltcgGainTaxed;
                const off = Math.min(lossAmt, fyRec.ltcgGainTaxed);
                const refund = off * effRate;
                tax -= refund;
                fyRec.ltcgGainTaxed -= off;
                fyRec.ltcgTaxPaid -= refund;
                lossAmt -= off;
                totalLossesOffset += off;
              }
            }
            if (lossAmt > 1e-6) {
              if (isLongTerm) ltclQueue.push({ fyStart: curFyStart, amount: lossAmt });
              else stclQueue.push({ fyStart: curFyStart, amount: lossAmt });
            }
          } else if (effectiveGain > 1e-6) {
            let fyRec = fyTaxCredit.get(fy);
            if (!fyRec) {
              fyRec = { stcgTaxPaid: 0, stcgGainTaxed: 0, ltcgTaxPaid: 0, ltcgGainTaxed: 0 };
              fyTaxCredit.set(fy, fyRec);
            }
            if (lot.taxClass === 'debt') {
              if (debtTaxMode === 'indexed_20' || debtTaxMode === 'flat_12_5') {
                let netGain = consumeLossQueue(ltclQueue, curFyStart, effectiveGain);
                netGain = consumeLossQueue(stclQueue, curFyStart, netGain);
                const dRate = debtTaxMode === 'indexed_20' ? 0.20 : LTCG_RATE_EQUITY;
                tax = netGain * dRate;
                fyRec.ltcgGainTaxed += netGain;
                fyRec.ltcgTaxPaid += tax;
              } else {
                const netGain = consumeLossQueue(stclQueue, curFyStart, effectiveGain);
                tax = netGain * (taxSlabPct / 100);
                fyRec.stcgGainTaxed += netGain;
                fyRec.stcgTaxPaid += tax;
              }
            } else {
              // Equity taxation (including Arbitrage & >=65% Hybrids)
              if (!isLongTerm) {
                const netGain = consumeLossQueue(stclQueue, curFyStart, effectiveGain);
                tax = netGain * stcgRate;
                fyRec.stcgGainTaxed += netGain;
                fyRec.stcgTaxPaid += tax;
              } else {
                let netGain = consumeLossQueue(ltclQueue, curFyStart, effectiveGain);
                netGain = consumeLossQueue(stclQueue, curFyStart, netGain);
                if (ltcgRate > 0 && netGain > 0) {
                  const used = fyLtcgUsed.get(fy) || 0;
                  const remExempt = Math.max(0, ltcgExemption - used);
                  const taxable = Math.max(0, netGain - remExempt);
                  fyLtcgUsed.set(fy, used + netGain);
                  tax = taxable * ltcgRate;
                  fyRec.ltcgGainTaxed += taxable;
                  fyRec.ltcgTaxPaid += tax;
                }
              }
            }
          }
        }
        totalTaxPaid = Math.max(0, totalTaxPaid + tax);
        netProceeds += gross - load - tax;

        lot.units -= take;
        unitsToSell -= take;
        if (lot.units <= 1e-10) lots.shift();
      }
      if (!lots.length) lotsByCode.delete(code);
      return netProceeds;
    }

    function buyTargets(weightedTargets, idx, deployCash) {
      if (!weightedTargets.length || deployCash <= 0) return;
      for (const { fund, weight } of weightedTargets) {
        const allocCash = deployCash * weight;
        if (allocCash <= 1e-6) continue;
        const nav = getNavAt(fund, idx);
        if (!isNum(nav) || nav <= 0) continue;
        const units = allocCash / nav;
        if (!lotsByCode.has(fund.code)) lotsByCode.set(fund.code, []);
        lotsByCode.get(fund.code).push({
          buyIdx: idx,
          units,
          nav,
          taxClass: fund.taxClass || 'equity',
        });
      }
    }

    // Track map of code -> fund object for mark-to-market & redemption
    const fundMap = new Map();
    const stepContribs = [];
    let prevCodesKey = '';

    for (let step = 0; step <= endIdx - startIdx; step++) {
      const idx = startIdx + step;
      const targets = normalizeTargets(schedule[step] || []);
      for (const t of targets) fundMap.set(t.fund.code, t.fund);

      // 1. Fresh capital contribution (with optional annual SIP step-up)
      let contribThisStep = 0;
      if (mode === 'lumpsum') {
        if (step === 0) {
          contribThisStep = amount;
          cash += contribThisStep;
          totalInvested += contribThisStep;
          cashflows.push({ date: dates[idx], amount: -contribThisStep });
        }
      } else {
        // Monthly SIP (every month up to endIdx - 1; final month is valuation/redemption)
        if (idx < endIdx) {
          const yearBucket = Math.floor(step / 12);
          contribThisStep = stepUpPct > 0 ? amount * Math.pow(1 + stepUpPct / 100, yearBucket) : amount;
          cash += contribThisStep;
          totalInvested += contribThisStep;
          cashflows.push({ date: dates[idx], amount: -contribThisStep });
        }
      }
      stepContribs.push(contribThisStep);

      // 2. Check if any currently held fund died/merged at `idx` -> forced liquidation into current targets
      for (const code of Array.from(lotsByCode.keys())) {
        const fObj = fundMap.get(code);
        if (fObj && isFundDeadAt(fObj, idx)) {
          cash += redeemCode(code, fObj, idx, 1.0);
          switchCount++;
        }
      }

      // 3. If target selection changed (rebalance/switch), redeem holdings no longer in targets
      const targetCodes = new Set(targets.map((t) => t.fund.code));
      const newCodesKey = targets.map((t) => t.fund.code).sort().join('|');
      if (step > 0 && newCodesKey !== prevCodesKey) {
        for (const code of Array.from(lotsByCode.keys())) {
          if (!targetCodes.has(code)) {
            const fObj = fundMap.get(code);
            cash += redeemCode(code, fObj, idx, 1.0);
            switchCount++;
          }
        }
      }
      prevCodesKey = newCodesKey;

      // 3b. Optional annual drift-rebalance for multi-holding baskets (realizes actual tax on overweight trims)
      if (rebalanceAnnualWeights && step > 0 && step % 12 === 0 && idx < endIdx && targets.length > 1) {
        let portVal = cash;
        const curValByCode = new Map();
        for (const [code, lots] of lotsByCode.entries()) {
          const fObj = fundMap.get(code);
          const nav = getNavAt(fObj, idx);
          const v = lots.reduce((s, l) => s + l.units, 0) * nav;
          curValByCode.set(code, v);
          portVal += v;
        }
        if (portVal > 1) {
          // Trim overweight holdings first (paying exact FIFO tax)
          for (const t of targets) {
            const curV = curValByCode.get(t.fund.code) || 0;
            const desiredV = portVal * t.weight;
            if (curV > desiredV * 1.02) {
              const frac = Math.min(1, (curV - desiredV) / curV);
              cash += redeemCode(t.fund.code, t.fund, idx, frac);
              switchCount++;
            }
          }
          // Recompute shortfalls and top up underweight holdings
          const deficits = [];
          let defSum = 0;
          for (const t of targets) {
            const lots = lotsByCode.get(t.fund.code) || [];
            const curV = lots.reduce((s, l) => s + l.units, 0) * getNavAt(t.fund, idx);
            const desiredV = portVal * t.weight;
            const diff = Math.max(0, desiredV - curV);
            if (diff > 1) {
              deficits.push({ fund: t.fund, weight: diff });
              defSum += diff;
            }
          }
          if (defSum > 0 && cash > 1) {
            buyTargets(
              deficits.map((d) => ({ fund: d.fund, weight: d.weight / defSum })),
              idx,
              cash
            );
            cash = 0;
          }
        }
      }

      // 4. Deploy available cash into target funds
      if (cash > 1e-6 && targets.length > 0 && idx < endIdx) {
        buyTargets(targets, idx, cash);
        cash = 0;
      } else if (step === 0 && cash > 1e-6 && targets.length > 0) {
        buyTargets(targets, idx, cash);
        cash = 0;
      }

      // 5. Mark-to-market gross value before final redemption
      let mtm = cash;
      for (const [code, lots] of lotsByCode.entries()) {
        const fObj = fundMap.get(code);
        const nav = getNavAt(fObj, idx);
        const units = lots.reduce((s, l) => s + l.units, 0);
        mtm += units * nav;
      }
      equityCurve.push({ date: dates[idx], idx, value: mtm });
    }

    // Final liquidation at endIdx (realizing final exit load + capital gains tax)
    let finalNetValue = cash;
    for (const code of Array.from(lotsByCode.keys())) {
      const fObj = fundMap.get(code);
      finalNetValue += redeemCode(code, fObj, endIdx, 1.0);
    }
    cash = 0;

    // Gross value without final tax/load (for attribution display)
    const finalGrossValue = equityCurve.length ? equityCurve[equityCurve.length - 1].value : finalNetValue;
    cashflows.push({ date: dates[endIdx], amount: finalNetValue });

    const xirr = computeXIRR(cashflows);
    const months = endIdx - startIdx;
    const cagrGross =
      mode === 'lumpsum' ? cagrFromValues(totalInvested, finalGrossValue, months) : computeXIRR([
        ...cashflows.slice(0, -1),
        { date: dates[endIdx], amount: finalGrossValue },
      ]);

    // Compute Max Drawdown on mark-to-market equity curve (adjusted for SIP contributions using unitized NAV proxy or wealth-to-invested)
    let maxDD = 0;
    if (mode === 'lumpsum') {
      let pk = equityCurve[0].value;
      for (const pt of equityCurve) {
        if (pt.value > pk) pk = pt.value;
        const dd = pt.value / pk - 1;
        if (dd < maxDD) maxDD = dd;
      }
    } else {
      // For SIP, track time-weighted drawdown of the held portfolio via monthly return chaining
      let twIndex = 1.0;
      let pk = 1.0;
      for (let i = 1; i < equityCurve.length; i++) {
        const prevVal = equityCurve[i - 1].value;
        const contrib = stepContribs[i] || 0;
        const denom = prevVal + contrib;
        const r = denom > 0 ? equityCurve[i].value / denom - 1 : 0;
        twIndex *= Math.max(0.1, 1 + r);
        if (twIndex > pk) pk = twIndex;
        const dd = twIndex / pk - 1;
        if (dd < maxDD) maxDD = dd;
      }
    }

    return {
      totalInvested,
      finalGrossValue,
      finalNetValue,
      totalTaxPaid,
      totalExitLoadPaid,
      totalLossesOffset,
      taxRegime,
      switchCount,
      xirrNet: xirr,
      xirrGross: cagrGross,
      maxDD,
      equityCurve,
    };
  }

  // ---------- Walk-Forward Selection Backtester ----------
  const STRATEGY_CATALOG = [
    { id: 'trailing_3y', name: 'Naive Return Chaser (Top 3Y Trailing)', short: 'Return Chaser', kind: 'active', desc: 'Buys top-N funds by trailing 3-year CAGR — the classic retail habit.' },
    { id: 'rolling_consistency', name: 'Rolling Consistency Leader', short: 'Rolling Consist.', kind: 'active', desc: 'Ranks by 3Y rolling benchmark beat-rate + best worst-case rolling window + low TER.' },
    { id: 'downside_protector', name: 'Downside Protector (Sortino + Low Down-Capture)', short: 'Downside Prot.', kind: 'active', desc: 'Favors funds that lose less in market crashes with strong downside-adjusted returns.' },
    { id: 'low_vol', name: 'Low-Volatility Compounder', short: 'Low Volatility', kind: 'active', desc: 'Selects the lowest volatility & shallowest drawdown funds in the category.' },
    { id: 'momentum_regime', name: 'Momentum (12M-1M) + 10M Regime Filter', short: 'Mom + Regime', kind: 'active', desc: 'Rotates into 12M-skip-1M leaders; parks in Liquid/Cash when category TRI < 10-month SMA.' },
    { id: 'custom', name: 'Your Custom Rule (from Screener)', short: 'Custom Rule', kind: 'custom', desc: 'Uses the exact factor weights configured in the Condition Screener.' },
    { id: 'index_baseline', name: 'Direct TRI Index Baseline (Control)', short: 'Direct Index', kind: 'control', desc: 'Low-cost Direct passive index fund tracking the category TRI — zero churn.' },
    { id: 'category_median', name: 'Category Equal-Weight Average (Control)', short: 'Cat. Average', kind: 'control', desc: 'Holds all eligible active funds in the category equally (dartboard baseline).' },
  ];

  /**
   * Runs a full multi-cohort Walk-Forward Backtest across every historical start date
   * spaced every `cohortStepMonths` (default 3 months = quarterly cohorts).
   */
  function runWalkForwardBacktest(dataset, config) {
    const {
      categoryId,
      horizonYears = 5,
      topN = 2,
      mode = 'sip', // 'lumpsum' | 'sip'
      amount = 10000, // Rs 10,000/mo SIP or Rs 5,00,000 Lump Sum
      rebalanceFreqMonths = 0, // 0 = Buy & Hold to horizon; 12 = Annual Rebalance
      taxSlabPct = 30,
      applyTaxes = true,
      applyExitLoad = true,
      taxRegime = 'current', // 'current' | 'historical'
      includeDeadFunds = true,
      customWeights = null,
      cohortStepMonths = 3,
      lookbackMonths = 36,
    } = config;

    const catMeta = dataset.categories.find((c) => c.id === categoryId);
    if (!catMeta) throw new Error(`Unknown category: ${categoryId}`);
    const bench = dataset.benchmarks[catMeta.benchmarkId];
    const dates = dataset.dates;
    const n = dates.length;
    const hMonths = Math.max(12, Math.round(horizonYears * 12));

    // Safe parking fund for Momentum Regime Filter (first Liquid fund)
    const cashFund =
      dataset.funds.find((f) => f.category === 'Liquid & Arbitrage' && f.taxClass === 'debt') ||
      dataset.funds[0];

    const catFunds = dataset.funds.filter((f) => f.category === categoryId);
    const activeCatFunds = catFunds.filter((f) => !f.isIndex);
    const indexFunds = catFunds.filter((f) => f.isIndex);
    // Realistic net-of-cost Investable Direct Index baseline (deducts realistic TER + tracking difference from raw TRI)
    const earliestNeeded = Math.min(n - 1, lookbackMonths);
    const indexFund = buildInvestableIndexFund(bench, catMeta, indexFunds, earliestNeeded, n - 1, dates);

    // Valid cohort start indices: need `lookbackMonths` prior history and `hMonths` forward horizon
    const startIndices = [];
    for (let s = lookbackMonths; s + hMonths < n; s += cohortStepMonths) {
      startIndices.push(s);
    }
    if (!startIndices.length) {
      // Fallback: at least 1 cohort from lookbackMonths
      if (lookbackMonths + 12 < n) startIndices.push(lookbackMonths);
      else throw new Error('Insufficient historical length for selected horizon.');
    }

    // Effective number of non-overlapping independent periods across the tested span
    const testedSpanMonths = Math.max(hMonths, (startIndices[startIndices.length - 1] + hMonths) - startIndices[0]);
    const independentPeriods = +(testedSpanMonths / hMonths).toFixed(1);

    // Precompute point-in-time metrics cache: Map<t, Array<{ fund, metrics }>>
    const pitCache = new Map();
    function getEligibleAt(t) {
      if (pitCache.has(t)) return pitCache.get(t);
      const pool = [];
      for (const fund of activeCatFunds) {
        if (!includeDeadFunds && fund.status !== 'active') continue;
        // Must have valid NAV at `t` AND at least `lookbackMonths` prior history
        if (!isNum(fund.navs[t])) continue;
        const b = validBounds(fund.navs, t);
        if (b.first === -1 || t - b.first < lookbackMonths) continue;
        const m = computeFundMetrics(fund, bench.navs, dates, t);
        if (m) pool.push({ fund, metrics: m });
      }
      pitCache.set(t, pool);
      return pool;
    }

    function isBenchAbove10MSMA(t) {
      if (t < 10) return true;
      let sum = 0;
      for (let k = t - 9; k <= t; k++) sum += bench.navs[k];
      return bench.navs[t] >= sum / 10;
    }

    const strategyResults = [];

    for (const strat of STRATEGY_CATALOG) {
      const cohortRuns = [];

      for (const sIdx of startIndices) {
        const eIdx = Math.min(n - 1, sIdx + hMonths);
        const schedule = [];
        let currentSelection = [];

        for (let step = 0; step <= eIdx - sIdx; step++) {
          const t = sIdx + step;
          const needRebal =
            step === 0 ||
            (rebalanceFreqMonths > 0 && step % rebalanceFreqMonths === 0 && t < eIdx) ||
            (strat.id === 'momentum_regime' && step % 3 === 0 && t < eIdx);

          if (needRebal) {
            if (strat.id === 'index_baseline') {
              currentSelection = [indexFund];
            } else if (strat.id === 'category_median') {
              const pool = getEligibleAt(t);
              currentSelection = pool.length ? pool.map((p) => p.fund) : [indexFund];
            } else {
              const pool = getEligibleAt(t);
              if (strat.id === 'momentum_regime' && !isBenchAbove10MSMA(t)) {
                currentSelection = [cashFund];
              } else if (pool.length) {
                const ranked = rankCandidates(pool, strat.id, customWeights);
                currentSelection = ranked.slice(0, Math.min(topN, ranked.length)).map((r) => r.fund);
              } else {
                currentSelection = [indexFund];
              }
            }
          }
          schedule.push(currentSelection);
        }

        const sim = simulatePortfolioPath({
          dates,
          startIdx: sIdx,
          endIdx: eIdx,
          schedule,
          mode,
          amount,
          taxSlabPct,
          applyTaxes,
          applyExitLoad,
          taxRegime,
          exitLoadPct: catMeta.exitLoadPct,
          exitLoadMonths: catMeta.exitLoadMonths,
        });

        cohortRuns.push({
          startDate: dates[sIdx],
          endDate: dates[eIdx],
          startIdx: sIdx,
          endIdx: eIdx,
          initialPicks: schedule[0].map((f) => f.name),
          ...sim,
        });
      }

      strategyResults.push({
        ...strat,
        cohorts: cohortRuns,
      });
    }

    // Aggregate statistics & benchmark beat-rates
    const idxRunMap = new Map();
    const indexStrat = strategyResults.find((s) => s.id === 'index_baseline');
    for (const c of indexStrat.cohorts) idxRunMap.set(c.startDate, c.xirrNet);

    const summary = strategyResults.map((s) => {
      const xirrs = s.cohorts.map((c) => c.xirrNet).filter(isNum);
      const grossXirrs = s.cohorts.map((c) => c.xirrGross).filter(isNum);
      const dds = s.cohorts.map((c) => c.maxDD).filter(isNum);
      const taxes = s.cohorts.map((c) => c.totalTaxPaid + c.totalExitLoadPaid);
      const netVals = s.cohorts.map((c) => c.finalNetValue);
      let beatIdx = 0;
      for (const c of s.cohorts) {
        const bX = idxRunMap.get(c.startDate);
        if (isNum(c.xirrNet) && isNum(bX) && c.xirrNet >= bX - 1e-6) beatIdx++;
      }

      // Representative latest full cohort curve for plotting
      const latestCohort = s.cohorts[s.cohorts.length - 1];
      const earliestCohort = s.cohorts[0];

      return {
        id: s.id,
        name: s.name,
        short: s.short,
        kind: s.kind,
        desc: s.desc,
        cohortCount: s.cohorts.length,
        medianXirrNet: median(xirrs),
        meanXirrNet: mean(xirrs),
        medianXirrGross: median(grossXirrs),
        worstXirrNet: xirrs.length ? Math.min(...xirrs) : NaN,
        bestXirrNet: xirrs.length ? Math.max(...xirrs) : NaN,
        beatIndexPct: s.cohorts.length ? (beatIdx / s.cohorts.length) * 100 : NaN,
        avgMaxDD: mean(dds),
        worstMaxDD: dds.length ? Math.min(...dds) : NaN,
        avgDragInr: mean(taxes),
        avgDragPctAnn: mean(grossXirrs) - mean(xirrs),
        avgSwitches: mean(s.cohorts.map((c) => c.switchCount)),
        medianFinalValue: median(netVals),
        totalInvested: latestCohort ? latestCohort.totalInvested : 0,
        latestCohort,
        earliestCohort,
        cohorts: s.cohorts,
      };
    });

    // Signal Predictive Power Matrix (Spearman Rank IC across all start dates — 14 empirical signals)
    const signalDefs = [
      { id: 'trail1Y', label: 'Trailing 1Y Return', higherGood: true, get: (m) => m.trail1Y },
      { id: 'trail3Y', label: 'Trailing 3Y Return', higherGood: true, get: (m) => m.trail3Y },
      { id: 'rollBeat', label: 'Rolling 3Y Beat Rate', higherGood: true, get: (m) => (m.roll3Y ? m.roll3Y.beatRatePct : NaN) },
      { id: 'downCap', label: 'Low Downside Capture', higherGood: false, get: (m) => (isNum(m.downsideCapture) ? -m.downsideCapture : NaN) },
      { id: 'captureRatio', label: 'Capture Ratio (Up/Down)', higherGood: true, get: (m) => m.captureRatio },
      { id: 'sharpe', label: 'Sharpe Ratio', higherGood: true, get: (m) => m.sharpe },
      { id: 'sortino', label: 'Sortino Ratio', higherGood: true, get: (m) => m.sortino },
      { id: 'calmar', label: 'Calmar Ratio', higherGood: true, get: (m) => m.calmar },
      { id: 'martin', label: 'Martin Ratio (UPI)', higherGood: true, get: (m) => m.martinRatio },
      { id: 'omega', label: 'Omega Ratio', higherGood: true, get: (m) => m.omegaRatio },
      { id: 'infoRatio', label: 'Information Ratio', higherGood: true, get: (m) => m.infoRatio },
      { id: 'jensenAlpha', label: "Jensen's Alpha", higherGood: true, get: (m) => m.jensenAlpha },
      { id: 'lowVol', label: 'Low Volatility', higherGood: false, get: (m) => (isNum(m.annVol) ? -m.annVol : NaN) },
      { id: 'lowTer', label: 'Low Base Fee (BER)', higherGood: false, get: (m) => -(isNum(m.feeForRank) ? m.feeForRank : m.ter) },
      { id: 'mom12', label: '12M-1M Momentum', higherGood: true, get: (m) => m.mom12Skip1 },
    ];

    const signalIC = signalDefs.map((sig) => {
      const retICs = [];
      const ddICs = [];
      for (const sIdx of startIndices) {
        const eIdx = Math.min(n - 1, sIdx + hMonths);
        const pool = getEligibleAt(sIdx);
        if (pool.length < 4) continue;
        const xVals = [];
        const fwdRets = [];
        const fwdSafeDD = [];
        for (const p of pool) {
          const xv = sig.get(p.metrics);
          // Forward return (handle dead/merged funds by using their last valid NAV!)
          let lastValid = eIdx;
          while (lastValid > sIdx && !isNum(p.fund.navs[lastValid])) lastValid--;
          const fRet = cagrFromValues(p.fund.navs[sIdx], p.fund.navs[lastValid], Math.max(1, eIdx - sIdx));
          // Forward max drawdown
          let pk = p.fund.navs[sIdx];
          let mdd = 0;
          for (let k = sIdx; k <= lastValid; k++) {
            const v = p.fund.navs[k];
            if (isNum(v)) {
              if (v > pk) pk = v;
              const dd = v / pk - 1;
              if (dd < mdd) mdd = dd;
            }
          }
          xVals.push(xv);
          fwdRets.push(fRet);
          fwdSafeDD.push(mdd); // higher (less negative) = shallower drawdown
        }
        const icRet = spearmanRankCorrelation(xVals, fwdRets);
        const icDD = spearmanRankCorrelation(xVals, fwdSafeDD);
        if (isNum(icRet)) retICs.push(icRet);
        if (isNum(icDD)) ddICs.push(icDD);
      }
      const avgIC = retICs.length ? mean(retICs) : 0;
      const sdIC = retICs.length > 1 ? stddev(retICs, true) : 0;
      // Overlapping-window adjusted effective N prevents inflated t-stats from quarterly overlapping horizons
      const nEff = Math.max(2, Math.min(retICs.length, independentPeriods));
      const icTStat = sdIC > 1e-6 ? avgIC / (sdIC / Math.sqrt(nEff)) : 0;
      return {
        id: sig.id,
        label: sig.label,
        avgReturnIC: avgIC,
        icTStat: +icTStat.toFixed(2),
        isSignificant: Math.abs(icTStat) >= 1.96,
        positiveReturnHitPct: retICs.length ? (retICs.filter((v) => v > 0).length / retICs.length) * 100 : 50,
        avgSafetyIC: ddICs.length ? mean(ddICs) : 0,
        cohortsEvaluated: retICs.length,
        effectiveN: +nEff.toFixed(1),
      };
    });

    signalIC.sort((a, b) => b.avgReturnIC - a.avgReturnIC);

    return {
      config: {
        categoryId,
        benchmarkName: bench.name,
        benchmarkSource: bench.source || 'live_amfi_proxy',
        indexBaselineName: indexFund.name,
        indexAnnualDragPct: indexFund.annualDragPct || 0,
        horizonYears,
        topN,
        mode,
        amount,
        rebalanceFreqMonths,
        taxSlabPct,
        applyTaxes,
        applyExitLoad,
        taxRegime,
        includeDeadFunds,
      },
      cohortRange: {
        count: startIndices.length,
        independentPeriods,
        firstStart: dates[startIndices[0]],
        lastStart: dates[startIndices[startIndices.length - 1]],
        lastEnd: dates[Math.min(n - 1, startIndices[startIndices.length - 1] + hMonths)],
      },
      summary,
      signalIC,
    };
  }

  // ---------- Forensic Fund Backtracker ("Audit My Past Pick") ----------
  function backtrackFund(dataset, options) {
    const {
      fundCode,
      entryDate,
      mode = 'sip',
      amount = 10000,
      stepUpPct = 0,
      taxSlabPct = 30,
      applyTaxes = true,
      applyExitLoad = true,
      taxRegime = 'current',
      exitTriggerAlphaPct = -1.5, // Switch to index if 3Y rolling alpha < -1.5% for 4 consecutive quarters
    } = options;

    const fund = dataset.funds.find((f) => f.code === fundCode);
    if (!fund) throw new Error(`Fund not found: ${fundCode}`);
    const catMeta = dataset.categories.find((c) => c.id === fund.category);
    const bench = dataset.benchmarks[catMeta.benchmarkId];
    const dates = dataset.dates;
    const n = dates.length;

    const bounds = validBounds(fund.navs, n - 1);
    let entryIdx = dates.findIndex((d) => d >= entryDate);
    if (entryIdx === -1) entryIdx = bounds.first;
    if (entryIdx < bounds.first) entryIdx = bounds.first;
    if (entryIdx >= bounds.last - 6) entryIdx = Math.max(bounds.first, bounds.last - 12);

    const endIdx = bounds.last;

    // 1. Snapshot at Entry Date T0 (strictly zero look-ahead)
    const entryMetrics = computeFundMetrics(fund, bench.navs, dates, entryIdx);
    const peers = dataset.funds.filter((f) => f.category === fund.category && !f.isIndex);
    const peerMetricsAtEntry = peers
      .map((p) => computeFundMetrics(p, bench.navs, dates, entryIdx))
      .filter((m) => m && m.isAliveAtAsOf && isNum(m.trail3Y));
    peerMetricsAtEntry.sort((a, b) => b.trail3Y - a.trail3Y);
    const entryRank3Y = peerMetricsAtEntry.findIndex((m) => m.code === fund.code) + 1;

    // 2. Buy-and-Hold simulation of chosen fund vs realistic Investable Direct Index
    const catIndexFunds = dataset.funds.filter((f) => f.category === fund.category && f.isIndex);
    const indexFund = buildInvestableIndexFund(bench, catMeta, catIndexFunds, entryIdx, endIdx, dates);

    const steps = endIdx - entryIdx + 1;
    const holdSchedule = Array.from({ length: steps }, () => [fund]);
    const idxSchedule = Array.from({ length: steps }, () => [indexFund]);

    const holdSim = simulatePortfolioPath({
      dates,
      startIdx: entryIdx,
      endIdx,
      schedule: holdSchedule,
      mode,
      amount,
      stepUpPct,
      taxSlabPct,
      applyTaxes,
      applyExitLoad,
      taxRegime,
      exitLoadPct: catMeta.exitLoadPct,
      exitLoadMonths: catMeta.exitLoadMonths,
    });

    const idxSim = simulatePortfolioPath({
      dates,
      startIdx: entryIdx,
      endIdx,
      schedule: idxSchedule,
      mode,
      amount,
      stepUpPct,
      taxSlabPct,
      applyTaxes,
      applyExitLoad,
      taxRegime,
      exitLoadPct: 0,
      exitLoadMonths: 0,
    });

    // 3. Counterfactual Review Trigger Rule:
    // Every quarter (after at least 12m held), check 3Y rolling excess return vs benchmark.
    // If excess < exitTriggerAlphaPct for 4 consecutive quarters, switch to Direct Index!
    const triggerSchedule = [];
    let switchedToIndex = false;
    let switchDate = null;
    let breachQuarters = 0;

    for (let step = 0; step < steps; step++) {
      const t = entryIdx + step;
      if (!switchedToIndex && step >= 12 && step % 3 === 0 && t < endIdx) {
        if (t - 36 >= bounds.first && isNum(fund.navs[t]) && isNum(fund.navs[t - 36])) {
          const f3 = cagrFromValues(fund.navs[t - 36], fund.navs[t], 36);
          const b3 = cagrFromValues(bench.navs[t - 36], bench.navs[t], 36);
          const excessPct = (f3 - b3) * 100;
          if (isNum(excessPct) && excessPct < exitTriggerAlphaPct) {
            breachQuarters++;
            if (breachQuarters >= 4) {
              switchedToIndex = true;
              switchDate = dates[t];
            }
          } else {
            breachQuarters = 0;
          }
        }
      }
      triggerSchedule.push([switchedToIndex ? indexFund : fund]);
    }

    const triggerSim = simulatePortfolioPath({
      dates,
      startIdx: entryIdx,
      endIdx,
      schedule: triggerSchedule,
      mode,
      amount,
      stepUpPct,
      taxSlabPct,
      applyTaxes,
      applyExitLoad,
      taxRegime,
      exitLoadPct: catMeta.exitLoadPct,
      exitLoadMonths: catMeta.exitLoadMonths,
    });

    // 4. Calendar-Year Quartile Persistence Heatmap from entry year to end year
    const startYear = Number(dates[entryIdx].slice(0, 4));
    const endYear = Number(dates[endIdx].slice(0, 4));
    const yearlyAudit = [];

    for (let y = startYear; y <= endYear; y++) {
      // Find first and last index in calendar year y within [entryIdx..endIdx]
      let yStart = -1;
      let yEnd = -1;
      for (let i = Math.max(0, entryIdx - 1); i <= endIdx; i++) {
        const yr = Number(dates[i].slice(0, 4));
        if (yr === y) {
          if (yStart === -1) yStart = Math.max(0, i - 1);
          yEnd = i;
        }
      }
      if (yStart === -1 || yEnd <= yStart) continue;
      if (!isNum(fund.navs[yStart]) || !isNum(fund.navs[yEnd])) continue;

      const fRet = fund.navs[yEnd] / fund.navs[yStart] - 1;
      const bRet = bench.navs[yEnd] / bench.navs[yStart] - 1;
      const peerRets = [];
      for (const p of peers) {
        if (isNum(p.navs[yStart]) && isNum(p.navs[yEnd])) {
          peerRets.push(p.navs[yEnd] / p.navs[yStart] - 1);
        }
      }
      peerRets.sort((a, b) => b - a);
      const rank = peerRets.findIndex((r) => r <= fRet) + 1 || peerRets.length;
      const pctile = peerRets.length > 1 ? ((peerRets.length - rank) / (peerRets.length - 1)) * 100 : 50;
      const quartile = pctile >= 75 ? 'Q1' : pctile >= 50 ? 'Q2' : pctile >= 25 ? 'Q3' : 'Q4';

      yearlyAudit.push({
        year: y,
        fundReturn: fRet,
        benchReturn: bRet,
        excess: fRet - bRet,
        peerRank: rank,
        peerCount: peerRets.length,
        quartile,
      });
    }

    // Rolling 3-year annualised return, fund versus benchmark, over the fund's whole history
    const rollWin = 36;
    const rollingSeries = [];
    for (let i = bounds.first + rollWin; i <= bounds.last; i++) {
      const fr = cagrFromValues(fund.navs[i - rollWin], fund.navs[i], rollWin);
      const br = cagrFromValues(bench.navs[i - rollWin], bench.navs[i], rollWin);
      if (isNum(fr) && isNum(br)) rollingSeries.push({ date: dates[i], fund: fr, bench: br });
    }

    const latestMetrics = computeFundMetrics(fund, bench.navs, dates, endIdx);

    return {
      fund,
      benchmarkName: bench.name,
      benchmarkSource: bench.source || 'live_amfi_proxy',
      indexBaselineName: indexFund.name,
      indexAnnualDragPct: indexFund.annualDragPct || 0,
      taxRegime,
      entryDate: dates[entryIdx],
      endDate: dates[endIdx],
      monthsHeld: endIdx - entryIdx,
      rollingSeries,
      entrySnapshot: {
        metrics: entryMetrics,
        rank3Y: entryRank3Y,
        peerCount: peerMetricsAtEntry.length,
      },
      latestMetrics,
      holdSim,
      idxSim,
      triggerSim,
      triggerEvent: {
        triggered: switchedToIndex,
        switchDate,
        thresholdAlphaPct: exitTriggerAlphaPct,
        netBenefitInr: triggerSim.finalNetValue - holdSim.finalNetValue,
      },
      yearlyAudit,
    };
  }

  /**
   * Parse an imported mfapi.in JSON payload or simple `date,nav` CSV into a Fund object
   * aligned onto the universe's monthly date grid so users can backtrack ANY real fund!
   */
  function parseImportedFund(rawText, options, universeDates) {
    const { name, category, ter = 0.75, taxClass = 'equity' } = options;
    const dailyMap = new Map(); // YYYY-MM -> last valid nav in that month

    const trimmed = rawText.trim();
    let inferredName = name;
    let inferredCode = `IMP_${Date.now().toString(36).toUpperCase()}`;

    if (trimmed.startsWith('{')) {
      const obj = JSON.parse(trimmed);
      if (obj.meta && obj.meta.scheme_name && !inferredName) inferredName = obj.meta.scheme_name;
      if (obj.meta && obj.meta.scheme_code) inferredCode = String(obj.meta.scheme_code);
      const rows = Array.isArray(obj.data) ? obj.data : [];
      // mfapi.in format: date is DD-MM-YYYY, nav is string
      for (const row of rows) {
        if (!row.date || !row.nav) continue;
        const nav = parseFloat(row.nav);
        if (!Number.isFinite(nav) || nav <= 0) continue;
        let ym = '';
        if (/^\d{2}-\d{2}-\d{4}$/.test(row.date)) {
          const [dd, mm, yyyy] = row.date.split('-');
          ym = `${yyyy}-${mm}`;
        } else if (/^\d{4}-\d{2}-\d{2}$/.test(row.date)) {
          ym = row.date.slice(0, 7);
        }
        if (ym && !dailyMap.has(ym)) {
          dailyMap.set(ym, nav);
        }
      }
    } else {
      // CSV: date,nav (supports YYYY-MM-DD or DD-MM-YYYY)
      const lines = trimmed.split(/\r?\n/);
      for (const line of lines) {
        const parts = line.split(',').map((s) => s.trim());
        if (parts.length < 2) continue;
        const nav = parseFloat(parts[1]);
        if (!Number.isFinite(nav) || nav <= 0) continue;
        let ym = '';
        if (/^\d{4}-\d{2}-\d{2}$/.test(parts[0])) {
          ym = parts[0].slice(0, 7);
        } else if (/^\d{2}-\d{2}-\d{4}$/.test(parts[0])) {
          const [, mm, yyyy] = parts[0].split('-');
          ym = `${yyyy}-${mm}`;
        }
        if (ym) dailyMap.set(ym, nav);
      }
    }

    const navs = universeDates.map((d) => {
      const ym = d.slice(0, 7);
      return dailyMap.has(ym) ? dailyMap.get(ym) : null;
    });

    const validCount = navs.filter(isNum).length;
    if (validCount < 12) {
      throw new Error(`Imported data only matched ${validCount} months on the timeline (need at least 12).`);
    }

    const b = validBounds(navs, navs.length - 1);
    return {
      code: inferredCode,
      name: inferredName || 'Imported Mutual Fund (Direct-Growth)',
      amc: 'Imported',
      category: category || 'Flexi Cap',
      plan: 'Direct - Growth',
      isIndex: false,
      status: 'active',
      statusNote: 'User-imported historical NAV series',
      launchDate: universeDates[b.first],
      endDate: null,
      ter: Number(ter) || 0.75,
      aumCr: 0,
      managerTenureYrs: 0,
      style: 'Imported Series',
      taxClass,
      stressTestDays50Pct: null,
      navs,
    };
  }

  /**
   * Plain-English Goal Advisor (`recommendForGoal`):
   * Translates a non-technical investor's horizon, amount, mode, risk comfort, and tax slab into:
   *  1. A diversified SEBI category allocation mix summing to 100% + plain-English rationale.
   *  2. Excluded categories with empirical reasons why they were skipped.
   *  3. Shortlisted funds per recommended category (1 Low-Cost Direct Index Anchor + Top 2 Resilient Active Funds)
   *     with plain-English `whyPoints[]`, `watchOuts[]`, and a transparent 0-100 Resilience Score.
   *  4. Realistic historical post-tax Rupee outcome range (Unlucky P10 / Typical Median / Strong P90).
   */
  function recommendForGoal(dataset, goalInput) {
    const {
      horizonYears = 5,
      mode = 'sip', // 'sip' | 'lumpsum'
      amount = 10000,
      stepUpPct = 0, // Annual SIP step-up %
      riskComfort = 'moderate', // 'low' | 'moderate' | 'high'
      taxSlabPct = 30,
    } = goalInput || {};

    const dates = dataset.dates;
    const lastIdx = dates.length - 1;
    const hzRows = analyzeHorizon(dataset, horizonYears, taxSlabPct, riskComfort);
    const hzMap = new Map(hzRows.map((r) => [r.category, r]));

    // 1. Deterministic, horizon-and-risk-grounded category allocation (sums to 100%)
    let rawAlloc = [];
    let strategyHeadline = '';
    let strategySummary = '';

    if (horizonYears < 1) {
      rawAlloc = [{ category: 'Liquid & Arbitrage', weight: 100 }];
      strategyHeadline = taxSlabPct >= 20
        ? 'Capital Safety First — Use Equity-Taxed Arbitrage or Liquid Funds'
        : 'Capital Safety First — Zero Equity Exposure Under 1 Year';
      strategySummary = taxSlabPct >= 20
        ? `For under 1 year, equity markets are a coin toss. Since you are in the ${taxSlabPct}% tax slab, Direct Arbitrage funds (taxed at 20% STCG) typically beat Liquid/FD returns (taxed at ${taxSlabPct}%) while keeping crash risk near zero.`
        : 'For under 1 year, protecting your principal matters far more than chasing returns. Stick strictly to Sovereign/AAA Liquid or Overnight funds.';
    } else if (horizonYears < 3) {
      if (riskComfort === 'low') {
        rawAlloc = [
          { category: 'Liquid & Arbitrage', weight: 60 },
          { category: 'Short Duration Debt', weight: 40 },
        ];
        strategyHeadline = 'Steady Short-Term Protection (Zero Pure Equity)';
        strategySummary = `Over ${horizonYears} years, pure equity funds have too high a chance of being down right when you need the money. Pairing AAA Short Duration Debt with Liquid/Arbitrage keeps volatility low.`;
      } else {
        rawAlloc = [
          { category: 'Short Duration Debt', weight: 50 },
          { category: 'Liquid & Arbitrage', weight: 30 },
          { category: 'Hybrid / BAF', weight: 20 },
        ];
        strategyHeadline = 'Mostly Safe Debt/Arbitrage + Small Hybrid Kicker';
        strategySummary = `With a ${horizonYears}-year goal, 80% stays protected in high-grade debt/arbitrage while a modest 20% in a Balanced Advantage / Equity Savings hybrid adds tax-efficient growth cushion.`;
      }
    } else if (horizonYears < 5) {
      if (riskComfort === 'low') {
        rawAlloc = [
          { category: 'Hybrid / BAF', weight: 55 },
          { category: 'Short Duration Debt', weight: 45 },
        ];
        strategyHeadline = 'Cushioned Growth for a 3–5 Year Window';
        strategySummary = 'Combining Balanced Advantage / Multi-Asset hybrids with AAA Short Duration Debt lets you beat inflation without exposing your goal to a sudden 40% equity crash.';
      } else if (riskComfort === 'moderate') {
        rawAlloc = [
          { category: 'Hybrid / BAF', weight: 45 },
          { category: 'Large Cap', weight: 35 },
          { category: 'Flexi Cap', weight: 20 },
        ];
        strategyHeadline = 'Balanced Equity + Hybrid Cushion for Medium-Term Goals';
        strategySummary = `A ${horizonYears}-year horizon can absorb mild corrections if anchored by Balanced Advantage hybrids and Large Cap stability, while avoiding volatile Mid/Small-cap drawdown traps.`;
      } else {
        rawAlloc = [
          { category: 'Flexi Cap', weight: 50 },
          { category: 'Large Cap', weight: 25 },
          { category: 'Hybrid / BAF', weight: 25 },
        ];
        strategyHeadline = 'Core Equity Tilt with a 25% Hybrid Shock Absorber';
        strategySummary = 'Even with high risk comfort, pure Mid/Small-caps can stay underwater for 3+ years. Flexi Cap + Large Cap + a 25% Hybrid stabilizer keeps upside strong without jeopardizing your exit date.';
      }
    } else if (horizonYears < 7) {
      if (riskComfort === 'low') {
        rawAlloc = [
          { category: 'Hybrid / BAF', weight: 50 },
          { category: 'Large Cap', weight: 35 },
          { category: 'Short Duration Debt', weight: 15 },
        ];
        strategyHeadline = 'Sleep-Well 5–7 Year Compounding Mix';
        strategySummary = 'Prioritizes smooth compounding via Balanced Advantage hybrids and low-cost Large Cap funds, keeping worst-case drawdowns manageable.';
      } else if (riskComfort === 'moderate') {
        rawAlloc = [
          { category: 'Flexi Cap', weight: 45 },
          { category: 'Large Cap', weight: 30 },
          { category: 'Hybrid / BAF', weight: 25 },
        ];
        strategyHeadline = 'Core-Satellite Wealth Builder (5–7 Years)';
        strategySummary = 'Over 5–7 years, broad Large & Flexi Cap equities historically deliver strong compounding with very low loss odds, while a 25% Hybrid sleeve softens market drops.';
      } else {
        rawAlloc = [
          { category: 'Flexi Cap', weight: 50 },
          { category: 'Mid Cap', weight: 30 },
          { category: 'Large Cap', weight: 20 },
        ];
        strategyHeadline = 'Growth-Tilted Equity Core + Mid-Cap Booster';
        strategySummary = 'With a 5–7 year runway and strong drawdown tolerance, anchoring in Flexi Cap & Large Cap Index while adding a 30% Mid Cap sleeve captures higher dispersion.';
      }
    } else {
      // 7+ Years Long-Term Compounding
      if (riskComfort === 'low') {
        rawAlloc = [
          { category: 'Large Cap', weight: 45 },
          { category: 'Flexi Cap', weight: 35 },
          { category: 'Hybrid / BAF', weight: 20 },
        ];
        strategyHeadline = 'Steady Long-Term Compounder (Low Stress)';
        strategySummary = `Over ${horizonYears} years, blue-chip Large Cap and quality Flexi Cap funds do the heavy lifting without needing roller-coaster Small Cap swings.`;
      } else if (riskComfort === 'moderate') {
        rawAlloc = [
          { category: 'Flexi Cap', weight: 45 },
          { category: 'Large Cap', weight: 25 },
          { category: 'Mid Cap', weight: 20 },
          { category: 'Small Cap', weight: 10 },
        ];
        strategyHeadline = 'Classic All-Weather Long-Term Indian Equity Portfolio';
        strategySummary = `A ${horizonYears}-year runway gives you time to ride out full bear markets. Anchoring 70% in Flexi + Large Cap while sizing Mid/Small Cap at 30% captures long-term growth without wrecking sleep.`;
      } else {
        rawAlloc = [
          { category: 'Flexi Cap', weight: 35 },
          { category: 'Mid Cap', weight: 30 },
          { category: 'Small Cap', weight: 20 },
          { category: 'Large Cap', weight: 15 },
        ];
        strategyHeadline = 'High-Compounding Long-Horizon Growth Portfolio';
        strategySummary = `With ${horizonYears} years and high drawdown comfort, dedicating 50% to Mid & Small Caps (ideally via disciplined SIP) alongside a 50% Flexi/Large Cap core maximizes long-term wealth creation.`;
      }
    }

    // 2. Build plain-English rationale & shortlist funds inside each recommended category
    const recommendedCategories = rawAlloc.map((slot) => {
      const catMeta = dataset.categories.find((c) => c.id === slot.category);
      const bench = dataset.benchmarks[catMeta.benchmarkId];
      const hz = hzMap.get(slot.category);
      const activePool = dataset.funds.filter(
        (f) => f.category === slot.category && f.status === 'active'
      );

      // Compute point-in-time latest metrics
      const evaluated = activePool
        .map((fund) => ({
          fund,
          metrics: computeFundMetrics(fund, bench.navs, dates, lastIdx),
        }))
        .filter((x) => x.metrics);

      // Category-appropriate resilience scoring weights (no naive return chasing!)
      const catWeights =
        slot.category === 'Short Duration Debt' || slot.category === 'Liquid & Arbitrage'
          ? { rollBeat: 20, downCap: 15, sortino: 20, ter: 35, trail3Y: 0, lowVol: 10 }
          : { rollBeat: 35, downCap: 30, sortino: 20, ter: 15, trail3Y: 0, lowVol: 0 };

      const ranked = rankCandidates(evaluated, 'custom', catWeights);

      // For Liquid & Arbitrage at >=20% slab, prioritize Arbitrage funds first due to Indian tax advantage
      let ordered = ranked;
      if (slot.category === 'Liquid & Arbitrage' && taxSlabPct >= 20) {
        ordered = ranked.slice().sort((a, b) => {
          const aArb = a.fund.taxClass === 'equity' ? 1 : 0;
          const bArb = b.fund.taxClass === 'equity' ? 1 : 0;
          if (aArb !== bArb) return bArb - aArb;
          return b.score - a.score;
        });
      }

      // Always pick up to 1 Low-Cost Direct Index Anchor (preferring plain cap-weighted benchmark trackers) + top 2 resilient active funds
      const picks = [];
      const bestIndex = ordered.find((r) => isCoreBenchmarkIndex(r.fund, slot.category))
        || ordered.find((r) => r.fund.isIndex);
      const bestActives = ordered.filter((r) => !r.fund.isIndex && !r.metrics.isClosetIndexer);
      const fallbackActives = ordered.filter((r) => !r.fund.isIndex);

      if (bestIndex) {
        picks.push({ ...bestIndex, roleTag: 'Low-Cost Index Anchor' });
      }
      const activeSrc = bestActives.length >= 2 ? bestActives : fallbackActives;
      const neededActive = bestIndex ? 2 : 3;
      for (const act of activeSrc.slice(0, neededActive)) {
        picks.push({
          ...act,
          roleTag: picks.length === 0 ? 'Top Resilient Pick' : 'Resilient Active Option',
        });
      }

      // Generate plain-English `whyPoints` and honest `watchOuts` from real quantitative numbers
      const shortlistedFunds = picks.map((p) => {
        const f = p.fund;
        const m = p.metrics;
        const whyPoints = [];
        const watchOuts = [];

        const displayFee =
          slot.category === 'Liquid & Arbitrage' && isNum(m.ber) ? m.ber : f.ter;
        const feePerLakh = Math.round(displayFee * 1000);
        const feeKnown = f.terVerified !== false;
        if (f.isIndex) {
          if (feeKnown) whyPoints.push(
            `Ultra-low fee (${displayFee.toFixed(2)}% = ₹${feePerLakh}/yr per ₹1 Lakh) — beats most high-fee active funds over long horizons by avoiding cost drag.`
          );
          whyPoints.push(
            isCoreBenchmarkIndex(f, slot.category)
              ? `Zero manager risk or style drift — automatically tracks ${bench.name}.`
              : `Zero manager risk or style drift — rules-based passive index fund (${f.style || 'Direct Index'}).`
          );
        } else {
          if (m.roll3Y && Number.isFinite(m.roll3Y.beatRatePct)) {
            const outOf10 = Math.round(m.roll3Y.beatRatePct / 10);
            if (m.roll3Y.beatRatePct >= 60) {
              whyPoints.push(
                `Consistent track record: beat its benchmark in ~${outOf10} out of 10 three-year periods (${m.roll3Y.beatRatePct.toFixed(0)}% beat rate).`
              );
            } else if (slot.category === 'Short Duration Debt' || slot.category === 'Liquid & Arbitrage') {
              whyPoints.push(
                `Steady capital preservation with ${m.roll3Y.negRatePct.toFixed(0)}% historical loss windows over 3-year stretches.`
              );
            }
          }
          if (Number.isFinite(m.downsideCapture) && m.downsideCapture < 92 && f.taxClass === 'equity') {
            if (m.downsideCapture < 0) {
              whyPoints.push(
                'Positive crash cushion: historically gained value even during benchmark down months.'
              );
            } else {
              const lessPct = Math.round(100 - m.downsideCapture);
              whyPoints.push(
                `Crash resilience: historically fell ~${lessPct}% less than its benchmark during down months.`
              );
            }
          }
          if (m.roll3Y && m.roll3Y.min >= 0) {
            whyPoints.push(
              `Even in its worst 3-year rolling window, investors stayed positive (${(m.roll3Y.min * 100).toFixed(1)}%/yr).`
            );
          }
          if (slot.category === 'Liquid & Arbitrage' && f.taxClass === 'equity' && taxSlabPct >= 20) {
            whyPoints.push(
              `Tax advantage for your ${taxSlabPct}% slab: taxed like equity (20% STCG / 12.5% LTCG) instead of ${taxSlabPct}% debt slab rate.`
            );
          }
          if (feeKnown && displayFee <= 0.75) {
            const berNote =
              slot.category === 'Liquid & Arbitrage' && isNum(m.ber) && f.ter - m.ber >= 0.40
                ? ` base fee (${f.ter.toFixed(2)}% SEBI Total TER incl. STT/trading)`
                : '';
            whyPoints.push(`Reasonable Direct-plan cost (${displayFee.toFixed(2)}% = ₹${feePerLakh}/yr per ₹1 Lakh${berNote}).`);
          }
        }

        // Honest Watch-Outs
        if (!feeKnown) {
          watchOuts.push(
            'The annual fee for this fund could not be verified from scheme disclosures, so fees played no part in its ranking. Check the latest factsheet.'
          );
        }
        if (m.creditEvents && m.creditEvents.length > 0) {
          const worstEv = m.creditEvents.reduce((a, b) => (b.dropPct < a.dropPct ? b : a), m.creditEvents[0]);
          watchOuts.push(
            `Past debt credit write-down detected (${worstEv.dropPct}% in ${worstEv.date}) — review current credit quality before parking safe money.`
          );
        }
        if (m.aumCapacityFlag !== 'Healthy') {
          watchOuts.push(
            `Large fund size (₹${f.aumCr.toLocaleString('en-IN')} Cr) — deploying huge capital in ${f.category} stocks can slow future outperformance.`
          );
        }
        if (m.isClosetIndexer) {
          watchOuts.push(
            `Closet indexer warning (R² = ${m.rSquared.toFixed(2)}) — behaves very closely to the index while charging ${displayFee.toFixed(2)}%.`
          );
        }
        if (Number.isFinite(m.fullMaxDD) && m.fullMaxDD < -0.32) {
          watchOuts.push(
            `Expect temporary drops: worst full-history monthly fall was ${(m.fullMaxDD * 100).toFixed(0)}% (took ${m.fullMaxRecoveryMonths} months to recover).`
          );
        }
        if (Number.isFinite(m.downsideCapture) && m.downsideCapture > 105 && f.taxClass === 'equity') {
          watchOuts.push(
            `Falls harder than the index in market downturns (${m.downsideCapture.toFixed(0)}% downside capture).`
          );
        }
        if (slot.category === 'Short Duration Debt' && f.taxClass === 'debt' && taxSlabPct >= 20) {
          watchOuts.push(
            `Gains are taxed at your ${taxSlabPct}% income slab rate regardless of holding period.`
          );
        }
        if (!watchOuts.length) {
          watchOuts.push(
            `No past return guarantees future rank — review once a year against ${bench.name} rather than reacting to 6-month noise.`
          );
        }

        return {
          code: f.code,
          name: f.name,
          amc: f.amc,
          style: f.style,
          isIndex: f.isIndex,
          roleTag: p.roleTag,
          resilienceScore: Math.round(p.score * 100),
          ter: f.ter,
          ber: isNum(m.ber) ? m.ber : null,
          displayFee,
          terVerified: feeKnown,
          aumCr: f.aumCr,
          roll3YMedian: m.roll3Y ? m.roll3Y.median : m.sinceInception,
          roll3YBeatPct: m.roll3Y ? m.roll3Y.beatRatePct : NaN,
          downsideCapture: m.downsideCapture,
          maxDD: m.maxDD,
          fullMaxDD: m.fullMaxDD,
          creditEvents: m.creditEvents || [],
          insufficientHistory: !!m.insufficientHistory,
          whyPoints: whyPoints.slice(0, 3),
          watchOuts: watchOuts.slice(0, 2),
        };
      });

      return {
        category: slot.category,
        weightPct: slot.weight,
        allocatedAmountInr: Math.round((amount * slot.weight) / 100),
        benchmarkName: bench.name,
        sebiRule: catMeta.sebiRule,
        activeEdgeNote: catMeta.activeEdgeNote,
        negProbPct: hz ? hz.negProbPct : 0,
        medianReturn: hz ? hz.medianReturn : NaN,
        worstReturn: hz ? hz.worstReturn : NaN,
        maxDD: hz ? hz.maxDD : NaN,
        shortlistedFunds,
      };
    });

    // 3. Excluded categories with clear human explanations
    const chosenSet = new Set(rawAlloc.map((a) => a.category));
    const excludedCategories = hzRows
      .filter((r) => !chosenSet.has(r.category))
      .map((r) => {
        let plainReason = '';
        if (r.fit === 'Avoid') {
          plainReason = `Too volatile for a ${horizonYears}-year goal — lost money in ${r.negProbPct.toFixed(0)}% of historical windows with drops up to ${(r.maxDD * 100).toFixed(0)}%.`;
        } else if (r.fit === 'Parking Only') {
          plainReason = `Safe for short-term parking, but lower long-term growth than equity over ${horizonYears} years.`;
        } else if (riskComfort === 'low') {
          plainReason = `Skipped to keep portfolio drops within your Low drawdown comfort (historical max fall ${(r.maxDD * 100).toFixed(0)}%).`;
        } else {
          plainReason = `Optional satellite — your core mix already covers this risk band cleanly without over-diversifying.`;
        }
        return {
          category: r.category,
          fit: r.fit,
          negProbPct: r.negProbPct,
          maxDD: r.maxDD,
          plainReason,
        };
      });

    // 4. Historical Portfolio Outcome Range (Unlucky P10 / Typical Median / Strong P90)
    // Simulate blended benchmark portfolio across EVERY historical rolling window of `winMonths`
    const winMonths = Math.max(6, Math.round(horizonYears * 12));
    const cumInvestedAt = (m) => {
      if (mode !== 'sip') return amount;
      let tot = 0;
      const count = Math.min(m + 1, winMonths);
      for (let i = 0; i < count; i++) {
        tot += stepUpPct > 0 ? amount * Math.pow(1 + stepUpPct / 100, Math.floor(i / 12)) : amount;
      }
      return tot;
    };
    const totalInvested = cumInvestedAt(winMonths - 1);
    const cohortNetValues = [];
    const cohortNetXirrs = [];
    const cohortCurves = [];

    // Build blended monthly index proxy (100 base) using allocated weights (with outlier protection for Liquid/Debt)
    const cleanBenchByCat = new Map();
    for (const slot of rawAlloc) {
      const cm = dataset.categories.find((c) => c.id === slot.category);
      cleanBenchByCat.set(slot.category, sanitizeSeriesForCategory(dataset.benchmarks[cm.benchmarkId].navs, slot.category));
    }
    const blendedNavs = [100];
    for (let i = 1; i < dates.length; i++) {
      let r = 0;
      for (const slot of rawAlloc) {
        const bn = cleanBenchByCat.get(slot.category);
        if (isNum(bn[i]) && isNum(bn[i - 1]) && bn[i - 1] > 0) {
          r += (slot.weight / 100) * (bn[i] / bn[i - 1] - 1);
        }
      }
      blendedNavs.push(blendedNavs[blendedNavs.length - 1] * (1 + r));
    }

    // Dominant tax class of the blended mix
    const debtWeight = rawAlloc
      .filter((s) => {
        const cm = dataset.categories.find((c) => c.id === s.category);
        return cm.taxClass === 'debt' || (cm.taxClass === 'mixed' && taxSlabPct < 20);
      })
      .reduce((acc, s) => acc + s.weight, 0);
    const blendedFund = {
      code: 'BLENDED_MIX',
      taxClass: debtWeight > 50 ? 'debt' : 'equity',
      navs: blendedNavs,
    };

    const stepInc = winMonths >= 60 ? 2 : 3;
    for (let s = 0; s + winMonths < dates.length; s += stepInc) {
      const e = s + winMonths;
      const sched = Array.from({ length: e - s + 1 }, () => [blendedFund]);
      const sim = simulatePortfolioPath({
        dates,
        startIdx: s,
        endIdx: e,
        schedule: sched,
        mode,
        amount,
        stepUpPct,
        taxSlabPct,
        applyTaxes: true,
        applyExitLoad: false,
        exitLoadPct: 0,
        exitLoadMonths: 0,
      });
      if (Number.isFinite(sim.finalNetValue) && Number.isFinite(sim.xirrNet)) {
        cohortNetValues.push(sim.finalNetValue);
        cohortNetXirrs.push(sim.xirrNet);
        cohortCurves.push(sim.equityCurve.map((p) => p.value));
      }
    }

    // Month-by-month range of portfolio value across all historical start dates.
    // Values are before tax on exit; the three end figures below are after tax.
    const growthPath = [];
    for (let k = 0; k <= winMonths && cohortCurves.length; k++) {
      const vals = cohortCurves.map((c) => c[k]).filter(isNum);
      if (!vals.length) continue;
      growthPath.push({
        month: k,
        invested: cumInvestedAt(k),
        p10: percentile(vals, 10),
        median: median(vals),
        p90: percentile(vals, 90),
      });
    }

    const projection = {
      path: growthPath,
      windowsAnalyzed: cohortNetValues.length,
      totalInvested,
      horizonYears,
      mode,
      conservative: {
        label: 'Unlucky Market (10th %ile)',
        netValue: cohortNetValues.length ? percentile(cohortNetValues, 10) : totalInvested,
        xirrNet: cohortNetXirrs.length ? percentile(cohortNetXirrs, 10) : 0.06,
      },
      typical: {
        label: 'Typical Historical Market (Median)',
        netValue: cohortNetValues.length ? median(cohortNetValues) : totalInvested,
        xirrNet: cohortNetXirrs.length ? median(cohortNetXirrs) : 0.11,
      },
      optimistic: {
        label: 'Strong Market (90th %ile)',
        netValue: cohortNetValues.length ? percentile(cohortNetValues, 90) : totalInvested,
        xirrNet: cohortNetXirrs.length ? percentile(cohortNetXirrs, 90) : 0.15,
      },
    };

    return {
      input: { horizonYears, mode, amount, stepUpPct, riskComfort, taxSlabPct },
      strategyHeadline,
      strategySummary,
      recommendedCategories,
      excludedCategories,
      projection,
    };
  }

  // ---------- Tier 1 Module A: Reverse Goal Calculator ----------
  /**
   * Given a desired post-tax target corpus (e.g. Rs 50,00,000), computes the starting
   * Monthly SIP (or Lump Sum) needed under Unlucky (P10), Typical (Median), and
   * Strong (P90) historical markets using binary search against exact Indian FIFO taxation.
   */
  function solveReverseGoal(dataset, targetCorpusInr, goalInput) {
    const target = Math.max(50000, Number(targetCorpusInr) || 2500000);
    const baseInput = { ...(goalInput || {}) };

    function solveForPercentile(key) {
      let lo = 500;
      let hi = Math.max(target, 500000);
      for (let iter = 0; iter < 18; iter++) {
        const mid = 0.5 * (lo + hi);
        const r = recommendForGoal(dataset, { ...baseInput, amount: mid });
        const val = r.projection[key].netValue;
        if (val >= target) hi = mid;
        else lo = mid;
      }
      // Round nicely to nearest Rs 500
      return Math.max(1000, Math.ceil(hi / 500) * 500);
    }

    const reqConservative = solveForPercentile('conservative');
    const reqTypical = solveForPercentile('typical');
    const reqOptimistic = solveForPercentile('optimistic');

    return {
      targetCorpusInr: target,
      mode: baseInput.mode || 'sip',
      stepUpPct: baseInput.stepUpPct || 0,
      horizonYears: baseInput.horizonYears || 5,
      requiredAmount: {
        conservative: reqConservative,
        typical: reqTypical,
        optimistic: reqOptimistic,
      },
    };
  }

  // ---------- Tier 1 Module B: Side-by-Side 2-4 Fund Compare + Return Correlation Matrix ----------
  function pearsonCorrelation(xs, ys) {
    if (xs.length !== ys.length || xs.length < 6) return NaN;
    const mx = mean(xs);
    const my = mean(ys);
    let num = 0;
    let dx2 = 0;
    let dy2 = 0;
    for (let i = 0; i < xs.length; i++) {
      const a = xs[i] - mx;
      const b = ys[i] - my;
      num += a * b;
      dx2 += a * a;
      dy2 += b * b;
    }
    if (dx2 <= 1e-12 || dy2 <= 1e-12) return NaN;
    return num / Math.sqrt(dx2 * dy2);
  }

  function compareFunds(dataset, fundCodes) {
    const dates = dataset.dates;
    const lastIdx = dates.length - 1;
    const funds = fundCodes
      .map((c) => dataset.funds.find((f) => f.code === c))
      .filter(Boolean)
      .slice(0, 4);

    if (funds.length < 2) {
      throw new Error('Select at least 2 funds to compare.');
    }

    // Find common overlapping monthly index range across all selected funds
    let startIdx = 0;
    let endIdx = lastIdx;
    for (const f of funds) {
      const b = validBounds(f.navs, lastIdx);
      if (b.first > startIdx) startIdx = b.first;
      if (b.last < endIdx) endIdx = b.last;
    }
    const commonMonths = Math.max(0, endIdx - startIdx);

    const items = funds.map((f) => {
      const catMeta = dataset.categories.find((c) => c.id === f.category);
      const bench = dataset.benchmarks[catMeta.benchmarkId];
      const metrics = computeFundMetrics(f, bench.navs, dates, lastIdx);

      // Normalized Rs 1,00,000 curve & underwater drawdown curve over common window
      const growthCurve = [];
      const drawdownCurve = [];
      const commonRets = [];
      if (commonMonths >= 6 && isNum(f.navs[startIdx])) {
        const baseNav = f.navs[startIdx];
        let pk = baseNav;
        for (let i = startIdx; i <= endIdx; i++) {
          if (isNum(f.navs[i])) {
            if (f.navs[i] > pk) pk = f.navs[i];
            growthCurve.push({ date: dates[i], value: 100000 * (f.navs[i] / baseNav) });
            drawdownCurve.push({ date: dates[i], value: f.navs[i] / pk - 1 });
          }
          if (i > startIdx && isNum(f.navs[i]) && isNum(f.navs[i - 1])) {
            commonRets.push(f.navs[i] / f.navs[i - 1] - 1);
          }
        }
      }
      return { fund: f, metrics, benchmarkName: bench.name, growthCurve, drawdownCurve, commonRets };
    });

    // Pairwise monthly return correlation matrix (return-based overlap proxy)
    const matrix = [];
    let highestPair = null;
    for (let i = 0; i < items.length; i++) {
      const row = [];
      for (let j = 0; j < items.length; j++) {
        if (i === j) {
          row.push(1.0);
        } else {
          // Pairwise overlap directly between i and j (even if a 3rd fund is younger)
          const rA = [];
          const rB = [];
          for (let k = 1; k <= lastIdx; k++) {
            const a0 = items[i].fund.navs[k - 1];
            const a1 = items[i].fund.navs[k];
            const b0 = items[j].fund.navs[k - 1];
            const b1 = items[j].fund.navs[k];
            if (isNum(a0) && isNum(a1) && isNum(b0) && isNum(b1) && a0 > 0 && b0 > 0) {
              rA.push(a1 / a0 - 1);
              rB.push(b1 / b0 - 1);
            }
          }
          const corr = pearsonCorrelation(rA, rB);
          row.push(corr);
          if (j > i && isNum(corr)) {
            if (!highestPair || corr > highestPair.corr) {
              highestPair = { a: items[i].fund.name, b: items[j].fund.name, corr, months: rA.length };
            }
          }
        }
      }
      matrix.push(row);
    }

    let overlapVerdict = 'Select funds with overlapping history to assess diversification.';
    if (highestPair) {
      const pct = Math.round(highestPair.corr * 100);
      if (highestPair.corr >= 0.92) {
        overlapVerdict = `High behavioral overlap (${pct}% monthly return correlation between ${highestPair.a} and ${highestPair.b}) — holding both adds very little extra diversification.`;
      } else if (highestPair.corr >= 0.78) {
        overlapVerdict = `Moderate overlap (${pct}% max correlation) — funds share broad market direction with some distinct style behavior.`;
      } else {
        overlapVerdict = `Strong diversification (${pct}% max correlation) — these funds behave meaningfully differently across market cycles.`;
      }
    }

    return {
      commonStartDate: commonMonths >= 6 ? dates[startIdx] : null,
      commonEndDate: commonMonths >= 6 ? dates[endIdx] : null,
      commonMonths,
      items,
      correlationMatrix: matrix,
      highestPair,
      overlapVerdict,
    };
  }

  // ---------- Tier 1 Module C: Whole-Portfolio Basket Stress Tester ----------
  const INDIA_CRASH_EPISODES = [
    { id: 'midcap_2018', name: '2018–19 Mid/Smallcap Bear', start: '2018-01-01', end: '2019-08-01' },
    { id: 'covid_2020',  name: 'COVID-19 Crash (2020)',     start: '2020-01-01', end: '2020-03-01' },
    { id: 'rates_2022',  name: '2022 Global Rate-Hike Chop',start: '2021-10-01', end: '2022-06-01' },
    { id: 'corr_2024',   name: '2024–25 Earnings / FII Dip',start: '2024-09-01', end: '2025-03-01' },
  ];

  function stressTestPortfolio(dataset, holdings, options) {
    const {
      mode = 'sip',
      amount = 15000,
      stepUpPct = 0,
      taxSlabPct = 30,
      applyTaxes = true,
      taxRegime = 'current',
    } = options || {};

    const dates = dataset.dates;
    const lastIdx = dates.length - 1;
    const validHoldings = holdings
      .map((h) => ({
        fund: dataset.funds.find((f) => f.code === h.code),
        weight: Math.max(0, Number(h.weightPct) || 0),
      }))
      .filter((h) => h.fund && h.weight > 0);

    if (!validHoldings.length) throw new Error('Add at least one fund with positive weight.');
    const wSum = validHoldings.reduce((s, h) => s + h.weight, 0);
    const normHoldings = validHoldings.map((h) => ({ fund: h.fund, weight: h.weight / wSum }));

    // Common overlapping window across all basket holdings
    let startIdx = 0;
    let endIdx = lastIdx;
    for (const h of normHoldings) {
      const b = validBounds(h.fund.navs, lastIdx);
      if (b.first > startIdx) startIdx = b.first;
      if (b.last < endIdx) endIdx = b.last;
    }
    if (endIdx - startIdx < 12) {
      throw new Error('Selected funds need at least 12 months of overlapping history to stress-test together.');
    }

    // Build weight-matched category benchmarks (so debt/hybrid baskets aren't blindly judged vs Nifty 500 TRI!)
    const benchLegs = [];
    const benchByCat = new Map();
    for (const h of normHoldings) {
      const catMeta = dataset.categories.find((c) => c.id === h.fund.category) || dataset.categories[0];
      if (!benchByCat.has(catMeta.id)) {
        const rawB = dataset.benchmarks[catMeta.benchmarkId];
        const catIdxFunds = dataset.funds.filter((f) => f.category === catMeta.id && f.isIndex);
        benchByCat.set(catMeta.id, buildInvestableIndexFund(rawB, catMeta, catIdxFunds, startIdx, endIdx, dates));
      }
      benchLegs.push({ fund: benchByCat.get(catMeta.id), weight: h.weight });
    }

    // Deduplicate benchmark legs by code for cleaner simulation
    const benchLegMap = new Map();
    for (const leg of benchLegs) {
      const prev = benchLegMap.get(leg.fund.code);
      if (prev) prev.weight += leg.weight;
      else benchLegMap.set(leg.fund.code, { fund: leg.fund, weight: leg.weight });
    }
    const blendedBenchTargets = Array.from(benchLegMap.values());
    const blendedBenchName =
      blendedBenchTargets.length === 1
        ? blendedBenchTargets[0].fund.name
        : `Blended Index (${blendedBenchTargets.map((b) => `${Math.round(b.weight * 100)}% ${b.fund.category}`).join(' + ')})`;

    // Simulate true multi-holding basket: each holding keeps its OWN taxClass (equity vs debt)
    // and rebalances annually with exact FIFO capital gains taxes on overweight trims!
    const steps = endIdx - startIdx + 1;
    const basketTargets = normHoldings.map((h) => ({ fund: h.fund, weight: h.weight }));
    const basketSim = simulatePortfolioPath({
      dates,
      startIdx,
      endIdx,
      schedule: Array.from({ length: steps }, () => basketTargets),
      mode,
      amount,
      stepUpPct,
      taxSlabPct,
      applyTaxes,
      applyExitLoad: false,
      taxRegime,
      exitLoadPct: 0,
      exitLoadMonths: 0,
      rebalanceAnnualWeights: true,
    });

    const benchSim = simulatePortfolioPath({
      dates,
      startIdx,
      endIdx,
      schedule: Array.from({ length: steps }, () => blendedBenchTargets),
      mode,
      amount,
      stepUpPct,
      taxSlabPct,
      applyTaxes,
      applyExitLoad: false,
      taxRegime,
      exitLoadPct: 0,
      exitLoadMonths: 0,
      rebalanceAnnualWeights: true,
    });

    // Build annual-rebalanced unitized price indices for Crash Episode Scorecard
    const basketNavs = new Array(dates.length).fill(null);
    const benchNavs = new Array(dates.length).fill(null);
    basketNavs[startIdx] = 100.0;
    benchNavs[startIdx] = 100.0;
    for (let i = startIdx + 1; i <= endIdx; i++) {
      let rBasket = 0;
      for (const h of normHoldings) {
        const p0 = h.fund.navs[i - 1];
        const p1 = h.fund.navs[i];
        if (isNum(p0) && isNum(p1) && p0 > 0) rBasket += h.weight * (p1 / p0 - 1);
      }
      basketNavs[i] = basketNavs[i - 1] * (1 + rBasket);

      let rBench = 0;
      for (const b of blendedBenchTargets) {
        const p0 = b.fund.navs[i - 1];
        const p1 = b.fund.navs[i];
        if (isNum(p0) && isNum(p1) && p0 > 0) rBench += b.weight * (p1 / p0 - 1);
      }
      benchNavs[i] = benchNavs[i - 1] * (1 + rBench);
    }

    // Compute weighted-average standalone Max DD to quantify true diversification benefit
    let weightedStandaloneDD = 0;
    for (const h of normHoldings) {
      let pk = h.fund.navs[startIdx];
      let mdd = 0;
      for (let i = startIdx; i <= endIdx; i++) {
        const v = h.fund.navs[i];
        if (isNum(v)) {
          if (v > pk) pk = v;
          const dd = v / pk - 1;
          if (dd < mdd) mdd = dd;
        }
      }
      weightedStandaloneDD += h.weight * mdd;
    }

    // Episode-by-episode Indian Crash Scorecard vs weight-blended benchmark
    const crashScorecard = [];
    for (const ep of INDIA_CRASH_EPISODES) {
      const sI = dates.findIndex((d) => d >= ep.start);
      const eI = dates.findIndex((d) => d >= ep.end);
      if (sI === -1 || eI === -1 || sI < startIdx || eI > endIdx) continue;
      if (!isNum(basketNavs[sI]) || !isNum(basketNavs[eI]) || !isNum(benchNavs[sI]) || !isNum(benchNavs[eI])) continue;
      const bRet = basketNavs[eI] / basketNavs[sI] - 1;
      const idxRet = benchNavs[eI] / benchNavs[sI] - 1;
      crashScorecard.push({
        id: ep.id,
        name: ep.name,
        period: `${dates[sI].slice(0, 7)} → ${dates[eI].slice(0, 7)}`,
        basketReturn: bRet,
        benchmarkReturn: idxRet,
        cushionDiff: bRet - idxRet,
      });
    }

    let basketMetrics = null;
    if (endIdx - startIdx >= 12) {
      const n500 = dataset.benchmarks.NIFTY500_TRI || Object.values(dataset.benchmarks)[0];
      const debtW = normHoldings.reduce((s, h) => s + (h.fund.taxClass === 'debt' ? h.weight : 0), 0);
      basketMetrics = computeFundMetrics(
        { code: 'BASKET', name: 'Basket', category: 'Flexi Cap', taxClass: debtW > 0.5 ? 'debt' : 'equity', isIndex: false, status: 'active', ter: 0, ber: 0, terVerified: true, navs: basketNavs },
        benchNavs && isNum(benchNavs[endIdx]) ? benchNavs : n500.navs,
        dates,
        endIdx
      );
    }

    return {
      startDate: dates[startIdx],
      endDate: dates[endIdx],
      months: endIdx - startIdx,
      benchmarkName: blendedBenchName,
      rebalanceMode: 'Annual (tax-realized)',
      holdings: normHoldings.map((h) => ({
        code: h.fund.code,
        name: h.fund.name,
        taxClass: h.fund.taxClass,
        weightPct: Math.round(h.weight * 100),
      })),
      basketSim,
      benchSim,
      basketMetrics,
      weightedStandaloneDD,
      diversificationBenefitDD: basketSim.maxDD - weightedStandaloneDD, // positive = basket fell less than parts
      crashScorecard,
    };
  }

  // ---------- Tier 1 Module D: India ₹1.25L/FY LTCG Tax-Harvesting Simulator ----------
  /**
   * Compares holding equity mutual funds untouched until exit vs. harvesting up to
   * Rs 1,25,000 of long-term capital gains tax-free every financial year (after Year 1)
   * and immediately reinvesting to step up cost basis (post-Budget 2024 rules: 12.5% LTCG).
   */
  function simulateTaxHarvesting(options) {
    const {
      mode = 'sip',
      amount = 15000,
      stepUpPct = 10,
      horizonYears = 10,
      expectedCagrPct = 12.0,
      stampDutyPct = 0.005, // 0.005% Indian mutual fund purchase stamp duty on rebuy
      settlementDragPct = 0.05, // ~0.05% avg T+1/T+2 out-of-market price slippage on rebuy
      historicalNavs = null, // Optional real Nifty 500 TRI monthly NAV array for real-history simulation
    } = options || {};

    const useHistory = Array.isArray(historicalNavs) && historicalNavs.length >= 25;
    const years = useHistory
      ? Math.max(2, Math.min(Math.round(horizonYears), Math.floor((historicalNavs.length - 1) / 12)))
      : Math.max(2, Math.min(25, Math.round(horizonYears)));
    const rAnn = Math.max(0.01, expectedCagrPct / 100);
    const rMo = Math.pow(1 + rAnn, 1 / 12) - 1;
    const totalMonths = years * 12;
    const histStart = useHistory ? historicalNavs.length - 1 - totalMonths : 0;
    const frictionRate = Math.max(0, (Number(stampDutyPct) || 0) + (Number(settlementDragPct) || 0)) / 100;

    let grossVal = 0;
    let totalInvested = 0;
    let steppedUpBasis = 0;
    let totalHarvestedExempt = 0;
    let totalFrictionCost = 0;
    const yearlyLedger = [];

    const lots = []; // Path B (with harvesting + friction)
    const noHarvestLots = []; // Path A (untouched until exit)
    let nav = useHistory ? historicalNavs[histStart] : 100.0;

    for (let m = 0; m < totalMonths; m++) {
      if (m > 0) {
        nav = useHistory ? historicalNavs[histStart + m] : nav * (1 + rMo);
      }

      let contrib = 0;
      if (mode === 'lumpsum') {
        if (m === 0) contrib = amount;
      } else {
        contrib = stepUpPct > 0 ? amount * Math.pow(1 + stepUpPct / 100, Math.floor(m / 12)) : amount;
      }

      if (contrib > 0) {
        totalInvested += contrib;
        steppedUpBasis += contrib;
        lots.push({ month: m, units: contrib / nav, costNav: nav });
        noHarvestLots.push({ month: m, units: contrib / nav, costNav: nav });
      }

      // End of each financial year (every 12th month before final exit): harvest up to Rs 1,25,000 LTCG tax-free!
      const isYearEnd = (m + 1) % 12 === 0;
      const yearNum = Math.floor(m / 12) + 1;
      if (isYearEnd && yearNum < years) {
        let harvestedThisYear = 0;
        let frictionThisYear = 0;
        let remainingAllowance = LTCG_EXEMPTION_INR;
        for (const lot of lots) {
          if (remainingAllowance <= 1) break;
          if (m - lot.month < 12) continue;
          const gainPerUnit = nav - lot.costNav;
          if (gainPerUnit <= 0) continue;
          const lotGain = lot.units * gainPerUnit;
          if (lotGain <= remainingAllowance) {
            const sellProceeds = lot.units * nav;
            const friction = sellProceeds * frictionRate;
            frictionThisYear += friction;
            lot.units = Math.max(0, (sellProceeds - friction) / nav);
            harvestedThisYear += lotGain;
            steppedUpBasis += lotGain;
            remainingAllowance -= lotGain;
            lot.costNav = nav;
            lot.month = m;
          } else {
            const unitsToHarvest = remainingAllowance / gainPerUnit;
            const sellProceeds = unitsToHarvest * nav;
            const friction = sellProceeds * frictionRate;
            frictionThisYear += friction;
            lot.units -= unitsToHarvest;
            lots.push({ month: m, units: Math.max(0, (sellProceeds - friction) / nav), costNav: nav });
            harvestedThisYear += remainingAllowance;
            steppedUpBasis += remainingAllowance;
            remainingAllowance = 0;
          }
        }
        totalHarvestedExempt += harvestedThisYear;
        totalFrictionCost += frictionThisYear;
        const curGross = lots.reduce((s, l) => s + l.units * nav, 0);
        yearlyLedger.push({
          year: yearNum,
          portfolioValue: curGross,
          harvestedGain: harvestedThisYear,
          frictionCost: frictionThisYear,
          taxSavedThatYear: Math.max(0, harvestedThisYear * LTCG_RATE_EQUITY - frictionThisYear),
        });
      }
    }

    // Final redemption at end of horizonYears
    nav = useHistory ? historicalNavs[histStart + totalMonths] : nav * (1 + rMo);
    const noHarvestGross = noHarvestLots.reduce((s, l) => s + l.units * nav, 0);
    grossVal = lots.reduce((s, l) => s + l.units * nav, 0);

    const noHarvestLtcg = noHarvestLots
      .filter((l) => totalMonths - l.month >= 12)
      .reduce((s, l) => s + Math.max(0, l.units * (nav - l.costNav)), 0);
    const noHarvestStcg = noHarvestLots
      .filter((l) => totalMonths - l.month < 12)
      .reduce((s, l) => s + Math.max(0, l.units * (nav - l.costNav)), 0);
    const noHarvestTax =
      Math.max(0, noHarvestLtcg - LTCG_EXEMPTION_INR) * LTCG_RATE_EQUITY +
      noHarvestStcg * STCG_RATE_EQUITY;

    const finalLtcg = lots
      .filter((l) => totalMonths - l.month >= 12)
      .reduce((s, l) => s + Math.max(0, l.units * (nav - l.costNav)), 0);
    const finalStcg = lots
      .filter((l) => totalMonths - l.month < 12)
      .reduce((s, l) => s + Math.max(0, l.units * (nav - l.costNav)), 0);
    const harvestTax =
      Math.max(0, finalLtcg - LTCG_EXEMPTION_INR) * LTCG_RATE_EQUITY +
      finalStcg * STCG_RATE_EQUITY;

    const noHarvestNet = noHarvestGross - noHarvestTax;
    const harvestNet = grossVal - harvestTax;
    const taxSaved = Math.max(0, harvestNet - noHarvestNet);

    return {
      modeSource: useHistory ? 'historical_tri' : 'constant_cagr',
      yearsSimulated: years,
      totalInvested,
      finalGrossValue: noHarvestGross,
      harvestGrossValue: grossVal,
      totalHarvestedExempt,
      totalFrictionCost,
      noHarvestTax,
      harvestTax,
      taxSaved,
      noHarvestNet,
      harvestNet,
      yearlyLedger,
    };
  }

  // ---------- v3.0 Helpers: Rolling Series, Rolling SIP XIRR, Drawdown Series, Peer Percentiles ----------
  function computeRollingSeries(navs, benchNavs, dates, winMonths, asOfIdx) {
    const endCap = isNum(asOfIdx) ? Math.min(asOfIdx, navs.length - 1) : navs.length - 1;
    const { first, last } = validBounds(navs, endCap);
    const out = [];
    if (first === -1 || last - first < winMonths) return out;
    for (let i = first + winMonths; i <= last; i++) {
      const fr = cagrFromValues(navs[i - winMonths], navs[i], winMonths);
      const br = benchNavs ? cagrFromValues(benchNavs[i - winMonths], benchNavs[i], winMonths) : NaN;
      if (isNum(fr)) out.push({ date: dates[i], fund: fr, bench: isNum(br) ? br : null });
    }
    return out;
  }

  function fastMonthlySipXirr(multiple, nMonths) {
    // Solve sum_{k=1..n} (1+m)^k = multiple * n for monthly rate m, then annualize (1+m)^12 - 1.
    if (!isNum(multiple) || multiple <= 0 || nMonths < 6) return NaN;
    const target = multiple * nMonths;
    if (Math.abs(multiple - 1) < 1e-6) return 0;
    let m = Math.pow(multiple, 2 / (nMonths + 1)) - 1;
    m = Math.max(-0.25, Math.min(0.25, m));
    for (let iter = 0; iter < 30; iter++) {
      if (Math.abs(m) < 1e-9) m = 1e-6;
      const g = Math.pow(1 + m, nMonths);
      const f = ((1 + m) * (g - 1)) / m - target;
      const dg = nMonths * Math.pow(1 + m, nMonths - 1);
      const df = (m * (g - 1 + (1 + m) * dg) - (1 + m) * (g - 1)) / (m * m);
      if (!isNum(f) || !isNum(df) || Math.abs(df) < 1e-12) break;
      const next = m - f / df;
      if (next <= -0.95 || next > 2.0) break;
      if (Math.abs(next - m) < 1e-9) {
        m = next;
        break;
      }
      m = next;
    }
    return Math.pow(1 + m, 12) - 1;
  }

  function computeRollingSipStats(navs, benchNavs, dates, winMonths, asOfIdx) {
    const endCap = isNum(asOfIdx) ? Math.min(asOfIdx, navs.length - 1) : navs.length - 1;
    const { first, last } = validBounds(navs, endCap);
    if (first === -1 || last - first < winMonths) return null;

    const fRates = [];
    const series = [];
    let beatCnt = 0;
    let cmpCnt = 0;
    let negCnt = 0;
    for (let end = first + winMonths; end <= last; end++) {
      const start = end - winMonths;
      const endNav = navs[end];
      if (!isNum(endNav) || endNav <= 0) continue;
      let unitsF = 0;
      let okF = true;
      for (let k = start; k < end; k++) {
        if (!isNum(navs[k]) || navs[k] <= 0) { okF = false; break; }
        unitsF += 1 / navs[k];
      }
      if (!okF) continue;
      const rF = fastMonthlySipXirr((unitsF * endNav) / winMonths, winMonths);
      if (!isNum(rF)) continue;
      fRates.push(rF);
      if (rF < 0) negCnt++;

      let rB = null;
      if (benchNavs && isNum(benchNavs[end]) && benchNavs[end] > 0) {
        let unitsB = 0;
        let okB = true;
        for (let k = start; k < end; k++) {
          if (!isNum(benchNavs[k]) || benchNavs[k] <= 0) { okB = false; break; }
          unitsB += 1 / benchNavs[k];
        }
        if (okB) {
          const calcB = fastMonthlySipXirr((unitsB * benchNavs[end]) / winMonths, winMonths);
          if (isNum(calcB)) {
            rB = calcB;
            cmpCnt++;
            if (rF >= calcB) beatCnt++;
          }
        }
      }
      series.push({ date: dates[end], fund: rF, bench: rB });
    }
    if (!fRates.length) return null;
    return {
      windows: fRates.length,
      median: median(fRates),
      min: Math.min(...fRates),
      max: Math.max(...fRates),
      p10: percentile(fRates, 10),
      p25: percentile(fRates, 25),
      p75: percentile(fRates, 75),
      p90: percentile(fRates, 90),
      pctAbove12: (fRates.filter((v) => v >= 0.12).length / fRates.length) * 100,
      negRatePct: (negCnt / fRates.length) * 100,
      beatRatePct: cmpCnt ? (beatCnt / cmpCnt) * 100 : NaN,
      series,
    };
  }

  function computeDrawdownSeries(navs, benchNavs, dates, asOfIdx) {
    const endCap = isNum(asOfIdx) ? Math.min(asOfIdx, navs.length - 1) : navs.length - 1;
    const { first, last } = validBounds(navs, endCap);
    if (first === -1 || last <= first) return { fund: [], bench: [] };
    const fPts = [];
    const bPts = [];
    let pkF = navs[first];
    let pkB = benchNavs && isNum(benchNavs[first]) ? benchNavs[first] : null;
    for (let i = first; i <= last; i++) {
      const vf = navs[i];
      if (isNum(vf) && vf > 0) {
        if (vf > pkF) pkF = vf;
        fPts.push({ date: dates[i], value: vf / pkF - 1 });
      }
      if (benchNavs && isNum(benchNavs[i]) && benchNavs[i] > 0) {
        if (pkB === null || benchNavs[i] > pkB) pkB = benchNavs[i];
        bPts.push({ date: dates[i], value: benchNavs[i] / pkB - 1 });
      }
    }
    return { fund: fPts, bench: bPts };
  }

  function computePeerPercentiles(targetMetrics, peerMetricsList) {
    if (!targetMetrics || !Array.isArray(peerMetricsList) || peerMetricsList.length < 2) return {};
    const specs = [
      ['feeForRank', false],
      ['sharpe', true],
      ['sortino', true],
      ['calmar', true],
      ['martinRatio', true],
      ['omegaRatio', true],
      ['mSquaredAlpha', true],
      ['treynor', true],
      ['jensenAlpha', true],
      ['infoRatio', true],
      ['upsideCapture', true],
      ['downsideCapture', false],
      ['captureRatio', true],
      ['battingAvgPct', true],
      ['maxDD', true],
      ['fullMaxDD', true],
      ['ulcerIndex', false],
      ['painIndex', false],
      ['cvar95', true],
      ['annVol', false],
      ['trackingError', false],
      ['rSquared', false],
      ['currentDD', true],
      ['trail1Y', true],
      ['trail3Y', true],
      ['trail5Y', true],
      ['roll3YBeat', true],
      ['roll3YMedian', true],
      ['roll3YMin', true],
      ['roll5YBeat', true],
      ['roll5YMedian', true],
    ];
    const readVal = (m, key) => {
      if (key === 'roll3YBeat') return m.roll3Y ? m.roll3Y.beatRatePct : NaN;
      if (key === 'roll3YMedian') return m.roll3Y ? m.roll3Y.median : NaN;
      if (key === 'roll3YMin') return m.roll3Y ? m.roll3Y.min : NaN;
      if (key === 'roll5YBeat') return m.roll5Y ? m.roll5Y.beatRatePct : NaN;
      if (key === 'roll5YMedian') return m.roll5Y ? m.roll5Y.median : NaN;
      return m[key];
    };
    const out = {};
    for (const [key, higherIsBetter] of specs) {
      const tv = readVal(targetMetrics, key);
      if (!isNum(tv)) { out[key] = null; continue; }
      const vals = peerMetricsList.map((m) => readVal(m, key)).filter(isNum);
      if (vals.length < 2) { out[key] = null; continue; }
      let worse = 0;
      let equal = 0;
      for (const v of vals) {
        if (Math.abs(v - tv) < 1e-10) equal++;
        else if (higherIsBetter ? v < tv : v > tv) worse++;
      }
      out[key] = Math.max(0, Math.min(100, Math.round(((worse + 0.5 * Math.max(0, equal - 1)) / (vals.length - 1)) * 100)));
    }
    return out;
  }

  // ---------- v3.0 Module: Regular vs. Direct Commission Drag Calculator ----------
  function simulateRegularVsDirect(options) {
    const {
      mode = 'sip',
      amount = 15000,
      stepUpPct = 10,
      horizonYears = 15,
      grossCagrPct = 13.0,
      directTerPct = 0.65,
      regularTerPct = 1.65,
    } = options || {};

    const years = Math.max(1, Math.min(35, Math.round(horizonYears)));
    const months = years * 12;
    const rDirAnn = Math.max(-0.05, (grossCagrPct - directTerPct) / 100);
    const rRegAnn = Math.max(-0.05, (grossCagrPct - regularTerPct) / 100);
    const rDirMo = Math.pow(1 + rDirAnn, 1 / 12) - 1;
    const rRegMo = Math.pow(1 + rRegAnn, 1 / 12) - 1;

    let invested = 0;
    let dirVal = 0;
    let regVal = 0;
    let feePaidDir = 0;
    let feePaidReg = 0;
    const initVal = mode === 'lumpsum' ? amount : 0;
    const curveDir = [{ date: '2026-01-01', value: initVal }];
    const curveReg = [{ date: '2026-01-01', value: initVal }];
    const yearly = [];

    for (let m = 0; m < months; m++) {
      let c = 0;
      if (mode === 'lumpsum') c = m === 0 ? amount : 0;
      else c = stepUpPct > 0 ? amount * Math.pow(1 + stepUpPct / 100, Math.floor(m / 12)) : amount;
      invested += c;
      dirVal = (dirVal + c) * (1 + rDirMo);
      regVal = (regVal + c) * (1 + rRegMo);
      feePaidDir += dirVal * (directTerPct / 100 / 12);
      feePaidReg += regVal * (regularTerPct / 100 / 12);
      if ((m + 1) % 12 === 0) {
        const yr = (m + 1) / 12;
        const iso = `${2026 + yr}-01-01`;
        curveDir.push({ date: iso, value: dirVal });
        curveReg.push({ date: iso, value: regVal });
        yearly.push({ year: yr, invested, directVal: dirVal, regularVal: regVal, wealthLost: dirVal - regVal });
      }
    }
    const wealthLost = Math.max(0, dirVal - regVal);
    const spreadPct = Math.max(0, regularTerPct - directTerPct);
    const directFeesLost = Math.max(0, feePaidReg - feePaidDir);
    return {
      years,
      spreadPct,
      invested,
      directVal: dirVal,
      regularVal: regVal,
      wealthLost,
      directFeesPaid: feePaidDir,
      regularFeesPaid: feePaidReg,
      extraCommissionPaid: directFeesLost,
      lostCompounding: Math.max(0, wealthLost - directFeesLost),
      pctOfFinalLost: dirVal > 0 ? (wealthLost / dirVal) * 100 : 0,
      curveDir,
      curveReg,
      yearly,
    };
  }

  // ---------- v3.0 Module: SWP Sustainability & Indian FIFO Tax Simulator ----------
  function simulateSWP(options) {
    const {
      corpus = 10000000,
      monthlyWithdrawal = 45000,
      inflationPct = 6.0,
      horizonYears = 15,
      expectedCagrPct = 10.0,
      taxClass = 'equity',
      taxSlabPct = 30,
      applyTaxes = true,
      historicalNavs = null,
    } = options || {};

    const years = Math.max(2, Math.min(30, Math.round(horizonYears)));
    const totalMonths = years * 12;
    const rMoConst = Math.pow(1 + expectedCagrPct / 100, 1 / 12) - 1;
    const useHist = Array.isArray(historicalNavs) && historicalNavs.length >= 25;

    function runOnePath(navSeries, startI, nMonths) {
      let nav = navSeries ? navSeries[startI] : 100;
      const lots = [{ month: 0, units: corpus / nav, costNav: nav }];
      const fyLtcg = new Map();
      let totalWithdrawn = 0;
      let totalTax = 0;
      let depletedMonth = null;
      const curve = [{ date: '2026-01-01', value: corpus }];

      for (let m = 1; m <= nMonths; m++) {
        nav = navSeries ? navSeries[startI + m] : nav * (1 + rMoConst);
        const yrIdx = Math.floor((m - 1) / 12);
        const targetW = inflationPct > 0 ? monthlyWithdrawal * Math.pow(1 + inflationPct / 100, yrIdx) : monthlyWithdrawal;
        const fy = `FY${yrIdx}`;
        let remCash = targetW;
        let cashRaised = 0;

        let swpGuard = 0;
        while (remCash > 0.5 && lots.length > 0 && swpGuard++ < 12) {
          const lot = lots[0];
          const grossLot = lot.units * nav;
          const gainRatio = nav > lot.costNav ? (nav - lot.costNav) / nav : 0;
          const held = m - lot.month;
          let effRate = 0;
          if (applyTaxes && gainRatio > 0) {
            if (taxClass === 'debt') effRate = taxSlabPct / 100;
            else if (held < 12) effRate = STCG_RATE_EQUITY;
            else {
              const used = fyLtcg.get(fy) || 0;
              effRate = used >= LTCG_EXEMPTION_INR ? LTCG_RATE_EQUITY : LTCG_RATE_EQUITY * 0.5;
            }
          }
          const grossNeed = remCash / Math.max(0.5, 1 - gainRatio * effRate);
          const takeUnits = Math.min(lot.units, grossNeed / nav);
          const gross = takeUnits * nav;
          const gain = Math.max(0, gross - takeUnits * lot.costNav);
          let tax = 0;
          if (applyTaxes && gain > 0) {
            if (taxClass === 'debt') tax = gain * (taxSlabPct / 100);
            else if (held < 12) tax = gain * STCG_RATE_EQUITY;
            else {
              const used = fyLtcg.get(fy) || 0;
              const remEx = Math.max(0, LTCG_EXEMPTION_INR - used);
              const taxable = Math.max(0, gain - remEx);
              fyLtcg.set(fy, used + gain);
              tax = taxable * LTCG_RATE_EQUITY;
            }
          }
          totalTax += tax;
          const net = gross - tax;
          cashRaised += net;
          remCash -= net;
          lot.units -= takeUnits;
          if (lot.units <= 1e-10) lots.shift();
        }
        totalWithdrawn += cashRaised;
        const bal = lots.reduce((s, l) => s + l.units * nav, 0);
        if (bal <= 1 && depletedMonth === null) {
          depletedMonth = m;
        }
        if (m % 12 === 0 || m === nMonths) {
          curve.push({ date: `${2026 + Math.ceil(m / 12)}-01-01`, value: Math.max(0, bal) });
        }
      }
      const ending = lots.reduce((s, l) => s + l.units * nav, 0);
      return { ending: Math.max(0, ending), totalWithdrawn, totalTax, survived: depletedMonth === null, depletedMonth, curve };
    }

    const withdrawalRatePct = corpus > 0 ? ((monthlyWithdrawal * 12) / corpus) * 100 : 0;
    if (!useHist) {
      const p = runOnePath(null, 0, totalMonths);
      return {
        mode: 'constant',
        yearsSimulated: years,
        withdrawalRatePct,
        cohorts: 1,
        survivalRatePct: p.survived ? 100 : 0,
        medianEnding: p.ending,
        worstEnding: p.ending,
        bestEnding: p.ending,
        medianWithdrawn: p.totalWithdrawn,
        medianTax: p.totalTax,
        depletedMonth: p.depletedMonth,
        medianCurve: p.curve,
      };
    }

    const effYears = Math.max(2, Math.min(years, Math.floor((historicalNavs.length - 1) / 12)));
    const effMonths = effYears * 12;
    const runs = [];
    for (let s = 0; s + effMonths < historicalNavs.length; s += 3) {
      runs.push(runOnePath(historicalNavs, s, effMonths));
    }
    if (!runs.length) runs.push(runOnePath(historicalNavs, 0, effMonths));
    const endings = runs.map((r) => r.ending);
    const survived = runs.filter((r) => r.survived).length;
    const sortedByEnd = runs.slice().sort((a, b) => a.ending - b.ending);
    const medRun = sortedByEnd[Math.floor(sortedByEnd.length / 2)];
    const worstRun = sortedByEnd[0];
    return {
      mode: 'historical',
      yearsSimulated: effYears,
      withdrawalRatePct,
      cohorts: runs.length,
      survivalRatePct: (survived / runs.length) * 100,
      medianEnding: median(endings),
      worstEnding: worstRun.ending,
      bestEnding: sortedByEnd[sortedByEnd.length - 1].ending,
      medianWithdrawn: median(runs.map((r) => r.totalWithdrawn)),
      medianTax: median(runs.map((r) => r.totalTax)),
      depletedMonth: worstRun.depletedMonth,
      medianCurve: medRun.curve,
      worstCurve: worstRun.curve,
    };
  }

  // ---------- v3.0 Module: Whole-Portfolio X-Ray & Diagnostic Health Check ----------
  function analyzePortfolioXRay(dataset, holdings, options) {
    const { totalValueInr = 1000000 } = options || {};
    const dates = dataset.dates;
    const lastIdx = dates.length - 1;
    const valid = (holdings || [])
      .map((h) => ({ fund: dataset.funds.find((f) => f.code === h.code), weight: Math.max(0, Number(h.weightPct) || 0) }))
      .filter((h) => h.fund && h.weight > 0)
      .slice(0, 8);
    if (!valid.length) throw new Error('Add at least one valid fund with positive weight or amount.');

    const wSum = valid.reduce((s, h) => s + h.weight, 0);
    const items = valid.map((h) => {
      const f = h.fund;
      const cm = dataset.categories.find((c) => c.id === f.category) || dataset.categories[0];
      const bench = dataset.benchmarks[cm.benchmarkId];
      const m = computeFundMetrics(f, bench.navs, dates, lastIdx);
      return { fund: f, weight: h.weight / wSum, weightPct: (h.weight / wSum) * 100, amountInr: totalValueInr * (h.weight / wSum), metrics: m };
    });

    // Weighted fee, Regular-vs-Direct savings & AUM
    let wBer = 0; let wBerDen = 0;
    let wTer = 0; let wTerDen = 0;
    let wSpread = 0; let wSpreadDen = 0;
    let wAum = 0; let wAumDen = 0;
    const catMap = new Map();
    const amcMap = new Map();
    const taxMap = { equity: 0, debt: 0 };

    for (const it of items) {
      const m = it.metrics;
      const f = it.fund;
      if (m && isNum(m.feeForRank)) { wBer += it.weight * m.feeForRank; wBerDen += it.weight; }
      if (f.terVerified !== false && isNum(f.ter)) { wTer += it.weight * f.ter; wTerDen += it.weight; }
      if (m && isNum(m.commissionSpread)) { wSpread += it.weight * m.commissionSpread; wSpreadDen += it.weight; }
      if (f.aumCr > 0) { wAum += it.weight * f.aumCr; wAumDen += it.weight; }
      catMap.set(f.category, (catMap.get(f.category) || 0) + it.weightPct);
      amcMap.set(f.amc || 'Other', (amcMap.get(f.amc || 'Other') || 0) + it.weightPct);
      if (f.taxClass === 'debt') taxMap.debt += it.weightPct;
      else taxMap.equity += it.weightPct;
    }
    const weightedBer = wBerDen > 0 ? wBer / wBerDen : NaN;
    const weightedTer = wTerDen > 0 ? wTer / wTerDen : NaN;
    const weightedSpread = wSpreadDen > 0 ? wSpread / wSpreadDen : NaN;
    const annualCommissionSavedInr = isNum(weightedSpread) ? totalValueInr * (weightedSpread / 100) : NaN;

    // Pairwise monthly return correlation & blended portfolio risk metrics over common window
    const n = items.length;
    const corrMatrix = Array.from({ length: n }, () => new Array(n).fill(1.0));
    const highPairs = [];
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const rA = []; const rB = [];
        for (let k = 1; k <= lastIdx; k++) {
          const a0 = items[i].fund.navs[k - 1]; const a1 = items[i].fund.navs[k];
          const b0 = items[j].fund.navs[k - 1]; const b1 = items[j].fund.navs[k];
          if (isNum(a0) && isNum(a1) && isNum(b0) && isNum(b1) && a0 > 0 && b0 > 0) {
            rA.push(a1 / a0 - 1); rB.push(b1 / b0 - 1);
          }
        }
        const c = pearsonCorrelation(rA, rB);
        corrMatrix[i][j] = c;
        corrMatrix[j][i] = c;
        if (isNum(c) && c >= 0.90) highPairs.push({ a: items[i].fund.name, b: items[j].fund.name, corr: c });
      }
    }

    // Build blended unitized NAV across common window
    let startIdx = 0;
    let endIdx = lastIdx;
    for (const it of items) {
      const b = validBounds(it.fund.navs, lastIdx);
      if (b.first > startIdx) startIdx = b.first;
      if (b.last >= 0 && b.last < endIdx) endIdx = b.last;
    }
    const blendedNavs = new Array(dates.length).fill(null);
    let portMetrics = null;
    let diversificationRatio = NaN;
    let effectiveBets = NaN;
    if (endIdx - startIdx >= 12) {
      blendedNavs[startIdx] = 100;
      for (let i = startIdx + 1; i <= endIdx; i++) {
        let r = 0;
        for (const it of items) {
          const p0 = it.fund.navs[i - 1]; const p1 = it.fund.navs[i];
          if (isNum(p0) && isNum(p1) && p0 > 0) r += it.weight * (p1 / p0 - 1);
        }
        blendedNavs[i] = blendedNavs[i - 1] * (1 + r);
      }
      const n500 = dataset.benchmarks.NIFTY500_TRI || Object.values(dataset.benchmarks)[0];
      portMetrics = computeFundMetrics(
        { code: 'PORT', name: 'Portfolio', category: 'Flexi Cap', taxClass: taxMap.debt > 50 ? 'debt' : 'equity', isIndex: false, status: 'active', ter: isNum(weightedTer) ? weightedTer : 0, ber: weightedBer, terVerified: wBerDen > 0, navs: blendedNavs },
        n500.navs,
        dates,
        endIdx
      );
      if (portMetrics && isNum(portMetrics.annVol) && portMetrics.annVol > 1e-6) {
        let wVol = 0;
        for (const it of items) {
          const rs = Math.max(startIdx, endIdx - 60);
          const rets = monthlyReturns(it.fund.navs, rs, endIdx);
          if (rets.length >= 2) wVol += it.weight * stddev(rets, true) * Math.sqrt(12);
        }
        diversificationRatio = wVol / portMetrics.annVol;
        // Effective number of independent bets via correlation-weighted HHI
        let corrDen = 0;
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < n; j++) {
            const c = i === j ? 1 : (isNum(corrMatrix[i][j]) ? Math.max(0, corrMatrix[i][j]) : 0.8);
            corrDen += items[i].weight * items[j].weight * c;
          }
        }
        effectiveBets = corrDen > 0 ? 1 / corrDen : 1;
      }
    }

    // Diagnostic issues & 0-100 Health Score
    const issues = [];
    let score = 100;
    const closets = items.filter((it) => it.metrics && it.metrics.isClosetIndexer);
    if (closets.length) {
      score -= Math.min(20, closets.length * 10);
      issues.push({ severity: 'warn', title: `${closets.length} Closet Indexer${closets.length > 1 ? 's' : ''} detected`, detail: `${closets.map((x) => x.fund.name).join(', ')} mirror the index while charging active fees — consider a low-cost Direct Index fund.` });
    }
    const credits = items.filter((it) => it.metrics && it.metrics.creditEvents && it.metrics.creditEvents.length);
    if (credits.length) {
      score -= 15;
      issues.push({ severity: 'danger', title: `${credits.length} fund${credits.length > 1 ? 's' : ''} had a past debt credit write-down`, detail: `${credits.map((x) => x.fund.name).join(', ')} experienced a single-month drop ≤ −3%. Verify current AAA/Sovereign quality.` });
    }
    const bloated = items.filter((it) => it.metrics && it.metrics.aumCapacityFlag === 'High AUM Capacity Risk');
    if (bloated.length) {
      score -= 8;
      issues.push({ severity: 'info', title: `${bloated.length} mega-AUM Mid/Small Cap holding${bloated.length > 1 ? 's' : ''}`, detail: `${bloated.map((x) => x.fund.name).join(', ')} — very large AUM can reduce agility in smaller stocks.` });
    }
    const dead = items.filter((it) => it.fund.status !== 'active');
    if (dead.length) {
      score -= 20;
      issues.push({ severity: 'danger', title: `${dead.length} closed/merged scheme${dead.length > 1 ? 's' : ''}`, detail: `${dead.map((x) => x.fund.name).join(', ')} is no longer updating in AMFI.` });
    }
    if (highPairs.length) {
      score -= Math.min(18, highPairs.length * 6);
      const topP = highPairs[0];
      issues.push({ severity: 'warn', title: `${highPairs.length} high-overlap fund pair${highPairs.length > 1 ? 's' : ''} (≥90% corr.)`, detail: `Highest: ${topP.a} & ${topP.b} (${Math.round(topP.corr * 100)}% monthly correlation). Consolidating reduces complexity without losing diversification.` });
    }
    const topAmc = Array.from(amcMap.entries()).sort((a, b) => b[1] - a[1])[0];
    if (n >= 2 && topAmc && topAmc[1] > 60) {
      score -= 8;
      issues.push({ severity: 'info', title: `High AMC concentration (${Math.round(topAmc[1])}%)`, detail: `${topAmc[0]} accounts for over 60% of your portfolio.` });
    }
    if (isNum(weightedBer) && weightedBer > 0.75) {
      score -= 10;
      issues.push({ severity: 'warn', title: `Elevated weighted base fee (${weightedBer.toFixed(2)}% BER)`, detail: `Adding a Nifty 50 / Nifty 500 Direct Index core can trim long-term fee drag.` });
    }
    if (items.length > 6) {
      score -= 5;
      issues.push({ severity: 'info', title: `Over-diversification (${items.length} funds)`, detail: `Most DIY investors achieve full diversification with 3–5 distinct funds.` });
    }
    if (!issues.length) {
      issues.push({ severity: 'ok', title: 'Clean, well-structured portfolio', detail: 'No closet indexers, credit write-downs, bloated holdings, or redundant >90% correlated pairs flagged.' });
    }
    score = Math.max(15, Math.min(100, Math.round(score)));

    return {
      healthScore: score,
      totalValueInr,
      commonMonths: Math.max(0, endIdx - startIdx),
      commonStartDate: endIdx - startIdx >= 12 ? dates[startIdx] : null,
      items,
      weightedBer,
      weightedTer,
      weightedSpread,
      annualCommissionSavedInr,
      weightedAumCr: wAumDen > 0 ? wAum / wAumDen : NaN,
      categoryBreakdown: Array.from(catMap.entries()).map(([label, pct]) => ({ label, pct })).sort((a, b) => b.pct - a.pct),
      amcBreakdown: Array.from(amcMap.entries()).map(([label, pct]) => ({ label, pct })).sort((a, b) => b.pct - a.pct),
      taxBreakdown: taxMap,
      corrMatrix,
      highPairs,
      diversificationRatio,
      effectiveBets,
      portMetrics,
      issues,
    };
  }

  return {
    RISK_FREE_ANNUAL,
    LTCG_EXEMPTION_INR,
    STCG_RATE_EQUITY,
    LTCG_RATE_EQUITY,
    STRATEGY_CATALOG,
    INDIA_CRASH_EPISODES,
    mean,
    median,
    percentile,
    stddev,
    cagrFromValues,
    computeXIRR,
    spearmanRankCorrelation,
    computeFundMetrics,
    computeRollingSeries,
    computeRollingSipStats,
    computeDrawdownSeries,
    computePeerPercentiles,
    analyzeHorizon,
    recommendForGoal,
    solveReverseGoal,
    compareFunds,
    stressTestPortfolio,
    simulateTaxHarvesting,
    simulateRegularVsDirect,
    simulateSWP,
    analyzePortfolioXRay,
    rankCandidates,
    simulatePortfolioPath,
    runWalkForwardBacktest,
    backtrackFund,
    parseImportedFund,
  };
});
