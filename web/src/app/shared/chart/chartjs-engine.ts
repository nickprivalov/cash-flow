// Chart.js renderer (lazy-loaded).
import {
  ArcElement, BarController, BarElement, CategoryScale, Chart, DoughnutController, Filler, Legend, LinearScale,
  LineController, LineElement, PointElement, Tooltip, type ChartConfiguration,
} from 'chart.js';
import { OTHER_COLOR, PALETTE, money } from '../../core/format';
import type { ChartEngine, ChartSpec, ChartTheme } from './chart-types';

Chart.register(ArcElement, BarController, BarElement, CategoryScale, DoughnutController, Filler, Legend, LinearScale,
  LineController, LineElement, PointElement, Tooltip);

const color = (c: string | null | undefined, i: number) => c ?? PALETTE[i] ?? OTHER_COLOR;

function config(spec: ChartSpec, t: ChartTheme, fmt: (v: number) => string, onClick: (i: number) => void): ChartConfiguration {
  const font = { family: t.font, size: 12 };
  const tooltip = {
    backgroundColor: t.tooltipBg,
    borderColor: t.grid,
    borderWidth: 1,
    titleColor: t.text,
    bodyColor: t.text,
    titleFont: font,
    bodyFont: font,
    callbacks: {
      label: (ctx: { dataset: { label?: string }; parsed: number | { x: number; y: number }; label: string }) => {
        const v = typeof ctx.parsed === 'number' ? ctx.parsed : spec.type === 'hbar' ? ctx.parsed.x : ctx.parsed.y;
        const name = spec.type === 'donut' ? ctx.label : ctx.dataset.label ?? '';
        return ` ${fmt(v)}  ${name}`;
      },
    },
  };
  const legend = { display: spec.series.length >= 2 || spec.type === 'donut', position: spec.type === 'donut' ? 'right' : 'top', align: 'start',
    labels: { color: t.muted, font, boxWidth: 12, boxHeight: 12, useBorderRadius: true, borderRadius: 3 } } as const;
  const click = (_: unknown, els: { index: number }[]) => els.length && onClick(els[0].index);

  if (spec.type === 'donut') {
    return {
      type: 'doughnut',
      data: {
        labels: spec.labels,
        datasets: [{ data: (spec.series[0]?.values ?? []).map((v) => v ?? 0), backgroundColor: spec.labels.map((_, i) => color(spec.colors?.[i], i)),
          borderColor: t.surface, borderWidth: 2, borderRadius: 4, hoverOffset: 6 }],
      },
      options: { responsive: true, maintainAspectRatio: false, cutout: '62%', onClick: click, plugins: { legend, tooltip: tooltip as never } } as never,
    };
  }

  const horizontal = spec.type === 'hbar';
  const isBar = spec.type === 'bar' || spec.type === 'stacked-bar' || horizontal;
  const stacked = spec.type === 'stacked-bar';
  const grid = { color: t.grid };
  const valueAxis = { stacked, ticks: { color: t.muted, font, callback: (v: string | number) => (spec.format === 'number' ? Intl.NumberFormat('en-US', { notation: 'compact' }).format(Number(v)) : money(Number(v), { compact: true })) }, grid, border: { display: false } };
  const catAxis = { stacked, ticks: { color: t.muted, font }, grid: { display: false }, border: { color: t.grid } };
  return {
    type: isBar ? 'bar' : 'line',
    data: {
      labels: spec.labels,
      datasets: spec.series.map((s, i) => {
        const c = color(s.color, i);
        return isBar
          ? { label: s.name, data: s.values, backgroundColor: c, borderRadius: 4, borderSkipped: stacked && i < spec.series.length - 1 ? true : 'start',
              borderColor: t.surface, borderWidth: stacked ? 1 : 0, maxBarThickness: 28 }
          : { label: s.name, data: s.values, borderColor: c, backgroundColor: c + '1f', borderWidth: 2, borderDash: s.dashed ? [6, 4] : [],
              pointRadius: spec.labels.length <= 1 ? 4 : 0, pointHoverRadius: 4, fill: spec.type === 'area' && i === 0, tension: 0, spanGaps: false };
      }) as never,
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      indexAxis: horizontal ? 'y' : 'x',
      interaction: { mode: 'index', intersect: false },
      onClick: click,
      scales: horizontal ? { x: valueAxis, y: catAxis } : { x: catAxis, y: valueAxis },
      plugins: { legend, tooltip: tooltip as never },
    },
  };
}

export const chartjsEngine: ChartEngine = {
  create(el, spec, theme, fmt, onClick) {
    const canvas = document.createElement('canvas');
    el.appendChild(canvas);
    let chart = new Chart(canvas, config(spec, theme, fmt, onClick));
    return {
      update: (s) => {
        chart.destroy();
        chart = new Chart(canvas, config(s, theme, fmt, onClick));
      },
      resize: () => chart.resize(),
      destroy: () => {
        chart.destroy();
        canvas.remove();
      },
    };
  },
};
