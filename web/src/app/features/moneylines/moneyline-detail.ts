import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Router, RouterLink } from '@angular/router';
import { Api } from '../../core/api';
import { IsoDatePipe, KIND_ICONS, balanceDisplay, KIND_LABELS, MoneyPipe, fmtMonthShort, parseMoney, todayISO } from '../../core/format';
import type { BalanceSnapshot, Moneyline, Payoff, Point, Transaction } from '../../core/models';
import { Session } from '../../core/session';
import { ChartCard } from '../../shared/chart/chart';
import type { ChartSpec } from '../../shared/chart/chart-types';
import { ConfirmDialog, PromptDialog, toast, toastError } from '../../shared/dialogs';
import { MoneylineDialog } from '../../shared/moneyline-dialog';
import { TransactionDialog } from '../../shared/transaction-dialog';
import { TxnTable } from '../../shared/txn-table';
import { CalloutChip } from '../../shared/callout-chip';

@Component({
  selector: 'app-moneyline-detail',
  imports: [MoneyPipe, IsoDatePipe, MatButtonModule, MatIconModule, MatMenuModule, RouterLink, ChartCard, TxnTable, CalloutChip],
  template: `
    <div class="page">
      @if (m(); as m) {
        <div class="page-header">
          <a mat-icon-button routerLink="/moneylines" aria-label="Back"><mat-icon>arrow_back</mat-icon></a>
          <mat-icon [style.color]="m.color">{{ icons[m.kind] }}</mat-icon>
          <h1>{{ m.name }}</h1>
          @if (m.isPrivate) { <span class="chip"><mat-icon>lock</mat-icon>Private</span> }
          @if (m.linked) { <span class="chip primary"><mat-icon>sync</mat-icon>SimpleFIN</span> }
          @if (m.callout) { <app-callout-chip [text]="m.callout" [until]="m.calloutUntil" /> }
          <span class="spacer"></span>
          <button mat-stroked-button (click)="updateBalance(m)"><mat-icon>edit_note</mat-icon> Update balance</button>
          <button mat-flat-button (click)="addTxn(m)"><mat-icon>add</mat-icon> Transaction</button>
          <button mat-icon-button [matMenuTriggerFor]="more" aria-label="More"><mat-icon>more_vert</mat-icon></button>
          <mat-menu #more="matMenu">
            <button mat-menu-item (click)="edit(m)"><mat-icon>edit</mat-icon>Edit details</button>
            <a mat-menu-item routerLink="/import" [queryParams]="{ moneylineId: m.id }"><mat-icon>upload_file</mat-icon>Import statement</a>
            <button mat-menu-item (click)="toggleArchive(m)"><mat-icon>archive</mat-icon>{{ m.archived ? 'Unarchive' : 'Archive' }}</button>
            <button mat-menu-item (click)="remove(m)"><mat-icon>delete</mat-icon>Delete</button>
          </mat-menu>
        </div>
        <div class="stats">
          @let bal = balanceOf(m);
          <div class="stat"><div class="label">{{ bal.note === 'owed' ? 'Owed' : bal.note === 'credit' ? 'Credit' : 'Balance' }}</div>
            <div class="value" [class.neg]="bal.negative">{{ bal.text }}</div>
            <div class="hint">{{ labels[m.kind] }} · {{ m.ownerName ?? 'Joint' }}@if (m.balanceAsOf) { · as of {{ m.balanceAsOf | isoDate }} }</div></div>
          @if (m.kind === 'credit_card' && m.creditLimitCents) {
            <div class="stat"><div class="label">Available credit</div><div class="value">{{ m.creditLimitCents + m.balanceCents | money }}</div>
              <div class="hint">{{ m.creditLimitCents | money: 'whole' }} limit</div></div>
          }
          @if (m.interestRate !== null) {
            <div class="stat"><div class="label">{{ m.class === 'liability' ? 'APR' : 'APY' }}</div><div class="value">{{ m.interestRate }}%</div></div>
          }
          @if (m.bucketCount) {
            <a class="stat link" routerLink="/savings"><div class="label">Allocated to plans</div><div class="value">{{ m.allocatedCents | money }}</div>
              <div class="hint" [class.neg]="m.allocatedCents > m.balanceCents">{{ m.balanceCents - m.allocatedCents | money }} unallocated</div></a>
          }
          @if (payoff(); as p) {
            <div class="stat"><div class="label">Payoff estimate</div>
              <div class="value">{{ p.paidOffOn ? (p.paidOffOn | isoDate) : 'Never' }}</div>
              <div class="hint">@if (p.paidOffOn) { {{ p.months }} months · {{ p.totalInterestCents | money: 'whole' }} interest }
                @else { Payment doesn't cover interest }</div></div>
          }
        </div>
        <div class="grid">
          <app-chart chartId="moneyline-history" title="Balance history" subtitle="Month-end, last 12 months" [spec]="historySpec()" />
          @if (payoff(); as p) {
            <app-chart chartId="moneyline-payoff" title="Payoff projection" [subtitle]="'At ' + (m.paymentCents | money) + '/month'" [spec]="payoffSpec()" />
          }
        </div>
        <div class="section-title row">
          <span class="grow">Recent transactions</span>
          <a mat-button routerLink="/transactions" [queryParams]="{ moneylineId: m.id }">All transactions</a>
        </div>
        <div class="card flush"><app-txn-table [items]="txns()" [showMoneyline]="false" (open)="editTxn($event)" /></div>

        <div class="section-title">Balance updates</div>
        <div class="card">
          <table class="data">
            <tr><th>Date</th><th>Source</th><th class="num">Balance</th><th></th></tr>
            @for (b of balances(); track b.id) {
              <tr><td>{{ b.asOf | isoDate }}</td><td class="muted">{{ b.source }}</td><td class="num">{{ b.balanceCents | money }}</td>
                <td class="num"><button mat-icon-button (click)="deleteBalance(b)" aria-label="Delete balance"><mat-icon>close</mat-icon></button></td></tr>
            } @empty {
              <tr><td colspan="4" class="muted">No balance snapshots: the balance is the running sum of transactions.</td></tr>
            }
          </table>
          @if (m.notes) { <p class="muted">{{ m.notes }}</p> }
        </div>
      }
    </div>
  `,
  styles: `
    .flush { padding: 0; overflow: hidden; }
    .link { text-decoration: none; color: inherit; }
  `,
})
export class MoneylineDetailPage {
  protected balanceOf = balanceDisplay;
  readonly id = input.required<string>();
  private api = inject(Api);
  private dialog = inject(MatDialog);
  private snack = inject(MatSnackBar);
  private router = inject(Router);
  private session = inject(Session);
  protected icons = KIND_ICONS;
  protected labels = KIND_LABELS;
  protected m = signal<Moneyline | null>(null);
  protected payoff = signal<Payoff | null>(null);
  protected history = signal<Point[]>([]);
  protected txns = signal<Transaction[]>([]);
  protected balances = signal<BalanceSnapshot[]>([]);

  constructor() {
    effect(() => void this.load(this.id()));
  }

  private async load(id: string) {
    try {
      const [d, h, t, b] = await Promise.all([
        this.api.moneyline(id),
        this.api.moneylineHistory(id, 12),
        this.api.transactions({ view: 'all', moneylineId: id, limit: 25 }),
        this.api.balances(id),
      ]);
      this.m.set(d.moneyline);
      this.payoff.set(d.payoff ?? null);
      this.history.set(h);
      this.txns.set(t.items);
      this.balances.set(b);
    } catch (e) {
      toastError(this.snack, e);
      this.router.navigateByUrl('/moneylines');
    }
  }

  protected historySpec = computed<ChartSpec>(() => {
    const liability = this.m()?.class === 'liability';
    return {
      type: 'area',
      labels: this.history().map((p) => fmtMonthShort(p.date)),
      series: [{ name: liability ? 'Owed' : 'Balance', values: this.history().map((p) => (liability ? -p.cents : p.cents)), color: this.m()?.color }],
    };
  });

  protected payoffSpec = computed<ChartSpec>(() => {
    const pts = this.payoff()?.points ?? [];
    const step = Math.max(1, Math.ceil(pts.length / 36));
    const shown = pts.filter((_, i) => i % step === 0 || i === pts.length - 1);
    return { type: 'line', labels: shown.map((p) => p.date.slice(0, 7)), series: [{ name: 'Owed', values: shown.map((p) => p.cents) }] };
  });

  async updateBalance(m: Moneyline) {
    const r = await PromptDialog.open(this.dialog, {
      title: 'Update balance',
      message: m.class === 'liability' ? 'Enter the amount currently owed.' : 'Enter the balance shown by the bank.',
      fields: [
        { key: 'amount', label: m.class === 'liability' ? 'Owed' : 'Balance', type: 'money', required: true },
        { key: 'date', label: 'As of', type: 'date', value: todayISO(), required: true },
      ],
    });
    if (!r) return;
    const cents = parseMoney(r['amount']);
    if (cents === null) return toastError(this.snack, new Error('Unreadable amount'));
    try {
      await this.api.setBalance(m.id, { asOf: r['date'], balanceCents: m.class === 'liability' ? -Math.abs(cents) : cents });
      toast(this.snack, 'Balance updated');
      await this.load(m.id);
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  async deleteBalance(b: BalanceSnapshot) {
    await this.api.deleteBalance(b.id);
    await this.load(this.id());
  }

  async addTxn(m: Moneyline) {
    await TransactionDialog.open(this.dialog, { moneylineId: m.id });
    await this.load(m.id);
  }

  async editTxn(t: Transaction) {
    await TransactionDialog.open(this.dialog, { txn: t });
    await this.load(this.id());
  }

  async edit(m: Moneyline) {
    if (await MoneylineDialog.open(this.dialog, m)) await this.load(m.id);
  }

  async toggleArchive(m: Moneyline) {
    await this.api.updateMoneyline(m.id, { archived: !m.archived });
    await this.load(m.id);
  }

  async remove(m: Moneyline) {
    const ok = await ConfirmDialog.open(this.dialog, {
      title: `Delete ${m.name}?`,
      message: 'This deletes the moneyline with all its transactions, balances and savings plans. Archive it instead to keep history.',
      confirm: 'Delete',
      danger: true,
    });
    if (!ok) return;
    await this.api.deleteMoneyline(m.id);
    await this.session.refreshReviewCount();
    this.router.navigateByUrl('/moneylines');
  }
}
