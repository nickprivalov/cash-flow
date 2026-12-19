import { DecimalPipe } from '@angular/common';
import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatTooltipModule } from '@angular/material/tooltip';
import { Router } from '@angular/router';
import { Api } from '../../core/api';
import { IsoDatePipe, KIND_ICONS, balanceDisplay, KIND_LABELS, MoneyPipe } from '../../core/format';
import type { Moneyline } from '../../core/models';
import { Session } from '../../core/session';
import { MoneylineDialog } from '../../shared/moneyline-dialog';
import { CalloutChip } from '../../shared/callout-chip';

@Component({
  selector: 'app-moneylines',
  imports: [MoneyPipe, IsoDatePipe, DecimalPipe, MatButtonModule, MatIconModule, MatTooltipModule, MatSlideToggleModule, FormsModule, CalloutChip],
  template: `
    <div class="page">
      <div class="page-header">
        <h1>Moneylines</h1>
        <span class="muted">{{ session.viewLabel() }}</span>
        <span class="spacer"></span>
        <mat-slide-toggle [ngModel]="archived()" (ngModelChange)="archived.set($event)">Show archived</mat-slide-toggle>
        <button mat-flat-button (click)="add()"><mat-icon>add</mat-icon> New moneyline</button>
      </div>
      <div class="stats">
        <div class="stat"><div class="label">Assets</div><div class="value">{{ assetsTotal() | money: 'whole' }}</div></div>
        <div class="stat"><div class="label">Owed</div><div class="value neg">{{ liabilitiesTotal() | money: 'whole' }}</div></div>
        <div class="stat"><div class="label">Net worth</div><div class="value">{{ assetsTotal() - liabilitiesTotal() | money: 'whole' }}</div></div>
      </div>
      @for (group of groups(); track group.title) {
        <div class="section-title">{{ group.title }}</div>
        <div class="card list">
          @for (m of group.items; track m.id) {
            <div class="item" (click)="open(m)" (keydown.enter)="open(m)" tabindex="0" role="link" [class.archived]="m.archived">
              <div class="icon" [style.background]="(m.color ?? '#338ced') + '33'" [style.color]="m.color ?? '#338ced'">
                <mat-icon>{{ icons[m.kind] }}</mat-icon>
              </div>
              <div class="grow">
                <div class="row">
                  <span class="name ellipsis">{{ m.name }}</span>
                  @if (m.isPrivate) { <mat-icon class="tiny" matTooltip="Private: only you can see it; not in household totals">lock</mat-icon> }
                  @if (m.linked) { <span class="chip primary"><mat-icon>sync</mat-icon>SimpleFIN</span> }
                  @if (m.archived) { <span class="chip">Archived</span> }
                </div>
                @if (m.callout) { <div class="callout-row"><app-callout-chip [text]="m.callout" [until]="m.calloutUntil" /></div> }
                <div class="small muted ellipsis">
                  {{ labels[m.kind] }} · {{ m.ownerName ?? 'Joint' }}@if (m.institutionName) { · {{ m.institutionName }} }
                  @if (m.balanceAsOf) { · balance as of {{ m.balanceAsOf | isoDate }} }
                </div>
                @if (m.kind === 'credit_card' && m.creditLimitCents) {
                  <div class="util">
                    <div class="progress" [class.over]="utilization(m) > 30"><div [style.width.%]="utilization(m)"></div></div>
                    <span class="small muted">{{ utilization(m) | number: '1.0-0' }}% of {{ m.creditLimitCents | money: 'whole' }} limit</span>
                  </div>
                }
              </div>
              <div class="amount">
                @let bal = balanceOf(m);
                <div class="num big" [class.neg]="bal.negative">{{ bal.text }}</div>
                @if (bal.note) { <div class="small muted num">{{ bal.note }}</div> }
                @if (m.availableCents !== null && m.class === 'asset') { <div class="small muted num">{{ m.availableCents | money }} available</div> }
              </div>
            </div>
          } @empty {
            <div class="muted small pad">None yet.</div>
          }
          <div class="total"><span class="grow muted">Total</span><span class="num">{{ group.total | money }}</span></div>
        </div>
      }
    </div>
  `,
  styles: `
    .list { padding: 4px 0; }
    .item { display: flex; align-items: center; gap: 14px; padding: 12px 16px; cursor: pointer; outline: none; }
    .item:hover, .item:focus-visible { background: var(--mat-sys-surface-container-high); }
    .item.archived { opacity: .6; }
    .icon { width: 40px; height: 40px; border-radius: 12px; display: grid; place-items: center; flex: none; }
    .name { font: var(--mat-sys-title-small); }
    .tiny { font-size: 16px; width: 16px; height: 16px; color: var(--mat-sys-on-surface-variant); }
    .amount { text-align: right; }
    .big { font: var(--mat-sys-title-medium); }
    .util { display: flex; align-items: center; gap: 8px; margin-top: 6px; max-width: 360px; }
    .util .progress { flex: 1; }
    .total { display: flex; padding: 10px 16px; border-top: 1px solid var(--mat-sys-outline-variant); }
    .pad { padding: 12px 16px; }
  `,
})
export class MoneylinesPage {
  protected balanceOf = balanceDisplay;
  private api = inject(Api);
  private dialog = inject(MatDialog);
  private router = inject(Router);
  protected session = inject(Session);
  protected icons = KIND_ICONS;
  protected labels = KIND_LABELS;
  protected archived = signal(false);
  protected list = signal<Moneyline[]>([]);

  constructor() {
    effect(() => void this.load(this.session.view(), this.archived()));
  }

  private async load(view: string, archived: boolean) {
    this.list.set(await this.api.moneylines(view, archived));
  }

  protected assetsTotal = computed(() => this.list().filter((m) => m.class === 'asset' && !m.archived).reduce((s, m) => s + m.balanceCents, 0));
  protected liabilitiesTotal = computed(() => -this.list().filter((m) => m.class === 'liability' && !m.archived).reduce((s, m) => s + m.balanceCents, 0));
  protected groups = computed(() => {
    const assets = this.list().filter((m) => m.class === 'asset');
    const liabilities = this.list().filter((m) => m.class === 'liability');
    return [
      { title: 'Assets', items: assets, total: assets.reduce((s, m) => s + m.balanceCents, 0) },
      { title: 'Liabilities', items: liabilities, total: liabilities.reduce((s, m) => s + m.balanceCents, 0) },
    ];
  });

  protected utilization = (m: Moneyline) => (m.creditLimitCents ? Math.min(100, Math.max(0, (-m.balanceCents / m.creditLimitCents) * 100)) : 0);

  async add() {
    const m = await MoneylineDialog.open(this.dialog);
    if (m) await this.load(this.session.view(), this.archived());
  }

  open(m: Moneyline) {
    this.router.navigate(['/moneylines', m.id]);
  }
}
