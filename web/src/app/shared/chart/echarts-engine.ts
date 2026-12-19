// ECharts renderer (lazy-loaded). Only the pieces we use are registered, to keep the chunk small.
import { BarChart, LineChart, PieChart } from 'echarts/charts';
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import * as echarts from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { OTHER_COLOR, PALETTE, money } from '../../core/format';
import type { ChartEngine, ChartSpec, ChartTheme } from './chart-types';

echarts.use([LineChart, BarChart, PieChart, GridComponent, TooltipComponent, LegendComponent, CanvasRenderer]);

const color = (c: string | null | undefined, i: number) => c ?? PALETTE[i] ?? OTHER_COLOR;
/** Short axis ticks ($12K) so they never collide; tooltips and the table keep full values. */
const axisLabel = (spec: ChartSpec, v: number) =>
  spec.format === 'number' ? Intl.NumberFormat('en-US', { notation: 'compact' }).format(v) : money(v, { compact: true });

function options(spec: ChartSpec, t: ChartTheme, fmt: (v: number) => string): echarts.EChartsCoreOption {
  const text = { color: t.muted, fontFamily: t.font, fontSize: 12 };
  const tooltip = {
    backgroundColor: t.tooltipBg,
    borderColor: t.grid,
    textStyle: { color: t.text, fontFamily: t.font },
    valueFormatter: (v: unknown) => (typeof v === 'number' ? fmt(v) : '—'),
  };
  const legend = spec.series.length >= 2 ? { top: 0, left: 0, textStyle: text, icon: 'roundRect', itemWidth: 12, itemHeight: 12 } : undefined;

  if (spec.type === 'donut') {
    const s = spec.series[0];
    return {
      tooltip: { ...tooltip, trigger: 'item' },
      legend: {
        type: 'scroll', orient: 'vertical', right: 0, top: 'middle', icon: 'roundRect', itemWidth: 12, itemHeight: 12,
        textStyle: { ...text, width: 110, overflow: 'truncate' },
      },
      series: [
        {
          type: 'pie',
          radius: ['48%', '72%'],
          center: ['32%', '50%'],
          itemStyle: { borderColor: t.surface, borderWidth: 2, borderRadius: 4 },
          label: { show: false },
          emphasis: { scale: true, scaleSize: 4 },
          data: spec.labels.map((name, i) => ({ name, value: s?.values[i] ?? 0, itemStyle: { color: color(spec.colors?.[i], i) } })),
        },
      ],
    };
  }

  const horizontal = spec.type === 'hbar';
  const isBar = spec.type === 'bar' || spec.type === 'stacked-bar' || horizontal;
  const stacked = spec.type === 'stacked-bar';
  const cat = { type: 'category', data: spec.labels, axisLabel: text, axisLine: { lineStyle: { color: t.grid } }, axisTick: { show: false } };
  const val = {
    type: 'value',
    axisLabel: { ...text, formatter: (v: number) => axisLabel(spec, v) },
    splitLine: { lineStyle: { color: t.grid, opacity: 0.5 } },
  };
  return {
    grid: { left: 8, right: 16, top: legend ? 36 : 12, bottom: 8, containLabel: true },
    tooltip: { ...tooltip, trigger: 'axis', axisPointer: { type: isBar ? 'shadow' : 'line', lineStyle: { color: t.muted } } },
    legend,
    xAxis: horizontal ? val : cat,
    yAxis: horizontal ? { ...cat, inverse: true } : val,
    series: spec.series.map((s, i) => {
      const c = color(s.color, i);
      if (isBar) {
        const last = i === spec.series.length - 1;
        const radius = horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0];
        return {
          name: s.name,
          type: 'bar',
          stack: stacked ? 'total' : undefined,
          data: s.values,
          barMaxWidth: 28,
          itemStyle: { color: c, borderRadius: !stacked || last ? radius : 0, borderColor: t.surface, borderWidth: stacked ? 1 : 0 },
          emphasis: { focus: 'series' },
        };
      }
      return {
        name: s.name,
        type: 'line',
        data: s.values,
        smooth: false,
        showSymbol: spec.labels.length <= 1,
        symbolSize: 8,
        lineStyle: { width: 2, type: s.dashed ? 'dashed' : 'solid', color: c },
        itemStyle: { color: c },
        areaStyle: spec.type === 'area' && i === 0 ? { color: c, opacity: 0.12 } : undefined,
        connectNulls: false,
      };
    }),
  };
}

export const echartsEngine: ChartEngine = {
  create(el, spec, theme, fmt, onClick) {
    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    chart.setOption(options(spec, theme, fmt));
    chart.on('click', (p) => onClick((p as { dataIndex: number }).dataIndex));
    return {
      update: (s) => chart.setOption(options(s, theme, fmt), { notMerge: true }),
      resize: () => chart.resize(),
      destroy: () => chart.dispose(),
    };
  },
};
