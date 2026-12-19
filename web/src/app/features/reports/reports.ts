import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { Router } from '@angular/router';
import { Api } from '../../core/api';
import { MoneyPipe, OTHER_COLOR, PALETTE, UNCATEGORIZED_COLOR, fmtMonthShort, monthStartISO, todayISO } from '../../core/format';
import type { CashFlowMonth, CategoryAmount, CategoryTrend, MoneylineAmount, NetWorthPoint } from '../../core/models';
import { Session } from '../../core/session';
import { ChartCard } from '../../shared/chart/chart';
import type { ChartSpec } from '../../shared/chart/chart-types';

type Range = '1m' | '3m' | '6m' | '12m' | 'ytd' | 'custom';
const MAX_SLICES = 7;

/** Folds everything past the top N into "Other" so a chart never needs a 9th hue. */
function fold(items: { name: string; amountCents: number; color: string | null; categoryId?: string | null }[]) {
  const top = items.slice(0, MAX_SLICES);
  const rest = items.slice(MAX_SLICES).reduce((s, c) => s + c.amountCents, 0);
  const labels = top.map((c) => c.name);
  const values = top.map((c) => c.amountCents);
  const colors = top.map((c, i) => (c.categoryId === null ? UNCATEGORIZED_COLOR : (c.color ?? PALETTE[i % PALETTE.length])));
  if (rest > 0) {
    labels.push('Other');
    values.push(rest);
    colors.push(OTHER_COLOR);
  }
  return { labels, values, colors };
}

@Component({
  selector: 'app-reports',
  imports: [FormsModule, MoneyPipe, ChartCard, MatButtonToggleModule, MatFormFieldModule, MatInputModule, MatSelectModule],
  template: `
    <div class="page">
      <div class="page-header"><h1>Reports</h1><span class="muted">{{ session.viewLabel() }}</span></div>
      <div class="filters row wrap">
        <mat-button-toggle-group [value]="range()" (change)="setRange($event.value)" aria-label="Date range" hideSingleSelectionIndicator>
          <mat-button-toggle value="1m">This month</mat-button-toggle>
          <mat-button-toggle value="3m">3 mo</mat-button-toggle>
          <mat-button-toggle value="6m">6 mo</mat-button-toggle>
          <mat-button-toggle value="12m">12 mo</mat-button-toggle>
          <mat-button-toggle value="ytd">Year to date</mat-button-toggle>
          <mat-button-toggle value="custom">Custom</mat-button-toggle>
        </mat-button-toggle-group>
        @if (range() === 'custom') {
          <mat-form-field subscriptSizing="dynamic"><mat-label>From</mat-label>
            <input matInput type="date" [ngModel]="from()" (ngModelChange)="from.set($event)" /></mat-form-field>
          <mat-form-field subscriptSizing="dynamic"><mat-label>To</mat-label>
            <input matInput type="date" [ngModel]="to()" (ngModelChange)="to.set($event)" /></mat-form-field>
        }
      </div>

      <div class="stats">
        <div class="stat"><div class="label">Money in</div><div class="value pos">{{ totals().income | money: 'whole' }}</div></div>
        <div class="stat"><div class="label">Money out</div><div class="value">{{ totals().expense | money: 'whole' }}</div></div>
        <div class="stat"><div class="label">Net</div><div class="value" [class.neg]="totals().income - totals().expense < 0">
          {{ totals().income - totals().expense | money: 'whole' }}</div>
          <div class="hint">{{ savingsRate() }}</div></div>
      </div>

      <div class="grid">
        <app-chart chartId="rep-spending" [title]="parent() ? parent()!.name + ' breakdown' : 'Spending by category'"
                   [subtitle]="parent() ? 'Click a slice for its transactions' : 'Click a slice to drill in'" [spec]="spendSpec()" (pick)="pickCategory($event)">
          @if (parent()) { <button chart-actions class="back" (click)="parent.set(null)">← All categories</button> }
        </app-chart>
        <app-chart chartId="rep-income" title="Income by category" [spec]="incomeSpec()" (pick)="pickIncome($event)" />
        <app-chart chartId="rep-moneyline" title="Spending by moneyline" subtitle="Where the money left from" [spec]="moneylineSpec()" />
        <app-chart chartId="rep-cashflow" title="Money in vs out" subtitle="By month" [spec]="cashFlowSpec()" />
        <app-chart chartId="rep-networth" title="Net worth" subtitle="Assets minus what's owed, month-end" [spec]="netWorthSpec()" />
        <app-chart chartId="rep-assets" title="Assets and debts" subtitle="Month-end totals" [spec]="assetsSpec()" />
      </div>
      <app-chart chartId="rep-trend" title="Category trend" subtitle="Top categories by month; the rest fold into Other" [height]="340" [spec]="trendSpec()" />
    </div>
  `,
  styles: `
    .filters { margin-bottom: 16px; gap: 12px; align-items: center; }
    .back { background: none; border: 0; color: var(--mat-sys-primary); cursor: pointer; padding: 0; font: inherit; }
    app-chart { display: block; }
    .grid + app-chart { margin-top: 16px; }
  `,
})
export class ReportsPage {
  private api = inject(Api);
  private router = inject(Router);
  protected session = inject(Session);
  protected range = signal<Range>('3m');
  protected from = signal(monthStartISO(-2));
  protected to = signal(todayISO());
  protected parent = signal<CategoryAmount | null>(null);

  private spendParents = signal<CategoryAmount[]>([]);
  private spendLeaves = signal<CategoryAmount[]>([]);
  private income = signal<CategoryAmount[]>([]);
  private byMoneyline = signal<MoneylineAmount[]>([]);
  private cf = signal<CashFlowMonth[]>([]);
  private nw = signal<NetWorthPoint[]>([]);
  private trend = signal<CategoryTrend>({ months: [], series: [] });

  constructor() {
    effect(() => void this.loadRange(this.session.view(), this.from(), this.to()));
    effect(() => void this.loadMonthly(this.session.view(), this.months()));
  }

  /** Months covered by the range, for the monthly charts (at least 6 so trends are readable). */
  private months = computed(() => {
    const [fy, fm] = this.from().split('-').map(Number);
    const [ty, tm] = this.to().split('-').map(Number);
    return Math.max(6, Math.min(60, (ty - fy) * 12 + (tm - fm) + 1));
  });

  setRange(r: Range) {
    this.range.set(r);
    this.parent.set(null);
    const back: Record<string, number> = { '1m': 0, '3m': -2, '6m': -5, '12m': -11 };
    if (r in back) this.from.set(monthStartISO(back[r]));
    if (r === 'ytd') this.from.set(todayISO().slice(0, 4) + '-01-01');
    if (r !== 'custom') this.to.set(todayISO());
  }

  private async loadRange(view: string, from: string, to: string) {
    if (!from || !to) return;
    const [p, l, i, m] = await Promise.all([
      this.api.spending(view, from, to, 'parent'),
      this.api.spending(view, from, to, 'category'),
      this.api.spending(view, from, to, 'parent', 'income'),
      this.api.spendingByMoneyline(view, from, to),
    ]);
    this.spendParents.set(p);
    this.spendLeaves.set(l);
    this.income.set(i);
    this.byMoneyline.set(m);
  }

  private async loadMonthly(view: string, months: number) {
    const [cf, nw, trend] = await Promise.all([this.api.cashFlow(view, months), this.api.netWorth(view, months), this.api.categoryTrend(view, months)]);
    this.cf.set(cf);
    this.nw.set(nw);
    this.trend.set(trend);
  }

  protected totals = computed(() => ({
    income: this.income().reduce((s, c) => s + c.amountCents, 0),
    expense: this.spendParents().reduce((s, c) => s + c.amountCents, 0),
  }));
  protected savingsRate = computed(() => {
    const t = this.totals();
    return t.income > 0 ? `Kept ${Math.round(((t.income - t.expense) / t.income) * 100)}% of income` : '';
  });

  /** Slices currently on the spending donut: parents, or one parent's children. */
  private spendSlices = computed(() => {
    const p = this.parent();
    if (!p) return this.spendParents();
    return this.spendLeaves().filter((c) => c.categoryId === p.categoryId || c.parentId === p.categoryId);
  });

  protected spendSpec = computed<ChartSpec>(() => {
    const f = fold(this.spendSlices());
    return { type: 'donut', labels: f.labels, series: [{ name: 'Spent', values: f.values }], colors: f.colors };
  });
  protected incomeSpec = computed<ChartSpec>(() => {
    const f = fold(this.income());
    return { type: 'donut', labels: f.labels, series: [{ name: 'Received', values: f.values }], colors: f.colors };
  });
  protected moneylineSpec = computed<ChartSpec>(() => {
    const f = fold(this.byMoneyline().map((m) => ({ name: m.name, amountCents: m.amountCents, color: null, categoryId: undefined })));
    return { type: 'hbar', labels: f.labels, series: [{ name: 'Spent', values: f.values, color: PALETTE[0] }] };
  });
  protected cashFlowSpec = computed<ChartSpec>(() => ({
    type: 'bar',
    labels: this.cf().map((m) => fmtMonthShort(m.month)),
    series: [
      { name: 'Money in', values: this.cf().map((m) => m.incomeCents) },
      { name: 'Money out', values: this.cf().map((m) => m.expenseCents) },
    ],
  }));
  protected netWorthSpec = computed<ChartSpec>(() => ({
    type: 'area',
    labels: this.nw().map((p) => fmtMonthShort(p.date)),
    series: [{ name: 'Net worth', values: this.nw().map((p) => p.netCents) }],
  }));
  protected assetsSpec = computed<ChartSpec>(() => ({
    type: 'line',
    labels: this.nw().map((p) => fmtMonthShort(p.date)),
    series: [
      { name: 'Assets', values: this.nw().map((p) => p.assetsCents) },
      { name: 'Owed', values: this.nw().map((p) => Math.abs(p.liabilitiesCents)) },
    ],
  }));
  protected trendSpec = computed<ChartSpec>(() => {
    const t = this.trend();
    return {
      type: 'stacked-bar',
      labels: t.months.map(fmtMonthShort),
      series: t.series.map((s, i) => ({ name: s.name, values: s.values, color: s.name === 'Other' ? OTHER_COLOR : s.categoryId === null ? UNCATEGORIZED_COLOR : (s.color ?? PALETTE[i % PALETTE.length]) })),
    };
  });

  pickCategory(i: number) {
    const slice = this.spendSlices()[i];
    if (!slice) return; // "Other"
    const hasChildren = !this.parent() && this.spendLeaves().some((c) => c.parentId === slice.categoryId);
    if (hasChildren) return this.parent.set(slice);
    this.openTransactions(slice.categoryId);
  }

  pickIncome(i: number) {
    const slice = this.income()[i];
    if (slice) this.openTransactions(slice.categoryId);
  }

  private openTransactions(categoryId: string | null) {
    this.router.navigate(['/transactions'], { queryParams: { categoryId: categoryId ?? 'none', from: this.from(), to: this.to() } });
  }
}
