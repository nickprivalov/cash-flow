// Engine-neutral chart description. Both ECharts and Chart.js renderers consume this.

export type ChartType = 'line' | 'area' | 'bar' | 'stacked-bar' | 'hbar' | 'donut';
export type ChartEngineName = 'echarts' | 'chartjs';

export interface ChartSeries {
  name: string;
  /** Cents (when format is money) or plain numbers. null = gap. */
  values: (number | null)[];
  color?: string | null;
  dashed?: boolean;
}

export interface ChartSpec {
  type: ChartType;
  labels: string[];
  series: ChartSeries[];
  format?: 'money' | 'number';
  /** For donuts: one color per label. */
  colors?: (string | null)[];
}

export interface ChartTheme {
  text: string;
  muted: string;
  grid: string;
  surface: string;
  tooltipBg: string;
  font: string;
}

export interface ChartHandle {
  update(spec: ChartSpec): void;
  resize(): void;
  destroy(): void;
}

export interface ChartEngine {
  create(el: HTMLElement, spec: ChartSpec, theme: ChartTheme, fmt: (v: number) => string, onClick: (index: number) => void): ChartHandle;
}
