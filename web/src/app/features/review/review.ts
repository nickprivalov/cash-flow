import { NgTemplateOutlet } from '@angular/common';
import { Component, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Api } from '../../core/api';
import { IsoDatePipe, MoneyPipe } from '../../core/format';
import type { Review, Transaction } from '../../core/models';
import { Session } from '../../core/session';
import { toastError } from '../../shared/dialogs';

@Component({
  selector: 'app-review',
  imports: [NgTemplateOutlet, MoneyPipe, IsoDatePipe, MatButtonModule, MatIconModule],
  template: `
    <div class="page">
      <div class="page-header"><h1>Review</h1></div>
      @if (data(); as d) {
        <div class="section-title">Possible duplicates ({{ d.duplicates.length }})</div>
        <p class="muted small">These arrived looking like something already recorded. They don't count toward totals until you decide.</p>
        @for (p of d.duplicates; track p.incoming.id) {
          <div class="card pair">
            <div class="side">
              <div class="small muted">New</div>
              <ng-container *ngTemplateOutlet="txn; context: { $implicit: p.incoming }" />
            </div>
            <mat-icon class="vs">compare_arrows</mat-icon>
            <div class="side">
              <div class="small muted">Already recorded</div>
              @if (p.existing) { <ng-container *ngTemplateOutlet="txn; context: { $implicit: p.existing }" /> }
              @else { <div class="small muted">The original was removed.</div> }
            </div>
            <div class="actions">
              <button mat-flat-button (click)="dup(p.incoming, 'discard')"><mat-icon>delete</mat-icon> Same thing: discard new</button>
              <button mat-stroked-button (click)="dup(p.incoming, 'keep')"><mat-icon>done_all</mat-icon> Different: keep both</button>
            </div>
          </div>
        } @empty { <div class="card muted">No possible duplicates. ✓</div> }

        <div class="section-title">Suggested transfers ({{ d.transfers.length }})</div>
        <p class="muted small">Money leaving one moneyline and arriving in another, like a card payment. Linked transfers aren't counted as spending or income.</p>
        @for (p of d.transfers; track p.out.id + p.in.id) {
          <div class="card pair">
            <div class="side">
              <div class="small muted">Out of</div>
              <ng-container *ngTemplateOutlet="txn; context: { $implicit: p.out }" />
            </div>
            <mat-icon class="vs">east</mat-icon>
            <div class="side">
              <div class="small muted">Into</div>
              <ng-container *ngTemplateOutlet="txn; context: { $implicit: p.in }" />
            </div>
            <div class="actions">
              <button mat-flat-button (click)="transfer(p.out, p.in, 'link')"><mat-icon>link</mat-icon> Link as transfer</button>
              <button mat-stroked-button (click)="transfer(p.out, p.in, 'dismiss')"><mat-icon>link_off</mat-icon> Not a transfer</button>
            </div>
          </div>
        } @empty { <div class="card muted">No transfer suggestions. ✓</div> }
      }
    </div>

    <ng-template #txn let-t>
      <div class="row"><span class="grow ellipsis payee">{{ t.payee || t.description || '(no payee)' }}</span>
        <span class="num" [class.pos]="t.amountCents > 0">{{ t.amountCents | money: 'sign' }}</span></div>
      <div class="small muted">{{ t.postedOn | isoDate }} · {{ t.moneylineName }} · {{ sourceLabel[t.source] }}@if (t.pending) { · pending }</div>
      @if (t.description && t.description !== t.payee) { <div class="small muted ellipsis">{{ t.description }}</div> }
      @if (t.categoryName) { <div class="small">{{ t.categoryName }}</div> }
      @if (t.notes) { <div class="small"><em>{{ t.notes }}</em></div> }
    </ng-template>
  `,
  styles: `
    .pair { display: grid; grid-template-columns: 1fr auto 1fr; gap: 12px 16px; align-items: center; margin-bottom: 12px; }
    .side { min-width: 0; }
    .payee { font: var(--mat-sys-title-small); }
    .vs { color: var(--mat-sys-on-surface-variant); }
    .actions { grid-column: 1 / -1; display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
    @media (max-width: 640px) { .pair { grid-template-columns: 1fr; } .vs { justify-self: center; transform: rotate(90deg); } }
  `,
})
export class ReviewPage {
  private api = inject(Api);
  private snack = inject(MatSnackBar);
  private session = inject(Session);
  protected data = signal<Review | null>(null);
  protected sourceLabel: Record<string, string> = { manual: 'entered by hand', import: 'imported', simplefin: 'synced' };

  constructor() {
    void this.load();
  }

  private async load() {
    this.data.set(await this.api.review());
    void this.session.refreshReviewCount();
  }

  async dup(t: Transaction, action: 'keep' | 'discard') {
    try {
      await this.api.resolveDuplicate(t.id, action);
      await this.load();
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  async transfer(out: Transaction, into: Transaction, action: 'link' | 'dismiss') {
    try {
      await this.api.resolveTransfer(out.id, into.id, action);
      await this.load();
    } catch (e) {
      toastError(this.snack, e);
    }
  }
}

