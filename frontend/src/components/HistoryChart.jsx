import { useRef, useEffect, useCallback } from 'react';

// Default colour bands (CPU %): green / orange / red.
const defaultColour = (v) =>
  v > 80 ? '#f44336' : v > 60 ? '#ff9800' : '#4caf50';

// Format a unix-second timestamp as a short time/date label
const fmtLabel = (ts, hours) => {
  const d = new Date(ts * 1000);
  if (hours <= 24) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
    + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
};

// A gap longer than this between samples (1/min) means no data: break the line.
const GAP_S = 5 * 60;

// The most x-axis intervals to draw for each range (fewer when labels don't fit).
const tickCount = (hours) => (hours <= 12 ? 6 : 8);

const NICE_STEPS = [1, 2, 5, 10, 20, 25, 50];

/**
 * Fit the y axis to the data: pad the range a little, widen it to at least
 * `minSpan`, then snap both ends to a round step. `floor`/`ceil` are limits the
 * axis never passes (0–100 for a percentage). Returns { min, max, ticks }.
 */
export function fitScale(values, { floor = -Infinity, ceil = Infinity, minSpan = 10 } = {}) {
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (!values.length || !Number.isFinite(lo) || !Number.isFinite(hi)) {
    lo = Number.isFinite(floor) ? floor : 0;
    hi = Number.isFinite(ceil) ? ceil : lo + minSpan;
  }
  const pad = Math.max((hi - lo) * 0.1, (minSpan - (hi - lo)) / 2, 0);
  lo = Math.max(floor, lo - pad);
  hi = Math.min(ceil, hi + pad);
  if (hi - lo < minSpan) {
    // One side hit its limit: take the missing room on the other side.
    if (lo === floor) hi = Math.min(ceil, lo + minSpan);
    else lo = Math.max(floor, hi - minSpan);
  }
  const step = NICE_STEPS.find((s) => (hi - lo) / s <= 5) || 50;
  const min = Math.max(floor, Math.floor(lo / step) * step);
  const max = Math.min(ceil, Math.ceil(hi / step) * step);
  const ticks = [];
  for (let t = Math.ceil(min / step) * step; t <= max; t += step) ticks.push(t);
  return { min, max, ticks };
}

/**
 * Time-series line chart on a canvas (no chart library).
 * The y axis fits itself to the samples on screen; `floor`/`ceil` bound it and
 * `minSpan` stops a flat line from being blown up into noise. `formatY` labels
 * the grid lines and `colour(v)` picks the line colour per value.
 */
export default function HistoryChart({
  samples, hours, loading,
  floor = 0, ceil = 100, minSpan = 10,
  formatY = (v) => `${v}%`, colour = defaultColour, ariaLabel,
}) {
  const canvasRef = useRef(null);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    // Resolve actual pixel dimensions (handles devicePixelRatio internally via CSS sizing)
    const W = canvas.width;
    const H = canvas.height;
    const dpr = window.devicePixelRatio || 1;

    // Drawing margins
    const ml = Math.round(34 * dpr); // left  – room for y-axis labels
    const mr = Math.round(8  * dpr); // right
    const mt = Math.round(8  * dpr); // top
    const mb = Math.round(28 * dpr); // bottom – room for x-axis labels
    const chartW = W - ml - mr;
    const chartH = H - mt - mb;

    // Clear
    ctx.clearRect(0, 0, W, H);

    // Background
    ctx.fillStyle = 'rgba(255,255,255,0.02)';
    ctx.fillRect(0, 0, W, H);

    const fontSize = Math.round(9 * dpr);
    ctx.font = `${fontSize}px system-ui, sans-serif`;

    // Scale to the samples inside the visible time range.
    const endTs = samples?.length ? samples[samples.length - 1].t : 0;
    const visible = (samples || []).filter((s) => s.t >= endTs - hours * 3600);
    const { min, max, ticks: yTicks } = fitScale(visible.map((s) => s.v), { floor, ceil, minSpan });

    const toY = (v) => mt + chartH - ((Math.min(max, Math.max(min, v)) - min) / (max - min)) * chartH;

    // --- Y axis grid lines + labels ---
    yTicks.forEach((tick) => {
      const y = toY(tick);

      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.lineWidth = dpr;
      ctx.setLineDash([3 * dpr, 4 * dpr]);
      ctx.beginPath();
      ctx.moveTo(ml, y);
      ctx.lineTo(ml + chartW, y);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = '#666680';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(formatY(tick), ml - 4 * dpr, y);
    });

    // --- Loading / empty state ---
    if (loading || !samples || samples.length === 0) {
      ctx.fillStyle = '#666680';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `${Math.round(11 * dpr)}px system-ui, sans-serif`;
      ctx.fillText(
        loading ? 'Loading…' : 'No data yet — check back in a minute',
        ml + chartW / 2,
        mt + chartH / 2
      );
      return;
    }

    // --- X axis ticks ---
    const nowTs  = samples[samples.length - 1].t;
    const spanTs = hours * 3600;
    const startTs = nowTs - spanTs;
    // Use as many ticks as fit without the labels touching. The first and
    // last label sit inside the plot, so each gap must hold 1.5 labels.
    const labelW = ctx.measureText(fmtLabel(nowTs, hours)).width + 8 * dpr;
    const ticks = Math.max(2, Math.min(tickCount(hours), Math.floor(chartW / (labelW * 1.5))));

    for (let i = 0; i <= ticks; i++) {
      const ts = startTs + (spanTs / ticks) * i;
      const x  = ml + (i / ticks) * chartW;

      ctx.strokeStyle = 'rgba(255,255,255,0.04)';
      ctx.lineWidth = dpr;
      ctx.beginPath();
      ctx.moveTo(x, mt);
      ctx.lineTo(x, mt + chartH);
      ctx.stroke();

      ctx.fillStyle = '#555570';
      // Keep the first and last label inside the plot area.
      ctx.textAlign = i === 0 ? 'left' : i === ticks ? 'right' : 'center';
      ctx.textBaseline = 'top';
      ctx.font = `${fontSize}px system-ui, sans-serif`;
      ctx.fillText(fmtLabel(ts, hours), x, mt + chartH + 6 * dpr);
    }

    // --- Line chart ---
    // Map each sample to canvas coords
    const pts = visible.map((s) => ({
      x: ml + ((s.t - startTs) / spanTs) * chartW,
      y: toY(s.v),
      v: s.v,
      t: s.t,
    }));

    // Split into runs at gaps (server down / restarting) so the chart never
    // draws a line through time with no data.
    const runs = [];
    pts.forEach((p, i) => {
      if (i === 0 || p.t - pts[i - 1].t > GAP_S) runs.push([]);
      runs[runs.length - 1].push(p);
    });

    // Filled area under the line — use a vertical gradient
    const grad = ctx.createLinearGradient(0, mt, 0, mt + chartH);
    grad.addColorStop(0,   'rgba(102,126,234,0.35)');
    grad.addColorStop(0.6, 'rgba(102,126,234,0.08)');
    grad.addColorStop(1,   'rgba(102,126,234,0.00)');

    ctx.fillStyle = grad;
    for (const run of runs) {
      if (run.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(run[0].x, mt + chartH);
      run.forEach((p) => ctx.lineTo(p.x, p.y));
      ctx.lineTo(run[run.length - 1].x, mt + chartH);
      ctx.closePath();
      ctx.fill();
    }

    // Coloured line — segment-by-segment so colour reflects the value
    ctx.lineWidth = 1.5 * dpr;
    ctx.lineJoin = 'round';
    for (const run of runs) {
      if (run.length === 1) {
        // Isolated sample between two gaps: show it as a small dot.
        ctx.fillStyle = colour(run[0].v);
        ctx.beginPath();
        ctx.arc(run[0].x, run[0].y, 1.5 * dpr, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      for (let i = 1; i < run.length; i++) {
        ctx.strokeStyle = colour(run[i].v);
        ctx.beginPath();
        ctx.moveTo(run[i - 1].x, run[i - 1].y);
        ctx.lineTo(run[i].x, run[i].y);
        ctx.stroke();
      }
    }

    // Current value dot
    const last = pts[pts.length - 1];
    ctx.beginPath();
    ctx.arc(last.x, last.y, 3 * dpr, 0, Math.PI * 2);
    ctx.fillStyle = colour(last.v);
    ctx.fill();

  }, [samples, hours, loading, floor, ceil, minSpan, formatY, colour]);

  // Re-draw whenever data or range changes
  useEffect(() => { draw(); }, [draw]);

  // Re-draw on resize (ResizeObserver avoids polling)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;

    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      const { width, height } = entry.contentRect;
      canvas.width  = Math.round(width  * dpr);
      canvas.height = Math.round(height * dpr);
      draw();
    });
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [draw]);

  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label={ariaLabel}
      style={{ width: '100%', height: '180px', display: 'block', borderRadius: '8px' }}
    />
  );
}
