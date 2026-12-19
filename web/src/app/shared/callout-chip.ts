import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { calloutState, fmtDate } from '../core/format';

/** A moneyline's visible note. Orange as its end date nears; muted once it has passed. */
@Component({
  selector: 'app-callout-chip',
  imports: [MatIconModule, MatTooltipModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (text()) {
      <span class="chip callout" [class.note]="state().tone === 'active'" [class.warn]="state().tone === 'soon'"
        [class.ended]="state().tone === 'ended'" [matTooltip]="tip()">
        <mat-icon>{{ state().tone === 'soon' ? 'schedule' : state().tone === 'ended' ? 'event_busy' : 'sticky_note_2' }}</mat-icon>
        <span class="txt">{{ text() }}</span>
        @if (suffix()) { <span class="sfx">· {{ suffix() }}</span> }
      </span>
    }
  `,
  styles: `
    :host { display: inline-flex; min-width: 0; max-width: 100%; }
    .callout { max-width: 100%; min-width: 0; }
    .txt { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
    .note { background: transparent; border: 1px solid var(--mat-sys-primary); color: var(--mat-sys-primary); }
    .ended .txt { text-decoration: line-through; }
  `,
})
export class CalloutChip {
  readonly text = input<string>('');
  readonly until = input<string | null>(null);

  protected state = computed(() => calloutState(this.until()));
  protected suffix = computed(() => {
    const { tone, daysLeft } = this.state();
    if (tone === 'ended') return 'ended';
    if (tone === 'soon') return daysLeft === 0 ? 'ends today' : `${daysLeft}d left`;
    return '';
  });
  protected tip = computed(() => {
    const u = this.until();
    if (!u) return this.text();
    return `${this.text()} (${this.state().tone === 'ended' ? 'ended' : 'until'} ${fmtDate(u)})`;
  });
}
