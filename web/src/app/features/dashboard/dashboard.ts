import { Component, computed, effect, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { Router, RouterLink } from '@angular/router';
import { KIND_ICONS, balanceDisplay, MoneyPipe, OTHER_COLOR, UNCATEGORIZED_COLOR, fmtMonthShort, money, monthStartISO, todayISO } from '../../core/format';
import { Api } from '../../core/api';
import type { CashFlowMonth, CategoryAmount, Dashboard, NetWorthPoint, SavingsAccount } from '../../core/models';
import { Session } from '../../core/session';
import { ChartCard } from '../../shared/chart/chart';
import type { ChartSpec } from '../../shared/chart/chart-types';
import { CalloutChip } from '../../shared/callout-chip';

@Component({
  selector: 'app-dashboard',
  imports: [MoneyPipe, ChartCard, RouterLink, MatIconModule, MatButtonModule, CalloutChip],
  template: `
    <div class="page">
      <div class="page-header"><h1>{{ session.viewLabel() }} dashboard</h1></div>
      @if (d(); as d) {
        @if (d.reviewCount || d.uncategorizedCount) {
          <div class="alerts">
            @if (d.reviewCount) {
              <a class="alert" routerLink="/review"><mat-icon>fact_check</mat-icon> {{ d.reviewCount }} item(s) to review (duplicates / transfers)</a>
            }
            @if (d.uncategorizedCount) {
              <a class="alert" routerLink="/transactions" [queryParams]="{ categoryId: 'none' }">
                <mat-icon>label_off</mat-icon> {{ d.uncategorizedCount }} uncategorized transaction(s)</a>
            }
          </div>
        }
        <div class="stats">
          <div class="stat"><div class="label">Net worth</div><div class="value">{{ d.netWorthCents | money: 'whole' }}</div>
            <div class="hint">{{ d.assetsCents | money: 'whole' }} assets · {{ d.liabilitiesCents | money: 'whole' }} owed</div></div>
          <div class="stat"><div class="label">Spent this month</div><div class="value">{{ d.monthSpendingCents | money: 'whole' }}</div>
            @if (d.monthTargetCents) {
              <div class="progress" [class.over]="d.monthSpendingCents > d.monthTargetCents" style="margin-top: 8px"
                   role="progressbar" [attr.aria-valuenow]="d.monthSpendingCents" [attr.aria-valuemax]="d.monthTargetCents">
                <div [style.width.%]="pct(d.monthSpendingCents, d.monthTargetCents)"></div></div>
              <div class="hint">of {{ d.monthTargetCents | money: 'whole' }} target</div>
            } @else { <div class="hint">Set targets on the Budget page</div> }
          </div>
          <div class="stat"><div class="label">Income this month</div><div class="value">{{ d.monthIncomeCents | money: 'whole' }}</div>
            <div class="hint">Net {{ d.monthIncomeCents - d.monthSpendingCents | money: 'whole' }}</div></div>
        </div>

        <div class="grid">
          <app-chart chartId="dash-networth" title="Net worth" subtitle="Last 12 months, month-end" [spec]="netWorthSpec()" />
          <app-chart chartId="dash-spending" title="Spending by category" subtitle="This month · click a slice to see transactions"
                     [spec]="spendingSpec()" (pick)="openCategory($event)" />
          <app-chart chartId="dash-cashflow" title="Money in vs out" subtitle="Last 6 months" [spec]="cashFlowSpec()" />
          <div class="card">
            <div class="row"><div class="title grow">Savings plans</div><a mat-button routerLink="/savings">All</a></div>
            @for (b of topBuckets(); track b.id) {
              <a class="bucket" [routerLink]="['/savings', b.id]">
                <div class="row"><span class="dot" [style.background]="b.color"></span><span class="grow ellipsis">{{ b.name }}</span>@if (b.isPrivate) { <mat-icon class="lock" aria-label="Private">lock</mat-icon> }
                  <span class="num small">{{ b.balanceCents | money: 'whole' }}@if (b.targetCents) { / {{ b.targetCents | money: 'whole' }} }</span></div>
                @if (b.targetCents) {
                  <div class="progress"><div [style.width.%]="pct(b.balanceCents, b.targetCents)" [style.background]="b.color"></div></div>
                  <div class="small muted">
                    @if (b.forecast?.planned?.reachedOn; as r) { On pace for {{ r.slice(0, 7) }} } @else { Add a monthly contribution to get a date }
                  </div>
                }
              </a>
            } @empty {
              <div class="muted small">No savings plans yet. <a routerLink="/savings">Create one</a>.</div>
            }
          </div>
        </div>

        <div class="section-title">Moneylines</div>
        <div class="lines">
          @for (m of d.moneylines; track m.id) {
            <a class="line card" [routerLink]="['/moneylines', m.id]">
              <mat-icon class="kind" [style.color]="m.color">{{ icons[m.kind] }}</mat-icon>
              <div class="grow">
                <div class="ellipsis">{{ m.name }}</div>
                <div class="small muted ellipsis">{{ m.ownerName ?? 'Joint' }}@if (m.institutionName) { · {{ m.institutionName }} }</div>
                @if (m.callout) { <div class="callout-row"><app-callout-chip [text]="m.callout" [until]="m.calloutUntil" /></div> }
              </div>
              @let bal = balanceOf(m);
              <div class="num" [class.neg]="bal.negative">{{ bal.text }}@if (bal.note === 'credit') { <span class="small muted">credit</span> }</div>
            </a>
          } @empty {
            <div class="empty"><mat-icon>account_balance_wallet</mat-icon><p>No moneylines yet.</p>
              <a mat-flat-button routerLink="/moneylines">Add a moneyline</a></div>
          }
        </div>
      }
    </div>
  `,
  styles: `
    .lock { font-size: 14px; width: 14px; height: 14px; color: var(--mat-sys-on-surface-variant); }
    .alerts { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
    .alert { display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 12px; text-decoration: none;
      background: var(--mat-sys-tertiary-container); color: var(--mat-sys-on-tertiary-container); }
    .title { font: var(--mat-sys-title-medium); }
    .bucket { display: block; padding: 10px 0; color: inherit; text-decoration: none; border-bottom: 1px solid var(--mat-sys-outline-variant); }
    .bucket .progress { margin: 6px 0 4px; }
    .lines { display: grid; gap: 8px; grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr)); }
    .line { display: flex; align-items: center; gap: 12px; color: inherit; text-decoration: none; padding: 12px 16px; }
    .line:hover { background: var(--mat-sys-surface-container-high); }
  `,
})
export class DashboardPage {
  protected balanceOf = balanceDisplay;
  private api = inject(Api);
  private router = inject(Router);
  protected session = inject(Session);
  protected icons = KIND_ICONS;
  protected d = signal<Dashboard | null>(null);
  private nw = signal<NetWorthPoint[]>([]);
  private cf = signal<CashFlowMonth[]>([]);
  private spend = signal<CategoryAmount[]>([]);
  private savings = signal<SavingsAccount[]>([]);

  constructor() {
    effect(() => {
      const view = this.session.view();
      void this.load(view);
    });
  }

  private async load(view: string) {
    const [d, nw, cf, spend, savings] = await Promise.all([
      this.api.dashboard(view),
      this.api.netWorth(view, 12),
      this.api.cashFlow(view, 6),
      this.api.spending(view, monthStartISO(), todayISO()),
      this.api.savings(view),
    ]);
    this.d.set(d);
    this.nw.set(nw);
    this.cf.set(cf);
    this.spend.set(spend);
    this.savings.set(savings);
  }

  protected pct = (v: number, max: number) => (max > 0 ? Math.max(0, Math.min(100, (v / max) * 100)) : 0);

  protected netWorthSpec = computed<ChartSpec>(() => ({
    type: 'area',
    labels: this.nw().map((p) => fmtMonthShort(p.date)),
    series: [{ name: 'Net worth', values: this.nw().map((p) => p.netCents) }],
  }));

  protected spendingSpec = computed<ChartSpec>(() => {
    const top = this.spend().slice(0, 7);
    const rest = this.spend().slice(7).reduce((s, c) => s + c.amountCents, 0);
    const labels = top.map((c) => c.name);
    const values = top.map((c) => c.amountCents);
    const colors: (string | null)[] = top.map((c) => (c.categoryId === null ? UNCATEGORIZED_COLOR : c.color));
    if (rest > 0) {
      labels.push('Other');
      values.push(rest);
      colors.push(OTHER_COLOR);
    }
    return { type: 'donut', labels, series: [{ name: 'Spent', values }], colors };
  });

  protected cashFlowSpec = computed<ChartSpec>(() => ({
    type: 'bar',
    labels: this.cf().map((m) => fmtMonthShort(m.month)),
    series: [
      { name: 'Money in', values: this.cf().map((m) => m.incomeCents) },
      { name: 'Money out', values: this.cf().map((m) => m.expenseCents) },
    ],
  }));

  protected topBuckets = computed(() =>
    this.savings()
      .flatMap((s) => s.buckets)
      .sort((a, b) => (b.targetCents ? b.balanceCents / b.targetCents : 0) - (a.targetCents ? a.balanceCents / a.targetCents : 0))
      .slice(0, 5),
  );

  openCategory(i: number) {
    const c = this.spend()[i];
    if (!c) return;
    this.router.navigate(['/transactions'], { queryParams: { categoryId: c.categoryId ?? 'none', from: monthStartISO(), to: todayISO() } });
  }

  protected money = money;
}
