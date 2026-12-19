import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog } from '@angular/material/dialog';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatMenuModule } from '@angular/material/menu';
import { MatSelectModule } from '@angular/material/select';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatSnackBar } from '@angular/material/snack-bar';
import { MatTabsModule } from '@angular/material/tabs';
import { MatTooltipModule } from '@angular/material/tooltip';
import { RouterLink } from '@angular/router';
import { Api } from '../../core/api';
import { MoneyPipe, PALETTE, categoryGroups, centsToInput, fmtMonth, parseMoney } from '../../core/format';
import type { Budget, BudgetLine, Category, Rule } from '../../core/models';
import { Session } from '../../core/session';
import { ConfirmDialog, PromptDialog, toast, toastError } from '../../shared/dialogs';

interface BudgetGroup {
  parent: BudgetLine;
  children: BudgetLine[];
  actual: number;
  target: number | null;
  average: number;
}

@Component({
  selector: 'app-budget',
  imports: [
    FormsModule, MatTabsModule, MatButtonModule, MatIconModule, MatFormFieldModule, MatInputModule, MatSelectModule, MatMenuModule,
    MatTooltipModule, MatSlideToggleModule, MoneyPipe, RouterLink,
  ],
  template: `
    <div class="page">
      <div class="page-header"><h1>Budget</h1><span class="muted">{{ session.viewLabel() }}</span></div>
      <mat-tab-group animationDuration="0ms" mat-stretch-tabs="false">
        <mat-tab label="Targets">
          <div class="month row">
            <button mat-icon-button (click)="shift(-1)" aria-label="Previous month"><mat-icon>chevron_left</mat-icon></button>
            <strong class="mname">{{ monthLabel() }}</strong>
            <button mat-icon-button (click)="shift(1)" aria-label="Next month"><mat-icon>chevron_right</mat-icon></button>
            <span class="spacer"></span>
            <span class="muted small">Targets are monthly and shared by every view.</span>
          </div>
          <div class="stats">
            <div class="stat"><div class="label">Spent</div><div class="value">{{ totals().spent | money: 'whole' }}</div>
              <div class="hint">of {{ totals().target | money: 'whole' }} targeted</div></div>
            <div class="stat"><div class="label">Income</div><div class="value">{{ totals().income | money: 'whole' }}</div></div>
            <div class="stat"><div class="label">Left to spend</div><div class="value" [class.neg]="totals().target - totals().spent < 0">
              {{ totals().target - totals().spent | money: 'whole' }}</div></div>
          </div>
          <div class="card">
            <div class="head row small muted"><span class="grow">Category</span><span class="col">Spent</span><span class="col">3-mo avg</span><span class="col t">Target</span></div>
            @for (g of expenseGroups(); track g.parent.id) {
              <div class="line parent">
                <div class="row">
                  <span class="dot" [style.background]="g.parent.color"></span>
                  <a class="grow name" routerLink="/transactions" [queryParams]="{ categoryId: g.parent.id, from: monthStart(), to: monthEnd() }">{{ g.parent.name }}</a>
                  <span class="col num">{{ g.actual | money }}</span>
                  <span class="col num muted">{{ g.average | money: 'whole' }}</span>
                  <span class="col t num">
                    <input class="target" [value]="toInput(g.parent.monthlyTargetCents)" (change)="setTarget(g.parent, $any($event.target).value)"
                           [placeholder]="g.target ? (g.target | money: 'whole') : 'none'" inputmode="decimal" [attr.aria-label]="'Target for ' + g.parent.name" />
                  </span>
                </div>
                @if (g.target) {
                  <div class="progress" [class.over]="g.actual > g.target"><div [style.width.%]="pct(g.actual, g.target)" [style.background]="g.actual > g.target ? null : g.parent.color"></div></div>
                }
              </div>
              @for (c of g.children; track c.id) {
                @if (c.actualCents || c.monthlyTargetCents || showAll()) {
                  <div class="line child row">
                    <a class="grow name" routerLink="/transactions" [queryParams]="{ categoryId: c.id, from: monthStart(), to: monthEnd() }">{{ c.name }}</a>
                    <span class="col num">{{ c.actualCents | money }}</span>
                    <span class="col num muted">{{ c.averageCents | money: 'whole' }}</span>
                    <span class="col t num">
                      <input class="target" [value]="toInput(c.monthlyTargetCents)" (change)="setTarget(c, $any($event.target).value)" placeholder="none"
                             inputmode="decimal" [attr.aria-label]="'Target for ' + c.name" />
                    </span>
                  </div>
                }
              }
            }
            @if (budget()?.uncategorized?.expenseCents) {
              <div class="line row">
                <a class="grow name" routerLink="/transactions" [queryParams]="{ categoryId: 'none', from: monthStart(), to: monthEnd() }">Uncategorized</a>
                <span class="col num">{{ budget()!.uncategorized.expenseCents | money }}</span><span class="col"></span><span class="col t"></span>
              </div>
            }
            <mat-slide-toggle [checked]="showAll()" (change)="showAll.set($event.checked)" class="toggle">Show empty subcategories</mat-slide-toggle>
          </div>
        </mat-tab>

        <mat-tab label="Categories">
          <div class="row tab-actions">
            <span class="spacer"></span>
            <button mat-stroked-button (click)="addCategory(null, 'income')"><mat-icon>add</mat-icon> Income category</button>
            <button mat-flat-button (click)="addCategory(null, 'expense')"><mat-icon>add</mat-icon> Expense category</button>
          </div>
          <div class="card">
            @for (g of allGroups(); track g.parent.id) {
              <div class="cat row">
                <button class="swatch" [style.background]="g.parent.color" [matMenuTriggerFor]="colors" aria-label="Change color"></button>
                <mat-menu #colors="matMenu">
                  <div class="swatches">
                    @for (c of palette; track c) { <button class="swatch" [style.background]="c" (click)="update(g.parent, { color: c })" [attr.aria-label]="c"></button> }
                  </div>
                </mat-menu>
                <strong class="grow">{{ g.parent.name }}</strong>
                <span class="chip">{{ g.parent.kind }}</span>
                <button mat-icon-button matTooltip="Add subcategory" (click)="addCategory(g.parent, g.parent.kind)"><mat-icon>add</mat-icon></button>
                <button mat-icon-button matTooltip="Rename" (click)="rename(g.parent)"><mat-icon>edit</mat-icon></button>
                <button mat-icon-button matTooltip="Delete" (click)="removeCategory(g.parent)"><mat-icon>delete</mat-icon></button>
              </div>
              @for (c of g.children; track c.id) {
                <div class="cat row sub">
                  <span class="grow">{{ c.name }}</span>
                  <button mat-icon-button matTooltip="Rename" (click)="rename(c)"><mat-icon>edit</mat-icon></button>
                  <button mat-icon-button matTooltip="Delete" (click)="removeCategory(c)"><mat-icon>delete</mat-icon></button>
                </div>
              }
            }
          </div>
        </mat-tab>

        <mat-tab label="Auto-categorize rules">
          <p class="muted">Rules run on new manual, imported and synced transactions without a category. First match (highest priority) wins.</p>
          <div class="card">
            <form class="rule-form row wrap" (ngSubmit)="saveRule()">
              <mat-form-field class="w140"><mat-label>When</mat-label>
                <mat-select [(ngModel)]="draft.field" name="field">
                  <mat-option value="any">Payee or description</mat-option><mat-option value="payee">Payee</mat-option><mat-option value="description">Description</mat-option>
                </mat-select></mat-form-field>
              <mat-form-field class="w120"><mat-label>Match</mat-label>
                <mat-select [(ngModel)]="draft.matchType" name="mt">
                  <mat-option value="contains">contains</mat-option><mat-option value="equals">equals</mat-option><mat-option value="regex">regex</mat-option>
                </mat-select></mat-form-field>
              <mat-form-field class="grow"><mat-label>Text</mat-label><input matInput [(ngModel)]="draft.pattern" name="pattern" required /></mat-form-field>
              <mat-form-field class="w200"><mat-label>Then</mat-label>
                <mat-select [(ngModel)]="draftTarget" name="target">
                  <mat-option value="transfer">Mark as transfer</mat-option>
                  @for (g of expenseAndIncome(); track g.parent.id) {
                    <mat-optgroup [label]="g.parent.name">
                      <mat-option [value]="g.parent.id">{{ g.parent.name }} (general)</mat-option>
                      @for (c of g.children; track c.id) { <mat-option [value]="c.id">{{ c.name }}</mat-option> }
                    </mat-optgroup>
                  }
                </mat-select></mat-form-field>
              <mat-form-field class="w90"><mat-label>Priority</mat-label><input matInput type="number" [(ngModel)]="draft.priority" name="prio" /></mat-form-field>
              <button mat-flat-button type="submit">{{ editingRule ? 'Update' : 'Add rule' }}</button>
              @if (editingRule) { <button mat-button type="button" (click)="resetDraft()">Cancel</button> }
            </form>
            <table class="data">
              <tr><th>When</th><th>Text</th><th>Then</th><th class="num">Priority</th><th></th></tr>
              @for (r of rules(); track r.id) {
                <tr>
                  <td>{{ r.field === 'any' ? 'payee/description' : r.field }} {{ r.matchType }}</td>
                  <td><code>{{ r.pattern }}</code></td>
                  <td>{{ r.markTransfer ? 'Transfer' : catName(r.categoryId) }}</td>
                  <td class="num">{{ r.priority }}</td>
                  <td class="num">
                    <button mat-icon-button (click)="editRule(r)" aria-label="Edit rule"><mat-icon>edit</mat-icon></button>
                    <button mat-icon-button (click)="deleteRule(r)" aria-label="Delete rule"><mat-icon>delete</mat-icon></button>
                  </td>
                </tr>
              } @empty {
                <tr><td colspan="5" class="muted">No rules yet. Example: payee contains "KROGER" → Groceries.</td></tr>
              }
            </table>
            <div class="row" style="margin-top: 12px"><span class="spacer"></span>
              <button mat-stroked-button (click)="applyRules()"><mat-icon>auto_fix_high</mat-icon> Apply to uncategorized now</button></div>
          </div>
        </mat-tab>
      </mat-tab-group>
    </div>
  `,
  styles: `
    .month { margin: 16px 0; }
    .mname { min-width: 120px; text-align: center; font: var(--mat-sys-title-medium); }
    .head { padding: 0 0 8px; border-bottom: 1px solid var(--mat-sys-outline-variant); }
    .col { width: 110px; text-align: right; flex: none; }
    .col.t { width: 120px; }
    .line { padding: 8px 0; border-bottom: 1px solid var(--mat-sys-outline-variant); }
    .line.child { padding-left: 22px; }
    .line .progress { margin-top: 6px; }
    .name { color: inherit; text-decoration: none; }
    .name:hover { text-decoration: underline; }
    .parent .name { font: var(--mat-sys-title-small); }
    .target { width: 100px; background: var(--mat-sys-surface-container-high); color: inherit; border: 1px solid var(--mat-sys-outline-variant);
      border-radius: 8px; padding: 6px 8px; text-align: right; font: inherit; }
    .target:focus { outline: 2px solid var(--mat-sys-primary); }
    .toggle { margin-top: 12px; }
    .tab-actions { margin: 16px 0; }
    .cat { padding: 4px 0; border-bottom: 1px solid var(--mat-sys-outline-variant); }
    .cat.sub { padding-left: 36px; }
    .swatch { width: 22px; height: 22px; border-radius: 50%; border: none; cursor: pointer; padding: 0; flex: none; }
    .swatches { display: grid; grid-template-columns: repeat(4, 22px); gap: 8px; padding: 8px 12px; }
    .rule-form { margin-bottom: 8px; }
    .w90 { width: 90px; } .w120 { width: 120px; } .w140 { width: 170px; } .w200 { width: 200px; }
    @media (max-width: 600px) { .col { width: 80px; } .col.t { width: 100px; } .target { width: 80px; } }
  `,
})
export class BudgetPage {
  private api = inject(Api);
  private dialog = inject(MatDialog);
  private snack = inject(MatSnackBar);
  protected session = inject(Session);
  protected palette = PALETTE;
  protected month = signal(new Date().toISOString().slice(0, 7));
  protected budget = signal<Budget | null>(null);
  protected rules = signal<Rule[]>([]);
  protected showAll = signal(false);

  protected draft: Omit<Rule, 'id'> = { field: 'any', matchType: 'contains', pattern: '', categoryId: null, markTransfer: false, priority: 0 };
  protected draftTarget = '';
  protected editingRule: string | null = null;

  constructor() {
    effect(() => void this.load(this.session.view(), this.month()));
    void this.loadRules();
  }

  private async load(view: string, month: string) {
    this.budget.set(await this.api.budget(view, month));
  }
  private async loadRules() {
    this.rules.set(await this.api.rules());
  }

  protected monthLabel = computed(() => fmtMonth(this.month()));
  protected monthStart = computed(() => `${this.month()}-01`);
  protected monthEnd = computed(() => {
    const [y, m] = this.month().split('-').map(Number);
    return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  });

  shift(delta: number) {
    const [y, m] = this.month().split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    this.month.set(d.toISOString().slice(0, 7));
  }

  private groupsOf(kind: 'expense' | 'income'): BudgetGroup[] {
    const lines = this.budget()?.lines ?? [];
    return lines
      .filter((l) => !l.parentId && l.kind === kind)
      .map((parent) => {
        const children = lines.filter((l) => l.parentId === parent.id);
        const childTargets = children.reduce((s, c) => s + (c.monthlyTargetCents ?? 0), 0);
        return {
          parent,
          children,
          actual: parent.actualCents + children.reduce((s, c) => s + c.actualCents, 0),
          average: parent.averageCents + children.reduce((s, c) => s + c.averageCents, 0),
          target: parent.monthlyTargetCents ?? (childTargets || null),
        };
      });
  }

  protected expenseGroups = computed(() => this.groupsOf('expense'));
  protected totals = computed(() => {
    const exp = this.expenseGroups();
    const inc = this.groupsOf('income');
    return {
      spent: exp.reduce((s, g) => s + g.actual, 0) + (this.budget()?.uncategorized.expenseCents ?? 0),
      target: exp.reduce((s, g) => s + (g.target ?? 0), 0),
      income: inc.reduce((s, g) => s + g.actual, 0) + (this.budget()?.uncategorized.incomeCents ?? 0),
    };
  });
  protected allGroups = computed(() => categoryGroups(this.session.categories()));
  protected expenseAndIncome = this.allGroups;

  protected pct = (v: number, max: number) => (max > 0 ? Math.max(0, Math.min(100, (v / max) * 100)) : 0);
  protected toInput = (c: number | null) => (c ? centsToInput(c) : '');
  protected catName = (id: string | null) => this.session.categories().find((c) => c.id === id)?.name ?? '—';

  async setTarget(c: Category, raw: string) {
    const cents = raw.trim() ? parseMoney(raw) : null;
    if (raw.trim() && cents === null) return toastError(this.snack, new Error('Unreadable amount'));
    try {
      await this.api.updateCategory(c.id, { monthlyTargetCents: cents });
      await Promise.all([this.load(this.session.view(), this.month()), this.session.refreshCategories()]);
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  async addCategory(parent: Category | null, kind: 'expense' | 'income') {
    const r = await PromptDialog.open(this.dialog, {
      title: parent ? `New subcategory of ${parent.name}` : `New ${kind} category`,
      fields: [{ key: 'name', label: 'Name', required: true }],
    });
    if (!r) return;
    try {
      await this.api.createCategory({ name: r['name'], parentId: parent?.id ?? null, kind, color: parent ? null : PALETTE[0] });
      await this.refreshAll();
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  async rename(c: Category) {
    const r = await PromptDialog.open(this.dialog, { title: 'Rename category', fields: [{ key: 'name', label: 'Name', value: c.name, required: true }] });
    if (r) await this.update(c, { name: r['name'] });
  }

  async update(c: Category, patch: Partial<Category>) {
    try {
      await this.api.updateCategory(c.id, patch);
      await this.refreshAll();
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  async removeCategory(c: Category) {
    const ok = await ConfirmDialog.open(this.dialog, {
      title: `Delete ${c.name}?`,
      message: c.parentId ? 'Its transactions become uncategorized.' : 'Its subcategories are deleted too; their transactions become uncategorized.',
      confirm: 'Delete',
      danger: true,
    });
    if (!ok) return;
    await this.api.deleteCategory(c.id);
    await this.refreshAll();
  }

  private async refreshAll() {
    await Promise.all([this.session.refreshCategories(), this.load(this.session.view(), this.month())]);
  }

  editRule(r: Rule) {
    this.editingRule = r.id;
    this.draft = { field: r.field, matchType: r.matchType, pattern: r.pattern, categoryId: r.categoryId, markTransfer: r.markTransfer, priority: r.priority };
    this.draftTarget = r.markTransfer ? 'transfer' : (r.categoryId ?? '');
  }

  resetDraft() {
    this.editingRule = null;
    this.draft = { field: 'any', matchType: 'contains', pattern: '', categoryId: null, markTransfer: false, priority: 0 };
    this.draftTarget = '';
  }

  async saveRule() {
    if (!this.draft.pattern.trim() || !this.draftTarget) return toastError(this.snack, new Error('Enter text and choose what to do'));
    const body = { ...this.draft, markTransfer: this.draftTarget === 'transfer', categoryId: this.draftTarget === 'transfer' ? null : this.draftTarget,
      priority: Number(this.draft.priority) || 0 };
    try {
      if (this.editingRule) await this.api.updateRule(this.editingRule, body);
      else await this.api.createRule(body);
      this.resetDraft();
      await this.loadRules();
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  async deleteRule(r: Rule) {
    await this.api.deleteRule(r.id);
    await this.loadRules();
  }

  async applyRules() {
    const r = await this.api.applyRules();
    toast(this.snack, `Rules categorized ${r.updated} transaction(s)`);
    await this.load(this.session.view(), this.month());
  }
}
