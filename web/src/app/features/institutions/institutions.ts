import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog } from '@angular/material/dialog';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatSelectModule } from '@angular/material/select';
import { MatSnackBar } from '@angular/material/snack-bar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { RouterLink } from '@angular/router';
import { Api } from '../../core/api';
import { ASSET_KINDS, IsoDatePipe, KIND_LABELS, LIABILITY_KINDS, MoneyPipe } from '../../core/format';
import type { Institution, Moneyline, SimpleFinAccount, SimpleFinConnection, SyncResult } from '../../core/models';
import { Session } from '../../core/session';
import { ConfirmDialog, PromptDialog, toast, toastError } from '../../shared/dialogs';
import { environment } from '../../../environments/environment';

@Component({
  selector: 'app-institutions',
  imports: [FormsModule, MoneyPipe, IsoDatePipe, RouterLink, MatButtonModule, MatFormFieldModule, MatIconModule, MatMenuModule,
    MatSelectModule, MatTooltipModule],
  template: `
    <div class="page">
      <div class="page-header">
        <h1>Institutions</h1><span class="spacer"></span>
        @if (connections().length) {
          <button mat-stroked-button [disabled]="busy()" (click)="syncAll()"><mat-icon>sync</mat-icon> Sync all</button>
        }
        <button mat-flat-button [disabled]="busy()" (click)="connect()"><mat-icon>add_link</mat-icon> Connect with SimpleFIN</button>
      </div>
      <p class="muted">
        SimpleFIN Bridge pulls balances and transactions from your banks, read-only. Get a setup token at
        <strong>beta-bridge.simplefin.org</strong>, then paste it here. Syncs run daily; use Sync to fetch now.
        @if (demo) { <br /><span class="chip warn">Demo: connecting is disabled, the connection below is pretend.</span> }
      </p>

      @for (c of connections(); track c.id) {
        <div class="card conn">
          <div class="row wrap">
            <mat-icon>hub</mat-icon>
            <div class="grow">
              <div class="title">{{ c.label }}</div>
              <div class="small muted">
                Last synced {{ c.lastSyncedAt ? (c.lastSyncedAt | isoDate) : 'never' }}@if (c.createdBy) { · added by {{ c.createdBy }} }
              </div>
            </div>
            <button mat-stroked-button [disabled]="busy()" (click)="sync(c)"><mat-icon>sync</mat-icon> Sync</button>
            <button mat-icon-button [matMenuTriggerFor]="menu" aria-label="Connection actions"><mat-icon>more_vert</mat-icon></button>
            <mat-menu #menu="matMenu">
              <button mat-menu-item (click)="rename(c)"><mat-icon>edit</mat-icon>Rename</button>
              <button mat-menu-item (click)="disconnect(c)"><mat-icon>link_off</mat-icon>Disconnect</button>
            </mat-menu>
          </div>
          @if (c.lastError) { <div class="err small"><mat-icon>error</mat-icon> {{ c.lastError }}</div> }
          <table class="data">
            <tr><th>Bank account</th><th class="num">Balance</th><th>Tracked as</th></tr>
            @for (a of c.accounts; track a.id) {
              <tr [class.dim]="a.ignored">
                <td><div>{{ a.name }}</div><div class="small muted">{{ a.institutionName }}@if (a.balanceDate) { · {{ a.balanceDate | isoDate }} }</div></td>
                <td class="num">{{ a.balanceCents | money }}</td>
                <td>
                  <mat-form-field subscriptSizing="dynamic" class="link">
                    <mat-select [value]="linkValue(a)" (selectionChange)="link(a, $event.value)" [attr.aria-label]="'Track ' + a.name + ' as'">
                      <mat-option value="__none">Not tracked yet</mat-option>
                      <mat-option value="__new">+ New moneyline…</mat-option>
                      <mat-option value="__ignore">Ignore this account</mat-option>
                      @for (m of moneylines(); track m.id) {
                        <mat-option [value]="m.id" [disabled]="m.linked && m.id !== a.moneylineId">{{ m.name }} · {{ m.ownerName ?? 'Joint' }}</mat-option>
                      }
                    </mat-select>
                  </mat-form-field>
                </td>
              </tr>
            } @empty { <tr><td colspan="3" class="muted">No accounts reported yet. Try Sync.</td></tr> }
          </table>
        </div>
      } @empty {
        <div class="card muted">No SimpleFIN connections. You can still add moneylines by hand and import files.</div>
      }

      <div class="section-title row"><span class="grow">Banks &amp; institutions</span>
        <button mat-button (click)="addInstitution()"><mat-icon>add</mat-icon> Add</button></div>
      <div class="card">
        <table class="data">
          <tr><th>Name</th><th>Source</th><th class="num">Moneylines</th><th></th></tr>
          @for (i of institutions(); track i.id) {
            <tr><td>{{ i.name }}</td><td>{{ i.connectionId ? 'SimpleFIN' : 'Manual' }}</td>
              <td class="num"><a routerLink="/moneylines">{{ i.moneylineCount }}</a></td>
              <td class="num">
                <button mat-icon-button (click)="renameInstitution(i)" aria-label="Rename"><mat-icon>edit</mat-icon></button>
                <button mat-icon-button (click)="deleteInstitution(i)" aria-label="Delete"
                        [disabled]="!!i.connectionId" [matTooltip]="i.connectionId ? 'Managed by SimpleFIN' : ''"><mat-icon>delete</mat-icon></button>
              </td></tr>
          } @empty { <tr><td colspan="4" class="muted">None yet.</td></tr> }
        </table>
      </div>
    </div>
  `,
  styles: `
    .conn { margin-bottom: 16px; }
    .title { font: var(--mat-sys-title-medium); }
    .err { display: flex; align-items: center; gap: 6px; color: var(--mat-sys-error); margin: 8px 0; }
    .err mat-icon { font-size: 18px; width: 18px; height: 18px; }
    .link { width: 100%; min-width: 200px; }
    tr.dim td { opacity: 0.55; }
    table { margin-top: 12px; }
  `,
})
export class InstitutionsPage {
  private api = inject(Api);
  private dialog = inject(MatDialog);
  private snack = inject(MatSnackBar);
  private session = inject(Session);
  protected demo = environment.demo;
  protected connections = signal<SimpleFinConnection[]>([]);
  protected institutions = signal<Institution[]>([]);
  protected moneylines = signal<Moneyline[]>([]);
  protected busy = signal(false);

  constructor() {
    void this.load();
  }

  private async load() {
    const [c, i, m] = await Promise.all([this.api.connections(), this.api.institutions(), this.api.moneylines('all')]);
    this.connections.set(c);
    this.institutions.set(i);
    this.moneylines.set(m);
  }

  protected linkValue = (a: SimpleFinAccount) => (a.ignored ? '__ignore' : (a.moneylineId ?? '__none'));

  private report(r: SyncResult | { error: string } | null | undefined, err?: string) {
    if (err) return toastError(this.snack, new Error(err));
    if (!r) return;
    if ('error' in r) return toastError(this.snack, new Error(r.error));
    const msg = `Synced ${r.accounts} account(s): ${r.added} new, ${r.updated} updated` + (r.flagged ? `, ${r.flagged} to review` : '');
    toast(this.snack, r.errors?.length ? `${msg}. Bank said: ${r.errors.join('; ')}` : msg);
  }

  private async run(fn: () => Promise<void>) {
    this.busy.set(true);
    try {
      await fn();
    } catch (e) {
      toastError(this.snack, e);
    } finally {
      this.busy.set(false);
      await this.load();
      void this.session.refreshReviewCount();
    }
  }

  async connect() {
    const r = await PromptDialog.open(this.dialog, {
      title: 'Connect with SimpleFIN',
      message: 'Paste the setup token from SimpleFIN Bridge. It can be used only once; the resulting access is stored encrypted.',
      fields: [
        { key: 'token', label: 'Setup token', required: true },
        { key: 'label', label: 'Name for this connection', value: 'SimpleFIN' },
      ],
      confirm: 'Connect',
    });
    if (!r) return;
    await this.run(async () => {
      const res = await this.api.addConnection(r['token'].trim(), r['label'].trim() || 'SimpleFIN');
      this.report(res.sync, res.syncError);
    });
  }

  sync(c: SimpleFinConnection) {
    return this.run(async () => this.report(await this.api.syncConnection(c.id)));
  }

  syncAll() {
    return this.run(async () => {
      for (const r of await this.api.syncAll()) this.report(r as SyncResult);
    });
  }

  async rename(c: SimpleFinConnection) {
    const r = await PromptDialog.open(this.dialog, { title: 'Rename connection', fields: [{ key: 'label', label: 'Name', value: c.label, required: true }] });
    if (r) await this.run(() => this.api.renameConnection(c.id, r['label'].trim()).then(() => undefined));
  }

  async disconnect(c: SimpleFinConnection) {
    const ok = await ConfirmDialog.open(this.dialog, {
      title: `Disconnect ${c.label}?`,
      message: 'Stops syncing and forgets the access key. Moneylines and their transactions stay; they become manual.',
      confirm: 'Disconnect',
      danger: true,
    });
    if (ok) await this.run(() => this.api.deleteConnection(c.id).then(() => undefined));
  }

  async link(a: SimpleFinAccount, value: string) {
    if (value === '__new') {
      const me = this.session.user();
      const kinds = [...ASSET_KINDS, ...LIABILITY_KINDS];
      const r = await PromptDialog.open(this.dialog, {
        title: 'Track as a new moneyline',
        fields: [
          { key: 'name', label: 'Name', value: a.name, required: true },
          { key: 'kind', label: 'Type', type: 'select', value: 'checking', options: kinds.map((k) => ({ value: k, label: KIND_LABELS[k] })) },
          { key: 'owner', label: 'Belongs to', type: 'select', value: '', options: [{ value: '', label: 'Joint' },
            ...this.session.users().map((u) => ({ value: u.id, label: u.displayName }))] },
          { key: 'private', label: 'Visibility', type: 'select', value: 'shared', options: [{ value: 'shared', label: 'Shared with household' },
            { value: 'private', label: 'Private (only if it belongs to me)' }] },
        ],
        confirm: 'Create',
      });
      if (!r) return this.load(); // reset the select
      const ownerId = r['owner'] || null;
      const isPrivate = r['private'] === 'private' && ownerId === me?.id;
      if (r['private'] === 'private' && !isPrivate) toast(this.snack, 'Only your own moneylines can be private; created as shared');
      return this.run(async () => {
        const res = await this.api.linkAccount(a.id, { create: { name: r['name'].trim(), kind: r['kind'], ownerId, isPrivate } });
        this.report(res.sync, res.syncError);
      });
    }
    const body = value === '__ignore' ? { ignored: true } : value === '__none' ? { moneylineId: null } : { moneylineId: value };
    return this.run(async () => {
      const res = await this.api.linkAccount(a.id, body);
      this.report(res.sync, res.syncError);
    });
  }

  async addInstitution() {
    const r = await PromptDialog.open(this.dialog, { title: 'Add institution', fields: [{ key: 'name', label: 'Name', required: true }] });
    if (r) await this.run(() => this.api.createInstitution(r['name'].trim()).then(() => undefined));
  }

  async renameInstitution(i: Institution) {
    const r = await PromptDialog.open(this.dialog, { title: 'Rename institution', fields: [{ key: 'name', label: 'Name', value: i.name, required: true }] });
    if (r) await this.run(() => this.api.updateInstitution(i.id, r['name'].trim()).then(() => undefined));
  }

  async deleteInstitution(i: Institution) {
    const ok = await ConfirmDialog.open(this.dialog, {
      title: `Delete ${i.name}?`,
      message: 'Moneylines at this institution are kept, just no longer grouped under it.',
      confirm: 'Delete',
      danger: true,
    });
    if (ok) await this.run(() => this.api.deleteInstitution(i.id).then(() => undefined));
  }
}
