import { DemoBackend, DemoError } from './demo-backend';
import { addDays, localToday } from './demo-data';

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('DemoBackend', () => {
  let storage: ReturnType<typeof memoryStorage>;
  let be: DemoBackend;
  const call = (method: string, path: string, body?: unknown, query: Record<string, string> = {}) => be.handle({ method, path, query, body }).body as any;
  const login = (username: string) => call('POST', '/auth/login', { username, password: 'x' });
  const lines = (view: string) => call('GET', '/moneylines', undefined, { view }) as any[];
  const byName = (view: string, name: string) => lines(view).find((m) => m.name === name);

  beforeEach(() => {
    storage = memoryStorage();
    be = new DemoBackend(storage);
  });

  it('requires a sign-in and remembers who is signed in', () => {
    expect(() => call('GET', '/moneylines')).toThrowError(DemoError);
    const alex = login('alex');
    expect(call('GET', '/auth/state').user.id).toBe(alex.id);
    expect(new DemoBackend(storage).handle({ method: 'GET', path: '/auth/state', query: {}, body: null }).body).toMatchObject({ user: { username: 'alex' } });
  });

  it('keeps private moneylines out of the household and away from the other member', () => {
    const alex = login('alex');
    expect(byName('household', 'Alex Fun Money')).toBeUndefined();
    expect(byName(alex.id, 'Alex Fun Money')?.isPrivate).toBe(true);
    const jordan = login('jordan');
    expect(byName(alex.id, 'Alex Fun Money')).toBeUndefined();
    expect(byName('all', 'Alex Fun Money')).toBeUndefined();
    // Personal view = own + joint.
    const names = lines(jordan.id).map((m) => m.name);
    expect(names).toContain('Jordan Cashback Card');
    expect(names).toContain('Joint Checking');
    expect(names).not.toContain('Alex Rewards Card');
  });

  it('shows transfers into a private moneyline without naming it', () => {
    login('jordan');
    const page = call('GET', '/transactions', undefined, { view: 'household', q: 'Alex Fun Money' });
    expect(page.total).toBeGreaterThan(0);
    expect(page.items[0].transferPeer).toEqual({ id: null, moneylineId: null, moneylineName: null, hidden: true });
  });

  it('only lets owners make a moneyline private', () => {
    const alex = login('alex');
    const users = call('GET', '/users') as any[];
    const jordan = users.find((u) => u.username === 'jordan');
    expect(() => call('POST', '/moneylines', { name: 'X', kind: 'checking', ownerId: jordan.id, isPrivate: true })).toThrowError(/private/);
    const m = call('POST', '/moneylines', { name: 'Mine', kind: 'checking', ownerId: alex.id, isPrivate: true, openingBalanceCents: 12345 });
    expect(m.balanceCents).toBe(12345);
  });

  it('backs up and restores for the admin only', () => {
    login('jordan');
    expect(() => call('GET', '/admin/backup')).toThrowError(DemoError);
    login('alex');
    const backup = call('GET', '/admin/backup');
    expect(backup.format).toBe('cash-flow-backup');
    expect(backup.tables.users.length).toBe(2);
    const before = lines('all').length;
    call('POST', '/moneylines', { name: 'Temp', kind: 'cash' });
    expect(lines('all').length).toBe(before + 1);
    const res = call('POST', '/admin/restore', JSON.parse(JSON.stringify(backup)));
    expect(res.restored.moneylines).toBe(backup.tables.moneylines.length);
    expect(() => call('GET', '/moneylines')).toThrowError(DemoError); // signed out
    login('alex');
    expect(lines('all').length).toBe(before);
    // Survives a reload from storage.
    expect(new DemoBackend(storage).handle({ method: 'GET', path: '/users', query: {}, body: null }).body).toHaveLength(2);
    expect(() => call('POST', '/admin/restore', { ...backup, schema: '004_user_admin' })).toThrowError(DemoError);
    expect(() => call('POST', '/admin/restore', { format: 'nope' })).toThrowError(DemoError);
  });

  it('keeps private savings plans to their maker', () => {
    const acct = (view: string) => (call('GET', '/savings', undefined, { view }) as any[]).find((a) => a.moneyline.name === 'Joint Savings');
    const jordan = login('jordan');
    const mine = acct(jordan.id).buckets.find((b: any) => b.name === 'Anniversary gift for Alex');
    expect(mine.isPrivate).toBe(true);
    expect(acct('household').buckets.some((b: any) => b.isPrivate)).toBe(false); // hidden in household, even from Jordan
    expect(acct('household').privateCount).toBe(1);

    const alex = login('alex');
    const a = acct(alex.id);
    expect(a.buckets.map((b: any) => b.name)).not.toContain('Anniversary gift for Alex');
    expect(a.privateCount).toBe(1);
    expect(a.privateCents).toBe(mine.balanceCents);
    expect(a.allocatedCents).toBe(a.buckets.reduce((s: number, b: any) => s + b.balanceCents, 0) + mine.balanceCents);
    expect(() => call('GET', `/buckets/${mine.id}`)).toThrowError(DemoError);
    expect(() => call('PATCH', `/buckets/${mine.id}`, { name: 'peek' })).toThrowError(DemoError);
    // Only the maker can flip privacy.
    const shared = a.buckets[0];
    login('jordan');
    expect(() => call('PATCH', `/buckets/${shared.id}`, { isPrivate: true })).toThrowError(DemoError);
    // Interest response gives no per-plan shares.
    expect(call('POST', `/moneylines/${a.moneyline.id}/distribute-interest`, { amountCents: 100 })).toEqual({ distributedCents: 100 });
  });

  it('seeds no overdrawn assets', () => {
    login('alex');
    const negative = lines('all').filter((m) => m.class === 'asset' && m.balanceCents < 0).map((m) => m.name);
    expect(negative).toEqual([]);
    const jordan = login('jordan');
    expect(byName(jordan.id, 'Jordan Wallet').balanceCents).toBeGreaterThan(0);
  });

  it('stores a visible note with an optional end date', () => {
    login('alex');
    const card = byName('household', 'Alex Rewards Card');
    expect(card.callout).toBe('0% APR on purchases');
    expect(card.calloutUntil).toBe(addDays(localToday(), 45));
    const out = call('PATCH', `/moneylines/${card.id}`, { callout: '  Promo rate until 03/2027 ', calloutUntil: '2027-03-31' });
    expect(out.callout).toBe('Promo rate until 03/2027');
    expect(out.calloutUntil).toBe('2027-03-31');
    expect(() => call('PATCH', `/moneylines/${card.id}`, { calloutUntil: '03/2027' })).toThrowError(DemoError);
    expect(() => call('PATCH', `/moneylines/${card.id}`, { callout: 'x'.repeat(81) })).toThrowError(DemoError);
    const cleared = call('PATCH', `/moneylines/${card.id}`, { callout: '', calloutUntil: null });
    expect(cleared.callout).toBe('');
    expect(cleared.calloutUntil).toBeNull();
  });

  it('computes balances from snapshots plus transactions', () => {
    login('alex');
    const m = call('POST', '/moneylines', { name: 'Test', kind: 'checking', openingBalanceCents: 10000, openingBalanceDate: addDays(localToday(), -10) });
    call('POST', '/transactions', { moneylineId: m.id, postedOn: addDays(localToday(), -5), amountCents: -2500, payee: 'Shop' });
    call('POST', '/transactions', { moneylineId: m.id, postedOn: addDays(localToday(), -15), amountCents: -999, payee: 'Before the snapshot' });
    expect(call('GET', `/moneylines/${m.id}`).moneyline.balanceCents).toBe(7500);
    // A pending row doesn't move the balance.
    call('POST', '/transactions', { moneylineId: m.id, postedOn: localToday(), amountCents: -100, payee: 'Pending', pending: true });
    expect(call('GET', `/moneylines/${m.id}`).moneyline.balanceCents).toBe(7500);
  });

  it('suggests, links and stops counting card payments as spending', () => {
    login('alex');
    const review = call('GET', '/review');
    expect(review.transfers.length).toBeGreaterThan(0);
    const { out, in: into } = review.transfers[0];
    const month = { view: 'household', from: out.postedOn, to: out.postedOn, by: 'parent' };
    const before = (call('GET', '/reports/spending', undefined, month) as any[]).reduce((s, c) => s + c.amountCents, 0);
    call('POST', '/review/transfers', { outId: out.id, inId: into.id, action: 'link' });
    const after = (call('GET', '/reports/spending', undefined, month) as any[]).reduce((s, c) => s + c.amountCents, 0);
    expect(before - after).toBe(-out.amountCents);
    // Categorizing one side unlinks both.
    const t = call('PATCH', `/transactions/${into.id}`, { categoryId: call('GET', '/categories')[1].id });
    expect(t.isTransfer).toBe(false);
    expect(t.transferPeer).toBeNull();
  });

  it('resolves possible duplicates', () => {
    login('jordan');
    const [dup] = call('GET', '/review').duplicates;
    expect(dup.existing.payee).toBe('Lantern Noodle House');
    call('POST', `/review/duplicates/${dup.incoming.id}`, { action: 'discard' });
    expect(call('GET', '/review').duplicates).toHaveLength(0);
  });

  it('imports a CSV, recognizes re-imports and flags near-duplicates', () => {
    login('alex');
    const m = call('POST', '/moneylines', { name: 'CSV test', kind: 'checking' });
    const content = 'Date,Payee,Amount\n12/01/2026,Corner Shop,-12.34\n12/02/2026,Payroll,"1,000.00"\nbad,row,x\n';
    const p1 = call('POST', '/imports/preview', { moneylineId: m.id, filename: 'a.csv', content });
    expect(p1.rows.map((r: any) => r.status)).toEqual(['new', 'new', 'error']);
    expect(p1.rows[1].amountCents).toBe(100000);
    const r1 = call('POST', '/imports/commit', { moneylineId: m.id, filename: 'a.csv', content });
    expect(r1).toMatchObject({ inserted: 2, skipped: 1 });
    const p2 = call('POST', '/imports/preview', { moneylineId: m.id, filename: 'a.csv', content });
    expect(p2.rows.map((r: any) => r.status)).toEqual(['exact', 'exact', 'error']);
    const near = call('POST', '/imports/preview', { moneylineId: m.id, filename: 'b.csv', content: 'Date,Payee,Amount\n12/02/2026,CORNER SHOP #4,-12.34\n' });
    expect(near.rows[0].status).toBe('possible');
    // Undo removes the batch's rows.
    call('DELETE', `/imports/${r1.batchId}`);
    expect(call('GET', '/transactions', undefined, { view: 'all', moneylineId: m.id }).total).toBe(0);
  });

  it('parses OFX with a statement balance', () => {
    login('alex');
    const m = call('POST', '/moneylines', { name: 'OFX test', kind: 'checking' });
    const ofx = `OFXHEADER:100\n<OFX><BANKTRANLIST><STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261201<TRNAMT>-5.00<FITID>A1<NAME>Coffee</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261202<TRNAMT>100.00<FITID>A2<NAME>Refund</STMTTRN></BANKTRANLIST>
<LEDGERBAL><BALAMT>250.00<DTASOF>20261203</LEDGERBAL></OFX>`;
    const p = call('POST', '/imports/preview', { moneylineId: m.id, filename: 's.ofx', content: ofx });
    expect(p.format).toBe('ofx');
    expect(p.rows.map((r: any) => r.amountCents)).toEqual([-500, 10000]);
    expect(p.balanceCents).toBe(25000);
  });

  it('forecasts savings plans and flags over-allocated accounts', () => {
    login('jordan');
    const accounts = call('GET', '/savings', undefined, { view: 'household' }) as any[];
    const jordanSavings = accounts.find((a) => a.moneyline.name === 'Jordan Savings');
    expect(jordanSavings.overAllocated).toBe(true);
    const joint = accounts.find((a) => a.moneyline.name === 'Joint Savings');
    const vacation = joint.buckets.find((b: any) => b.name === 'Summer vacation');
    expect(vacation.forecast.planned.reachedOn).toBeTruthy();
    expect(vacation.forecast.requiredMonthlyCents).toBeGreaterThan(vacation.monthlyContributionCents);
    expect(vacation.forecast.onTrack).toBe(false);
    // Moving money between plans keeps the total.
    const emergency = joint.buckets.find((b: any) => b.name === 'Emergency fund');
    call('POST', '/buckets/transfer', { fromId: emergency.id, toId: vacation.id, amountCents: 10000 });
    const after = (call('GET', '/savings', undefined, { view: 'household' }) as any[]).find((a) => a.moneyline.id === joint.moneyline.id);
    expect(after.allocatedCents).toBe(joint.allocatedCents);
  });

  it('splits interest across plans by balance', () => {
    login('alex');
    const joint = (call('GET', '/savings', undefined, { view: 'household' }) as any[]).find((a) => a.moneyline.name === 'Joint Savings');
    call('POST', `/moneylines/${joint.moneyline.id}/distribute-interest`, { amountCents: 1001 });
    const after = (call('GET', '/savings', undefined, { view: 'household' }) as any[]).find((a) => a.moneyline.name === 'Joint Savings');
    expect(after.allocatedCents - joint.allocatedCents).toBe(1001); // includes the share of Jordan's private plan
  });

  it('rejects splits that do not add up', () => {
    login('alex');
    const [t] = call('GET', '/transactions', undefined, { view: 'all', type: 'expense', limit: '1' }).items;
    const cats = call('GET', '/categories') as any[];
    expect(() => call('PATCH', `/transactions/${t.id}`, { splits: [{ categoryId: cats[1].id, amountCents: t.amountCents + 1, note: '' }] })).toThrowError(/add up/);
    expect(call('GET', '/transactions', undefined, { view: 'all', q: t.payee }).items.find((x: any) => x.id === t.id).splits).toHaveLength(0);
  });
});
