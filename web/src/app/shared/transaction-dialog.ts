import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import { MAT_DIALOG_DATA, MatDialog, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatSnackBar } from '@angular/material/snack-bar';
import { firstValueFrom } from 'rxjs';
import { Api } from '../core/api';
import { IsoDatePipe, MoneyPipe, categoryGroups, centsToInput, money, parseMoney, todayISO } from '../core/format';
import type { Moneyline, Transaction, TransactionInput } from '../core/models';
import { Session } from '../core/session';
import { ConfirmDialog, toastError } from './dialogs';

export interface TxnDialogData {
  txn?: Transaction;
  moneylineId?: string;
}

interface SplitRow {
  categoryId: string | null;
  amount: string;
  note: string;
}

@Component({
  imports: [
    MatDialogModule, MatButtonModule, MatButtonToggleModule, MatFormFieldModule, MatInputModule, MatSelectModule, MatSlideToggleModule,
    MatIconModule, FormsModule, MoneyPipe, IsoDatePipe,
  ],
  template: `
    <h2 mat-dialog-title>{{ txn ? 'Edit transaction' : 'New transaction' }}</h2>
    <form (ngSubmit)="save()">
      <mat-dialog-content class="dialog-form">
        <mat-form-field>
          <mat-label>Moneyline</mat-label>
          <mat-select [(ngModel)]="moneylineId" name="ml" required>
            @for (m of moneylines(); track m.id) { <mat-option [value]="m.id">{{ m.name }}</mat-option> }
          </mat-select>
        </mat-form-field>
        <mat-button-toggle-group [(ngModel)]="direction" name="dir" class="dir" hideSingleSelectionIndicator>
          <mat-button-toggle value="out"><mat-icon>arrow_upward</mat-icon> Money out</mat-button-toggle>
          <mat-button-toggle value="in"><mat-icon>arrow_downward</mat-icon> Money in</mat-button-toggle>
        </mat-button-toggle-group>
        <div class="two">
          <mat-form-field>
            <mat-label>Amount</mat-label>
            <span matTextPrefix>$&nbsp;</span>
            <input matInput [(ngModel)]="amount" name="amount" inputmode="decimal" required cdkFocusInitial />
          </mat-form-field>
          <mat-form-field>
            <mat-label>Date</mat-label>
            <input matInput type="date" [(ngModel)]="postedOn" name="date" required />
          </mat-form-field>
        </div>
        <mat-form-field>
          <mat-label>Payee</mat-label>
          <input matInput [(ngModel)]="payee" name="payee" />
        </mat-form-field>
        <mat-form-field>
          <mat-label>Description</mat-label>
          <input matInput [(ngModel)]="description" name="desc" />
        </mat-form-field>

        @if (!isTransfer()) {
          @if (!splitting()) {
            <div class="row">
              <mat-form-field class="grow">
                <mat-label>Category</mat-label>
                <mat-select [(ngModel)]="categoryId" name="cat">
                  <mat-option [value]="null">Uncategorized{{ txn ? '' : ' (auto rules apply)' }}</mat-option>
                  @for (g of groups(); track g.parent.id) {
                    <mat-optgroup [label]="g.parent.name">
                      <mat-option [value]="g.parent.id">{{ g.parent.name }} (general)</mat-option>
                      @for (c of g.children; track c.id) { <mat-option [value]="c.id">{{ c.name }}</mat-option> }
                    </mat-optgroup>
                  }
                </mat-select>
              </mat-form-field>
              @if (txn) {
                <button mat-button type="button" (click)="startSplit()"><mat-icon>call_split</mat-icon> Split</button>
              }
            </div>
          } @else {
            <div class="splits">
              <div class="row"><strong>Splits</strong><span class="spacer"></span>
                <span class="small" [class.neg]="remaining() !== 0">Remaining {{ remaining() | money }}</span></div>
              @for (s of splits; track $index; let i = $index) {
                <div class="row split-row">
                  <mat-form-field class="grow">
                    <mat-label>Category</mat-label>
                    <mat-select [(ngModel)]="s.categoryId" [name]="'sc' + i">
                      <mat-option [value]="null">Uncategorized</mat-option>
                      @for (g of groups(); track g.parent.id) {
                        <mat-optgroup [label]="g.parent.name">
                          <mat-option [value]="g.parent.id">{{ g.parent.name }}</mat-option>
                          @for (c of g.children; track c.id) { <mat-option [value]="c.id">{{ c.name }}</mat-option> }
                        </mat-optgroup>
                      }
                    </mat-select>
                  </mat-form-field>
                  <mat-form-field class="amt">
                    <mat-label>Amount</mat-label>
                    <input matInput [(ngModel)]="s.amount" [name]="'sa' + i" inputmode="decimal" (ngModelChange)="tick.set(tick() + 1)" />
                  </mat-form-field>
                  <button mat-icon-button type="button" (click)="removeSplit(i)" aria-label="Remove split"><mat-icon>close</mat-icon></button>
                </div>
              }
              <div class="row">
                <button mat-button type="button" (click)="addSplit()"><mat-icon>add</mat-icon> Add split</button>
                <button mat-button type="button" (click)="cancelSplit()">Remove all splits</button>
              </div>
            </div>
          }
        }

        @if (txn) {
          <div class="transfer">
            <div class="row">
              <mat-icon>swap_horiz</mat-icon>
              <div class="grow">
                @if (isTransfer()) {
                  <div>Transfer
                    @if (peerLabel()) { · {{ peerLabel() }} }
                  </div>
                  <div class="small muted">Not counted as spending or income.</div>
                } @else {
                  <div>Not a transfer</div>
                  <div class="small muted">Mark card payments and moves between moneylines as transfers.</div>
                }
              </div>
              @if (isTransfer()) {
                <button mat-button type="button" (click)="unmarkTransfer()">Unmark</button>
              } @else {
                <button mat-button type="button" (click)="markTransfer()">Mark as transfer</button>
              }
              <button mat-button type="button" (click)="loadCandidates()">Find match</button>
            </div>
            @if (candidates(); as list) {
              @for (c of list; track c.id) {
                <div class="row cand">
                  <span class="grow ellipsis">{{ c.postedOn | isoDate }} · {{ c.moneylineName }} · {{ c.payee || c.description }}</span>
                  <span class="num">{{ c.amountCents | money }}</span>
                  <button mat-stroked-button type="button" (click)="link(c)">Link</button>
                </div>
              } @empty {
                <div class="small muted">No matching opposite transaction within a week.</div>
              }
            }
          </div>
        }

        <mat-form-field>
          <mat-label>Notes</mat-label>
          <textarea matInput [(ngModel)]="notes" name="notes" rows="2"></textarea>
        </mat-form-field>
        <mat-slide-toggle [(ngModel)]="pending" name="pending">Pending</mat-slide-toggle>
        @if (txn) {
          <div class="small muted meta">
            Source: {{ txn.source }}@if (txn.createdBy) { · added by {{ txn.createdBy }} }
          </div>
        }
      </mat-dialog-content>
      <mat-dialog-actions>
        @if (txn) {
          <button mat-button type="button" class="danger" (click)="remove()"><mat-icon>delete</mat-icon> Delete</button>
        }
        <span class="spacer"></span>
        <button mat-button type="button" mat-dialog-close>Cancel</button>
        <button mat-flat-button type="submit" [disabled]="saving()">Save</button>
      </mat-dialog-actions>
    </form>
  `,
  styles: `
    .dir { margin-bottom: 16px; align-self: flex-start; }
    .dir mat-icon { font-size: 18px; width: 18px; height: 18px; vertical-align: -3px; }
    .splits, .transfer { border: 1px solid var(--mat-sys-outline-variant); border-radius: 12px; padding: 12px; margin-bottom: 16px; }
    .split-row .amt { width: 120px; flex: none; }
    .cand { padding: 4px 0; }
    .danger { color: var(--mat-sys-error); }
    .meta { margin-top: 12px; }
  `,
})
export class TransactionDialog implements OnInit {
  private data = inject<TxnDialogData>(MAT_DIALOG_DATA);
  private ref = inject(MatDialogRef<TransactionDialog>);
  private api = inject(Api);
  private snack = inject(MatSnackBar);
  private dialog = inject(MatDialog);
  private session = inject(Session);

  protected txn = this.data.txn;
  protected moneylines = signal<Moneyline[]>([]);
  protected groups = computed(() => categoryGroups(this.session.categories()));
  protected saving = signal(false);
  protected candidates = signal<Transaction[] | null>(null);
  protected isTransfer = signal(this.txn?.isTransfer ?? false);
  protected peerLabel = signal(this.describePeer(this.txn));
  protected splitting = signal((this.txn?.splits.length ?? 0) > 0);
  protected tick = signal(0);

  protected moneylineId = this.txn?.moneylineId ?? this.data.moneylineId ?? '';
  protected direction: 'in' | 'out' = this.txn && this.txn.amountCents > 0 ? 'in' : 'out';
  protected amount = this.txn ? centsToInput(Math.abs(this.txn.amountCents)) : '';
  protected postedOn = this.txn?.postedOn ?? todayISO();
  protected payee = this.txn?.payee ?? '';
  protected description = this.txn?.description ?? '';
  protected categoryId: string | null = this.txn?.categoryId ?? null;
  protected notes = this.txn?.notes ?? '';
  protected pending = this.txn?.pending ?? false;
  protected splits: SplitRow[] = (this.txn?.splits ?? []).map((s) => ({ categoryId: s.categoryId, amount: centsToInput(Math.abs(s.amountCents)), note: s.note }));

  private signedAmount() {
    const v = parseMoney(this.amount);
    if (v === null) return null;
    return this.direction === 'out' ? -Math.abs(v) : Math.abs(v);
  }

  protected remaining = computed(() => {
    this.tick();
    const total = Math.abs(parseMoney(this.amount) ?? 0);
    return total - this.splits.reduce((s, r) => s + Math.abs(parseMoney(r.amount) ?? 0), 0);
  });

  async ngOnInit() {
    const list = await this.api.moneylines('all');
    this.moneylines.set(list);
    if (!this.moneylineId && list.length) this.moneylineId = list[0].id;
  }

  private describePeer(t?: Transaction) {
    if (!t?.transferPeer) return '';
    return t.transferPeer.hidden ? 'with a private moneyline' : `with ${t.transferPeer.moneylineName}`;
  }

  startSplit() {
    this.splitting.set(true);
    this.splits = [
      { categoryId: this.categoryId, amount: this.amount, note: '' },
      { categoryId: null, amount: '', note: '' },
    ];
    this.tick.set(this.tick() + 1);
  }
  addSplit() {
    this.splits.push({ categoryId: null, amount: centsToInput(Math.max(0, this.remaining())), note: '' });
    this.tick.set(this.tick() + 1);
  }
  removeSplit(i: number) {
    this.splits.splice(i, 1);
    this.tick.set(this.tick() + 1);
  }
  cancelSplit() {
    this.splits = [];
    this.splitting.set(false);
  }

  async markTransfer() {
    await this.applyTransfer(true, null);
  }
  async unmarkTransfer() {
    await this.applyTransfer(false, null);
  }
  async link(c: Transaction) {
    await this.applyTransfer(true, c.id);
    this.candidates.set(null);
  }
  private async applyTransfer(on: boolean, peerId: string | null) {
    try {
      const t = await this.api.setTransfer(this.txn!.id, on, peerId);
      this.isTransfer.set(t.isTransfer);
      this.peerLabel.set(this.describePeer(t));
      this.categoryId = t.categoryId;
      this.splits = [];
      this.splitting.set(false);
    } catch (e) {
      toastError(this.snack, e);
    }
  }
  async loadCandidates() {
    try {
      this.candidates.set(await this.api.transferCandidates(this.txn!.id));
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  async save() {
    const amountCents = this.signedAmount();
    if (!this.moneylineId || !amountCents || !this.postedOn) return toastError(this.snack, new Error('Moneyline, amount and date are required'));
    const body: TransactionInput = {
      moneylineId: this.moneylineId,
      postedOn: this.postedOn,
      amountCents,
      payee: this.payee.trim(),
      description: this.description.trim(),
      notes: this.notes,
      pending: this.pending,
    };
    if (!this.isTransfer()) {
      if (this.splitting() && this.txn) {
        const sign = amountCents < 0 ? -1 : 1;
        body.splits = this.splits.map((s) => ({ categoryId: s.categoryId, amountCents: sign * Math.abs(parseMoney(s.amount) ?? 0), note: s.note }));
        if (this.remaining() !== 0) return toastError(this.snack, new Error(`Splits are off by ${money(this.remaining())}`));
      } else {
        body.categoryId = this.categoryId;
        if (this.txn?.splits.length) body.splits = null;
      }
    }
    this.saving.set(true);
    try {
      const t = this.txn ? await this.api.updateTransaction(this.txn.id, body) : await this.api.createTransaction(body);
      this.ref.close(t);
    } catch (e) {
      toastError(this.snack, e);
    } finally {
      this.saving.set(false);
    }
  }

  async remove() {
    const ok = await ConfirmDialog.open(this.dialog, {
      title: 'Delete transaction?',
      message: 'Synced or imported rows will not come back on the next sync.',
      confirm: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      await this.api.deleteTransaction(this.txn!.id);
      this.ref.close('deleted');
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  static open(dialog: MatDialog, data: TxnDialogData): Promise<Transaction | 'deleted' | undefined> {
    return firstValueFrom(dialog.open(TransactionDialog, { data, maxWidth: '96vw', width: '560px' }).afterClosed());
  }
}
