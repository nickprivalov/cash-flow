import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatDialog } from '@angular/material/dialog';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatSnackBar } from '@angular/material/snack-bar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { RouterLink } from '@angular/router';
import { Api } from '../../core/api';
import { IsoDatePipe, MoneyPipe } from '../../core/format';
import type { ImportBatch, ImportMapping, ImportPreview, ImportProfile, ImportRow, Moneyline } from '../../core/models';
import { Session } from '../../core/session';
import { ConfirmDialog, toast, toastError } from '../../shared/dialogs';

const MAX_FILE = 15 * 1024 * 1024;

@Component({
  selector: 'app-import',
  imports: [FormsModule, MoneyPipe, IsoDatePipe, RouterLink, MatButtonModule, MatCheckboxModule, MatFormFieldModule, MatIconModule,
    MatInputModule, MatSelectModule, MatTooltipModule],
  template: `
    <div class="page">
      <div class="page-header"><h1>Import transactions</h1></div>
      <div class="card">
        <p class="muted">CSV, OFX or QFX exports from your bank. Rows already in the moneyline are recognized and skipped;
          near-matches go to the review queue.</p>
        <div class="row wrap">
          <mat-form-field class="grow"><mat-label>Into moneyline</mat-label>
            <mat-select [ngModel]="moneylineId()" (ngModelChange)="moneylineId.set($event); reset()">
              @for (m of moneylines(); track m.id) { <mat-option [value]="m.id">{{ m.name }} · {{ m.ownerName ?? 'Joint' }}</mat-option> }
            </mat-select></mat-form-field>
          <mat-form-field class="grow"><mat-label>Saved column layout</mat-label>
            <mat-select [ngModel]="profileId()" (ngModelChange)="pickProfile($event)">
              <mat-option value="">Detect automatically</mat-option>
              @for (p of profiles(); track p.id) { <mat-option [value]="p.id">{{ p.name }}</mat-option> }
            </mat-select></mat-form-field>
          <input #file type="file" hidden accept=".csv,.txt,.ofx,.qfx,text/csv" (change)="onFile(file)" />
          <button mat-flat-button [disabled]="!moneylineId()" (click)="file.click()"><mat-icon>upload_file</mat-icon> Choose file</button>
        </div>
        @if (filename()) { <div class="small muted">File: {{ filename() }}</div> }
      </div>

      @if (preview(); as p) {
        @if (p.format === 'csv' && mapping(); as m) {
          <div class="section-title">Columns</div>
          <div class="card">
            @if (p.sampleRows?.length) {
              <div class="sample"><table class="data">
                <tr>@for (h of colNames(); track $index) { <th>{{ $index + 1 }}. {{ h }}</th> }</tr>
                @for (r of p.sampleRows!.slice(0, 3); track $index) { <tr>@for (c of r; track $index) { <td class="ellipsis">{{ c }}</td> }</tr> }
              </table></div>
            }
            <div class="mapping">
              <mat-form-field><mat-label>Date column</mat-label>
                <mat-select [(ngModel)]="m.dateColumn">@for (h of colNames(); track $index) { <mat-option [value]="$index">{{ h }}</mat-option> }</mat-select></mat-form-field>
              <mat-form-field><mat-label>Date format</mat-label>
                <mat-select [(ngModel)]="m.dateFormat"><mat-option value="auto">Auto</mat-option><mat-option value="MDY">Month/Day/Year</mat-option>
                  <mat-option value="DMY">Day/Month/Year</mat-option><mat-option value="YMD">Year-Month-Day</mat-option></mat-select></mat-form-field>
              <mat-form-field><mat-label>Amounts</mat-label>
                <mat-select [(ngModel)]="m.amountMode"><mat-option value="single">One column (+/−)</mat-option>
                  <mat-option value="split">Separate debit &amp; credit</mat-option></mat-select></mat-form-field>
              @if (m.amountMode === 'single') {
                <mat-form-field><mat-label>Amount column</mat-label>
                  <mat-select [(ngModel)]="m.amountColumn">@for (h of colNames(); track $index) { <mat-option [value]="$index">{{ h }}</mat-option> }</mat-select></mat-form-field>
              } @else {
                <mat-form-field><mat-label>Debit (out) column</mat-label>
                  <mat-select [(ngModel)]="m.debitColumn">@for (h of colNames(); track $index) { <mat-option [value]="$index">{{ h }}</mat-option> }</mat-select></mat-form-field>
                <mat-form-field><mat-label>Credit (in) column</mat-label>
                  <mat-select [(ngModel)]="m.creditColumn">@for (h of colNames(); track $index) { <mat-option [value]="$index">{{ h }}</mat-option> }</mat-select></mat-form-field>
              }
              <mat-form-field><mat-label>Payee column</mat-label>
                <mat-select [(ngModel)]="m.payeeColumn"><mat-option [value]="-1">None</mat-option>
                  @for (h of colNames(); track $index) { <mat-option [value]="$index">{{ h }}</mat-option> }</mat-select></mat-form-field>
              <mat-form-field><mat-label>Description column</mat-label>
                <mat-select [(ngModel)]="m.descriptionColumn"><mat-option [value]="-1">None</mat-option>
                  @for (h of colNames(); track $index) { <mat-option [value]="$index">{{ h }}</mat-option> }</mat-select></mat-form-field>
              <mat-form-field><mat-label>Unique ID column</mat-label>
                <mat-select [(ngModel)]="m.externalIdColumn"><mat-option [value]="-1">None</mat-option>
                  @for (h of colNames(); track $index) { <mat-option [value]="$index">{{ h }}</mat-option> }</mat-select>
                <mat-hint>Optional; helps re-imports</mat-hint></mat-form-field>
              <mat-form-field><mat-label>Delimiter</mat-label>
                <mat-select [(ngModel)]="m.delimiter"><mat-option value=",">Comma</mat-option><mat-option value=";">Semicolon</mat-option>
                  <mat-option value="&#9;">Tab</mat-option><mat-option value="|">Pipe</mat-option></mat-select></mat-form-field>
              <mat-form-field><mat-label>Skip lines at top</mat-label><input matInput type="number" min="0" [(ngModel)]="m.skipRows" /></mat-form-field>
            </div>
            <div class="row wrap">
              <mat-checkbox [(ngModel)]="m.hasHeader">First line is a header</mat-checkbox>
              <mat-checkbox [(ngModel)]="m.invert" matTooltip="Use when the bank shows purchases as positive numbers">Flip signs</mat-checkbox>
              <span class="spacer"></span>
              <button mat-stroked-button (click)="runPreview()"><mat-icon>refresh</mat-icon> Re-check rows</button>
            </div>
          </div>
        }

        <div class="section-title">Rows</div>
        <div class="row wrap summary">
          <span class="chip">{{ counts().new }} new</span>
          <span class="chip warn">{{ counts().possible }} possible duplicate(s)</span>
          <span class="chip">{{ counts().exact }} already imported</span>
          @if (counts().error) { <span class="chip error">{{ counts().error }} unreadable</span> }
          @if (p.balanceCents !== null) { <span class="chip">Statement balance {{ p.balanceCents | money }} on {{ p.balanceDate | isoDate }}</span> }
        </div>
        <div class="card rows">
          <table class="data">
            <tr><th>Import</th><th>Date</th><th>Payee / description</th><th class="num">Amount</th><th>Status</th></tr>
            @for (r of p.rows; track r.row) {
              <tr [class.dim]="!willImport(r)">
                <td><mat-checkbox [checked]="willImport(r)" [disabled]="r.status === 'error' || r.status === 'exact'" (change)="toggle(r)"
                                  [attr.aria-label]="'Import row ' + r.row" /></td>
                <td>{{ r.date | isoDate }}</td>
                <td class="ellipsis">{{ r.payee }}@if (r.description && r.description !== r.payee) { <span class="muted"> · {{ r.description }}</span> }</td>
                <td class="num" [class.pos]="r.amountCents > 0">{{ r.amountCents | money: 'sign' }}</td>
                <td>
                  @switch (r.status) {
                    @case ('new') { <span class="chip">New</span> }
                    @case ('exact') { <span class="chip">Already imported</span> }
                    @case ('error') { <span class="chip error" [matTooltip]="r.error ?? ''">Unreadable</span> }
                    @case ('possible') {
                      <span class="chip warn" [matTooltip]="dupText(r)">Possible duplicate</span>
                      <mat-checkbox class="small" [checked]="notDup().has(r.row)" (change)="toggleNotDup(r)">Not a duplicate</mat-checkbox>
                    }
                  }
                </td>
              </tr>
            } @empty { <tr><td colspan="5" class="muted">No rows found in this file.</td></tr> }
          </table>
        </div>
        <div class="row wrap commit">
          @if (p.format === 'csv') {
            <mat-form-field subscriptSizing="dynamic"><mat-label>Save layout as (optional)</mat-label>
              <input matInput [(ngModel)]="profileName" placeholder="e.g. Chase checking CSV" /></mat-form-field>
          }
          <span class="spacer"></span>
          <button mat-button (click)="reset()">Cancel</button>
          <button mat-flat-button [disabled]="busy() || !importCount()" (click)="commit()">Import {{ importCount() }} row(s)</button>
        </div>
        @if (counts().possible) {
          <p class="small muted">Possible duplicates you leave unchecked as "Not a duplicate" are imported and held in the
            <a routerLink="/review">review queue</a> until you decide.</p>
        }
      }

      <div class="section-title">Recent imports</div>
      <div class="card">
        <table class="data">
          <tr><th>When</th><th>File</th><th>Moneyline</th><th class="num">Rows</th><th>By</th><th></th></tr>
          @for (b of batches(); track b.id) {
            <tr><td>{{ b.createdAt | isoDate }}</td><td class="ellipsis">{{ b.filename }}</td><td>{{ b.moneylineName }}</td>
              <td class="num">{{ b.rowCount }}</td><td>{{ b.createdBy }}</td>
              <td class="num"><button mat-button (click)="undo(b)"><mat-icon>undo</mat-icon> Undo</button></td></tr>
          } @empty { <tr><td colspan="6" class="muted">Nothing imported yet.</td></tr> }
        </table>
      </div>
    </div>
  `,
  styles: `
    .sample { overflow-x: auto; margin-bottom: 16px; }
    .sample td { max-width: 180px; }
    .mapping { display: grid; gap: 16px 12px; margin-bottom: 12px; grid-template-columns: repeat(auto-fill, minmax(min(100%, 200px), 1fr)); }
    .summary { margin-bottom: 8px; }
    .rows { max-height: 480px; overflow: auto; padding: 0; }
    .rows td.ellipsis { max-width: 360px; }
    tr.dim td { opacity: 0.5; }
    .commit { margin-top: 12px; align-items: center; }
  `,
})
export class ImportPage {
  private api = inject(Api);
  private dialog = inject(MatDialog);
  private snack = inject(MatSnackBar);
  private session = inject(Session);

  protected moneylines = signal<Moneyline[]>([]);
  protected profiles = signal<ImportProfile[]>([]);
  protected batches = signal<ImportBatch[]>([]);
  protected moneylineId = signal('');
  protected profileId = signal('');
  protected filename = signal('');
  private content = '';
  protected preview = signal<ImportPreview | null>(null);
  protected mapping = signal<ImportMapping | null>(null);
  protected skip = signal(new Set<number>());
  protected notDup = signal(new Set<number>());
  protected busy = signal(false);
  protected profileName = '';

  constructor() {
    // Every moneyline you can see, so you can import into your private ones whatever view is active.
    effect(() => {
      this.session.view();
      void this.api.moneylines('all').then((m) => {
        this.moneylines.set(m);
        if (!this.moneylineId() && m.length) this.moneylineId.set(m[0].id);
      });
    });
    void this.loadMeta();
  }

  private async loadMeta() {
    const [p, b] = await Promise.all([this.api.importProfiles(), this.api.importBatches()]);
    this.profiles.set(p);
    this.batches.set(b);
  }

  protected colNames = computed(() => {
    const p = this.preview();
    const width = Math.max(p?.headers?.length ?? 0, ...(p?.sampleRows ?? []).map((r) => r.length));
    return Array.from({ length: width }, (_, i) => p?.headers?.[i] || `Column ${i + 1}`);
  });

  protected counts = computed(() => {
    const c = { new: 0, exact: 0, possible: 0, error: 0 };
    for (const r of this.preview()?.rows ?? []) c[r.status]++;
    return c;
  });

  protected importCount = computed(() => (this.preview()?.rows ?? []).filter((r) => this.willImport(r)).length);

  protected willImport = (r: ImportRow) => r.status !== 'error' && r.status !== 'exact' && !this.skip().has(r.row);

  protected dupText = (r: ImportRow) =>
    r.duplicate ? `Looks like ${r.duplicate.payee} on ${r.duplicate.postedOn} (${(r.duplicate.amountCents / 100).toFixed(2)})` : '';

  reset() {
    this.preview.set(null);
    this.mapping.set(null);
    this.filename.set('');
    this.content = '';
    this.skip.set(new Set());
    this.notDup.set(new Set());
  }

  pickProfile(id: string) {
    this.profileId.set(id);
    const p = this.profiles().find((x) => x.id === id);
    if (p?.moneylineId && this.moneylines().some((m) => m.id === p.moneylineId)) this.moneylineId.set(p.moneylineId);
    if (this.content) {
      this.mapping.set(p ? structuredClone(p.mapping) : null);
      void this.runPreview();
    }
  }

  async onFile(input: HTMLInputElement) {
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    if (f.size > MAX_FILE) return toastError(this.snack, new Error('File is larger than 15 MB'));
    this.content = await f.text();
    this.filename.set(f.name);
    this.skip.set(new Set());
    this.notDup.set(new Set());
    const p = this.profiles().find((x) => x.id === this.profileId());
    this.mapping.set(p ? structuredClone(p.mapping) : null);
    await this.runPreview();
  }

  private request() {
    return { moneylineId: this.moneylineId(), filename: this.filename(), content: this.content, mapping: this.mapping() };
  }

  async runPreview() {
    if (!this.content || !this.moneylineId()) return;
    this.busy.set(true);
    try {
      const p = await this.api.previewImport(this.request());
      this.preview.set(p);
      this.mapping.set(p.mapping ? { ...p.mapping } : null);
    } catch (e) {
      toastError(this.snack, e);
    } finally {
      this.busy.set(false);
    }
  }

  toggle(r: ImportRow) {
    const s = new Set(this.skip());
    if (s.has(r.row)) s.delete(r.row);
    else s.add(r.row);
    this.skip.set(s);
  }

  toggleNotDup(r: ImportRow) {
    const s = new Set(this.notDup());
    if (s.has(r.row)) s.delete(r.row);
    else s.add(r.row);
    this.notDup.set(s);
  }

  async commit() {
    this.busy.set(true);
    try {
      const res = await this.api.commitImport({
        ...this.request(),
        skipRows: [...this.skip()],
        notDuplicateRows: [...this.notDup()],
        saveProfile: this.profileName.trim() || undefined,
      });
      toast(this.snack, `Imported ${res.inserted} row(s)` + (res.flagged ? `, ${res.flagged} held for review` : '') + (res.skipped ? `, ${res.skipped} skipped` : ''));
      this.profileName = '';
      this.reset();
      await this.loadMeta();
      void this.session.refreshReviewCount();
    } catch (e) {
      toastError(this.snack, e);
    } finally {
      this.busy.set(false);
    }
  }

  async undo(b: ImportBatch) {
    const ok = await ConfirmDialog.open(this.dialog, {
      title: 'Undo this import?',
      message: `Removes the ${b.rowCount} transaction(s) imported from ${b.filename} into ${b.moneylineName}.`,
      confirm: 'Undo import',
      danger: true,
    });
    if (!ok) return;
    try {
      await this.api.undoImport(b.id);
      await this.loadMeta();
      void this.session.refreshReviewCount();
    } catch (e) {
      toastError(this.snack, e);
    }
  }
}
