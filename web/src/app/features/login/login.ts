import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { Router } from '@angular/router';
import { environment } from '../../../environments/environment';
import { Api, errorMessage } from '../../core/api';
import { Session } from '../../core/session';

@Component({
  selector: 'app-login',
  imports: [FormsModule, MatFormFieldModule, MatInputModule, MatButtonModule],
  template: `
    <div class="wrap">
      <form class="card box" (ngSubmit)="submit()">
        <div class="brand">
          <svg viewBox="0 0 64 64" width="40" height="40" aria-hidden="true">
            <path d="M12 44 L26 30 L34 38 L52 18" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" />
            <circle cx="52" cy="18" r="5" fill="var(--mat-sys-tertiary)" />
          </svg>
          <h1>Cash Flow</h1>
        </div>
        @if (setup()) {
          <p class="muted">First run: create the first household member. You can add the other one in Settings.</p>
          <mat-form-field>
            <mat-label>Your name</mat-label>
            <input matInput [(ngModel)]="displayName" name="displayName" required />
          </mat-form-field>
        }
        <mat-form-field>
          <mat-label>Username</mat-label>
          <input matInput [(ngModel)]="username" name="username" autocomplete="username" required />
        </mat-form-field>
        <mat-form-field>
          <mat-label>Password</mat-label>
          <input matInput type="password" [(ngModel)]="password" name="password" [autocomplete]="setup() ? 'new-password' : 'current-password'" required />
          @if (setup()) { <mat-hint>At least 8 characters</mat-hint> }
        </mat-form-field>
        @if (error()) { <div class="error">{{ error() }}</div> }
        <button mat-flat-button type="submit" [disabled]="busy()">{{ setup() ? 'Create account' : 'Sign in' }}</button>
        @if (demo) { <p class="muted small">Demo: any username and password work.</p> }
      </form>
    </div>
  `,
  styles: `
    .wrap { min-height: 100vh; display: grid; place-items: center; padding: 16px; box-sizing: border-box; }
    .box { width: min(380px, 100%); display: flex; flex-direction: column; gap: 12px; padding: 32px 24px; }
    .brand { display: flex; align-items: center; gap: 12px; color: var(--mat-sys-primary); }
    h1 { margin: 0; font: var(--mat-sys-headline-medium); }
    .error { color: var(--mat-sys-error); }
  `,
})
export class LoginPage implements OnInit {
  private api = inject(Api);
  private session = inject(Session);
  private router = inject(Router);
  protected demo = environment.demo;
  protected setup = signal(false);
  protected busy = signal(false);
  protected error = signal('');
  protected username = '';
  protected password = '';
  protected displayName = '';

  async ngOnInit() {
    const s = await this.api.authState().catch(() => null);
    if (s?.user) {
      await this.session.signedIn(s.user);
      this.router.navigateByUrl('/');
      return;
    }
    this.setup.set(!!s?.needsSetup);
  }

  async submit() {
    this.error.set('');
    this.busy.set(true);
    try {
      const u = this.setup()
        ? await this.api.setup({ username: this.username, displayName: this.displayName || this.username, password: this.password })
        : await this.api.login(this.username, this.password);
      await this.session.signedIn(u);
      this.router.navigateByUrl('/');
    } catch (e) {
      this.error.set(errorMessage(e));
    } finally {
      this.busy.set(false);
    }
  }
}
