import {
  Component, DestroyRef, ElementRef, Injectable, afterNextRender, computed, effect, inject, input, output, signal, viewChild,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatTooltipModule } from '@angular/material/tooltip';
import { money } from '../../core/format';
import type { ChartEngine, ChartEngineName, ChartHandle, ChartSpec, ChartTheme } from './chart-types';

const PREFS_KEY = 'cashflow.chartEngines';

/** Remembers the default chart engine and per-chart overrides (localStorage). */
@Injectable({ providedIn: 'root' })
export class ChartPrefs {
  private state = signal<{ default: ChartEngineName; charts: Record<string, ChartEngineName> }>(
    (() => {
      try {
        return { default: 'echarts', charts: {}, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') };
      } catch {
        return { default: 'echarts', charts: {} };
      }
    })(),
  );
  readonly defaultEngine = computed(() => this.state().default);

  engineFor(chartId: string): ChartEngineName {
    const s = this.state();
    return s.charts[chartId] ?? s.default;
  }
  hasOverride = (chartId: string) => chartId in this.state().charts;
  readonly overrideCount = computed(() => Object.keys(this.state().charts).length);
  clearOverrides() {
    this.save({ ...this.state(), charts: {} });
  }

  setDefault(e: ChartEngineName) {
    this.save({ ...this.state(), default: e });
  }
  setChart(chartId: string, e: ChartEngineName | null) {
    const charts = { ...this.state().charts };
    if (e) charts[chartId] = e;
    else delete charts[chartId];
    this.save({ ...this.state(), charts });
  }
  private save(s: { default: ChartEngineName; charts: Record<string, ChartEngineName> }) {
    this.state.set(s);
    localStorage.setItem(PREFS_KEY, JSON.stringify(s));
  }
}

const loaders: Record<ChartEngineName, () => Promise<ChartEngine>> = {
  echarts: () => import('./echarts-engine').then((m) => m.echartsEngine),
  chartjs: () => import('./chartjs-engine').then((m) => m.chartjsEngine),
};

function readTheme(el: HTMLElement): ChartTheme {
  const cs = getComputedStyle(el);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  return {
    text: v('--mat-sys-on-surface', '#e1e3e3'),
    muted: v('--mat-sys-on-surface-variant', '#bfc8ca'),
    grid: v('--mat-sys-outline-variant', '#3f484a'),
    surface: v('--mat-sys-surface-container', '#1d2021'),
    tooltipBg: v('--mat-sys-surface-container-highest', '#323536'),
    font: 'Roboto, sans-serif',
  };
}

/**
 * A chart card. Renders with ECharts or Chart.js (user's choice, per chart),
 * and always offers a table view so no value is hover-only.
 */
@Component({
  selector: 'app-chart',
  imports: [MatButtonModule, MatIconModule, MatMenuModule, MatTooltipModule],
  template: `
    <div class="head">
      <div class="titles">
        <div class="title">{{ title() }}</div>
        @if (subtitle()) {
          <div class="subtitle">{{ subtitle() }}</div>
        }
      </div>
      <ng-content select="[chart-actions]" />
      <button mat-icon-button [matTooltip]="showTable() ? 'Show chart' : 'Show as table'" (click)="showTable.set(!showTable())"
              [attr.aria-label]="showTable() ? 'Show chart' : 'Show as table'">
        <mat-icon>{{ showTable() ? 'insert_chart' : 'table_rows' }}</mat-icon>
      </button>
      <button mat-icon-button [matMenuTriggerFor]="engineMenu" matTooltip="Chart library" aria-label="Chart library">
        <mat-icon>tune</mat-icon>
      </button>
      <mat-menu #engineMenu="matMenu">
        <div class="menu-label" mat-menu-item disabled>Draw this chart with</div>
        <button mat-menu-item (click)="choose('echarts')">
          <mat-icon>{{ engine() === 'echarts' ? 'radio_button_checked' : 'radio_button_unchecked' }}</mat-icon>ECharts
        </button>
        <button mat-menu-item (click)="choose('chartjs')">
          <mat-icon>{{ engine() === 'chartjs' ? 'radio_button_checked' : 'radio_button_unchecked' }}</mat-icon>Chart.js
        </button>
        @if (prefs.hasOverride(chartId())) {
          <button mat-menu-item (click)="choose(null)"><mat-icon>restart_alt</mat-icon>Use default ({{ prefs.defaultEngine() === 'echarts' ? 'ECharts' : 'Chart.js' }})</button>
        }
      </mat-menu>
    </div>
    <div class="body" [style.height.px]="height()" [class.hidden]="showTable()" [class.loading]="loading()">
      <div class="canvas" #host></div>
      @if (empty()) {
        <div class="empty-chart">{{ emptyText() }}</div>
      }
    </div>
    @if (showTable()) {
      <div class="table-wrap" [style.max-height.px]="height()">
        <table>
          <thead>
            <tr>
              <th></th>
              @for (s of spec().series; track $index) {
                <th>{{ s.name }}</th>
              }
            </tr>
          </thead>
          <tbody>
            @for (label of spec().labels; track $index; let i = $index) {
              <tr>
                <td>{{ label }}</td>
                @for (s of spec().series; track $index) {
                  <td class="num">{{ s.values[i] == null ? '—' : fmt(s.values[i]!) }}</td>
                }
              </tr>
            }
          </tbody>
        </table>
      </div>
    }
  `,
  styles: `
    :host { display: block; background: var(--mat-sys-surface-container); border-radius: 16px; padding: 12px 12px 16px 16px; min-width: 0; }
    .head { display: flex; align-items: center; gap: 2px; margin-bottom: 8px; }
    .titles { flex: 1; min-width: 0; }
    .title { font: var(--mat-sys-title-medium); }
    .subtitle { font: var(--mat-sys-body-small); color: var(--mat-sys-on-surface-variant); }
    .body { position: relative; transition: opacity .2s; }
    .body.hidden { display: none; }
    .body.loading { opacity: .5; }
    .canvas { position: absolute; inset: 0; }
    .empty-chart { position: absolute; inset: 0; display: grid; place-items: center; color: var(--mat-sys-on-surface-variant); }
    .table-wrap { overflow: auto; }
    table { width: 100%; border-collapse: collapse; font: var(--mat-sys-body-small); }
    th, td { padding: 6px 8px; text-align: left; border-bottom: 1px solid var(--mat-sys-outline-variant); }
    th { color: var(--mat-sys-on-surface-variant); font-weight: 500; position: sticky; top: 0; background: var(--mat-sys-surface-container); }
    td.num, th:not(:first-child) { text-align: right; font-variant-numeric: tabular-nums; }
    .menu-label { font: var(--mat-sys-label-small); }
  `,
})
export class ChartCard {
  readonly chartId = input.required<string>();
  readonly title = input.required<string>();
  readonly subtitle = input<string>('');
  readonly spec = input.required<ChartSpec>();
  readonly height = input(260);
  readonly loading = input(false);
  readonly emptyText = input('No data for this range yet.');
  /** Index of the clicked label (bar, slice or point). */
  readonly pick = output<number>();

  protected prefs = inject(ChartPrefs);
  protected engine = computed(() => this.prefs.engineFor(this.chartId()));
  protected showTable = signal(false);
  protected empty = computed(() => {
    const s = this.spec();
    return !s.labels.length || s.series.every((x) => x.values.every((v) => !v));
  });
  private host = viewChild.required<ElementRef<HTMLElement>>('host');
  private handle: ChartHandle | null = null;
  private renderedEngine: ChartEngineName | null = null;
  private ready = signal(false);
  private generation = 0;

  protected fmt = (v: number) => (this.spec().format === 'number' ? v.toLocaleString() : money(v, { whole: true }));

  constructor() {
    const el = inject(ElementRef<HTMLElement>).nativeElement as HTMLElement;
    afterNextRender(() => this.ready.set(true));
    const ro = new ResizeObserver(() => this.handle?.resize());
    afterNextRender(() => ro.observe(this.host().nativeElement));
    inject(DestroyRef).onDestroy(() => {
      ro.disconnect();
      this.handle?.destroy();
    });
    effect(() => {
      if (!this.ready()) return;
      const spec = this.spec();
      const engine = this.engine();
      const hidden = this.showTable();
      if (hidden) return;
      void this.render(el, spec, engine);
    });
  }

  private async render(el: HTMLElement, spec: ChartSpec, engine: ChartEngineName) {
    const gen = ++this.generation;
    if (this.handle && this.renderedEngine === engine) {
      this.handle.update(spec);
      return;
    }
    const impl = await loaders[engine]();
    if (gen !== this.generation) return; // a newer render started meanwhile
    this.handle?.destroy();
    this.handle = impl.create(this.host().nativeElement, spec, readTheme(el), this.fmt, (i) => this.pick.emit(i));
    this.renderedEngine = engine;
  }

  protected choose(e: ChartEngineName | null) {
    this.prefs.setChart(this.chartId(), e);
  }
}
