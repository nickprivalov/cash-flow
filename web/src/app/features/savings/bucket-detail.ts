import { DecimalPipe } from '@angular/common';
import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog } from '@angular/material/dialog';
import { MatIconModule } from '@angular/material/icon';
import { MatSnackBar } from '@angular/material/snack-bar';
import { Router, RouterLink } from '@angular/router';
import { Api } from '../../core/api';
import { IsoDatePipe, MoneyPipe, OTHER_COLOR, PALETTE, fmtMonth } from '../../core/format';
import type { BucketDetail, BucketEntry } from '../../core/models';
import { BucketDialog } from '../../shared/bucket-dialog';
import { ChartCard } from '../../shared/chart/chart';
import type { ChartSpec } from '../../shared/chart/chart-types';
import { ConfirmDialog, toastError } from '../../shared/dialogs';
import { bucketMoneyAction } from './bucket-actions';

const HORIZON = 60; // months of projection shown

@Component({
  selector: 'app-bucket-detail',
  imports: [DecimalPipe, MoneyPipe, IsoDatePipe, MatButtonModule, MatIconModule, RouterLink, ChartCard],
  template: `
    <div class="page">
      @if (d(); as d) {
        <div class="page-header">
          <a mat-icon-button routerLink="/savings" aria-label="Back"><mat-icon>arrow_back</mat-icon></a>
          <span class="dot big" [style.background]="d.bucket.color"></span>
          <h1>{{ d.bucket.name }}</h1>
          @if (d.bucket.isPrivate) { <span class="chip"><mat-icon>lock</mat-icon>Private</span> }
          <span class="spacer"></span>
          <button mat-stroked-button (click)="act('withdrawal')"><mat-icon>remove</mat-icon> Withdraw</button>
          <button mat-flat-button (click)="act('contribution')"><mat-icon>add</mat-icon> Add money</button>
          <button mat-icon-button (click)="edit()" aria-label="Edit"><mat-icon>edit</mat-icon></button>
          <button mat-icon-button (click)="remove()" aria-label="Delete"><mat-icon>delete</mat-icon></button>
        </div>
        <div class="stats">
          <div class="stat"><div class="label">Saved</div><div class="value">{{ d.bucket.balanceCents | money }}</div>
            @if (d.bucket.targetCents) { <div class="hint">{{ pct() | number: '1.0-0' }}% of {{ d.bucket.targetCents | money: 'whole' }}</div> }</div>
          <div class="stat"><div class="label">Planned pace</div><div class="value">{{ d.bucket.monthlyContributionCents | money: 'whole' }}/mo</div>
            <div class="hint">Reaches goal: {{ reach(d.bucket.forecast?.planned?.reachedOn) }}</div></div>
          <div class="stat"><div class="label">Recent pace</div><div class="value">{{ d.bucket.historicalMonthlyCents | money: 'whole' }}/mo</div>
            <div class="hint">{{ d.bucket.historicalMonthlyCents > 0 ? 'Reaches goal: ' + reach(d.bucket.forecast?.historical?.reachedOn) : 'No net contributions lately' }}</div></div>
          @if (d.bucket.targetDate) {
            <div class="stat"><div class="label">Needed for {{ month(d.bucket.targetDate) }}</div>
              <div class="value" [class.neg]="d.bucket.forecast?.onTrack === false">{{ d.bucket.forecast?.requiredMonthlyCents | money: 'whole' }}/mo</div>
              <div class="hint">{{ d.bucket.forecast?.onTrack ? 'On track' : 'Behind plan' }}</div></div>
          }
        </div>
        <app-chart chartId="bucket-forecast" title="Forecast" [height]="300"
                   [subtitle]="'Saved so far, then projected' + (d.bucket.forecast?.apy ? ' with ' + d.bucket.forecast?.apy + '% APY' : '')"
                   [spec]="forecastSpec()" />
        <div class="section-title">History</div>
        <div class="card">
          <table class="data">
            <tr><th>Date</th><th>Type</th><th>Note</th><th class="num">Amount</th><th></th></tr>
            @for (e of d.entries; track e.id) {
              <tr><td>{{ e.occurredOn | isoDate }}</td><td>{{ kindLabel[e.kind] }}</td><td class="muted">{{ e.note }}@if (e.createdBy) { · {{ e.createdBy }} }</td>
                <td class="num" [class.pos]="e.amountCents > 0" [class.neg]="e.amountCents < 0">{{ e.amountCents | money: 'sign' }}</td>
                <td class="num"><button mat-icon-button (click)="deleteEntry(e)" aria-label="Delete entry"><mat-icon>close</mat-icon></button></td></tr>
            } @empty {
              <tr><td colspan="5" class="muted">Nothing saved yet.</td></tr>
            }
          </table>
          @if (d.bucket.notes) { <p class="muted">{{ d.bucket.notes }}</p> }
        </div>
      }
    </div>
  `,
  styles: `.dot.big { width: 16px; height: 16px; }`,
})
export class BucketDetailPage {
  readonly id = input.required<string>();
  private api = inject(Api);
  private dialog = inject(MatDialog);
  private snack = inject(MatSnackBar);
  private router = inject(Router);
  protected d = signal<BucketDetail | null>(null);
  protected month = fmtMonth;
  protected kindLabel: Record<BucketEntry['kind'], string> = {
    contribution: 'Added', withdrawal: 'Withdrawn', interest: 'Interest', auto: 'Monthly (auto)', transfer: 'Moved',
  };

  constructor() {
    effect(() => void this.load(this.id()));
  }

  private async load(id: string) {
    try {
      this.d.set(await this.api.bucket(id));
    } catch (e) {
      toastError(this.snack, e);
      this.router.navigateByUrl('/savings');
    }
  }

  protected pct = computed(() => {
    const b = this.d()?.bucket;
    return b?.targetCents ? (b.balanceCents / b.targetCents) * 100 : 0;
  });
  protected reach = (d: string | null | undefined) => (d ? fmtMonth(d) : 'not within 50 years');

  /** One month axis: saved history up to now, then planned / recent-pace projections and the goal line. */
  protected forecastSpec = computed<ChartSpec>(() => {
    const d = this.d();
    if (!d) return { type: 'line', labels: [], series: [] };
    const f = d.bucket.forecast;
    const byMonth = new Map<string, number>();
    for (const p of d.history) byMonth.set(p.date.slice(0, 7), p.cents); // last entry in a month wins
    const planned = (f?.planned.points ?? []).slice(0, HORIZON + 1);
    const historical = (f?.historical.points ?? []).slice(0, HORIZON + 1);
    const months = new Set<string>([...byMonth.keys(), ...planned.map((p) => p.date.slice(0, 7)), ...historical.map((p) => p.date.slice(0, 7))]);
    const labels = [...months].sort();
    // Carry the saved balance forward through months with no entries, up to now.
    const now = planned[0]?.date.slice(0, 7) ?? labels[labels.length - 1];
    let run: number | null = null;
    const saved = labels.map((m) => {
      if (m > now) return null;
      if (byMonth.has(m)) run = byMonth.get(m)!;
      return run;
    });
    const at = (pts: { date: string; cents: number }[]) => {
      const map = new Map(pts.map((p) => [p.date.slice(0, 7), p.cents]));
      return labels.map((m) => map.get(m) ?? null);
    };
    // Saved wears the plan's color; the projections take the next palette hues that differ from it.
    const savedColor = d.bucket.color ?? PALETTE[0];
    const [plannedColor, paceColor] = PALETTE.filter((c) => c.toLowerCase() !== savedColor.toLowerCase());
    const series: ChartSpec['series'] = [
      { name: 'Saved', values: saved, color: savedColor },
      { name: 'Planned', values: at(planned), color: plannedColor },
    ];
    if (d.bucket.historicalMonthlyCents > 0) series.push({ name: 'Recent pace', values: at(historical), color: paceColor, dashed: true });
    if (d.bucket.targetCents) series.push({ name: 'Goal', values: labels.map(() => d.bucket.targetCents), color: OTHER_COLOR, dashed: true });
    return { type: 'line', labels: labels.map((m) => fmtMonth(m)), series };
  });

  async act(kind: 'contribution' | 'withdrawal') {
    const d = this.d();
    if (d && (await bucketMoneyAction(this.dialog, this.api, this.snack, d.bucket, kind))) await this.load(this.id());
  }

  async edit() {
    const d = this.d();
    if (d && (await BucketDialog.open(this.dialog, { bucket: d.bucket }))) await this.load(this.id());
  }

  async deleteEntry(e: BucketEntry) {
    await this.api.deleteBucketEntry(e.id);
    await this.load(this.id());
  }

  async remove() {
    const d = this.d();
    if (!d) return;
    const ok = await ConfirmDialog.open(this.dialog, {
      title: `Delete ${d.bucket.name}?`,
      message: 'The money stays in the account; only the plan and its history are removed.',
      confirm: 'Delete',
      danger: true,
    });
    if (!ok) return;
    await this.api.deleteBucket(d.bucket.id);
    this.router.navigateByUrl('/savings');
  }
}
