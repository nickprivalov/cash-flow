import { Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MAT_DIALOG_DATA, MatDialog, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatSnackBar } from '@angular/material/snack-bar';
import { firstValueFrom } from 'rxjs';
import { errorMessage } from '../core/api';

export interface ConfirmData {
  title: string;
  message: string;
  confirm?: string;
  danger?: boolean;
}

@Component({
  imports: [MatDialogModule, MatButtonModule],
  template: `
    <h2 mat-dialog-title>{{ data.title }}</h2>
    <mat-dialog-content>{{ data.message }}</mat-dialog-content>
    <mat-dialog-actions align="end">
      <button mat-button mat-dialog-close>Cancel</button>
      <button mat-flat-button [class.danger]="data.danger" [mat-dialog-close]="true">{{ data.confirm ?? 'OK' }}</button>
    </mat-dialog-actions>
  `,
  styles: `.danger { --mat-button-filled-container-color: var(--mat-sys-error); --mat-button-filled-label-text-color: var(--mat-sys-on-error); }`,
})
export class ConfirmDialog {
  protected data = inject<ConfirmData>(MAT_DIALOG_DATA);
  static open(dialog: MatDialog, data: ConfirmData): Promise<boolean> {
    return firstValueFrom(dialog.open(ConfirmDialog, { data }).afterClosed()).then((r) => r === true);
  }
}

export interface PromptField {
  key: string;
  label: string;
  type?: 'text' | 'password' | 'number' | 'date' | 'money' | 'select';
  value?: string;
  /** For type 'select'. */
  options?: { value: string; label: string }[];
  hint?: string;
  required?: boolean;
}

export interface PromptData {
  title: string;
  message?: string;
  fields: PromptField[];
  confirm?: string;
}

/** A small form dialog for one-off inputs (amount, name, password...). Resolves to the values, or null. */
@Component({
  imports: [MatDialogModule, MatButtonModule, MatFormFieldModule, MatInputModule, MatSelectModule, FormsModule],
  template: `
    <h2 mat-dialog-title>{{ data.title }}</h2>
    <form (ngSubmit)="submit()">
      <mat-dialog-content class="dialog-form">
        @if (data.message) {
          <p class="muted">{{ data.message }}</p>
        }
        @for (f of data.fields; track f.key; let first = $first) {
          <mat-form-field>
            <mat-label>{{ f.label }}</mat-label>
            @if (f.type === 'select') {
              <mat-select [(ngModel)]="values[f.key]" [name]="f.key" [required]="!!f.required">
                @for (o of f.options ?? []; track o.value) { <mat-option [value]="o.value">{{ o.label }}</mat-option> }
              </mat-select>
            } @else {
            @if (f.type === 'money') {
              <span matTextPrefix>$&nbsp;</span>
            }
            <input matInput [type]="f.type === 'money' ? 'text' : (f.type ?? 'text')" [inputMode]="f.type === 'money' ? 'decimal' : ''"
                   [(ngModel)]="values[f.key]" [name]="f.key" [required]="!!f.required" [attr.cdkFocusInitial]="first ? '' : null" />
            }
            @if (f.hint) {
              <mat-hint>{{ f.hint }}</mat-hint>
            }
          </mat-form-field>
        }
      </mat-dialog-content>
      <mat-dialog-actions align="end">
        <button mat-button type="button" mat-dialog-close>Cancel</button>
        <button mat-flat-button type="submit">{{ data.confirm ?? 'Save' }}</button>
      </mat-dialog-actions>
    </form>
  `,
})
export class PromptDialog {
  protected data = inject<PromptData>(MAT_DIALOG_DATA);
  private ref = inject(MatDialogRef<PromptDialog>);
  protected values: Record<string, string> = Object.fromEntries(this.data.fields.map((f) => [f.key, f.value ?? '']));

  submit() {
    if (this.data.fields.some((f) => f.required && !String(this.values[f.key] ?? '').trim())) return;
    this.ref.close(this.values);
  }

  static open(dialog: MatDialog, data: PromptData): Promise<Record<string, string> | null> {
    return firstValueFrom(dialog.open(PromptDialog, { data }).afterClosed()).then((r) => r ?? null);
  }
}

/** Snackbar helpers. */
export function toast(snack: MatSnackBar, message: string) {
  snack.open(message, undefined, { duration: 3000 });
}

export function toastError(snack: MatSnackBar, e: unknown) {
  snack.open(errorMessage(e), 'Dismiss', { duration: 6000 });
}
