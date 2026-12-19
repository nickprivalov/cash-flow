import { Pipe, type PipeTransform } from '@angular/core';
import type { Category, MoneylineKind } from './models';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const usdWhole = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const usdCompact = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 });

/** 123456 -> "$1,234.56" */
export function money(cents: number | null | undefined, opts: { whole?: boolean; compact?: boolean; sign?: boolean } = {}): string {
  if (cents === null || cents === undefined) return '—';
  const v = cents / 100;
  const f = opts.compact ? usdCompact : opts.whole ? usdWhole : usd;
  const s = f.format(v);
  return opts.sign && cents > 0 ? `+${s}` : s;
}

@Pipe({ name: 'money' })
export class MoneyPipe implements PipeTransform {
  transform(cents: number | null | undefined, mode: '' | 'whole' | 'compact' | 'sign' | 'abs' = ''): string {
    if (mode === 'abs' && cents != null) return money(Math.abs(cents));
    return money(cents, { whole: mode === 'whole', compact: mode === 'compact', sign: mode === 'sign' });
  }
}

/** "12.34" / "$1,234" / "(5)" -> cents, or null when unreadable. */
export function parseMoney(input: string | number | null | undefined): number | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') return Number.isFinite(input) ? Math.round(input * 100) : null;
  let s = input.trim();
  if (!s) return null;
  let neg = false;
  if (s.startsWith('(') && s.endsWith(')')) [neg, s] = [true, s.slice(1, -1)];
  s = s.replace(/[$,\s]/g, '');
  if (s.startsWith('-')) [neg, s] = [!neg, s.slice(1)];
  if (!/^\d*\.?\d*$/.test(s) || s === '' || s === '.') return null;
  const cents = Math.round(parseFloat(s) * 100);
  return neg ? -cents : cents;
}

/** cents -> "12.34" for editing in an input. */
export const centsToInput = (cents: number | null | undefined) => (cents == null ? '' : (cents / 100).toFixed(2));

export const KIND_LABELS: Record<MoneylineKind, string> = {
  checking: 'Checking',
  savings: 'Savings',
  cash: 'Cash',
  investment: 'Investment',
  retirement: 'Retirement',
  crypto: 'Crypto',
  property: 'Property',
  other_asset: 'Other asset',
  credit_card: 'Credit card',
  mortgage: 'Mortgage',
  auto_loan: 'Auto loan',
  student_loan: 'Student loan',
  personal_loan: 'Personal loan',
  other_liability: 'Other liability',
};

export const KIND_ICONS: Record<MoneylineKind, string> = {
  checking: 'account_balance',
  savings: 'savings',
  cash: 'payments',
  investment: 'trending_up',
  retirement: 'beach_access',
  crypto: 'currency_bitcoin',
  property: 'home',
  other_asset: 'inventory_2',
  credit_card: 'credit_card',
  mortgage: 'house',
  auto_loan: 'directions_car',
  student_loan: 'school',
  personal_loan: 'request_quote',
  other_liability: 'receipt_long',
};

export const ASSET_KINDS: MoneylineKind[] = ['checking', 'savings', 'cash', 'investment', 'retirement', 'crypto', 'property', 'other_asset'];
export const LIABILITY_KINDS: MoneylineKind[] = ['credit_card', 'mortgage', 'auto_loan', 'student_loan', 'personal_loan', 'other_liability'];
export const isLiability = (k: MoneylineKind) => LIABILITY_KINDS.includes(k);

export const todayISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const isoDaysAgo = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const monthStartISO = (offsetMonths = 0) => {
  const d = new Date();
  const m = new Date(d.getFullYear(), d.getMonth() + offsetMonths, 1);
  return `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, '0')}-01`;
};

const shortDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const monthFmt = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const monthShort = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });

/** "2026-03-04" -> "Mar 4, 2026" */
export const fmtDate = (iso: string | null | undefined) => (iso ? shortDate.format(new Date(iso.slice(0, 10) + 'T00:00:00Z')) : '—');
/** "2026-03" or "2026-03-31" -> "Mar 2026" */
export const fmtMonth = (iso: string) => monthFmt.format(new Date(iso.slice(0, 7) + '-01T00:00:00Z'));
export const fmtMonthShort = (iso: string) => monthShort.format(new Date(iso.slice(0, 7) + '-01T00:00:00Z'));

@Pipe({ name: 'isoDate' })
export class IsoDatePipe implements PipeTransform {
  transform(iso: string | null | undefined): string {
    return fmtDate(iso);
  }
}

/** Categories grouped parent -> children, for selects. */
export function categoryGroups(cats: Category[], kind?: 'expense' | 'income') {
  const parents = cats.filter((c) => !c.parentId && !c.archived && (!kind || c.kind === kind));
  return parents.map((p) => ({ parent: p, children: cats.filter((c) => c.parentId === p.id && !c.archived) }));
}

/** Categorical series colors, validated (CVD-safe, >=3:1) on the dark surface. Assign in order; never cycle past 8. */
export const PALETTE = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
export const OTHER_COLOR = '#8a9496';
/** Neutral (not a series hue) for the uncategorized slice; lighter than Other so the two stay apart. */
export const UNCATEGORIZED_COLOR = '#c9cfd1';

/** Days before a callout's end date when it turns to a warning. */
export const CALLOUT_SOON_DAYS = 60;

export type CalloutState = { tone: 'active' | 'soon' | 'ended'; daysLeft: number | null };

/** Where a visible note stands relative to its optional end date (both YYYY-MM-DD). */
export function calloutState(until: string | null | undefined, today: string = todayISO()): CalloutState {
  if (!until) return { tone: 'active', daysLeft: null };
  const days = Math.round((Date.parse(until.slice(0, 10) + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86_400_000);
  if (days < 0) return { tone: 'ended', daysLeft: days };
  return { tone: days <= CALLOUT_SOON_DAYS ? 'soon' : 'active', daysLeft: days };
}

export type BalanceDisplay = { text: string; note: '' | 'owed' | 'credit'; negative: boolean };

/**
 * How a moneyline's balance reads. Assets keep their sign (an overdraft shows as negative).
 * Liabilities show the amount owed; a positive balance (overpaid card) is a credit.
 */
export function balanceDisplay(m: { class: 'asset' | 'liability'; balanceCents: number }): BalanceDisplay {
  const b = m.balanceCents;
  if (m.class === 'asset') return { text: money(b), note: '', negative: b < 0 };
  if (b > 0) return { text: money(b), note: 'credit', negative: false };
  return { text: money(Math.abs(b)), note: 'owed', negative: b < 0 };
}
