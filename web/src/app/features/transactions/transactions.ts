import { Component, computed, effect, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog } from '@angular/material/dialog';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatMenuModule } from '@angular/material/menu';
import { MatPaginatorModule, type PageEvent } from '@angular/material/paginator';
import { MatSelectModule } from '@angular/material/select';
import { MatSnackBar } from '@angular/material/snack-bar';
import { ActivatedRoute, Router } from '@angular/router';
import { Api } from '../../core/api';
import { MoneyPipe, categoryGroups, isoDaysAgo, monthStartISO, todayISO } from '../../core/format';
import type { Moneyline, Transaction, TxnFilters } from '../../core/models';
import { Session } from '../../core/session';
import { ConfirmDialog, toast, toastError } from '../../shared/dialogs';
import { TransactionDialog } from '../../shared/transaction-dialog';
import { TxnTable } from '../../shared/txn-table';

type RangeKey = 'all' | '30' | '90' | 'month' | 'lastmonth' | 'year' | 'custom';

@Component({
  selector: 'app-transactions',
  imports: [
    FormsModule, MatButtonModule, MatFormFieldModule, MatInputModule, MatSelectModule, MatIconModule, MatPaginatorModule, MatMenuModule,
    TxnTable, MoneyPipe,
  ],
  template: `
    <div class="page">
      <div class="page-header">
        <h1>Transactions</h1>
        <span class="muted">{{ session.viewLabel() }}</span>
        <span class="spacer"></span>
        <button mat-stroked-button (click)="applyRules()"><mat-icon>auto_fix_high</mat-icon> Apply rules</button>
        <button mat-flat-button (click)="add()"><mat-icon>add</mat-icon> New transaction</button>
      </div>

      <div class="filters">
        <mat-form-field class="search">
          <mat-label>Search</mat-label>
          <mat-icon matPrefix>search</mat-icon>
          <input matInput [ngModel]="q()" (ngModelChange)="setQ($event)" placeholder="Payee, description, notes" />
        </mat-form-field>
        <mat-form-field>
          <mat-label>Dates</mat-label>
          <mat-select [ngModel]="range()" (ngModelChange)="setRange($event)">
            <mat-option value="all">All time</mat-option>
            <mat-option value="30">Last 30 days</mat-option>
            <mat-option value="90">Last 90 days</mat-option>
            <mat-option value="month">This month</mat-option>
            <mat-option value="lastmonth">Last month</mat-option>
            <mat-option value="year">This year</mat-option>
            <mat-option value="custom">Custom…</mat-option>
          </mat-select>
        </mat-form-field>
        @if (range() === 'custom') {
          <mat-form-field class="date"><mat-label>From</mat-label>
            <input matInput type="date" [ngModel]="from()" (ngModelChange)="patch({ from: $event })" /></mat-form-field>
          <mat-form-field class="date"><mat-label>To</mat-label>
            <input matInput type="date" [ngModel]="to()" (ngModelChange)="patch({ to: $event })" /></mat-form-field>
        }
        <mat-form-field>
          <mat-label>Moneyline</mat-label>
          <mat-select [ngModel]="moneylineId()" (ngModelChange)="patch({ moneylineId: $event })">
            <mat-option value="">All</mat-option>
            @for (m of moneylines(); track m.id) { <mat-option [value]="m.id">{{ m.name }}</mat-option> }
          </mat-select>
        </mat-form-field>
        <mat-form-field>
          <mat-label>Category</mat-label>
          <mat-select [ngModel]="categoryId()" (ngModelChange)="patch({ categoryId: $event })">
            <mat-option value="">All</mat-option>
            <mat-option value="none">Uncategorized</mat-option>
            @for (g of groups(); track g.parent.id) {
              <mat-optgroup [label]="g.parent.name">
                <mat-option [value]="g.parent.id">All {{ g.parent.name }}</mat-option>
                @for (c of g.children; track c.id) { <mat-option [value]="c.id">{{ c.name }}</mat-option> }
              </mat-optgroup>
            }
          </mat-select>
        </mat-form-field>
        <mat-form-field>
          <mat-label>Type</mat-label>
          <mat-select [ngModel]="type()" (ngModelChange)="patch({ type: $event })">
            <mat-option value="">All</mat-option>
            <mat-option value="expense">Money out</mat-option>
            <mat-option value="income">Money in</mat-option>
            <mat-option value="transfer">Transfers</mat-option>
            <mat-option value="nontransfer">Not transfers</mat-option>
          </mat-select>
        </mat-form-field>
        @if (hasFilters()) { <button mat-button (click)="clearFilters()">Clear</button> }
      </div>

      @if (selection().size) {
        <div class="bulk card row wrap">
          <strong>{{ selection().size }} selected</strong>
          <span class="spacer"></span>
          <button mat-stroked-button [matMenuTriggerFor]="catMenu"><mat-icon>label</mat-icon> Set category</button>
          <mat-menu #catMenu="matMenu">
            <button mat-menu-item (click)="bulkCategorize(null)">Uncategorized</button>
            @for (g of groups(); track g.parent.id) {
              <button mat-menu-item [matMenuTriggerFor]="sub">{{ g.parent.name }}</button>
              <mat-menu #sub="matMenu">
                <button mat-menu-item (click)="bulkCategorize(g.parent.id)">{{ g.parent.name }} (general)</button>
                @for (c of g.children; track c.id) { <button mat-menu-item (click)="bulkCategorize(c.id)">{{ c.name }}</button> }
              </mat-menu>
            }
          </mat-menu>
          <button mat-stroked-button (click)="bulkDelete()"><mat-icon>delete</mat-icon> Delete</button>
          <button mat-button (click)="table()?.clear()">Clear selection</button>
        </div>
      }

      <div class="card flush" [class.loading]="loading()">
        <div class="summary row small muted">
          <mat-icon class="tiny">receipt_long</mat-icon> {{ total() }} transactions · page sum {{ pageSum() | money }}
          <span class="spacer"></span><button mat-button (click)="table()?.selectAll()">Select page</button>
        </div>
        <app-txn-table [items]="items()" [selectable]="true" (open)="edit($event)" (selectionChange)="selection.set($event)" />
        <mat-paginator [length]="total()" [pageSize]="pageSize()" [pageIndex]="pageIndex()" [pageSizeOptions]="[25, 50, 100, 200]"
                       (page)="onPage($event)" aria-label="Pages" />
      </div>
    </div>
  `,
  styles: `
    .filters { display: flex; gap: 16px 8px; flex-wrap: wrap; margin-bottom: 12px; padding-top: 6px; }
    .filters mat-form-field { width: 170px; }
    .filters .search { width: 260px; }
    .filters .date { width: 150px; }
    .flush { padding: 0; overflow: hidden; transition: opacity .2s; }
    .flush.loading { opacity: .5; }
    .summary { padding: 4px 12px; border-bottom: 1px solid var(--mat-sys-outline-variant); }
    .tiny { font-size: 16px; width: 16px; height: 16px; }
    .bulk { margin-bottom: 12px; position: sticky; top: 72px; z-index: 1; background: var(--mat-sys-secondary-container); }
    @media (max-width: 600px) { .filters mat-form-field, .filters .search { width: calc(50% - 4px); } }
  `,
})
export class TransactionsPage {
  private api = inject(Api);
  private dialog = inject(MatDialog);
  private snack = inject(MatSnackBar);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  protected session = inject(Session);
  protected table = viewChild(TxnTable);

  protected moneylines = signal<Moneyline[]>([]);
  protected groups = computed(() => categoryGroups(this.session.categories()));
  protected items = signal<Transaction[]>([]);
  protected total = signal(0);
  protected loading = signal(false);
  protected selection = signal(new Set<string>());

  // Filter state lives in the URL so links (dashboard → category) and reloads work.
  private params = signal<Record<string, string>>({});
  protected q = computed(() => this.params()['q'] ?? '');
  protected moneylineId = computed(() => this.params()['moneylineId'] ?? '');
  protected categoryId = computed(() => this.params()['categoryId'] ?? '');
  protected type = computed(() => (this.params()['type'] ?? '') as TxnFilters['type']);
  protected from = computed(() => this.params()['from'] ?? '');
  protected to = computed(() => this.params()['to'] ?? '');
  protected range = computed<RangeKey>(() => (this.params()['range'] as RangeKey) ?? (this.from() || this.to() ? 'custom' : 'all'));
  protected pageIndex = computed(() => Number(this.params()['page'] ?? 0));
  protected pageSize = computed(() => Number(this.params()['size'] ?? 50));
  protected hasFilters = computed(() => ['q', 'moneylineId', 'categoryId', 'type', 'from', 'to'].some((k) => this.params()[k]));
  protected pageSum = computed(() => this.items().reduce((s, t) => s + t.amountCents, 0));
  private qTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    this.route.queryParams.subscribe((p) => this.params.set(p as Record<string, string>));
    effect(() => void this.api.moneylines(this.session.view()).then((l) => this.moneylines.set(l)));
    effect(() => {
      const view = this.session.view();
      this.params();
      void this.load(view);
    });
  }

  private async load(view: string) {
    this.loading.set(true);
    try {
      const page = await this.api.transactions({
        view, q: this.q(), moneylineId: this.moneylineId(), categoryId: this.categoryId(), type: this.type(),
        from: this.from(), to: this.to(), limit: this.pageSize(), offset: this.pageIndex() * this.pageSize(),
      });
      this.items.set(page.items);
      this.total.set(page.total);
      this.table()?.clear();
    } catch (e) {
      toastError(this.snack, e);
    } finally {
      this.loading.set(false);
    }
  }

  protected patch(p: Record<string, string | null>) {
    const next: Record<string, string | null> = { ...this.params(), ...p, page: null };
    for (const k of Object.keys(next)) if (next[k] === '' || next[k] === null) delete next[k];
    this.router.navigate([], { queryParams: next });
  }

  setQ(v: string) {
    clearTimeout(this.qTimer);
    this.qTimer = setTimeout(() => this.patch({ q: v }), 300);
  }

  setRange(r: RangeKey) {
    const now = new Date();
    const ranges: Record<RangeKey, [string, string]> = {
      all: ['', ''],
      '30': [isoDaysAgo(30), ''],
      '90': [isoDaysAgo(90), ''],
      month: [monthStartISO(), ''],
      lastmonth: [monthStartISO(-1), isoDaysAgo(now.getDate())],
      year: [`${now.getFullYear()}-01-01`, ''],
      custom: [this.from() || isoDaysAgo(30), this.to() || todayISO()],
    };
    const [from, to] = ranges[r];
    this.patch({ range: r === 'all' ? null : r, from, to });
  }

  clearFilters() {
    this.router.navigate([], { queryParams: {} });
  }

  onPage(e: PageEvent) {
    this.router.navigate([], { queryParams: { ...this.params(), page: e.pageIndex || null, size: e.pageSize === 50 ? null : e.pageSize } });
  }

  async add() {
    await TransactionDialog.open(this.dialog, { moneylineId: this.moneylineId() || undefined });
    await this.load(this.session.view());
  }

  async edit(t: Transaction) {
    await TransactionDialog.open(this.dialog, { txn: t });
    await this.load(this.session.view());
  }

  async bulkCategorize(categoryId: string | null) {
    const ids = [...this.selection()];
    const r = await this.api.bulkTransactions(ids, 'categorize', categoryId);
    toast(this.snack, `Updated ${r.updated} transaction(s)` + (r.updated < ids.length ? ' (split ones were skipped)' : ''));
    await this.load(this.session.view());
  }

  async bulkDelete() {
    const ids = [...this.selection()];
    const ok = await ConfirmDialog.open(this.dialog, { title: `Delete ${ids.length} transaction(s)?`, message: 'This cannot be undone.', confirm: 'Delete', danger: true });
    if (!ok) return;
    await this.api.bulkTransactions(ids, 'delete');
    await this.load(this.session.view());
  }

  async applyRules() {
    const r = await this.api.applyRules();
    toast(this.snack, `Rules categorized ${r.updated} transaction(s)`);
    await this.load(this.session.view());
  }
}
