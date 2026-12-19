import { BreakpointObserver } from '@angular/cdk/layout';
import { Component, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { MatBadgeModule } from '@angular/material/badge';
import { MatButtonModule } from '@angular/material/button';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import { MatDialog } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatListModule } from '@angular/material/list';
import { MatMenuModule } from '@angular/material/menu';
import { MatSidenavModule } from '@angular/material/sidenav';
import { MatToolbarModule } from '@angular/material/toolbar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter, map } from 'rxjs';
import { environment } from '../../environments/environment';
import { Session } from '../core/session';
import { ConfirmDialog } from '../shared/dialogs';

interface NavItem {
  path: string;
  label: string;
  icon: string;
  badge?: boolean;
}

@Component({
  selector: 'app-shell',
  imports: [
    RouterOutlet, RouterLink, RouterLinkActive, MatSidenavModule, MatToolbarModule, MatIconModule, MatButtonModule,
    MatListModule, MatTooltipModule, MatButtonToggleModule, MatMenuModule, MatBadgeModule,
  ],
  template: `
    <mat-sidenav-container class="container">
      <mat-sidenav [mode]="isMobile() ? 'over' : 'side'" [opened]="!isMobile() || navOpen()" (closedStart)="navOpen.set(false)">
        <div class="brand">
          <svg viewBox="0 0 64 64" width="28" height="28" aria-hidden="true">
            <path d="M12 44 L26 30 L34 38 L52 18" fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round" />
            <circle cx="52" cy="18" r="5" fill="var(--mat-sys-tertiary)" />
          </svg>
          <span>Cash Flow</span>
        </div>
        <mat-nav-list>
          @for (item of nav; track item.path) {
            <a mat-list-item [routerLink]="item.path" routerLinkActive="active" (click)="closeOnMobile()">
              <mat-icon matListItemIcon>{{ item.icon }}</mat-icon>
              <span matListItemTitle>{{ item.label }}</span>
              @if (item.badge && session.reviewCount()) {
                <span matListItemMeta class="badge">{{ session.reviewCount() }}</span>
              }
            </a>
          }
        </mat-nav-list>
      </mat-sidenav>

      <mat-sidenav-content>
        <mat-toolbar class="toolbar">
          @if (isMobile()) {
            <button mat-icon-button (click)="navOpen.set(true)" aria-label="Menu"><mat-icon>menu</mat-icon></button>
          }
          @if (isMobile()) {
            <button mat-stroked-button [matMenuTriggerFor]="viewMenu" class="view-btn">
              <mat-icon>{{ session.view() === 'household' ? 'home' : 'person' }}</mat-icon> {{ session.viewLabel() }}
            </button>
            <mat-menu #viewMenu="matMenu">
              <button mat-menu-item (click)="session.setView('household')"><mat-icon>home</mat-icon>Household</button>
              @for (u of session.users(); track u.id) {
                <button mat-menu-item (click)="session.setView(u.id)"><mat-icon>person</mat-icon>{{ u.displayName }}</button>
              }
            </mat-menu>
          } @else {
            <mat-button-toggle-group [value]="session.view()" (change)="session.setView($event.value)" hideSingleSelectionIndicator aria-label="View">
              <mat-button-toggle value="household"><mat-icon>home</mat-icon> Household</mat-button-toggle>
              @for (u of session.users(); track u.id) {
                <mat-button-toggle [value]="u.id"><mat-icon>person</mat-icon> {{ u.displayName }}</mat-button-toggle>
              }
            </mat-button-toggle-group>
          }
          @if (demo) {
            <span class="demo-chip" matTooltip="Sample data. Changes are saved only in this browser.">
              <mat-icon>science</mat-icon> @if (!isMobile()) { Demo · sample data } @else { Demo }
            </span>
          }
          <span class="spacer"></span>
          @if (demo) {
            <button mat-icon-button (click)="resetDemo()" matTooltip="Reset the demo data" aria-label="Reset demo"><mat-icon>restart_alt</mat-icon></button>
            <a mat-icon-button [href]="repoUrl" target="_blank" rel="noopener" matTooltip="Source on GitHub" aria-label="Source"><mat-icon>code</mat-icon></a>
          }
          <button mat-icon-button [matMenuTriggerFor]="userMenu" [matTooltip]="session.user()?.displayName ?? ''" aria-label="Account">
            <mat-icon>account_circle</mat-icon>
          </button>
          <mat-menu #userMenu="matMenu">
            <div mat-menu-item disabled>Signed in as {{ session.user()?.displayName }}</div>
            <a mat-menu-item routerLink="/settings"><mat-icon>settings</mat-icon>Settings</a>
            @if (!demo) {
              <button mat-menu-item (click)="logout()"><mat-icon>logout</mat-icon>Sign out</button>
            }
          </mat-menu>
        </mat-toolbar>
        <router-outlet />
      </mat-sidenav-content>
    </mat-sidenav-container>
  `,
  styles: `
    :host { display: block; height: 100vh; }
    .container { height: 100%; }
    mat-sidenav { width: 240px; border-right: 1px solid var(--mat-sys-outline-variant); }
    .brand { display: flex; align-items: center; gap: 10px; padding: 18px 16px 10px; font: var(--mat-sys-title-large); color: var(--mat-sys-primary); }
    a.active { background: var(--mat-sys-secondary-container); }
    .badge { min-width: 20px; height: 20px; padding: 0 6px; border-radius: 10px; display: inline-grid; place-items: center; box-sizing: border-box;
      background: var(--mat-sys-tertiary); color: var(--mat-sys-on-tertiary); font: var(--mat-sys-label-small); }
    .toolbar { position: sticky; top: 0; z-index: 2; background: var(--mat-sys-surface); gap: 8px; border-bottom: 1px solid var(--mat-sys-outline-variant); }
    .demo-chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px; border-radius: 16px; white-space: nowrap;
      font: var(--mat-sys-label-large); color: var(--mat-sys-on-tertiary-container); background: var(--mat-sys-tertiary-container); }
    .demo-chip mat-icon { font-size: 18px; width: 18px; height: 18px; }
    mat-button-toggle-group { --mat-standard-button-toggle-height: 36px; }
    mat-button-toggle mat-icon { font-size: 18px; width: 18px; height: 18px; vertical-align: -3px; }
    .view-btn mat-icon { margin-right: 2px; }
  `,
})
export class Shell {
  protected session = inject(Session);
  private router = inject(Router);
  private dialog = inject(MatDialog);
  protected demo = environment.demo;
  protected repoUrl = environment.repoUrl;
  protected navOpen = signal(false);
  protected isMobile = toSignal(inject(BreakpointObserver).observe('(max-width: 900px)').pipe(map((r) => r.matches)), { initialValue: false });

  protected nav: NavItem[] = [
    { path: '/dashboard', label: 'Dashboard', icon: 'space_dashboard' },
    { path: '/moneylines', label: 'Moneylines', icon: 'account_balance_wallet' },
    { path: '/transactions', label: 'Transactions', icon: 'receipt_long' },
    { path: '/budget', label: 'Budget', icon: 'donut_small' },
    { path: '/savings', label: 'Savings', icon: 'savings' },
    { path: '/reports', label: 'Reports', icon: 'insights' },
    { path: '/import', label: 'Import', icon: 'upload_file' },
    { path: '/review', label: 'Review', icon: 'fact_check', badge: true },
    { path: '/institutions', label: 'Institutions', icon: 'account_balance' },
    { path: '/settings', label: 'Settings', icon: 'settings' },
  ];

  constructor() {
    // Keep the review badge fresh as the user moves around.
    this.router.events.pipe(filter((e) => e instanceof NavigationEnd)).subscribe(() => this.session.refreshReviewCount());
  }

  closeOnMobile() {
    if (this.isMobile()) this.navOpen.set(false);
  }

  async resetDemo() {
    const ok = await ConfirmDialog.open(this.dialog, {
      title: 'Reset the demo?',
      message: 'Discards your changes and restores the sample data.',
      confirm: 'Reset',
      danger: true,
    });
    if (!ok) return;
    const { demoBackend } = await import('../demo/demo-backend');
    demoBackend.reset();
    location.reload();
  }

  async logout() {
    await this.session.logout();
    this.router.navigateByUrl('/login');
  }
}
