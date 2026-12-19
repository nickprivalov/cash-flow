import { balanceDisplay, calloutState, categoryGroups, money, parseMoney } from './format';
import type { Category } from './models';

describe('money formatting', () => {
  it('formats cents', () => {
    expect(money(123456)).toBe('$1,234.56');
    expect(money(-500, { whole: true })).toBe('-$5');
    expect(money(2500, { sign: true })).toBe('+$25.00');
    expect(money(1234567, { compact: true })).toBe('$12.3K');
    expect(money(null)).toBe('—');
  });

  it('parses what people type', () => {
    expect(parseMoney('12.34')).toBe(1234);
    expect(parseMoney('$1,234')).toBe(123400);
    expect(parseMoney('(5)')).toBe(-500);
    expect(parseMoney('-0.1')).toBe(-10);
    expect(parseMoney('0.015')).toBe(2); // rounds to the cent
    expect(parseMoney('abc')).toBeNull();
    expect(parseMoney('.')).toBeNull();
    expect(parseMoney('')).toBeNull();
  });
});

describe('categoryGroups', () => {
  it('nests children under their parent', () => {
    const c = (id: string, name: string, parentId: string | null, kind: 'income' | 'expense' = 'expense'): Category => ({
      id, name, parentId, kind, color: null, icon: null, monthlyTargetCents: null, archived: false, sortOrder: 0,
    });
    const groups = categoryGroups([c('f', 'Food', null), c('g', 'Groceries', 'f'), c('i', 'Income', null, 'income'), c('p', 'Pay', 'i', 'income')], 'expense');
    expect(groups.map((g) => g.parent.name)).toEqual(['Food']);
    expect(groups[0].children.map((x) => x.name)).toEqual(['Groceries']);
  });
});

describe('calloutState', () => {
  it('tracks the end date', () => {
    expect(calloutState(null, '2026-12-19')).toEqual({ tone: 'active', daysLeft: null });
    expect(calloutState('2027-06-30', '2026-12-19').tone).toBe('active');
    expect(calloutState('2027-01-31', '2026-12-19')).toEqual({ tone: 'soon', daysLeft: 43 });
    expect(calloutState('2026-12-19', '2026-12-19')).toEqual({ tone: 'soon', daysLeft: 0 });
    expect(calloutState('2026-12-18', '2026-12-19').tone).toBe('ended');
  });
});

describe('balanceDisplay', () => {
  it('keeps the sign on assets and reads liabilities as owed or credit', () => {
    expect(balanceDisplay({ class: 'asset', balanceCents: 12345 })).toEqual({ text: '$123.45', note: '', negative: false });
    expect(balanceDisplay({ class: 'asset', balanceCents: -12730 })).toEqual({ text: '-$127.30', note: '', negative: true });
    expect(balanceDisplay({ class: 'liability', balanceCents: -261113 })).toEqual({ text: '$2,611.13', note: 'owed', negative: true });
    expect(balanceDisplay({ class: 'liability', balanceCents: 5000 })).toEqual({ text: '$50.00', note: 'credit', negative: false });
    expect(balanceDisplay({ class: 'liability', balanceCents: 0 })).toEqual({ text: '$0.00', note: 'owed', negative: false });
  });
});
