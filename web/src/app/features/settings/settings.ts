import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatIconModule } from '@angular/material/icon';
import { MatDialog } from '@angular/material/dialog';
import { MatInputModule } from '@angular/material/input';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Router } from '@angular/router';
import { Api } from '../../core/api';
import { Session } from '../../core/session';
import { ChartPrefs } from '../../shared/chart/chart';
import { PromptDialog, toast, toastError } from '../../shared/dialogs';
import { fmtDate, todayISO } from '../../core/format';
import type { BackupFile } from '../../core/models';
import { environment } from '../../../environments/environment';

@Component({
  selector: 'app-settings',
  imports: [FormsModule, MatButtonModule, MatButtonToggleModule, MatFormFieldModule, MatIconModule, MatInputModule],
  template: `
    <div class="page">
      <div class="page-header"><h1>Settings</h1></div>
      <div class="grid">
        <form class="card form" (ngSubmit)="saveName()">
          <div class="section-title">Your profile</div>
          <div class="small muted">Signed in as {{ session.user()?.username }}</div>
          <mat-form-field><mat-label>Display name</mat-label><input matInput name="dn" [(ngModel)]="displayName" required maxlength="80" /></mat-form-field>
          <div><button mat-flat-button type="submit">Save name</button></div>
        </form>

        <form class="card form" (ngSubmit)="changePassword()">
          <div class="section-title">Change password</div>
          <mat-form-field><mat-label>Current password</mat-label>
            <input matInput type="password" name="cur" autocomplete="current-password" [(ngModel)]="pw.current" required /></mat-form-field>
          <mat-form-field><mat-label>New password</mat-label>
            <input matInput type="password" name="new" autocomplete="new-password" [(ngModel)]="pw.next" required minlength="8" />
            <mat-hint>At least 8 characters</mat-hint></mat-form-field>
          <mat-form-field><mat-label>Repeat new password</mat-label>
            <input matInput type="password" name="rep" autocomplete="new-password" [(ngModel)]="pw.repeat" required /></mat-form-field>
          <div><button mat-flat-button type="submit">Change password</button></div>
        </form>

        <form class="card form" (ngSubmit)="addMember()">
          <div class="section-title">Household</div>
          <ul class="members">
            @for (u of session.users(); track u.id) { <li><mat-icon>person</mat-icon> {{ u.displayName }} <span class="muted small">({{ u.username }})</span>
              @if (u.isAdmin) { <span class="chip" title="Can download and restore backups">Admin</span> }</li> }
          </ul>
          <div class="small muted">Add the other member of the household. They get their own login, their own view, and can keep moneylines private.</div>
          <mat-form-field><mat-label>Username</mat-label><input matInput name="un" autocomplete="off" [(ngModel)]="member.username" required /></mat-form-field>
          <mat-form-field><mat-label>Display name</mat-label><input matInput name="mdn" [(ngModel)]="member.displayName" required /></mat-form-field>
          <mat-form-field><mat-label>Starting password</mat-label>
            <input matInput type="password" name="mpw" autocomplete="new-password" [(ngModel)]="member.password" required minlength="8" />
            <mat-hint>They can change it after signing in</mat-hint></mat-form-field>
          <div><button mat-flat-button type="submit">Add member</button></div>
        </form>

        @if (session.user()?.isAdmin) {
          <div class="card form">
            <div class="section-title">Backup &amp; restore</div>
            <div class="small muted">A backup is one JSON file with everything: both members' moneylines (private ones too),
              transactions, plans, settings and password hashes. Keep it somewhere safe.</div>
            <div><button mat-flat-button type="button" (click)="download()" [disabled]="busy()"><mat-icon>download</mat-icon> Download backup</button></div>
            <div class="small muted">Restoring replaces <strong>all</strong> current data and signs everyone out.
              @if (!demo) { Linked SimpleFIN connections only keep working if the server uses the same <code>APP_SECRET</code>. }</div>
            <div><button mat-stroked-button type="button" class="danger" (click)="file.click()" [disabled]="busy()"><mat-icon>settings_backup_restore</mat-icon> Restore from file…</button></div>
            <input #file type="file" accept=".json,application/json" hidden (change)="restore(file)" />
          </div>
        }

        <div class="card form">
          <div class="section-title">Charts</div>
          <div class="small muted">Default library for drawing charts. Each chart's <mat-icon inline>tune</mat-icon> menu can override it.</div>
          <mat-button-toggle-group [value]="charts.defaultEngine()" (change)="charts.setDefault($event.value)" aria-label="Default chart library">
            <mat-button-toggle value="echarts">ECharts</mat-button-toggle>
            <mat-button-toggle value="chartjs">Chart.js</mat-button-toggle>
          </mat-button-toggle-group>
          @if (charts.overrideCount()) {
            <div><button mat-button (click)="charts.clearOverrides()"><mat-icon>restart_alt</mat-icon> Reset {{ charts.overrideCount() }} per-chart choice(s)</button></div>
          }
          <div class="section-title">About</div>
          <div class="small muted">Cash Flow · self-hosted household budgeting.
            @if (demo) { This is the demo: data lives only in this browser. }
            <a [href]="repoUrl" target="_blank" rel="noopener">Source</a></div>
        </div>
      </div>
    </div>
  `,
  styles: `
    .members { list-style: none; padding: 0; margin: 0; }
    .members li { display: flex; align-items: center; gap: 8px; padding: 4px 0; }
    .danger { --mat-button-outlined-label-text-color: var(--mat-sys-error); --mat-button-outlined-outline-color: var(--mat-sys-error); }
    .form { display: flex; flex-direction: column; gap: 14px; min-width: 0; } .form mat-form-field { width: 100%; }
  `,
})
export class SettingsPage {
  private api = inject(Api);
  private snack = inject(MatSnackBar);
  private dialog = inject(MatDialog);
  private router = inject(Router);
  protected busy = signal(false);
  protected session = inject(Session);
  protected charts = inject(ChartPrefs);
  protected demo = environment.demo;
  protected repoUrl = environment.repoUrl;
  protected displayName = this.session.user()?.displayName ?? '';
  protected pw = { current: '', next: '', repeat: '' };
  protected member = { username: '', displayName: '', password: '' };

  async saveName() {
    if (!this.displayName.trim()) return;
    try {
      const u = await this.api.updateMe({ displayName: this.displayName.trim() });
      this.session.user.set(u);
      await this.session.signedIn(u);
      toast(this.snack, 'Saved');
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  async changePassword() {
    if (this.pw.next.length < 8) return toastError(this.snack, new Error('New password must be at least 8 characters'));
    if (this.pw.next !== this.pw.repeat) return toastError(this.snack, new Error('New passwords do not match'));
    try {
      await this.api.updateMe({ currentPassword: this.pw.current, newPassword: this.pw.next });
      this.pw = { current: '', next: '', repeat: '' };
      toast(this.snack, 'Password changed');
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  async addMember() {
    const m = this.member;
    if (!m.username.trim() || !m.displayName.trim() || m.password.length < 8) return toastError(this.snack, new Error('Fill in every field; password needs 8+ characters'));
    try {
      await this.api.addUser({ username: m.username.trim(), displayName: m.displayName.trim(), password: m.password });
      this.member = { username: '', displayName: '', password: '' };
      const u = this.session.user();
      if (u) await this.session.signedIn(u);
      toast(this.snack, 'Member added');
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  async download() {
    this.busy.set(true);
    try {
      const backup = await this.api.backup();
      const blob = new Blob([JSON.stringify(backup)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `cash-flow-backup-${todayISO()}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      toast(this.snack, 'Backup downloaded');
    } catch (e) {
      toastError(this.snack, e);
    } finally {
      this.busy.set(false);
    }
  }

  async restore(input: HTMLInputElement) {
    const f = input.files?.[0];
    input.value = ''; // let the same file be picked again
    if (!f) return;
    let backup: BackupFile;
    try {
      backup = JSON.parse(await f.text());
      if (!backup || typeof backup !== 'object' || !backup.tables) throw new Error();
    } catch {
      return toastError(this.snack, new Error('That file is not a Cash Flow backup'));
    }
    const count = (t: string) => (Array.isArray(backup.tables[t]) ? backup.tables[t].length : 0);
    const answer = await PromptDialog.open(this.dialog, {
      title: 'Restore this backup?',
      message: `Backup from ${fmtDate(backup.createdAt)}: ${count('users')} member(s), ${count('moneylines')} moneylines, ` +
        `${count('transactions')} transactions. This replaces all current data for everyone and signs everyone out. ` +
        'If unsure, download a backup of the current data first.',
      fields: [{ key: 'confirm', label: 'Type RESTORE to confirm', required: true }],
      confirm: 'Restore',
    });
    if (!answer) return;
    if (answer['confirm'].trim().toUpperCase() !== 'RESTORE') return toastError(this.snack, new Error('Not restored: confirmation did not match'));
    this.busy.set(true);
    try {
      await this.api.restore(backup);
      this.session.signedOut();
      toast(this.snack, 'Backup restored. Sign in again.');
      await this.router.navigate(['/login']);
    } catch (e) {
      toastError(this.snack, e);
    } finally {
      this.busy.set(false);
    }
  }
}
