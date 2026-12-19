import { Component, computed, input, output, signal } from '@angular/core';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { IsoDatePipe, MoneyPipe } from '../core/format';
import type { Transaction } from '../core/models';

/** Transaction rows: click to edit, optional multi-select. Collapses to cards on narrow screens. */
@Component({
  selector: 'app-txn-table',
  imports: [MoneyPipe, IsoDatePipe, MatIconModule, MatTooltipModule, MatCheckboxModule],
  template: `
    <div class="rows" role="table" aria-label="Transactions">
      @for (t of items(); track t.id) {
        <div class="r" role="row" tabindex="0" (click)="open.emit(t)" (keydown.enter)="open.emit(t)" [class.pending]="t.pending">
          @if (selectable()) {
            <mat-checkbox [checked]="selected().has(t.id)" (click)="$event.stopPropagation()" (change)="toggle(t.id)"
                          [attr.aria-label]="'Select ' + (t.payee || t.description)" />
          }
          <div class="date small muted">{{ t.postedOn | isoDate }}</div>
          <div class="main grow">
            <div class="row">
              <span class="payee ellipsis">{{ t.payee || t.description || '(no payee)' }}</span>
              @if (t.pending) { <span class="chip">Pending</span> }
              @if (t.reviewStatus === 'possible_duplicate') { <span class="chip warn">Possible duplicate</span> }
              @if (t.notes) { <mat-icon class="tiny" [matTooltip]="t.notes">sticky_note_2</mat-icon> }
            </div>
            <div class="sub small muted ellipsis">
              @if (showMoneyline()) { {{ t.moneylineName }} · }
              @if (t.isTransfer) {
                <span class="chip tertiary"><mat-icon>swap_horiz</mat-icon>
                  @if (t.transferPeer?.hidden) { Transfer {{ t.amountCents < 0 ? 'to' : 'from' }} a private moneyline }
                  @else if (t.transferPeer?.moneylineName) { Transfer {{ t.amountCents < 0 ? 'to' : 'from' }} {{ t.transferPeer?.moneylineName }} }
                  @else { Transfer }
                </span>
              } @else if (t.splits.length) {
                <span class="chip"><mat-icon>call_split</mat-icon>Split · {{ t.splits.length }} categories</span>
              } @else if (t.categoryName) {
                <span class="chip"><span class="dot" [style.background]="t.categoryColor ?? '#8a9496'"></span>{{ t.categoryName }}</span>
              } @else {
                <span class="chip uncat">Uncategorized</span>
              }
              @if (t.description && t.payee && t.description !== t.payee) { <span class="desc"> {{ t.description }}</span> }
            </div>
          </div>
          <div class="num amt" [class.pos]="t.amountCents > 0">{{ t.amountCents | money: 'sign' }}</div>
        </div>
      } @empty {
        <div class="empty small">{{ emptyText() }}</div>
      }
    </div>
  `,
  styles: `
    .r { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-bottom: 1px solid var(--mat-sys-outline-variant); cursor: pointer; outline: none; }
    .r:hover, .r:focus-visible { background: var(--mat-sys-surface-container-high); }
    .r.pending { opacity: .7; }
    .date { width: 92px; flex: none; }
    .payee { font: var(--mat-sys-body-large); }
    .sub { margin-top: 2px; display: flex; align-items: center; gap: 6px; }
    .desc { overflow: hidden; text-overflow: ellipsis; }
    .amt { font: var(--mat-sys-title-small); min-width: 90px; }
    .tiny { font-size: 16px; width: 16px; height: 16px; color: var(--mat-sys-on-surface-variant); }
    .uncat { border: 1px dashed var(--mat-sys-tertiary); background: transparent; color: var(--mat-sys-tertiary); }
    @media (max-width: 600px) {
      .r { flex-wrap: wrap; gap: 4px 12px; }
      .date { width: auto; order: 3; }
      .main { flex-basis: calc(100% - 120px); }
    }
  `,
})
export class TxnTable {
  readonly items = input.required<Transaction[]>();
  readonly showMoneyline = input(true);
  readonly selectable = input(false);
  readonly emptyText = input('No transactions match.');
  readonly open = output<Transaction>();
  readonly selectionChange = output<Set<string>>();
  readonly selected = signal(new Set<string>());
  readonly count = computed(() => this.selected().size);

  toggle(id: string) {
    const s = new Set(this.selected());
    s.has(id) ? s.delete(id) : s.add(id);
    this.selected.set(s);
    this.selectionChange.emit(s);
  }

  clear() {
    this.selected.set(new Set());
    this.selectionChange.emit(this.selected());
  }

  selectAll() {
    this.selected.set(new Set(this.items().map((t) => t.id)));
    this.selectionChange.emit(this.selected());
  }
}
