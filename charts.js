/**
 * FundScope India — Zero-Dependency Crisp SVG Charting Library (window.MFCharts)
 */
(function (root) {
  'use strict';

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

  /**
   * Multi-series line chart for equity / wealth curves.
   * series: [{ label, color, dashed?, points: [{ date, value }] }]
   * marker?: { date, label }
   */
  function renderLineChart(container, series, options) {
    const opts = options || {};
    const W = 680;
    const H = 290;
    const pad = { top: 20, right: 20, bottom: 36, left: 66 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const validSeries = series.filter((s) => s.points && s.points.length >= 2);
    if (!validSeries.length) {
      container.innerHTML = '<div class="micro-note">Insufficient series data to render chart.</div>';
      return;
    }

    let minY = Infinity;
    let maxY = -Infinity;
    const maxLen = Math.max(...validSeries.map((s) => s.points.length));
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
    const fmtVal = isPct ? (v) => `${(v * 100).toFixed(1)}%` : fmtInrShort;
    minY = isPct ? minY - yPad : Math.max(0, minY - yPad);
    maxY = maxY + yPad;

    const xOf = (idx, len) => pad.left + (len > 1 ? (idx / (len - 1)) * plotW : 0);
    const yOf = (val) => pad.top + plotH - ((val - minY) / (maxY - minY)) * plotH;

    // Gridlines
    const yTicks = 5;
    let gridSvg = '';
    for (let k = 0; k <= yTicks; k++) {
      const val = minY + (k / yTicks) * (maxY - minY);
      const y = yOf(val);
      gridSvg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-dasharray="3,3" />`;
      gridSvg += `<text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">${esc(fmtVal(val))}</text>`;
    }

    // X-axis date ticks (use first series dates)
    const refPts = validSeries[0].points;
    const xTickCount = Math.min(5, refPts.length - 1);
    for (let k = 0; k <= xTickCount; k++) {
      const idx = Math.round((k / Math.max(1, xTickCount)) * (refPts.length - 1));
      const x = xOf(idx, refPts.length);
      const dtLabel = refPts[idx].date.slice(0, 7);
      gridSvg += `<text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="${k === xTickCount ? 'end' : 'middle'}" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">${esc(dtLabel)}</text>`;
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
    for (const s of validSeries) {
      const pts = s.points;
      const d = pts
        .map((pt, i) => `${i === 0 ? 'M' : 'L'}${xOf(i, pts.length).toFixed(1)},${yOf(pt.value).toFixed(1)}`)
        .join(' ');
      const dash = s.dashed ? 'stroke-dasharray="5,4"' : '';
      const sw = s.strokeWidth || 2.3;
      pathsSvg += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${sw}" ${dash} stroke-linejoin="round" stroke-linecap="round" />`;
      const last = pts[pts.length - 1];
      pathsSvg += `<circle cx="${xOf(pts.length - 1, pts.length).toFixed(1)}" cy="${yOf(last.value).toFixed(1)}" r="3.5" fill="${s.color}" />`;
    }

    const legendHtml = validSeries
      .map((s) => {
        const last = s.points[s.points.length - 1];
        return `<span class="legend-item"><span class="legend-dot" style="background:${s.color}"></span><strong>${esc(s.label)}</strong> <span class="mono">(${esc(fmtVal(last.value))})</span></span>`;
      })
      .join('');

    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.ariaLabel || 'Wealth trajectory chart')}">
        ${gridSvg}
        ${markerSvg}
        ${pathsSvg}
      </svg>
      <div class="chart-legend">${legendHtml}</div>
    `;
  }

  /**
   * Diverging Horizontal Bar Chart for Signal Predictive Power (Spearman Rank IC)
   */
  function renderSignalIcChart(container, signalIC) {
    if (!signalIC || !signalIC.length) {
      container.innerHTML = '<div class="micro-note">Need at least 4 eligible funds in category to measure cross-sectional Rank IC.</div>';
      return;
    }
    const W = 620;
    const rowH = 34;
    const pad = { top: 26, right: 24, bottom: 24, left: 168 };
    const H = pad.top + pad.bottom + signalIC.length * rowH;
    const plotW = W - pad.left - pad.right;
    const midX = pad.left + plotW * 0.5;
    const maxAbs = Math.max(0.5, ...signalIC.map((s) => Math.max(Math.abs(s.avgReturnIC), Math.abs(s.avgSafetyIC))));

    const xOf = (v) => midX + (v / maxAbs) * (plotW * 0.48);

    let svg = `
      <line x1="${midX.toFixed(1)}" y1="${pad.top - 8}" x2="${midX.toFixed(1)}" y2="${H - pad.bottom}" stroke="var(--border-strong)" stroke-width="1.2" />
      <text x="${midX.toFixed(1)}" y="14" text-anchor="middle" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">0.0 (No Signal)</text>
      <text x="${(pad.left + plotW).toFixed(1)}" y="14" text-anchor="end" fill="var(--green)" font-size="10.5" font-weight="600">+ Predictive →</text>
      <text x="${pad.left}" y="14" text-anchor="start" fill="var(--red)" font-size="10.5" font-weight="600">← Mean-Reverting</text>
    `;

    signalIC.forEach((s, i) => {
      const yBase = pad.top + i * rowH;
      const retX = xOf(s.avgReturnIC);
      const safX = xOf(s.avgSafetyIC);

      const rx1 = Math.min(midX, retX);
      const rw = Math.max(2, Math.abs(retX - midX));
      const sx1 = Math.min(midX, safX);
      const sw = Math.max(2, Math.abs(safX - midX));

      const retColor = s.avgReturnIC >= 0 ? 'var(--accent)' : 'var(--red)';
      const safColor = s.avgSafetyIC >= 0 ? 'var(--green)' : 'var(--amber)';

      svg += `
        <text x="${pad.left - 10}" y="${(yBase + 16).toFixed(1)}" text-anchor="end" fill="var(--text-primary)" font-size="11.5" font-weight="500">${esc(s.label)}</text>
        <rect x="${rx1.toFixed(1)}" y="${(yBase + 4).toFixed(1)}" width="${rw.toFixed(1)}" height="9" rx="3" fill="${retColor}" />
        <rect x="${sx1.toFixed(1)}" y="${(yBase + 15).toFixed(1)}" width="${sw.toFixed(1)}" height="8" rx="3" fill="${safColor}" opacity="0.85" />
        <text x="${(s.avgReturnIC >= 0 ? retX + 4 : retX - 4).toFixed(1)}" y="${(yBase + 12).toFixed(1)}" text-anchor="${s.avgReturnIC >= 0 ? 'start' : 'end'}" fill="var(--text-muted)" font-size="9.5" font-family="var(--font-mono)">${s.avgReturnIC >= 0 ? '+' : ''}${s.avgReturnIC.toFixed(2)}</text>
      `;
    });

    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Signal predictive power rank IC chart">
        ${svg}
      </svg>
      <div class="chart-legend">
        <span class="legend-item"><span class="legend-dot" style="background:var(--accent)"></span>Future Return IC (+)</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--red)"></span>Future Return IC (− Mean-Reverting)</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--green)"></span>Future Drawdown Protection IC</span>
      </div>
    `;
  }

  /**
   * Scatter Plot: Downside Capture (X, lower is better) vs Rolling 3Y Median Return (Y, higher is better)
   */
  function renderScatterChart(container, rows) {
    const pts = rows.filter(
      (r) =>
        r.metrics &&
        Number.isFinite(r.metrics.downsideCapture) &&
        r.metrics.roll3Y &&
        Number.isFinite(r.metrics.roll3Y.median)
    );
    if (pts.length < 2) {
      container.innerHTML = '<div class="micro-note">Scatter plot requires at least 2 funds with 3+ years of history and downside capture metrics.</div>';
      return;
    }

    const W = 920;
    const H = 260;
    const pad = { top: 24, right: 30, bottom: 38, left: 62 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const xs = pts.map((p) => p.metrics.downsideCapture);
    const ys = pts.map((p) => p.metrics.roll3Y.median * 100);
    const minX = Math.min(60, Math.min(...xs) - 8);
    const maxX = Math.max(115, Math.max(...xs) + 8);
    const minY = Math.min(...ys) - 2;
    const maxY = Math.max(...ys) + 2;

    const xOf = (v) => pad.left + ((v - minX) / (maxX - minX || 1)) * plotW;
    const yOf = (v) => pad.top + plotH - ((v - minY) / (maxY - minY || 1)) * plotH;

    // 100% Downside Capture vertical reference line
    const x100 = xOf(100);
    let svg = `
      <rect x="${pad.left}" y="${pad.top}" width="${Math.max(0, x100 - pad.left).toFixed(1)}" height="${(plotH * 0.5).toFixed(1)}" fill="var(--green-soft)" opacity="0.45" />
      <text x="${pad.left + 8}" y="${pad.top + 15}" fill="var(--green)" font-size="10.5" font-weight="650">Sweet Spot: Lower Crash Loss + Higher Rolling Return</text>
      <line x1="${x100.toFixed(1)}" y1="${pad.top}" x2="${x100.toFixed(1)}" y2="${H - pad.bottom}" stroke="var(--border-strong)" stroke-dasharray="4,3" />
      <text x="${(x100 + 4).toFixed(1)}" y="${H - pad.bottom - 5}" fill="var(--text-muted)" font-size="10" font-family="var(--font-mono)">100% Benchmark Downside</text>
    `;

    // Horizontal gridlines
    for (let k = 0; k <= 4; k++) {
      const val = minY + (k / 4) * (maxY - minY);
      const y = yOf(val);
      svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-dasharray="2,3" />`;
      svg += `<text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">${val.toFixed(1)}%</text>`;
    }

    // Axis titles
    svg += `<text x="${(pad.left + plotW / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--text-muted)" font-size="11">Downside Capture Ratio % (Lower = Better Crash Protection)</text>`;
    svg += `<text x="14" y="${(pad.top + plotH / 2).toFixed(1)}" text-anchor="middle" transform="rotate(-90 14 ${(pad.top + plotH / 2).toFixed(1)})" fill="var(--text-muted)" font-size="11">Median Rolling 3Y CAGR</text>`;

    // Points — when a category has >14 schemes, label only Index + top 5 ranked dots to prevent text clutter (all dots retain hover tooltips)
    const dense = pts.length > 14;
    pts.forEach((p, idx) => {
      const cx = xOf(p.metrics.downsideCapture);
      const cy = yOf(p.metrics.roll3Y.median * 100);
      let fill = 'var(--accent)';
      if (p.fund.status !== 'active') fill = 'var(--red)';
      else if (p.fund.isIndex) fill = 'var(--green)';
      else if (p.metrics.isClosetIndexer) fill = 'var(--amber)';

      const shortName = p.fund.name.split(' ').slice(0, 3).join(' ');
      const flipLeft = cx > W - 165;
      const lblX = flipLeft ? cx - 9 : cx + 9;
      const anchor = flipLeft ? 'end' : 'start';
      const showLabel = !dense || p.fund.isIndex || idx < 5;
      svg += `
        <g>
          <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${p.fund.isIndex ? 6.5 : 5}" fill="${fill}" stroke="var(--bg-surface)" stroke-width="1.4">
            <title>${esc(p.fund.name)} | Downside Capture: ${p.metrics.downsideCapture.toFixed(0)}% | Median 3Y: ${(p.metrics.roll3Y.median * 100).toFixed(1)}% | TER: ${p.fund.terVerified === false ? 'Unverified' : p.fund.ter + '%'}</title>
          </circle>
          ${showLabel ? `<text x="${lblX.toFixed(1)}" y="${(cy + 3.5).toFixed(1)}" text-anchor="${anchor}" fill="var(--text-secondary)" font-size="10">${esc(shortName)}</text>` : ''}
        </g>
      `;
    });

    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Downside capture vs rolling 3Y return scatter plot">
        ${svg}
      </svg>
      <div class="chart-legend">
        <span class="legend-item"><span class="legend-dot" style="background:var(--green)"></span>Direct Index Fund</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--accent)"></span>Active Scheme</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--amber)"></span>Closet Indexer Flag</span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--red)"></span>Merged / Wound Up</span>
      </div>
    `;
  }

  /**
   * Growth range chart: amount put in (dashed), typical outcome (line) and the
   * band between the 10th and 90th percentile of historical outcomes, by month.
   * path: [{ month, invested, p10, median, p90 }]
   */
  function renderFanChart(container, path) {
    if (!path || path.length < 2) {
      container.innerHTML = '<div class="micro-note">Not enough history to draw a growth range for this timeframe.</div>';
      return;
    }
    const money = fmtInrShort;
    const W = 920;
    const H = 280;
    const pad = { top: 16, right: 24, bottom: 34, left: 66 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;
    const maxM = path[path.length - 1].month;
    const maxY = Math.max(...path.map((p) => Math.max(p.p90, p.invested))) * 1.06;
    const xOf = (m) => pad.left + (m / maxM) * plotW;
    const yOf = (v) => pad.top + plotH - (v / maxY) * plotH;

    let svg = '';
    for (let k = 0; k <= 4; k++) {
      const val = (k / 4) * maxY;
      const y = yOf(val).toFixed(1);
      svg += `<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="var(--border)" stroke-dasharray="3,3" />`;
      svg += `<text x="${pad.left - 8}" y="${(yOf(val) + 4).toFixed(1)}" text-anchor="end" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">${esc(money(val))}</text>`;
    }
    const tickStep = maxM <= 12 ? 3 : maxM <= 36 ? 6 : maxM <= 84 ? 12 : 24;
    for (let m = 0; m <= maxM; m += tickStep) {
      const label = m === 0 ? 'Start' : m % 12 === 0 ? `${m / 12}Y` : `${m}M`;
      svg += `<text x="${xOf(m).toFixed(1)}" y="${H - 10}" text-anchor="middle" fill="var(--text-muted)" font-size="10.5" font-family="var(--font-mono)">${label}</text>`;
    }

    const upper = path.map((p) => `${xOf(p.month).toFixed(1)},${yOf(p.p90).toFixed(1)}`);
    const lower = path.slice().reverse().map((p) => `${xOf(p.month).toFixed(1)},${yOf(p.p10).toFixed(1)}`);
    svg += `<polygon points="${upper.concat(lower).join(' ')}" fill="var(--accent)" fill-opacity="0.12" />`;
    const line = (key) =>
      path.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(p.month).toFixed(1)},${yOf(p[key]).toFixed(1)}`).join(' ');
    svg += `<path d="${line('invested')}" fill="none" stroke="var(--text-muted)" stroke-width="1.6" stroke-dasharray="5,4" />`;
    svg += `<path d="${line('median')}" fill="none" stroke="var(--accent)" stroke-width="2.3" stroke-linejoin="round" />`;

    const last = path[path.length - 1];
    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Range of historical outcomes over time">${svg}</svg>
      <div class="chart-legend">
        <span class="legend-item"><span class="legend-dot" style="background:var(--accent)"></span><strong>Typical period</strong> <span class="mono">(${esc(money(last.median))})</span></span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--accent);opacity:0.3"></span>8 in 10 periods ended between <span class="mono">${esc(money(last.p10))} and ${esc(money(last.p90))}</span></span>
        <span class="legend-item"><span class="legend-dot" style="background:var(--text-muted)"></span>Amount put in <span class="mono">(${esc(money(last.invested))})</span></span>
      </div>
    `;
  }

  root.MFCharts = {
    fmtInrShort,
    renderFanChart,
    renderLineChart,
    renderSignalIcChart,
    renderScatterChart,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
