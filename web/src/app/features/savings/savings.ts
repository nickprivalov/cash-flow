import { Component, effect, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatSnackBar } from '@angular/material/snack-bar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { RouterLink } from '@angular/router';
import { Api } from '../../core/api';
import { MoneyPipe, fmtMonth, money, parseMoney } from '../../core/format';
import type { Bucket, SavingsAccount } from '../../core/models';
import { Session } from '../../core/session';
import { BucketDialog } from '../../shared/bucket-dialog';
import { PromptDialog, toast, toastError } from '../../shared/dialogs';
import { bucketMoneyAction } from './bucket-actions';

@Component({
  selector: 'app-savings',
  imports: [MoneyPipe, MatButtonModule, MatIconModule, MatMenuModule, MatTooltipModule, RouterLink],
  template: `
    <div class="page">
      <div class="page-header">
        <h1>Savings plans</h1><span class="muted">{{ session.viewLabel() }}</span>
        <span class="spacer"></span>
        <button mat-flat-button (click)="newBucket()"><mat-icon>add</mat-icon> New plan</button>
      </div>
      <p class="muted">Plans split a savings moneyline into goals. The money stays in one account; plans just track what it's for.</p>
      @for (acct of accounts(); track acct.moneyline.id) {
        <div class="acct card">
          <div class="row wrap">
            <a class="title grow" [routerLink]="['/moneylines', acct.moneyline.id]">{{ acct.moneyline.name }}</a>
            <span class="chip">{{ acct.moneyline.ownerName ?? 'Joint' }}</span>
            @if (acct.moneyline.interestRate) { <span class="chip">{{ acct.moneyline.interestRate }}% APY</span> }
            <button mat-icon-button [matMenuTriggerFor]="menu" aria-label="Account actions"><mat-icon>more_vert</mat-icon></button>
            <mat-menu #menu="matMenu">
              <button mat-menu-item (click)="newBucket(acct.moneyline.id)"><mat-icon>add</mat-icon>New plan here</button>
              <button mat-menu-item (click)="distribute(acct)"><mat-icon>percent</mat-icon>Split interest across plans</button>
            </mat-menu>
          </div>
          <div class="alloc">
            <div><div class="muted small">Balance</div><div class="num big">{{ acct.moneyline.balanceCents | money }}</div></div>
            <div><div class="muted small">In plans</div><div class="num big">{{ acct.allocatedCents | money }}</div></div>
            <div><div class="muted small">Unallocated</div><div class="num big" [class.neg]="acct.overAllocated">{{ acct.unallocatedCents | money }}</div></div>
            @if (acct.overAllocated) {
              <span class="chip warn"><mat-icon>warning</mat-icon>Plans exceed the balance by {{ -acct.unallocatedCents | money }}</span>
            }
          </div>
          <div class="stack" role="img" [attr.aria-label]="'Allocation of ' + acct.moneyline.name">
            @for (b of acct.buckets; track b.id) {
              <div [style.flex]="Math.max(0, b.balanceCents)" [style.background]="b.color ?? '#338ced'" [title]="b.name"></div>
            }
            @if (acct.privateCents > 0) { <div class="private" [style.flex]="acct.privateCents" title="Private plans"></div> }
            @if (acct.unallocatedCents > 0) { <div class="free" [style.flex]="acct.unallocatedCents" title="Unallocated"></div> }
          </div>
          <div class="buckets">
            @for (b of acct.buckets; track b.id) {
              <div class="bucket">
                <a class="row link" [routerLink]="['/savings', b.id]">
                  <span class="dot" [style.background]="b.color"></span>
                  <span class="grow name ellipsis">{{ b.name }}</span>
                  @if (b.isPrivate) { <mat-icon class="tiny" matTooltip="Private: only you can see this plan">lock</mat-icon> }
                  @if (b.autoContribute) { <mat-icon class="tiny" matTooltip="Monthly contribution is added automatically">autorenew</mat-icon> }
                </a>
                <div class="row amounts">
                  <span class="num big">{{ b.balanceCents | money }}</span>
                  @if (b.targetCents) { <span class="muted">of {{ b.targetCents | money: 'whole' }}</span> }
                </div>
                @if (b.targetCents) {
                  <div class="progress"><div [style.width.%]="pct(b.balanceCents, b.targetCents)" [style.background]="b.color"></div></div>
                }
                <div class="forecast small">
                  @if (b.targetCents && b.balanceCents >= b.targetCents) {
                    <span class="pos">Goal reached</span>
                  } @else if (b.targetCents) {
                    <div>Planned ({{ b.monthlyContributionCents | money: 'whole' }}/mo):
                      <strong>{{ b.forecast?.planned?.reachedOn ? month(b.forecast!.planned.reachedOn!) : 'not reached' }}</strong></div>
                    @if (b.historicalMonthlyCents > 0) {
                      <div class="muted">Recent pace ({{ b.historicalMonthlyCents | money: 'whole' }}/mo):
                        {{ b.forecast?.historical?.reachedOn ? month(b.forecast!.historical.reachedOn!) : 'not reached' }}</div>
                    } @else { <div class="muted">No net contributions in recent months</div> }
                    @if (b.targetDate && b.forecast?.requiredMonthlyCents !== null) {
                      <div [class.neg]="b.forecast?.onTrack === false">
                        {{ b.forecast?.onTrack ? 'On track for' : 'Needs ' + money(b.forecast!.requiredMonthlyCents!) + '/mo for' }} {{ month(b.targetDate) }}
                      </div>
                    }
                  } @else {
                    <span class="muted">No goal amount: open-ended savings</span>
                  }
                </div>
                <div class="row actions">
                  <button mat-stroked-button (click)="act(b, 'contribution')"><mat-icon>add</mat-icon> Add</button>
                  <button mat-button (click)="act(b, 'withdrawal')"><mat-icon>remove</mat-icon> Withdraw</button>
                  <button mat-icon-button (click)="move(b)" matTooltip="Move to another plan" aria-label="Move"><mat-icon>swap_horiz</mat-icon></button>
                </div>
              </div>
            } @empty {
              @if (!acct.privateCount) {
              <div class="muted small">No plans on this account yet. <button mat-button (click)="newBucket(acct.moneyline.id)">Create one</button></div>
              }
            }
            @if (acct.privateCount) {
              <div class="bucket private-plans">
                <div class="row"><mat-icon class="tiny">lock</mat-icon><span class="grow name">Private plans</span></div>
                <div class="row amounts"><span class="num big">{{ acct.privateCents | money }}</span>
                  <span class="muted">in {{ acct.privateCount }} plan{{ acct.privateCount === 1 ? '' : 's' }}</span></div>
                <div class="small muted">Set aside by {{ session.view() === 'household' ? 'household members' : 'another member' }}. Counted as allocated so it isn't spent twice; details are private.</div>
              </div>
            }
          </div>
        </div>
      } @empty {
        <div class="empty"><mat-icon>savings</mat-icon><p>No savings moneylines in this view. Add a moneyline of type "Savings" first.</p>
          <a mat-flat-button routerLink="/moneylines">Moneylines</a></div>
      }
    </div>
  `,
  styles: `
    .acct { margin-bottom: 16px; }
    .title { font: var(--mat-sys-title-large); color: inherit; text-decoration: none; }
    .alloc { display: flex; gap: 32px; flex-wrap: wrap; align-items: center; margin: 12px 0; }
    .big { font: var(--mat-sys-title-medium); text-align: left; }
    .stack { display: flex; height: 12px; border-radius: 6px; overflow: hidden; gap: 2px; background: var(--mat-sys-surface-container-highest); margin-bottom: 16px; }
    .stack > div { min-width: 2px; }
    .stack .free { background: var(--mat-sys-surface-container-highest); }
    .stack .private { background: repeating-linear-gradient(45deg, #8a9496 0 4px, #5f686a 4px 8px); }
    .private-plans { border: 1px dashed var(--mat-sys-outline-variant); background: transparent; }
    .buckets { display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr)); }
    .bucket { background: var(--mat-sys-surface-container-high); border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; }
    .link { color: inherit; text-decoration: none; }
    .name { font: var(--mat-sys-title-small); }
    .amounts { align-items: baseline; }
    .tiny { font-size: 16px; width: 16px; height: 16px; color: var(--mat-sys-on-surface-variant); }
    .actions { margin-top: 4px; }
  `,
})
export class SavingsPage {
  private api = inject(Api);
  private dialog = inject(MatDialog);
  private snack = inject(MatSnackBar);
  protected session = inject(Session);
  protected accounts = signal<SavingsAccount[]>([]);
  protected Math = Math;
  protected month = fmtMonth;
  protected money = (c: number) => money(c, { whole: true });

  constructor() {
    effect(() => void this.load(this.session.view()));
  }

  private async load(view: string) {
    this.accounts.set(await this.api.savings(view));
  }

  protected pct = (v: number, max: number) => (max > 0 ? Math.max(0, Math.min(100, (v / max) * 100)) : 0);

  async newBucket(moneylineId?: string) {
    if (await BucketDialog.open(this.dialog, { moneylineId })) await this.load(this.session.view());
  }

  async act(b: Bucket, kind: 'contribution' | 'withdrawal') {
    if (await bucketMoneyAction(this.dialog, this.api, this.snack, b, kind)) await this.load(this.session.view());
  }

  async move(b: Bucket) {
    const others = this.accounts().flatMap((a) => a.buckets).filter((x) => x.id !== b.id);
    if (!others.length) return toast(this.snack, 'Create another plan first');
    const r = await PromptDialog.open(this.dialog, {
      title: `Move money from ${b.name}`,
      fields: [
        { key: 'to', label: 'Move to', type: 'select', value: others[0].id, required: true, options: others.map((o) => ({ value: o.id, label: o.name })) },
        { key: 'amount', label: 'Amount', type: 'money', required: true },
      ],
      confirm: 'Move',
    });
    if (!r) return;
    const dest = others.find((o) => o.id === r['to']);
    const cents = parseMoney(r['amount']);
    if (!dest || !cents) return toastError(this.snack, new Error('Pick a destination and amount'));
    try {
      await this.api.moveBetweenBuckets({ fromId: b.id, toId: dest.id, amountCents: Math.abs(cents) });
      await this.load(this.session.view());
    } catch (e) {
      toastError(this.snack, e);
    }
  }

  async distribute(acct: SavingsAccount) {
    const r = await PromptDialog.open(this.dialog, {
      title: 'Split interest across plans',
      message: `Divides interest earned on ${acct.moneyline.name} across its plans by their balances.`,
      fields: [{ key: 'amount', label: 'Interest earned', type: 'money', required: true }],
      confirm: 'Split',
    });
    if (!r) return;
    const cents = parseMoney(r['amount']);
    if (!cents) return;
    try {
      await this.api.distributeInterest(acct.moneyline.id, Math.abs(cents));
      await this.load(this.session.view());
    } catch (e) {
      toastError(this.snack, e);
    }
  }
}
