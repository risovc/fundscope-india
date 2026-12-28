/**
 * FundScope India v3.0 — Zero-Dependency Crisp SVG Charting Library (window.MFCharts)
 * Includes interactive Swiss crosshair cursors & live floating tooltips (mouse + touch).
 * TODO(security): Legacy renderLineChart, renderSignalIcChart, and renderFanChart still use
 * esc()-sanitized innerHTML; migrate those remaining untouched blocks to DOM builders in a follow-up.
 * All v3.0 chart routines (renderDrawdownChart, renderScatterChart) use strict createElement/createElementNS.
 */
(function (root) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  // Responsive SVG width helper + debounced ResizeObserver so axis text stays legible on phones
  const chartRegistry = new WeakMap();
  const chartObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver((entries) => {
        for (const entry of entries) {
          const el = entry.target;
          const rec = chartRegistry.get(el);
          if (!rec) continue;
          const w = Math.round(entry.contentRect.width);
          if (w >= 160 && Math.abs(w - rec.lastW) >= 24) {
            clearTimeout(rec.timer);
            rec.timer = setTimeout(() => {
              const latest = chartRegistry.get(el);
              if (latest && Math.round(el.clientWidth) >= 160) {
                latest.lastW = Math.round(el.clientWidth);
                latest.fn();
              }
            }, 40);
          }
        }
      })
    : null;

  function registerResponsive(container, width, fn) {
    if (!chartObserver || !container) return;
    const existing = chartRegistry.get(container);
    if (existing) {
      clearTimeout(existing.timer);
      existing.fn = fn;
      if (container.clientWidth >= 160) existing.lastW = Math.round(container.clientWidth);
    } else {
      chartRegistry.set(container, { lastW: container.clientWidth >= 160 ? Math.round(container.clientWidth) : width, timer: null, fn });
      chartObserver.observe(container);
    }
  }

  function measureWidth(container, fallback, minW, maxW) {
    const raw = container && container.clientWidth ? Math.round(container.clientWidth) : fallback;
    return Math.max(minW, Math.min(maxW, raw || fallback));
  }

  function sEl(tag, attrs, text) {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null) el.setAttribute(k, String(v));
      }
    }
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function hEl(tag, attrs, children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null) continue;
        if (k === 'class') el.className = String(v);
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else el.setAttribute(k, String(v));
      }
    }
    if (Array.isArray(children)) {
      for (const c of children) {
        if (c === null || c === undefined) continue;
        el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
      }
    } else if (children !== undefined && children !== null) {
      el.textContent = String(children);
    }
    return el;
  }

  function esc(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtInrShort(val) {
    if (!Number.isFinite(val)) return '—';
    const abs = Math.abs(val);
    const sign = val < 0 ? '-' : '';
    if (abs >= 1e7) return `${sign}₹${(abs / 1e7).toFixed(2)}Cr`;
    if (abs >= 1e5) return `${sign}₹${(abs / 1e5).toFixed(1)}L`;
    if (abs >= 1e3) return `${sign}₹${(abs / 1e3).toFixed(0)}k`;
    return `${sign}₹${abs.toFixed(0)}`;
  }

  function fmtInrExact(val) {
    if (!Number.isFinite(val)) return '—';
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 0,
    }).format(val);
  }

  function positionTooltip(tooltipEl, container, clientX, clientY) {
    const rect = container.getBoundingClientRect();
    const relX = clientX - rect.left;
    const relY = clientY - rect.top;
    const tipW = tooltipEl.offsetWidth || 210;
    const tipH = tooltipEl.offsetHeight || 96;
    const flipLeft = relX > rect.width * 0.56;
    let left = flipLeft ? relX - tipW - 14 : relX + 14;
    left = Math.max(8, Math.min(rect.width - tipW - 8, left));
    let top = Math.max(8, Math.min(rect.height - tipH - 36, relY - tipH * 0.45));
    tooltipEl.style.left = `${left.toFixed(0)}px`;
    tooltipEl.style.top = `${top.toFixed(0)}px`;
  }

  /**
   * Multi-series line chart for equity / wealth / rolling-return curves with interactive crosshair.
   * series: [{ label, color, dashed?, points: [{ date, value }] }]
   * marker?: { date, label }
   */
  function renderLineChart(container, series, options) {
    const opts = options || {};
    const W = measureWidth(container, 680, 290, 780);
    const isNarrow = W < 460;
    const H = isNarrow ? 225 : (opts.height || 275);
    const pad = isNarrow ? { top: 16, right: 12, bottom: 30, left: 52 } : { top: 20, right: 20, bottom: 34, left: 66 };
    const tickFs = isNarrow ? 11.5 : 12;
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const validSeries = series.filter((s) => s.points && s.points.length >= 2);
    if (!validSeries.length) {
      container.replaceChildren(hEl('div', { class: 'micro-note' }, 'Insufficient series data to render chart.'));
      return;
    }
    registerResponsive(container, W, () => renderLineChart(container, series, options));

    let minY = Infinity;
    let maxY = -Infinity;
    for (const s of validSeries) {
      for (const pt of s.points) {
        if (Number.isFinite(pt.value)) {
          if (pt.value < minY) minY = pt.value;
          if (pt.value > maxY) maxY = pt.value;
        }
      }
    }
    if (!Number.isFinite(minY) || !Number.isFinite(maxY)) return;
    if (minY === maxY) {
      minY *= 0.9;
      maxY *= 1.1;
    }
    const yPad = (maxY - minY) * 0.08;
    const isPct = opts.format === 'pct';
    const fmtAxis = isPct ? (v) => `${(v * 100).toFixed(1)}%` : fmtInrShort;
    const fmtTip = isPct ? (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%` : fmtInrExact;
    minY = isPct ? minY - yPad : Math.max(0, minY - yPad);
    maxY = maxY + yPad;

    const xOf = (idx, len) => pad.left + (len > 1 ? (idx / (len - 1)) * plotW : 0);
    const yOf = (val) => pad.top + plotH - ((val - minY) / (maxY - minY)) * plotH;

    // Gridlines
    const yTicks = isNarrow ? 4 : 5;
    let gridSvg = '';
    for (let k = 0; k <= yTicks; k++) {
      const val = minY + (k / yTicks) * (maxY - minY);
      const y = yOf(val);
      gridSvg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-dasharray="3,3" />`;
      gridSvg += `<text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="${tickFs}" font-family="var(--font-mono)">${esc(fmtAxis(val))}</text>`;
    }

    // X-axis date ticks (use first series dates)
    const refPts = validSeries[0].points;
    const xTickCount = Math.min(isNarrow ? 3 : 5, refPts.length - 1);
    for (let k = 0; k <= xTickCount; k++) {
      const idx = Math.round((k / Math.max(1, xTickCount)) * (refPts.length - 1));
      const x = xOf(idx, refPts.length);
      const dtLabel = isNarrow ? refPts[idx].date.slice(2, 7) : refPts[idx].date.slice(0, 7);
      const anchor = k === 0 ? 'start' : k === xTickCount ? 'end' : 'middle';
      gridSvg += `<text x="${x.toFixed(1)}" y="${H - 8}" text-anchor="${anchor}" fill="var(--text-muted)" font-size="${tickFs}" font-family="var(--font-mono)">${esc(dtLabel)}</text>`;
    }

    // Optional vertical event marker (e.g. Review Switch Date)
    let markerSvg = '';
    if (opts.marker && opts.marker.date) {
      const mIdx = refPts.findIndex((p) => p.date >= opts.marker.date);
      if (mIdx >= 0) {
        const mx = xOf(mIdx, refPts.length);
        markerSvg = `
          <line x1="${mx.toFixed(1)}" y1="${pad.top}" x2="${mx.toFixed(1)}" y2="${H - pad.bottom}" stroke="var(--amber)" stroke-width="1.5" stroke-dasharray="4,3" />
          <rect x="${Math.min(W - 140, Math.max(pad.left, mx - 62)).toFixed(1)}" y="${pad.top + 4}" width="128" height="20" rx="5" fill="var(--amber-soft)" stroke="var(--amber)" />
          <text x="${Math.min(W - 76, Math.max(pad.left + 64, mx + 2)).toFixed(1)}" y="${pad.top + 17}" text-anchor="middle" fill="var(--text-primary)" font-size="10" font-weight="600">${esc(opts.marker.label)}</text>
        `;
      }
    }

    // Lines
    let pathsSvg = '';
    let focusDotsSvg = '';
    validSeries.forEach((s, si) => {
      const pts = s.points;
      const d = pts
        .map((pt, i) => `${i === 0 ? 'M' : 'L'}${xOf(i, pts.length).toFixed(1)},${yOf(pt.value).toFixed(1)}`)
        .join(' ');
      const dash = s.dashed ? 'stroke-dasharray="5,4"' : '';
      const sw = s.strokeWidth || 2.3;
      pathsSvg += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${sw}" ${dash} stroke-linejoin="round" stroke-linecap="round" />`;
      const last = pts[pts.length - 1];
      pathsSvg += `<circle cx="${xOf(pts.length - 1, pts.length).toFixed(1)}" cy="${yOf(last.value).toFixed(1)}" r="3.5" fill="${s.color}" />`;
      focusDotsSvg += `<circle class="chart-focus-dot" data-si="${si}" cx="0" cy="0" r="4.8" fill="${s.color}" stroke="var(--bg-surface)" stroke-width="2" style="display:none" />`;
    });

    const legendHtml = validSeries
      .map((s) => {
        const last = s.points[s.points.length - 1];
        return `<span class="legend-item"><span class="legend-dot" style="background:${s.color}"></span><strong>${esc(s.label)}</strong> <span class="mono">(${esc(fmtAxis(last.value))})</span></span>`;
      })
      .join('');

    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.ariaLabel || 'Wealth trajectory chart')}">
        ${gridSvg}
        ${markerSvg}
        ${pathsSvg}
        <line class="chart-crosshair" x1="0" y1="${pad.top}" x2="0" y2="${H - pad.bottom}" stroke="var(--border-strong)" stroke-width="1.2" stroke-dasharray="3,3" style="display:none" />
        ${focusDotsSvg}
        <rect class="chart-hit" x="${pad.left}" y="${pad.top}" width="${plotW}" height="${plotH}" fill="transparent" />
      </svg>
      <div class="chart-tooltip hidden" role="status" aria-live="polite"></div>
      <div class="chart-legend">${legendHtml}</div>
    `;

    // Wire interactive crosshair + live tooltip
    const svgEl = container.querySelector('svg');
    const hitEl = container.querySelector('.chart-hit');
    const crossEl = container.querySelector('.chart-crosshair');
    const dots = Array.from(container.querySelectorAll('.chart-focus-dot'));
    const tipEl = container.querySelector('.chart-tooltip');

    function showAtIndex(idx, clientX, clientY) {
      const clamped = Math.max(0, Math.min(refPts.length - 1, idx));
      const x = xOf(clamped, refPts.length);
      crossEl.setAttribute('x1', x.toFixed(1));
      crossEl.setAttribute('x2', x.toFixed(1));
      crossEl.style.display = '';

      const dt = refPts[clamped].date.slice(0, 7);
      const rows = [];
      const valsAtIdx = [];
      validSeries.forEach((s, si) => {
        const sIdx = Math.min(s.points.length - 1, Math.round((clamped / Math.max(1, refPts.length - 1)) * (s.points.length - 1)));
        const pt = s.points[sIdx];
        const dot = dots[si];
        if (pt && Number.isFinite(pt.value)) {
          const sx = xOf(sIdx, s.points.length);
          const sy = yOf(pt.value);
          dot.setAttribute('cx', sx.toFixed(1));
          dot.setAttribute('cy', sy.toFixed(1));
          dot.style.display = '';
          valsAtIdx.push(pt.value);
          rows.push(
            `<div class="ct-row"><span class="ct-lbl"><span class="legend-dot" style="background:${s.color}"></span>${esc(s.label)}</span><strong class="mono">${esc(fmtTip(pt.value))}</strong></div>`
          );
        } else if (dot) {
          dot.style.display = 'none';
        }
      });

      let diffHtml = '';
      if (validSeries.length === 2 && valsAtIdx.length === 2) {
        const diff = valsAtIdx[0] - valsAtIdx[1];
        const diffStr = isPct ? `${diff >= 0 ? '+' : ''}${(diff * 100).toFixed(2)}%` : `${diff >= 0 ? '+' : ''}${fmtInrExact(diff)}`;
        diffHtml = `<div class="ct-diff"><span>Spread</span><strong class="mono ${diff >= 0 ? 'val-pos' : 'val-neg'}">${esc(diffStr)}</strong></div>`;
      }

      tipEl.innerHTML = `<div class="ct-head">${esc(dt)}</div>${rows.join('')}${diffHtml}`;
      tipEl.classList.remove('hidden');
      if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
        positionTooltip(tipEl, container, clientX, clientY);
      }
    }

    function hideCrosshair() {
      crossEl.style.display = 'none';
      dots.forEach((d) => { d.style.display = 'none'; });
      tipEl.classList.add('hidden');
    }

    function handleMove(ev) {
      const rect = svgEl.getBoundingClientRect();
      if (!rect.width) return;
      const svgX = ((ev.clientX - rect.left) / rect.width) * W;
      const ratio = Math.max(0, Math.min(1, (svgX - pad.left) / plotW));
      const idx = Math.round(ratio * (refPts.length - 1));
      showAtIndex(idx, ev.clientX, ev.clientY);
    }

    hitEl.addEventListener('pointermove', handleMove);
    hitEl.addEventListener('pointerdown', handleMove);
    hitEl.addEventListener('pointerleave', hideCrosshair);
  }

  /**
   * Responsive Diverging Horizontal Bar Matrix for Signal Predictive Power (Spearman Rank IC).
   * Uses real HTML labels and statistics (zero SVG text clipping or overlap) paired with
   * inline SVG diverging bar tracks sharing an identical zero axis and scale across all rows.
   */
  function renderSignalIcChart(container, signalIC) {
    if (!signalIC || !signalIC.length) {
      container.replaceChildren(hEl('div', { class: 'micro-note' }, 'Need at least 4 eligible funds in category to measure cross-sectional Rank IC.'));
      return;
    }
    const maxAbs = Math.max(0.5, ...signalIC.map((s) => Math.max(Math.abs(s.avgReturnIC), Math.abs(s.avgSafetyIC))));
    const half = 100;

    const makeBar = (val, y, h, color, opacity) => {
      const w = Math.max(2, (Math.abs(val) / maxAbs) * 98);
      const x = val >= 0 ? half : half - w;
      return sEl('rect', {
        x: x.toFixed(2),
        y: String(y),
        width: w.toFixed(2),
        height: String(h),
        rx: '2.5',
        fill: color,
        opacity: opacity !== undefined ? String(opacity) : null,
      });
    };

    const axisHead = hEl('div', { class: 'ic-axis-head', 'aria-hidden': 'true' }, [
      hEl('span', { class: 'ic-axis-left' }, '← Mean-reverting'),
      hEl('span', { class: 'ic-axis-zero mono' }, '0'),
      hEl('span', { class: 'ic-axis-right' }, '+ Predictive →'),
    ]);

    const rows = signalIC.map((s) => {
      const retStr = `${s.avgReturnIC >= 0 ? '+' : ''}${s.avgReturnIC.toFixed(2)}`;
      const safStr = `${s.avgSafetyIC >= 0 ? '+' : ''}${s.avgSafetyIC.toFixed(2)}`;
      const tStr = Number.isFinite(s.icTStat) ? `t=${s.icTStat >= 0 ? '+' : ''}${s.icTStat.toFixed(1)}${s.isSignificant ? '*' : ''}` : '';
      const retColor = s.avgReturnIC >= 0 ? 'var(--accent)' : 'var(--red)';
      const safColor = s.avgSafetyIC >= 0 ? 'var(--green)' : 'var(--amber)';

      const trackSvg = sEl('svg', {
        class: 'ic-bar-svg',
        viewBox: '0 0 200 24',
        preserveAspectRatio: 'none',
        role: 'img',
        'aria-label': `${s.label}: return IC ${retStr}${tStr ? ', ' + tStr : ''}; drawdown protection IC ${safStr}`,
      });
      trackSvg.appendChild(sEl('line', {
        x1: String(half), y1: '0', x2: String(half), y2: '24',
        stroke: 'var(--border-strong)', 'stroke-width': '1.2', 'vector-effect': 'non-scaling-stroke',
      }));
      trackSvg.appendChild(makeBar(s.avgReturnIC, 3, 8, retColor));
      trackSvg.appendChild(makeBar(s.avgSafetyIC, 13, 7, safColor, 0.88));

      return hEl('div', { class: 'ic-row' }, [
        hEl('span', { class: 'ic-label' }, s.label),
        hEl('div', { class: 'ic-track' }, [trackSvg]),
        hEl('span', { class: 'ic-stat mono' }, [
          hEl('strong', { class: s.avgReturnIC >= 0 ? 'ic-val-pos' : 'ic-val-neg' }, retStr),
          tStr ? hEl('span', { class: 'ic-tstat' }, ` ${tStr}`) : null,
        ]),
      ]);
    });

    const matrix = hEl('div', {
      class: 'ic-matrix',
      role: 'region',
      'aria-label': 'Signal predictive power rank IC chart',
    }, [axisHead, ...rows]);

    const legend = hEl('div', { class: 'chart-legend' }, [
      hEl('span', { class: 'legend-item' }, [hEl('span', { class: 'legend-dot', style: { background: 'var(--accent)' } }), 'Future Return IC (+)']),
      hEl('span', { class: 'legend-item' }, [hEl('span', { class: 'legend-dot', style: { background: 'var(--red)' } }), 'Future Return IC (− Mean-Reverting)']),
      hEl('span', { class: 'legend-item' }, [hEl('span', { class: 'legend-dot', style: { background: 'var(--green)' } }), 'Future Drawdown Protection IC']),
      hEl('span', { class: 'legend-item' }, '* |t| ≥ 1.96 (adjusted for overlapping horizons)'),
    ]);

    container.replaceChildren(matrix, legend);
  }

  const SCATTER_PRESETS = {
    crash_return: {
      title: 'Process Map: Crash Loss vs. Rolling 3Y Median Return',
      tag: 'TOP-LEFT = LOWER CRASH FALL + HIGHER STEADY RETURN',
      sweetSpot: 'Sweet Spot: Lower Crash Loss + Higher Rolling Return',
      xLabel: 'Downside Capture Ratio % (Lower = Better · Click any dot for overview)',
      yLabel: 'Median Rolling 3Y CAGR',
      xName: 'Downside Capture',
      yName: 'Rolling 3Y Median',
      getX: (r) => r.metrics && r.metrics.downsideCapture,
      getY: (r) => r.metrics && r.metrics.roll3Y ? r.metrics.roll3Y.median * 100 : NaN,
      fmtX: (v) => `${v.toFixed(0)}%`,
      fmtY: (v) => `${v.toFixed(1)}%`,
      refX: 100,
      refXLabel: '100% Index',
      xClamp: [-20, 180],
    },
    sharpe_frontier: {
      title: 'Risk-Return Frontier: Volatility vs. Annualized Return',
      tag: 'TOP-LEFT = LOWER VOLATILITY + HIGHER RETURN (SHARPE)',
      sweetSpot: 'Sweet Spot: Calmer Ride + Higher Return',
      xLabel: 'Annualized Volatility % (5Y Monthly · Lower = Calmer)',
      yLabel: 'Annualized Return % (5Y)',
      xName: 'Volatility (5Y)',
      yName: 'Ann. Return (5Y)',
      getX: (r) => r.metrics && Number.isFinite(r.metrics.annVol) ? r.metrics.annVol * 100 : NaN,
      getY: (r) => r.metrics && Number.isFinite(r.metrics.annRetRiskWin) ? r.metrics.annRetRiskWin * 100 : NaN,
      fmtX: (v) => `${v.toFixed(1)}%`,
      fmtY: (v) => `${v.toFixed(1)}%`,
      xClamp: [0, 45],
    },
    capture_asym: {
      title: 'Capture Asymmetry: Downside vs. Upside Capture',
      tag: 'TOP-LEFT = FALLS LESS IN CRASHES, RISES MORE IN RALLIES',
      sweetSpot: 'Sweet Spot: Convex Asymmetry (>100% Up, <100% Down)',
      xLabel: 'Downside Capture % (Lower = Better)',
      yLabel: 'Upside Capture % (Higher = Better)',
      xName: 'Downside Capture',
      yName: 'Upside Capture',
      getX: (r) => r.metrics && r.metrics.downsideCapture,
      getY: (r) => r.metrics && r.metrics.upsideCapture,
      fmtX: (v) => `${v.toFixed(0)}%`,
      fmtY: (v) => `${v.toFixed(0)}%`,
      refX: 100,
      refXLabel: '100% Down',
      refY: 100,
      refYLabel: '100% Up',
      diagonal: true,
      xClamp: [-20, 180],
    },
    fee_alpha: {
      title: 'Fee Value Map: Direct BER vs. Jensen Alpha',
      tag: 'TOP-LEFT = LOW BASE FEE + POSITIVE RISK-ADJUSTED ALPHA',
      sweetSpot: 'Sweet Spot: Low Fee + Positive Alpha',
      xLabel: 'Direct Base Expense Ratio (BER % · Lower = Better)',
      yLabel: 'Jensen Alpha % / yr (5Y)',
      xName: 'Direct BER',
      yName: 'Jensen Alpha',
      getX: (r) => {
        if (!r.fund || r.fund.terVerified === false) return NaN;
        return r.metrics && Number.isFinite(r.metrics.feeForRank) ? r.metrics.feeForRank : r.fund.ter;
      },
      getY: (r) => r.metrics && Number.isFinite(r.metrics.jensenAlpha) ? r.metrics.jensenAlpha * 100 : NaN,
      fmtX: (v) => `${v.toFixed(2)}%`,
      fmtY: (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`,
      refY: 0,
      refYLabel: '0% Alpha',
      xClamp: [0, 2.5],
    },
    calmar_map: {
      title: 'Calmar Map: Max Drawdown Depth vs. Annualized Return',
      tag: 'TOP-LEFT = SHALLOWER PEAK-TO-TROUGH FALL + HIGHER RETURN',
      sweetSpot: 'Sweet Spot: Shallow Drawdown + Strong Return',
      xLabel: 'Max Drawdown Depth |%| (5Y Monthly · Lower = Shallower)',
      yLabel: 'Annualized Return % (5Y)',
      xName: 'Max DD (5Y)',
      yName: 'Ann. Return (5Y)',
      getX: (r) => r.metrics && Number.isFinite(r.metrics.maxDD) ? Math.abs(r.metrics.maxDD) * 100 : NaN,
      getY: (r) => r.metrics && Number.isFinite(r.metrics.annRetRiskWin) ? r.metrics.annRetRiskWin * 100 : NaN,
      fmtX: (v) => `−${v.toFixed(1)}%`,
      fmtY: (v) => `${v.toFixed(1)}%`,
      xClamp: [0, 70],
    },
    pain_return: {
      title: 'Sleep-Well Map: Ulcer Index vs. Rolling 3Y Median Return',
      tag: 'TOP-LEFT = LESS DRAWDOWN STRESS + HIGHER STEADY RETURN',
      sweetSpot: 'Sweet Spot: Low Ulcer Index + High Rolling Return',
      xLabel: 'Ulcer Index (Depth × Duration of Drawdowns · Lower = Calmer)',
      yLabel: 'Median Rolling 3Y CAGR',
      xName: 'Ulcer Index',
      yName: 'Rolling 3Y Median',
      getX: (r) => r.metrics && r.metrics.ulcerIndex,
      getY: (r) => r.metrics && r.metrics.roll3Y ? r.metrics.roll3Y.median * 100 : NaN,
      fmtX: (v) => v.toFixed(1),
      fmtY: (v) => `${v.toFixed(1)}%`,
      xClamp: [0, 35],
    },
  };

  /**
   * Configurable Scatter Plot with safe DOM builders, collision avoidance, tooltips & click-to-inspect.
   * options: { preset?, onPointClick?(code) }
   */
  function renderScatterChart(container, rows, options) {
    const opts = options || {};
    const presetKey = opts.preset && SCATTER_PRESETS[opts.preset] ? opts.preset : 'crash_return';
    const spec = SCATTER_PRESETS[presetKey];

    const pts = (rows || []).filter((r) => Number.isFinite(spec.getX(r)) && Number.isFinite(spec.getY(r)));
    if (pts.length < 2) {
      container.replaceChildren(
        hEl('div', { class: 'micro-note' }, 'Scatter plot requires at least 2 matching funds with valid metrics for these axes.')
      );
      return;
    }

    const W = measureWidth(container, 920, 290, 1080);
    const isNarrow = W < 500;
    const H = isNarrow ? 218 : 254;
    const pad = isNarrow ? { top: 10, right: 12, bottom: 24, left: 46 } : { top: 12, right: 20, bottom: 26, left: 54 };
    const tickFs = isNarrow ? 11 : 11.5;
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;
    registerResponsive(container, W, () => renderScatterChart(container, rows, options));

    const rawXs = pts.map((p) => spec.getX(p));
    const rawYs = pts.map((p) => spec.getY(p));
    const loC = spec.xClamp ? spec.xClamp[0] : -Infinity;
    const hiC = spec.xClamp ? spec.xClamp[1] : Infinity;
    const xSpan = Math.max(0.2, Math.max(...rawXs) - Math.min(...rawXs));
    const ySpan = Math.max(0.5, Math.max(...rawYs) - Math.min(...rawYs));
    let minX = Math.max(loC, Math.min(...rawXs) - xSpan * 0.08);
    let maxX = Math.min(hiC, Math.max(...rawXs) + xSpan * 0.08);
    if (Number.isFinite(spec.refX)) {
      minX = Math.min(minX, spec.refX - xSpan * 0.12);
      maxX = Math.max(maxX, spec.refX + xSpan * 0.12);
    }
    if (maxX <= minX) maxX = minX + 1;
    let minY = Math.min(...rawYs) - ySpan * 0.1;
    let maxY = Math.max(...rawYs) + ySpan * 0.1;
    if (Number.isFinite(spec.refY)) {
      minY = Math.min(minY, spec.refY - ySpan * 0.1);
      maxY = Math.max(maxY, spec.refY + ySpan * 0.1);
    }

    const xOf = (v) => pad.left + ((Math.max(minX, Math.min(maxX, v)) - minX) / (maxX - minX || 1)) * plotW;
    const yOf = (v) => pad.top + plotH - ((v - minY) / (maxY - minY || 1)) * plotH;

    const svg = sEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': spec.title });

    // Top-left sweet spot shading (callout text rendered as wrapping HTML above the SVG)
    const sweetW = Number.isFinite(spec.refX) ? Math.max(40, xOf(spec.refX) - pad.left) : plotW * 0.5;
    const sweetH = Number.isFinite(spec.refY) ? Math.max(30, yOf(spec.refY) - pad.top) : plotH * 0.5;
    svg.appendChild(sEl('rect', { x: pad.left, y: pad.top, width: sweetW.toFixed(1), height: sweetH.toFixed(1), fill: 'var(--green-soft)', opacity: '0.55' }));

    if (spec.diagonal) {
      const d0 = Math.max(minX, minY);
      const d1 = Math.min(maxX, maxY);
      if (d1 > d0) {
        svg.appendChild(sEl('line', { x1: xOf(d0).toFixed(1), y1: yOf(d0).toFixed(1), x2: xOf(d1).toFixed(1), y2: yOf(d1).toFixed(1), stroke: 'var(--border-strong)', 'stroke-dasharray': '2,4', opacity: '0.7' }));
      }
    }

    if (Number.isFinite(spec.refX)) {
      const rx = xOf(spec.refX);
      const refFlip = rx > W - pad.right - 78;
      svg.appendChild(sEl('line', { x1: rx.toFixed(1), y1: pad.top, x2: rx.toFixed(1), y2: H - pad.bottom, stroke: 'var(--border-strong)', 'stroke-dasharray': '4,3' }));
      svg.appendChild(sEl('text', { x: (refFlip ? rx - 5 : rx + 5).toFixed(1), y: H - pad.bottom - 5, 'text-anchor': refFlip ? 'end' : 'start', fill: 'var(--text-muted)', 'font-size': '10.5', 'font-family': 'var(--font-mono)' }, spec.refXLabel));
    }
    if (Number.isFinite(spec.refY)) {
      const ry = yOf(spec.refY);
      svg.appendChild(sEl('line', { x1: pad.left, y1: ry.toFixed(1), x2: W - pad.right, y2: ry.toFixed(1), stroke: 'var(--border-strong)', 'stroke-dasharray': '4,3' }));
      svg.appendChild(sEl('text', { x: W - pad.right - 4, y: (ry - 5).toFixed(1), 'text-anchor': 'end', fill: 'var(--text-muted)', 'font-size': '10.5', 'font-family': 'var(--font-mono)' }, spec.refYLabel));
    }

    const xTickSteps = isNarrow ? 3 : 5;
    for (let k = 0; k <= xTickSteps; k++) {
      const val = minX + (k / xTickSteps) * (maxX - minX);
      const x = xOf(val);
      svg.appendChild(sEl('line', { x1: x.toFixed(1), y1: pad.top, x2: x.toFixed(1), y2: H - pad.bottom, stroke: 'var(--border)', 'stroke-dasharray': '2,3', opacity: '0.65' }));
      svg.appendChild(sEl('text', { x: x.toFixed(1), y: (H - pad.bottom + 15).toFixed(1), 'text-anchor': k === xTickSteps ? 'end' : k === 0 ? 'start' : 'middle', fill: 'var(--text-muted)', 'font-size': tickFs, 'font-family': 'var(--font-mono)' }, spec.fmtX(val)));
    }
    for (let k = 0; k <= 4; k++) {
      const val = minY + (k / 4) * (maxY - minY);
      const y = yOf(val);
      svg.appendChild(sEl('line', { x1: pad.left, y1: y.toFixed(1), x2: W - pad.right, y2: y.toFixed(1), stroke: 'var(--border)', 'stroke-dasharray': '2,3' }));
      svg.appendChild(sEl('text', { x: pad.left - 7, y: (y + 4).toFixed(1), 'text-anchor': 'end', fill: 'var(--text-muted)', 'font-size': tickFs, 'font-family': 'var(--font-mono)' }, spec.fmtY(val)));
    }

    const dense = pts.length > 12;
    const coords = pts.map((p) => ({ cx: xOf(spec.getX(p)), cy: yOf(spec.getY(p)) }));
    let bestDefIdx = -1;
    let bestRetIdx = -1;
    pts.forEach((p, i) => {
      if (p.fund.status !== 'active') return;
      if (bestDefIdx === -1 || spec.getX(p) < spec.getX(pts[bestDefIdx])) bestDefIdx = i;
      if (bestRetIdx === -1 || spec.getY(p) > spec.getY(pts[bestRetIdx])) bestRetIdx = i;
    });

    const placedBoxes = [];
    if (Number.isFinite(spec.refX)) {
      const rx = xOf(spec.refX);
      const refFlip = rx > W - pad.right - 78;
      const refW = (spec.refXLabel || '').length * 6.4;
      placedBoxes.push({ x: refFlip ? rx - 5 - refW : rx + 5, y: H - pad.bottom - 18, w: refW, h: 16 });
    }
    const collidesLabel = (bx, by, bw, bh) =>
      placedBoxes.some((b) => bx < b.x + b.w + 12 && bx + bw + 12 > b.x && by < b.y + b.h + 6 && by + bh + 6 > b.y);
    const collidesDot = (bx, by, bw, bh, selfIdx) =>
      coords.some((c, j) => j !== selfIdx && c.cx >= bx - 7 && c.cx <= bx + bw + 7 && c.cy >= by - 7 && c.cy <= by + bh + 7);

    const dotsGroup = sEl('g');
    const labelsGroup = sEl('g');
    const tipEl = hEl('div', { class: 'chart-tooltip hidden', role: 'status', 'aria-live': 'polite' });

    const makeTipRow = (k, v, valCls) =>
      hEl('div', { class: 'ct-row' }, [hEl('span', null, k), hEl('strong', { class: `mono${valCls ? ' ' + valCls : ''}` }, v)]);

    pts.forEach((p, idx) => {
      const { cx, cy } = coords[idx];
      let fill = 'var(--accent)';
      if (p.fund.status !== 'active') fill = 'var(--red)';
      else if (p.fund.isIndex) fill = 'var(--green)';
      else if (p.metrics.isClosetIndexer) fill = 'var(--amber)';

      const dot = p.fund.isIndex
        ? sEl('rect', {
            class: 'scatter-dot',
            x: (cx - 5.5).toFixed(1),
            y: (cy - 5.5).toFixed(1),
            width: '11',
            height: '11',
            rx: '2',
            fill,
            'fill-opacity': '0.96',
            stroke: 'var(--bg-surface)',
            'stroke-width': '1.4',
            style: 'cursor:pointer',
          })
        : sEl('circle', {
            class: 'scatter-dot',
            cx: cx.toFixed(1),
            cy: cy.toFixed(1),
            r: '4.8',
            fill,
            'fill-opacity': '0.84',
            stroke: 'var(--bg-surface)',
            'stroke-width': '1.4',
            style: 'cursor:pointer',
          });

      const show = (ev) => {
        const xv = spec.getX(p);
        const yv = spec.getY(p);
        const hasBer = p.fund.terVerified !== false && Number.isFinite(p.fund.ber) && p.fund.ber > 0;
        const feeStr = p.fund.terVerified === false
          ? 'Unverified'
          : hasBer && Math.abs(p.fund.ter - p.fund.ber) >= 0.05
            ? `${p.fund.ber.toFixed(2)}% BER (${p.fund.ter.toFixed(2)}% TER)`
            : `${p.fund.ter.toFixed(2)}%`;
        const beatStr = p.metrics.roll3Y && Number.isFinite(p.metrics.roll3Y.beatRatePct) ? `${p.metrics.roll3Y.beatRatePct.toFixed(0)}%` : '—';
        tipEl.replaceChildren(
          hEl('div', { class: 'ct-head' }, p.fund.name),
          makeTipRow(spec.yName, spec.fmtY(yv), 'val-pos'),
          makeTipRow(spec.xName, spec.fmtX(xv)),
          makeTipRow('Roll 3Y Beat Rate', beatStr),
          makeTipRow('Direct BER / TER', feeStr)
        );
        tipEl.classList.remove('hidden');
        positionTooltip(tipEl, container, ev.clientX, ev.clientY);
      };
      dot.addEventListener('pointerenter', show);
      dot.addEventListener('pointermove', show);
      dot.addEventListener('pointerleave', () => tipEl.classList.add('hidden'));
      if (typeof opts.onPointClick === 'function') {
        dot.addEventListener('click', () => opts.onPointClick(p.fund.code));
      }
      dotsGroup.appendChild(dot);

      const shortName = p.fund.name.split(' ').slice(0, 3).join(' ');
      const flipLeft = cx > W - 175;
      const lblX = flipLeft ? cx - 10 : cx + 10;
      const anchor = flipLeft ? 'end' : 'start';
      const estW = Math.min(148, shortName.length * 6.5);
      const boxX = flipLeft ? lblX - estW : lblX;
      const boxY = cy - 8;
      let showLabel = !dense || p.fund.isIndex || idx < (isNarrow ? 1 : 3) || idx === bestDefIdx || idx === bestRetIdx;
      if (isNarrow && pts.length > 8 && !p.fund.isIndex && idx !== 0 && idx !== bestRetIdx) showLabel = false;
      if (showLabel && (boxX < pad.left + 2 || boxX + estW > W - pad.right - 2)) showLabel = false;
      if (showLabel && (collidesLabel(boxX, boxY, estW, 14) || collidesDot(boxX, boxY, estW, 14, idx))) showLabel = false;
      if (showLabel) {
        placedBoxes.push({ x: boxX, y: boxY, w: estW, h: 14 });
        labelsGroup.appendChild(sEl('text', { class: 'scatter-label', x: lblX.toFixed(1), y: (cy + 3.5).toFixed(1), 'text-anchor': anchor, fill: 'var(--text-secondary)', 'font-size': '10', style: 'pointer-events:none' }, shortName));
      }
    });
    svg.appendChild(dotsGroup);
    svg.appendChild(labelsGroup);

    const sweetEl = hEl('div', { class: 'scatter-sweetspot' }, `↖ ${spec.sweetSpot}`);
    const yLabelEl = hEl('div', { class: 'scatter-y-label' }, `${spec.yLabel} ↑`);
    const xLabelEl = hEl('div', { class: 'scatter-x-label' }, spec.xLabel);

    const legend = hEl('div', { class: 'chart-legend' }, [
      ['var(--green)', 'Direct Index Fund', true],
      ['var(--accent)', 'Active Scheme', false],
      ['var(--amber)', 'Closet Indexer Flag', false],
      ['var(--red)', 'Merged / Wound Up', false],
    ].map(([c, lbl, isSq]) => hEl('span', { class: 'legend-item' }, [
      hEl('span', { class: 'legend-dot', style: { background: c, borderRadius: isSq ? '2px' : '99px' } }),
      lbl,
    ])));

    container.replaceChildren(sweetEl, yLabelEl, svg, xLabelEl, tipEl, legend);
  }

  /**
   * Underwater Drawdown Chart (0% at top down to minDD) using strict safe DOM construction.
   * Accepts either (container, fundPts, benchPts, options) or options.series = [{ label, color, dashed?, points }].
   */
  function renderDrawdownChart(container, fundPts, benchPts, options) {
    const opts = options || {};
    const series = Array.isArray(opts.series) && opts.series.length
      ? opts.series.filter((s) => s.points && s.points.length >= 2)
      : [
          ...(fundPts && fundPts.length >= 2 ? [{ label: opts.fundLabel || 'Fund', color: 'var(--red)', fill: true, points: fundPts }] : []),
          ...(benchPts && benchPts.length >= 2 ? [{ label: opts.benchLabel || 'Benchmark', color: 'var(--text-secondary)', dashed: true, points: benchPts }] : []),
        ];

    if (!series.length) {
      container.replaceChildren(hEl('div', { class: 'micro-note' }, 'Insufficient history to draw underwater drawdown curve.'));
      return;
    }

    const W = measureWidth(container, 680, 290, 780);
    const isNarrow = W < 460;
    const H = isNarrow ? 210 : (opts.height || 240);
    const pad = isNarrow ? { top: 16, right: 12, bottom: 30, left: 46 } : { top: 18, right: 20, bottom: 34, left: 60 };
    const tickFs = isNarrow ? 11.5 : 12;
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;
    registerResponsive(container, W, () => renderDrawdownChart(container, fundPts, benchPts, options));

    let minY = -0.02;
    for (const s of series) {
      for (const pt of s.points) {
        if (Number.isFinite(pt.value) && pt.value < minY) minY = pt.value;
      }
    }
    minY = Math.max(-0.98, minY * 1.08);
    const maxY = 0;

    const xOf = (idx, len) => pad.left + (len > 1 ? (idx / (len - 1)) * plotW : 0);
    const yOf = (val) => pad.top + ((maxY - val) / (maxY - minY || 1)) * plotH;

    const svg = sEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': opts.ariaLabel || 'Underwater drawdown chart' });

    // Y gridlines (0% down to minY)
    const yTicks = 4;
    for (let k = 0; k <= yTicks; k++) {
      const val = (k / yTicks) * minY;
      const y = yOf(val);
      svg.appendChild(sEl('line', {
        x1: pad.left, y1: y.toFixed(1), x2: W - pad.right, y2: y.toFixed(1),
        stroke: k === 0 ? 'var(--border-strong)' : 'var(--border)',
        'stroke-dasharray': k === 0 ? null : '3,3',
      }));
      svg.appendChild(sEl('text', {
        x: pad.left - 8, y: (y + 4).toFixed(1), 'text-anchor': 'end',
        fill: 'var(--text-muted)', 'font-size': tickFs, 'font-family': 'var(--font-mono)',
      }, `${(val * 100).toFixed(0)}%`));
    }

    const refPts = series[0].points;
    const xTickCount = Math.min(isNarrow ? 3 : 5, refPts.length - 1);
    for (let k = 0; k <= xTickCount; k++) {
      const idx = Math.round((k / Math.max(1, xTickCount)) * (refPts.length - 1));
      svg.appendChild(sEl('text', {
        x: xOf(idx, refPts.length).toFixed(1), y: H - 8,
        'text-anchor': k === 0 ? 'start' : k === xTickCount ? 'end' : 'middle',
        fill: 'var(--text-muted)', 'font-size': tickFs, 'font-family': 'var(--font-mono)',
      }, isNarrow ? refPts[idx].date.slice(2, 7) : refPts[idx].date.slice(0, 7)));
    }

    const focusDots = [];
    series.forEach((s) => {
      const pts = s.points;
      const lineD = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${xOf(i, pts.length).toFixed(1)},${yOf(pt.value).toFixed(1)}`).join(' ');
      if (s.fill) {
        const y0 = yOf(0).toFixed(1);
        const areaD = `${lineD} L${xOf(pts.length - 1, pts.length).toFixed(1)},${y0} L${xOf(0, pts.length).toFixed(1)},${y0} Z`;
        svg.appendChild(sEl('path', { d: areaD, fill: s.color, 'fill-opacity': '0.13' }));
      }
      svg.appendChild(sEl('path', {
        d: lineD, fill: 'none', stroke: s.color, 'stroke-width': s.fill ? '2.0' : '1.7',
        'stroke-dasharray': s.dashed ? '5,4' : null, 'stroke-linejoin': 'round',
      }));
      const dot = sEl('circle', { cx: '0', cy: '0', r: '4.4', fill: s.color, stroke: 'var(--bg-surface)', 'stroke-width': '1.8', style: 'display:none' });
      focusDots.push(dot);
    });

    const crossEl = sEl('line', { x1: '0', y1: pad.top, x2: '0', y2: H - pad.bottom, stroke: 'var(--border-strong)', 'stroke-width': '1.2', 'stroke-dasharray': '3,3', style: 'display:none' });
    svg.appendChild(crossEl);
    focusDots.forEach((d) => svg.appendChild(d));
    const hitEl = sEl('rect', { x: pad.left, y: pad.top, width: plotW, height: plotH, fill: 'transparent', style: 'cursor:crosshair' });
    svg.appendChild(hitEl);

    const tipEl = hEl('div', { class: 'chart-tooltip hidden', role: 'status', 'aria-live': 'polite' });
    const legend = hEl('div', { class: 'chart-legend' }, series.map((s) => {
      const worst = Math.min(...s.points.map((p) => p.value));
      const cur = s.points[s.points.length - 1].value;
      return hEl('span', { class: 'legend-item' }, [
        hEl('span', { class: 'legend-dot', style: { background: s.color } }),
        hEl('strong', null, s.label),
        ' ',
        hEl('span', { class: 'mono' }, `(Now ${(cur * 100).toFixed(1)}% · Max ${(worst * 100).toFixed(1)}%)`),
      ]);
    }));

    container.replaceChildren(svg, tipEl, legend);

    function handleMove(ev) {
      const rect = svg.getBoundingClientRect();
      if (!rect.width) return;
      const svgX = ((ev.clientX - rect.left) / rect.width) * W;
      const ratio = Math.max(0, Math.min(1, (svgX - pad.left) / plotW));
      const idx = Math.round(ratio * (refPts.length - 1));
      const x = xOf(idx, refPts.length);
      crossEl.setAttribute('x1', x.toFixed(1));
      crossEl.setAttribute('x2', x.toFixed(1));
      crossEl.style.display = '';

      const nodes = [hEl('div', { class: 'ct-head' }, refPts[idx].date.slice(0, 7))];
      series.forEach((s, si) => {
        const sIdx = Math.min(s.points.length - 1, Math.round((idx / Math.max(1, refPts.length - 1)) * (s.points.length - 1)));
        const pt = s.points[sIdx];
        if (pt && Number.isFinite(pt.value)) {
          focusDots[si].setAttribute('cx', xOf(sIdx, s.points.length).toFixed(1));
          focusDots[si].setAttribute('cy', yOf(pt.value).toFixed(1));
          focusDots[si].style.display = '';
          nodes.push(hEl('div', { class: 'ct-row' }, [
            hEl('span', { class: 'ct-lbl' }, [hEl('span', { class: 'legend-dot', style: { background: s.color } }), s.label]),
            hEl('strong', { class: `mono ${pt.value < -0.001 ? 'val-neg' : 'val-pos'}` }, `${(pt.value * 100).toFixed(1)}%`),
          ]));
        } else {
          focusDots[si].style.display = 'none';
        }
      });
      tipEl.replaceChildren(...nodes);
      tipEl.classList.remove('hidden');
      positionTooltip(tipEl, container, ev.clientX, ev.clientY);
    }

    function hide() {
      crossEl.style.display = 'none';
      focusDots.forEach((d) => { d.style.display = 'none'; });
      tipEl.classList.add('hidden');
    }
    hitEl.addEventListener('pointermove', handleMove);
    hitEl.addEventListener('pointerdown', handleMove);
    hitEl.addEventListener('pointerleave', hide);
  }

  /**
   * Growth range chart: amount put in (dashed), typical outcome (line) and the
   * band between the 10th and 90th percentile of historical outcomes, by month,
   * with interactive crosshair & exact monthly breakdown tooltip.
   * path: [{ month, invested, p10, median, p90 }]
   */
  function renderFanChart(container, path) {
    if (!path || path.length < 2) {
      container.replaceChildren(hEl('div', { class: 'micro-note' }, 'Not enough history to draw a growth range for this timeframe.'));
      return;
    }
    const money = fmtInrShort;
    const W = measureWidth(container, 700, 280, 920);
    const isNarrow = W < 460;
    const H = isNarrow ? 210 : 238;
    const pad = isNarrow ? { top: 14, right: 12, bottom: 28, left: 48 } : { top: 16, right: 18, bottom: 32, left: 58 };
    const tickFs = isNarrow ? 11.5 : 12;
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;
    const maxM = path[path.length - 1].month;
    const maxY = Math.max(...path.map((p) => Math.max(p.p90, p.invested))) * 1.06;
    const xOf = (m) => pad.left + (m / maxM) * plotW;
    const yOf = (v) => pad.top + plotH - (v / maxY) * plotH;
    registerResponsive(container, W, () => renderFanChart(container, path));

    let svg = '';
    for (let k = 0; k <= 4; k++) {
      const val = (k / 4) * maxY;
      const y = yOf(val).toFixed(1);
      svg += `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="var(--border)" stroke-dasharray="${k === 0 ? '' : '4,4'}" />`;
      svg += `<text x="${pad.left - 8}" y="${(yOf(val) + 4).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="${tickFs}" font-family="var(--font-mono)">${esc(money(val))}</text>`;
    }
    const baseStep = maxM <= 12 ? 3 : maxM <= 36 ? 6 : maxM <= 84 ? 12 : 24;
    const tickStep = isNarrow && maxM / baseStep > 5 ? baseStep * 2 : baseStep;
    const xTicks = [];
    for (let m = 0; m <= maxM; m += tickStep) xTicks.push(m);
    if (xTicks[xTicks.length - 1] !== maxM && maxM - xTicks[xTicks.length - 1] >= tickStep * 0.45) {
      xTicks.push(maxM);
    }
    xTicks.forEach((m, i) => {
      const label = m === 0 ? 'Start' : m % 12 === 0 ? `${m / 12}Y` : `${m}M`;
      const anchor = i === 0 ? 'start' : i === xTicks.length - 1 ? 'end' : 'middle';
      svg += `<text x="${xOf(m).toFixed(1)}" y="${H - 8}" text-anchor="${anchor}" fill="var(--text-muted)" font-size="${tickFs}" font-family="var(--font-mono)">${label}</text>`;
    });

    const upper = path.map((p) => `${xOf(p.month).toFixed(1)},${yOf(p.p90).toFixed(1)}`);
    const lower = path.slice().reverse().map((p) => `${xOf(p.month).toFixed(1)},${yOf(p.p10).toFixed(1)}`);
    svg += `<polygon points="${upper.concat(lower).join(' ')}" fill="var(--accent)" fill-opacity="0.14" />`;
    const line = (key) =>
      path.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(p.month).toFixed(1)},${yOf(p[key]).toFixed(1)}`).join(' ');
    svg += `<path d="${line('invested')}" fill="none" stroke="var(--text-muted)" stroke-width="1.6" stroke-dasharray="6,4" />`;
    svg += `<path d="${line('median')}" fill="none" stroke="var(--accent)" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round" />`;

    const last = path[path.length - 1];
    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Range of historical outcomes over time">
        ${svg}
        <line class="chart-crosshair" x1="0" y1="${pad.top}" x2="0" y2="${H - pad.bottom}" stroke="var(--border-strong)" stroke-width="1.2" stroke-dasharray="3,3" style="display:none" />
        <circle class="fan-dot-p90" cx="0" cy="0" r="3.8" fill="var(--green)" stroke="var(--bg-surface)" stroke-width="1.5" style="display:none" />
        <circle class="fan-dot-med" cx="0" cy="0" r="4.8" fill="var(--accent)" stroke="var(--bg-surface)" stroke-width="2" style="display:none" />
        <circle class="fan-dot-p10" cx="0" cy="0" r="3.8" fill="var(--amber)" stroke="var(--bg-surface)" stroke-width="1.5" style="display:none" />
        <circle class="fan-dot-inv" cx="0" cy="0" r="3.6" fill="var(--text-muted)" stroke="var(--bg-surface)" stroke-width="1.5" style="display:none" />
        <rect class="chart-hit" x="${pad.left}" y="${pad.top}" width="${plotW}" height="${plotH}" fill="transparent" />
      </svg>
      <div class="chart-tooltip hidden" role="status" aria-live="polite"></div>
      <div class="chart-legend">
        <span class="legend-item"><span class="legend-dot" style="background:var(--accent)"></span><strong>Typical period</strong> <span class="mono">(${esc(money(last.median))})</span></span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--accent);opacity:0.3"></span>8 in 10 periods ended between <span class="mono">${esc(money(last.p10))} and ${esc(money(last.p90))}</span></span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--text-muted)"></span>Amount put in <span class="mono">(${esc(money(last.invested))})</span></span>
      </div>
    `;

    const svgEl = container.querySelector('svg');
    const hitEl = container.querySelector('.chart-hit');
    const crossEl = container.querySelector('.chart-crosshair');
    const dP90 = container.querySelector('.fan-dot-p90');
    const dMed = container.querySelector('.fan-dot-med');
    const dP10 = container.querySelector('.fan-dot-p10');
    const dInv = container.querySelector('.fan-dot-inv');
    const tipEl = container.querySelector('.chart-tooltip');

    function handleMove(ev) {
      const rect = svgEl.getBoundingClientRect();
      if (!rect.width) return;
      const svgX = ((ev.clientX - rect.left) / rect.width) * W;
      const ratio = Math.max(0, Math.min(1, (svgX - pad.left) / plotW));
      const idx = Math.round(ratio * (path.length - 1));
      const pt = path[idx];
      const x = xOf(pt.month);

      crossEl.setAttribute('x1', x.toFixed(1));
      crossEl.setAttribute('x2', x.toFixed(1));
      crossEl.style.display = '';
      [
        [dP90, pt.p90],
        [dMed, pt.median],
        [dP10, pt.p10],
        [dInv, pt.invested],
      ].forEach(([el, v]) => {
        el.setAttribute('cx', x.toFixed(1));
        el.setAttribute('cy', yOf(v).toFixed(1));
        el.style.display = '';
      });

      const yr = Math.floor(pt.month / 12);
      const mo = pt.month % 12;
      const timeLbl = pt.month === 0 ? 'Start (Month 0)' : yr === 0 ? `Month ${mo}` : mo === 0 ? `Year ${yr}` : `Year ${yr} · Month ${mo}`;
      tipEl.innerHTML = `
        <div class="ct-head">${esc(timeLbl)}</div>
        <div class="ct-row"><span class="ct-lbl"><span class="legend-dot" style="background:var(--green)"></span>Strong (90th %ile)</span><strong class="mono">${esc(fmtInrExact(pt.p90))}</strong></div>
        <div class="ct-row"><span class="ct-lbl"><span class="legend-dot" style="background:var(--accent)"></span>Typical (Median)</span><strong class="mono">${esc(fmtInrExact(pt.median))}</strong></div>
        <div class="ct-row"><span class="ct-lbl"><span class="legend-dot" style="background:var(--amber)"></span>Unlucky (10th %ile)</span><strong class="mono">${esc(fmtInrExact(pt.p10))}</strong></div>
        <div class="ct-diff"><span>Amount Put In</span><strong class="mono">${esc(fmtInrExact(pt.invested))}</strong></div>
      `;
      tipEl.classList.remove('hidden');
      positionTooltip(tipEl, container, ev.clientX, ev.clientY);
    }

    function hide() {
      crossEl.style.display = 'none';
      [dP90, dMed, dP10, dInv].forEach((el) => { el.style.display = 'none'; });
      tipEl.classList.add('hidden');
    }

    hitEl.addEventListener('pointermove', handleMove);
    hitEl.addEventListener('pointerdown', handleMove);
    hitEl.addEventListener('pointerleave', hide);
  }

  root.MFCharts = {
    SCATTER_PRESETS,
    fmtInrShort,
    fmtInrExact,
    renderFanChart,
    renderLineChart,
    renderDrawdownChart,
    renderSignalIcChart,
    renderScatterChart,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
