import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MAT_DIALOG_DATA, MatDialog, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatSnackBar } from '@angular/material/snack-bar';
import { firstValueFrom } from 'rxjs';
import { Api } from '../core/api';
import { ASSET_KINDS, KIND_LABELS, LIABILITY_KINDS, PALETTE, centsToInput, isLiability, parseMoney, todayISO } from '../core/format';
import type { Institution, Moneyline, MoneylineInput, MoneylineKind } from '../core/models';
import { Session } from '../core/session';
import { toastError } from './dialogs';

@Component({
  imports: [MatDialogModule, MatButtonModule, MatFormFieldModule, MatInputModule, MatSelectModule, MatSlideToggleModule, FormsModule],
  template: `
    <h2 mat-dialog-title>{{ data ? 'Edit moneyline' : 'New moneyline' }}</h2>
    <form (ngSubmit)="save()">
      <mat-dialog-content class="dialog-form">
        <mat-form-field>
          <mat-label>Name</mat-label>
          <input matInput [(ngModel)]="name" name="name" required cdkFocusInitial placeholder="e.g. Joint checking" />
        </mat-form-field>
        <div class="two">
          <mat-form-field>
            <mat-label>Type</mat-label>
            <mat-select [(ngModel)]="kind" name="kind">
              <mat-optgroup label="Assets">
                @for (k of assetKinds; track k) { <mat-option [value]="k">{{ labels[k] }}</mat-option> }
              </mat-optgroup>
              <mat-optgroup label="Liabilities">
                @for (k of liabilityKinds; track k) { <mat-option [value]="k">{{ labels[k] }}</mat-option> }
              </mat-optgroup>
            </mat-select>
          </mat-form-field>
          <mat-form-field>
            <mat-label>Owner</mat-label>
            <mat-select [(ngModel)]="owner" name="owner" (selectionChange)="ownerChanged()">
              <mat-option value="joint">Joint (both of us)</mat-option>
              @for (u of session.users(); track u.id) { <mat-option [value]="u.id">{{ u.displayName }}</mat-option> }
            </mat-select>
          </mat-form-field>
        </div>
        <mat-slide-toggle [(ngModel)]="isPrivate" name="private" [disabled]="owner !== session.user()?.id">
          Private: only I can see it, and it stays out of household totals
        </mat-slide-toggle>
        <div style="height: 12px"></div>
        <mat-form-field>
          <mat-label>Institution</mat-label>
          <mat-select [(ngModel)]="institutionId" name="inst">
            <mat-option [value]="null">None</mat-option>
            @for (i of institutions(); track i.id) { <mat-option [value]="i.id">{{ i.name }}</mat-option> }
          </mat-select>
        </mat-form-field>
        @if (!data) {
          <div class="two">
            <mat-form-field>
              <mat-label>{{ liability() ? 'Amount owed' : 'Current balance' }}</mat-label>
              <span matTextPrefix>$&nbsp;</span>
              <input matInput [(ngModel)]="balance" name="balance" inputmode="decimal" placeholder="0.00" />
            </mat-form-field>
            <mat-form-field>
              <mat-label>As of</mat-label>
              <input matInput type="date" [(ngModel)]="asOf" name="asOf" />
            </mat-form-field>
          </div>
        }
        <div class="two">
          <mat-form-field>
            <mat-label>{{ liability() ? 'Interest rate (APR %)' : 'Interest rate (APY %)' }}</mat-label>
            <input matInput [(ngModel)]="rate" name="rate" inputmode="decimal" />
          </mat-form-field>
          @if (liability()) {
            <mat-form-field>
              <mat-label>Monthly payment</mat-label>
              <span matTextPrefix>$&nbsp;</span>
              <input matInput [(ngModel)]="payment" name="payment" inputmode="decimal" />
            </mat-form-field>
          }
        </div>
        @if (kind === 'credit_card') {
          <mat-form-field>
            <mat-label>Credit limit</mat-label>
            <span matTextPrefix>$&nbsp;</span>
            <input matInput [(ngModel)]="limit" name="limit" inputmode="decimal" />
          </mat-form-field>
        }
        <div class="colors">
          <span class="muted small">Color</span>
          @for (c of palette; track c) {
            <button type="button" class="swatch" [style.background]="c" [class.sel]="color === c" (click)="color = c" [attr.aria-label]="'Color ' + c"></button>
          }
        </div>
        <div class="two">
          <mat-form-field class="grow">
            <mat-label>Visible note</mat-label>
            <input matInput [(ngModel)]="callout" name="callout" maxlength="80" placeholder="0% interest until 03/2027" />
            <mat-hint>Shown on cards and lists</mat-hint>
          </mat-form-field>
          <mat-form-field>
            <mat-label>Ends (optional)</mat-label>
            <input matInput type="date" [(ngModel)]="calloutUntil" name="calloutUntil" />
            <mat-hint>Turns orange 60 days before</mat-hint>
          </mat-form-field>
        </div>
        <mat-form-field>
          <mat-label>Notes</mat-label>
          <textarea matInput [(ngModel)]="notes" name="notes" rows="2"></textarea>
        </mat-form-field>
      </mat-dialog-content>
      <mat-dialog-actions align="end">
        <button mat-button type="button" mat-dialog-close>Cancel</button>
        <button mat-flat-button type="submit" [disabled]="saving()">Save</button>
      </mat-dialog-actions>
    </form>
  `,
  styles: `
    .colors { display: flex; align-items: center; gap: 8px; margin: 4px 0 16px; flex-wrap: wrap; }
    .swatch { width: 24px; height: 24px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; padding: 0; }
    .swatch.sel { border-color: var(--mat-sys-on-surface); }
  `,
})
export class MoneylineDialog implements OnInit {
  protected data = inject<Moneyline | null>(MAT_DIALOG_DATA);
  private ref = inject(MatDialogRef<MoneylineDialog>);
  private api = inject(Api);
  private snack = inject(MatSnackBar);
  protected session = inject(Session);
  protected labels = KIND_LABELS;
  protected assetKinds = ASSET_KINDS;
  protected liabilityKinds = LIABILITY_KINDS;
  protected palette = PALETTE;
  protected institutions = signal<Institution[]>([]);
  protected saving = signal(false);

  protected name = this.data?.name ?? '';
  protected kind: MoneylineKind = this.data?.kind ?? 'checking';
  protected owner = this.data ? (this.data.ownerId ?? 'joint') : 'joint';
  protected isPrivate = this.data?.isPrivate ?? false;
  protected institutionId = this.data?.institutionId ?? null;
  protected balance = '';
  protected asOf = todayISO();
  protected rate = this.data?.interestRate != null ? String(this.data.interestRate) : '';
  protected payment = centsToInput(this.data?.paymentCents);
  protected limit = centsToInput(this.data?.creditLimitCents);
  protected color = this.data?.color ?? PALETTE[0];
  protected notes = this.data?.notes ?? '';
  protected callout = this.data?.callout ?? '';
  protected calloutUntil = this.data?.calloutUntil ?? '';

  protected liability = () => isLiability(this.kind);

  async ngOnInit() {
    this.institutions.set(await this.api.institutions());
  }

  ownerChanged() {
    if (this.owner !== this.session.user()?.id) this.isPrivate = false;
  }

  async save() {
    if (!this.name.trim()) return;
    const rate = this.rate.trim() ? Number(this.rate) : null;
    if (rate !== null && !Number.isFinite(rate)) return toastError(this.snack, new Error('Interest rate must be a number'));
    const body: MoneylineInput = {
      name: this.name.trim(),
      kind: this.kind,
      ownerId: this.owner === 'joint' ? null : this.owner,
      isPrivate: this.isPrivate,
      institutionId: this.institutionId,
      interestRate: rate,
      paymentCents: this.liability() ? parseMoney(this.payment) : null,
      creditLimitCents: this.kind === 'credit_card' ? parseMoney(this.limit) : null,
      color: this.color,
      notes: this.notes,
      callout: this.callout.trim(),
      calloutUntil: this.callout.trim() && this.calloutUntil ? this.calloutUntil : null,
    };
    if (!this.data) {
      const b = parseMoney(this.balance);
      if (b !== null) {
        // Liabilities are stored negative (money owed); users type the owed amount as positive.
        body.openingBalanceCents = this.liability() ? -Math.abs(b) : b;
        body.openingBalanceDate = this.asOf;
      }
    }
    this.saving.set(true);
    try {
      const m = this.data ? await this.api.updateMoneyline(this.data.id, body) : await this.api.createMoneyline(body);
      this.ref.close(m);
    } catch (e) {
      toastError(this.snack, e);
    } finally {
      this.saving.set(false);
    }
  }

  static open(dialog: MatDialog, data: Moneyline | null = null): Promise<Moneyline | undefined> {
    return firstValueFrom(dialog.open(MoneylineDialog, { data, maxWidth: '96vw' }).afterClosed());
  }
}
