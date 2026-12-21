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
import { PALETTE, centsToInput, parseMoney } from '../core/format';
import type { Bucket, BucketInput, Moneyline } from '../core/models';
import { toastError } from './dialogs';
import { Session } from '../core/session';

export interface BucketDialogData {
  bucket?: Bucket;
  moneylineId?: string;
}

@Component({
  imports: [MatDialogModule, MatButtonModule, MatFormFieldModule, MatInputModule, MatSelectModule, MatSlideToggleModule, FormsModule],
  template: `
    <h2 mat-dialog-title>{{ bucket ? 'Edit savings plan' : 'New savings plan' }}</h2>
    <form (ngSubmit)="save()">
      <mat-dialog-content class="dialog-form">
        <mat-form-field>
          <mat-label>What are you saving for?</mat-label>
          <input matInput [(ngModel)]="name" name="name" required cdkFocusInitial placeholder="e.g. New toy" />
        </mat-form-field>
        <mat-form-field>
          <mat-label>Savings moneyline</mat-label>
          <mat-select [(ngModel)]="moneylineId" name="ml" required>
            @for (m of moneylines(); track m.id) { <mat-option [value]="m.id">{{ m.name }}</mat-option> }
          </mat-select>
        </mat-form-field>
        <div class="two">
          <mat-form-field>
            <mat-label>Goal amount</mat-label>
            <span matTextPrefix>$&nbsp;</span>
            <input matInput [(ngModel)]="target" name="target" inputmode="decimal" />
          </mat-form-field>
          <mat-form-field>
            <mat-label>Goal date (optional)</mat-label>
            <input matInput type="date" [(ngModel)]="targetDate" name="targetDate" />
          </mat-form-field>
        </div>
        <div class="two">
          <mat-form-field>
            <mat-label>Planned monthly contribution</mat-label>
            <span matTextPrefix>$&nbsp;</span>
            <input matInput [(ngModel)]="monthly" name="monthly" inputmode="decimal" />
          </mat-form-field>
          @if (!bucket) {
            <mat-form-field>
              <mat-label>Already saved</mat-label>
              <span matTextPrefix>$&nbsp;</span>
              <input matInput [(ngModel)]="starting" name="starting" inputmode="decimal" />
            </mat-form-field>
          }
        </div>
        <div class="row">
          <mat-slide-toggle [(ngModel)]="auto" name="auto">Add the monthly contribution automatically on day</mat-slide-toggle>
          <mat-form-field class="day">
            <input matInput type="number" min="1" max="28" [(ngModel)]="day" name="day" aria-label="Contribution day" />
          </mat-form-field>
        </div>
        @if (canSetPrivate) {
          <mat-slide-toggle [(ngModel)]="isPrivate" name="isPrivate">Private: only I can see this plan</mat-slide-toggle>
          @if (isPrivate) {
            <div class="small muted">Others see its money counted as "private plans", with no name or details. Good for gifts.</div>
          }
        }
        <div class="colors">
          <span class="muted small">Color</span>
          @for (c of palette; track c) {
            <button type="button" class="swatch" [style.background]="c" [class.sel]="color === c" (click)="color = c" [attr.aria-label]="'Color ' + c"></button>
          }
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
    .day { width: 80px; }
    .colors { display: flex; align-items: center; gap: 8px; margin: 8px 0 16px; flex-wrap: wrap; }
    .swatch { width: 24px; height: 24px; border-radius: 50%; border: 2px solid transparent; cursor: pointer; padding: 0; }
    .swatch.sel { border-color: var(--mat-sys-on-surface); }
  `,
})
export class BucketDialog implements OnInit {
  private data = inject<BucketDialogData>(MAT_DIALOG_DATA);
  private ref = inject(MatDialogRef<BucketDialog>);
  private api = inject(Api);
  private snack = inject(MatSnackBar);
  private session = inject(Session);
  protected palette = PALETTE;
  protected moneylines = signal<Moneyline[]>([]);
  protected saving = signal(false);

  protected bucket = this.data.bucket;
  protected name = this.bucket?.name ?? '';
  protected moneylineId = this.bucket?.moneylineId ?? this.data.moneylineId ?? '';
  protected target = centsToInput(this.bucket?.targetCents);
  protected targetDate = this.bucket?.targetDate ?? '';
  protected monthly = centsToInput(this.bucket?.monthlyContributionCents || null);
  protected starting = '';
  protected auto = this.bucket?.autoContribute ?? false;
  protected day = this.bucket?.contributionDay ?? 1;
  protected color = this.bucket?.color ?? PALETTE[0];
  protected notes = this.bucket?.notes ?? '';
  protected isPrivate = this.bucket?.isPrivate ?? false;
  /** New plans, or ones you made. */
  protected canSetPrivate = !this.bucket || this.bucket.createdBy === this.session.user()?.id;

  async ngOnInit() {
    const all = await this.api.moneylines('all');
    const savings = all.filter((m) => m.class === 'asset' && (m.kind === 'savings' || m.bucketCount > 0 || m.id === this.moneylineId));
    this.moneylines.set(savings.length ? savings : all.filter((m) => m.class === 'asset'));
    if (!this.moneylineId && this.moneylines().length) this.moneylineId = this.moneylines()[0].id;
  }

  async save() {
    if (!this.name.trim() || !this.moneylineId) return;
    const body: BucketInput = {
      name: this.name.trim(),
      moneylineId: this.moneylineId,
      targetCents: parseMoney(this.target),
      targetDate: this.targetDate || null,
      monthlyContributionCents: Math.max(0, parseMoney(this.monthly) ?? 0),
      autoContribute: this.auto,
      contributionDay: Math.min(28, Math.max(1, Number(this.day) || 1)),
      color: this.color,
      notes: this.notes,
    };
    if (this.canSetPrivate) body.isPrivate = this.isPrivate;
    if (!this.bucket) body.startingCents = parseMoney(this.starting) ?? 0;
    this.saving.set(true);
    try {
      const b = this.bucket ? await this.api.updateBucket(this.bucket.id, body) : await this.api.createBucket(body);
      this.ref.close(b);
    } catch (e) {
      toastError(this.snack, e);
    } finally {
      this.saving.set(false);
    }
  }

  static open(dialog: MatDialog, data: BucketDialogData = {}): Promise<Bucket | undefined> {
    return firstValueFrom(dialog.open(BucketDialog, { data, maxWidth: '96vw' }).afterClosed());
  }
}
