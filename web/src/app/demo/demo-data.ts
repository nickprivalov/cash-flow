// Sample household for the static demo build. Generated relative to today so it always looks current.
// Every name here is fictional.
import type { Category, ImportMapping, MoneylineKind, Rule, Split } from '../core/models';

export interface DUser { id: string; username: string; displayName: string; isAdmin: boolean }
export interface DInstitution { id: string; name: string; domain: string | null; connectionId: string | null }
export interface DMoneyline {
  id: string; name: string; kind: MoneylineKind; ownerId: string | null; isPrivate: boolean; institutionId: string | null;
  interestRate: number | null; creditLimitCents: number | null; paymentCents: number | null; color: string | null;
  notes: string; callout: string; calloutUntil: string | null; archived: boolean; sortOrder: number; createdAt: string;
}
export interface DBalance { id: string; moneylineId: string; asOf: string; balanceCents: number; availableCents: number | null; source: 'manual' | 'simplefin' | 'import' }
export interface DTxn {
  id: string; moneylineId: string; postedOn: string; amountCents: number; payee: string; description: string;
  categoryId: string | null; notes: string; pending: boolean; isTransfer: boolean; transferPeerId: string | null;
  source: 'manual' | 'import' | 'simplefin'; externalId: string | null; importBatchId: string | null;
  reviewStatus: 'ok' | 'possible_duplicate'; duplicateOf: string | null; createdBy: string | null; createdAt: string; splits: Split[];
}
export interface DBucket {
  id: string; moneylineId: string; name: string; targetCents: number | null; targetDate: string | null;
  monthlyContributionCents: number; autoContribute: boolean; contributionDay: number; lastAutoOn: string | null;
  color: string | null; icon: string | null; notes: string; archived: boolean; sortOrder: number; createdAt: string;
  /** User id of the maker; private plans are visible only to them. */
  createdBy: string | null; isPrivate: boolean;
}
export interface DEntry { id: string; bucketId: string; occurredOn: string; amountCents: number; kind: 'contribution' | 'withdrawal' | 'interest' | 'auto' | 'transfer'; note: string; createdBy: string | null; createdAt: string }
export interface DBatch { id: string; moneylineId: string; filename: string; format: string; rowCount: number; createdBy: string | null; createdAt: string }
export interface DProfile { id: string; name: string; moneylineId: string | null; mapping: ImportMapping }
export interface DConnection { id: string; label: string; lastSyncedAt: string | null; lastError: string | null; createdBy: string | null; createdAt: string }
export interface DSfAccount {
  id: string; connectionId: string; name: string; institutionName: string | null; currency: string; balanceCents: number;
  balanceDate: string | null; moneylineId: string | null; ignored: boolean;
}

export interface DemoDB {
  version: number;
  me: string | null;
  users: DUser[];
  institutions: DInstitution[];
  moneylines: DMoneyline[];
  balances: DBalance[];
  categories: Category[];
  txns: DTxn[];
  dismissals: string[]; // "idA|idB" with idA < idB
  rules: Rule[];
  buckets: DBucket[];
  entries: DEntry[];
  batches: DBatch[];
  profiles: DProfile[];
  connections: DConnection[];
  sfAccounts: DSfAccount[];
  ignored: string[]; // "moneylineId|externalId"
}

export const DEMO_VERSION = 5;

let counter = 0;
export function newId(prefix = 'd'): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return c.randomUUID();
  counter++;
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Small deterministic PRNG so the sample data is the same on every reset. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const iso = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (isoDate: string, n: number) => {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
export const addMonths = (isoDate: string, n: number) => {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() + n);
  return iso(d);
};
export const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const CATEGORY_TREE: [string, 'income' | 'expense', string, string, string[]][] = [
  ['Income', 'income', '#338ced', 'payments', ['Paycheck', 'Interest', 'Other income']],
  ['Housing', 'expense', '#338ced', 'home', ['Rent / mortgage', 'Maintenance', 'Insurance']],
  ['Food', 'expense', '#e76624', 'restaurant', ['Groceries', 'Dining out', 'Coffee']],
  ['Transport', 'expense', '#00a888', 'directions_car', ['Fuel', 'Auto insurance', 'Parking & tolls']],
  ['Bills', 'expense', '#d28e05', 'receipt_long', ['Utilities', 'Phone & internet', 'Subscriptions']],
  ['Shopping', 'expense', '#e24d8b', 'shopping_bag', ['Household', 'Clothing', 'Electronics']],
  ['Health', 'expense', '#0aac23', 'favorite', ['Medical', 'Pharmacy', 'Fitness']],
  ['Entertainment', 'expense', '#9887ef', 'theaters', ['Games', 'Books', 'Events']],
  ['Personal', 'expense', '#eb6263', 'person', ['Gifts', 'Kids', 'Pets']],
];

const TARGETS: Record<string, number> = {
  'Food/Groceries': 70000, 'Food/Dining out': 25000, 'Food/Coffee': 6000, 'Transport/Fuel': 18000,
  'Bills/Utilities': 22000, 'Bills/Phone & internet': 16000, 'Bills/Subscriptions': 5000, 'Shopping/Household': 15000,
  'Entertainment/Games': 6000, 'Housing/Rent / mortgage': 150000,
};

export function buildSeed(): DemoDB {
  const rand = rng(20260601);
  const today = localToday();
  const start = addMonths(today.slice(0, 7) + '-01', -12); // 12 full months + this one
  const createdAt = start + 'T12:00:00Z';
  const between = (a: number, b: number) => Math.round(a + rand() * (b - a));
  const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];

  const alex: DUser = { id: newId(), username: 'alex', displayName: 'Alex', isAdmin: true };
  const jordan: DUser = { id: newId(), username: 'jordan', displayName: 'Jordan', isAdmin: false };

  // Categories
  const categories: Category[] = [];
  const cat: Record<string, string> = {};
  CATEGORY_TREE.forEach(([name, kind, color, icon, kids], i) => {
    const id = newId();
    cat[name] = id;
    categories.push({ id, name, parentId: null, kind, color, icon, monthlyTargetCents: null, archived: false, sortOrder: i });
    kids.forEach((k, j) => {
      const cid = newId();
      cat[`${name}/${k}`] = cid;
      categories.push({ id: cid, name: k, parentId: id, kind, color: null, icon: null, monthlyTargetCents: TARGETS[`${name}/${k}`] ?? null, archived: false, sortOrder: j });
    });
  });

  // Institutions & SimpleFIN
  const conn: DConnection = { id: newId(), label: 'SimpleFIN (demo)', lastSyncedAt: today + 'T06:10:00Z', lastError: null, createdBy: 'Jordan', createdAt };
  const riverbend: DInstitution = { id: newId(), name: 'Riverbend Credit Union', domain: null, connectionId: null };
  const northstar: DInstitution = { id: newId(), name: 'Northstar Bank', domain: null, connectionId: conn.id };
  const summit: DInstitution = { id: newId(), name: 'Summit Card Services', domain: null, connectionId: null };
  const pine: DInstitution = { id: newId(), name: 'Pinecrest Investments', domain: null, connectionId: null };

  let order = 0;
  const ml = (p: Partial<DMoneyline> & Pick<DMoneyline, 'name' | 'kind'>): DMoneyline => ({
    id: newId(), ownerId: null, isPrivate: false, institutionId: null, interestRate: null, creditLimitCents: null, paymentCents: null,
    color: null, notes: '', callout: '', calloutUntil: null, archived: false, sortOrder: order++, createdAt, ...p,
  });
  const checking = ml({ name: 'Joint Checking', kind: 'checking', institutionId: riverbend.id, color: '#338ced' });
  const savings = ml({ name: 'Joint Savings', kind: 'savings', institutionId: riverbend.id, interestRate: 4.1, color: '#00a888', callout: 'Keep $500 minimum' });
  const alexCard = ml({ name: 'Alex Rewards Card', kind: 'credit_card', ownerId: alex.id, institutionId: summit.id, interestRate: 22.9, creditLimitCents: 800000, paymentCents: 0, color: '#e76624',
    callout: '0% APR on purchases', calloutUntil: addDays(today, 45) });
  const jordanCard = ml({ name: 'Jordan Cashback Card', kind: 'credit_card', ownerId: jordan.id, institutionId: northstar.id, interestRate: 19.4, creditLimitCents: 600000, color: '#e24d8b',
    callout: 'No annual fee first year', calloutUntil: addMonths(today, 7) });
  const alexPrivate = ml({ name: 'Alex Fun Money', kind: 'checking', ownerId: alex.id, isPrivate: true, institutionId: riverbend.id, color: '#9887ef', notes: 'Private: only Alex sees this.' });
  const jordanSavings = ml({ name: 'Jordan Savings', kind: 'savings', ownerId: jordan.id, institutionId: northstar.id, interestRate: 4.3, color: '#0aac23' });
  const carLoan = ml({ name: 'Car Loan', kind: 'auto_loan', institutionId: riverbend.id, interestRate: 5.9, paymentCents: 38500, color: '#d28e05' });
  const mortgage = ml({ name: 'Mortgage', kind: 'mortgage', institutionId: riverbend.id, interestRate: 6.1, paymentCents: 195000, color: '#eb6263' });
  const ira = ml({ name: 'Alex Roth IRA', kind: 'retirement', ownerId: alex.id, institutionId: pine.id });
  const cash = ml({ name: 'Jordan Wallet', kind: 'cash', ownerId: jordan.id });
  const home = ml({ name: 'Home', kind: 'property', notes: 'Estimated value; update a couple of times a year.' });
  const moneylines = [checking, savings, alexCard, jordanCard, alexPrivate, jordanSavings, carLoan, mortgage, ira, cash, home];

  const balances: DBalance[] = [];
  const opening = (m: DMoneyline, cents: number) =>
    balances.push({ id: newId(), moneylineId: m.id, asOf: addDays(start, -1), balanceCents: cents, availableCents: null, source: 'manual' });
  opening(checking, 420000);
  opening(savings, 1250000);
  opening(alexCard, -64000);
  opening(jordanCard, -41000);
  opening(alexPrivate, 90000);
  opening(jordanSavings, 60000);
  opening(carLoan, -1840000);
  opening(mortgage, -29120000);
  opening(cash, 8000);
  // The house is valued by hand twice a year.
  balances.push({ id: newId(), moneylineId: home.id, asOf: addDays(start, -1), balanceCents: 41500000, availableCents: null, source: 'manual' });
  balances.push({ id: newId(), moneylineId: home.id, asOf: addMonths(start, 6), balanceCents: 42300000, availableCents: null, source: 'manual' });
  // The IRA has no transactions: just month-end statements.
  for (let m = 0, bal = 2850000; m <= 12; m++) {
    bal = Math.round(bal * (1 + (rand() * 0.035 - 0.008)) + 50000);
    const d = m === 12 ? today : addDays(addMonths(start, m + 1), -1);
    balances.push({ id: newId(), moneylineId: ira.id, asOf: d, balanceCents: bal, availableCents: null, source: 'manual' });
  }

  // Transactions
  const txns: DTxn[] = [];
  const add = (m: DMoneyline, date: string, cents: number, payee: string, category: string | null, extra: Partial<DTxn> = {}): DTxn => {
    const t: DTxn = {
      id: newId(), moneylineId: m.id, postedOn: date, amountCents: cents, payee, description: '', categoryId: category ? cat[category] : null,
      notes: '', pending: false, isTransfer: false, transferPeerId: null, source: m.id === jordanCard.id || m.id === jordanSavings.id ? 'simplefin' : 'import',
      externalId: null, importBatchId: null, reviewStatus: 'ok', duplicateOf: null, createdBy: null, createdAt: date + 'T12:00:00Z', splits: [], ...extra,
    };
    if (t.source === 'simplefin') t.externalId = 'sf:' + t.id.slice(0, 8);
    txns.push(t);
    return t;
  };
  const transfer = (from: DMoneyline, to: DMoneyline, date: string, cents: number, payeeOut: string, payeeIn: string, link = true) => {
    const a = add(from, date, -cents, payeeOut, null, { isTransfer: link });
    const b = add(to, date, cents, payeeIn, null, { isTransfer: link });
    if (link) {
      a.transferPeerId = b.id;
      b.transferPeerId = a.id;
    }
    return [a, b];
  };

  const inRange = (d: string) => d >= start && d <= today;
  // Biweekly paycheck for Alex
  for (let d = addDays(start, 4); d <= today; d = addDays(d, 14)) add(checking, d, 185000, 'Harbor Logistics Payroll', 'Income/Paycheck');

  let alexCardSpend = 0;
  let jordanCardSpend = 0;
  const monthStarts: string[] = [];
  for (let m = 0; m <= 12; m++) monthStarts.push(addMonths(start, m));

  for (const ms of monthStarts) {
    const day = (n: number) => ms.slice(0, 8) + String(n).padStart(2, '0');
    const last = Number(addDays(addMonths(ms, 1), -1).slice(8));
    const onDay = (n: number, fn: (d: string) => void) => {
      const d = day(Math.min(n, last));
      if (inRange(d)) fn(d);
    };
    // Jordan: semi-monthly paycheck
    onDay(1, (d) => add(checking, d, 165000, 'Maple Health Payroll', 'Income/Paycheck'));
    onDay(15, (d) => add(checking, d, 165000, 'Maple Health Payroll', 'Income/Paycheck'));
    // Housing and loans (transfers from checking; interest charged on the loan side)
    onDay(1, (d) => {
      transfer(checking, mortgage, d, 195000, 'Riverbend Mortgage Payment', 'Payment received');
      add(mortgage, d, -148000, 'Interest charged', 'Housing/Rent / mortgage');
    });
    onDay(8, (d) => {
      transfer(checking, carLoan, d, 38500, 'Riverbend Auto Loan Pmt', 'Payment received');
      add(carLoan, d, -8800, 'Interest charged', 'Transport');
    });
    // Bills from checking
    onDay(3, (d) => add(checking, d, -between(8500, 15500), 'City Power & Light', 'Bills/Utilities'));
    onDay(6, (d) => add(checking, d, -6999, 'Fibrewave Internet', 'Bills/Phone & internet'));
    onDay(12, (d) => add(checking, d, -8450, 'Lumen Mobile', 'Bills/Phone & internet'));
    onDay(18, (d) => add(checking, d, -between(3800, 5200), 'Westvale Water', 'Bills/Utilities'));
    onDay(20, (d) => add(checking, d, -17800, 'Guardian Mutual Insurance', 'Transport/Auto insurance'));
    onDay(5, (d) => add(checking, d, -5500, 'Ironworks Gym', 'Health/Fitness'));
    // Savings
    onDay(2, (d) => transfer(checking, savings, d, 80000, 'Transfer to Joint Savings', 'Transfer from Joint Checking'));
    onDay(16, (d) => transfer(checking, jordanSavings, d, 10000, 'Transfer to Northstar', 'Transfer from Riverbend'));
    onDay(16, (d) => transfer(checking, alexPrivate, d, 25000, 'Transfer to Alex Fun Money', 'Transfer from Joint Checking'));
    onDay(last, (d) => add(savings, d, between(4000, 5200), 'Interest paid', 'Income/Interest'));
    onDay(last, (d) => add(jordanSavings, d, between(400, 700), 'Interest paid', 'Income/Interest'));

    // Card payments for last month's spend (Jordan's most recent one is left unlinked to show a suggestion).
    const isLatest = ms === monthStarts[monthStarts.length - 1];
    onDay(22, (d) => {
      if (alexCardSpend > 0) transfer(checking, alexCard, d, alexCardSpend, 'Summit Card Autopay', 'Payment - thank you');
      alexCardSpend = 0;
    });
    onDay(24, (d) => {
      if (jordanCardSpend > 0) transfer(checking, jordanCard, d, jordanCardSpend, 'Northstar Card Payment', 'Online payment', !isLatest && d < addDays(today, -40));
      jordanCardSpend = 0;
    });

    // Everyday spending on cards
    const spend = (card: DMoneyline, n: number, cents: number, payee: string, category: string | null) =>
      onDay(n, (d) => {
        add(card, d, -cents, payee, category);
        if (card === alexCard) alexCardSpend += cents;
        else jordanCardSpend += cents;
      });
    for (let w = 0; w < 4; w++) spend(w % 2 ? alexCard : jordanCard, 3 + w * 7, between(9500, 18500), 'Fresh Basket Market', 'Food/Groceries');
    for (let i = 0; i < 6; i++) spend(pick([alexCard, jordanCard]), between(1, 28), between(1800, 7200), pick(['Lantern Noodle House', 'Tacos El Sol', 'The Copper Pot', 'Slice & Co Pizza']), 'Food/Dining out');
    for (let i = 0; i < 9; i++) spend(pick([alexCard, jordanCard]), between(1, 28), between(395, 725), 'Bean There Coffee', 'Food/Coffee');
    for (let i = 0; i < 4; i++) spend(pick([alexCard, jordanCard]), between(1, 28), between(3800, 6200), pick(['Quickfill Gas', 'Corner Fuel Stop']), 'Transport/Fuel');
    spend(alexCard, 9, 1599, 'StreamBox', 'Bills/Subscriptions');
    spend(jordanCard, 14, 1099, 'TuneCloud Music', 'Bills/Subscriptions');
    spend(jordanCard, between(5, 25), between(2500, 9000), 'Hearth & Home Goods', 'Shopping/Household');
    if (rand() < 0.6) spend(pick([alexCard, jordanCard]), between(1, 28), between(3000, 12000), pick(['Threadline Apparel', 'Northside Outfitters']), 'Shopping/Clothing');
    if (rand() < 0.4) spend(jordanCard, between(1, 28), between(1500, 4500), 'Greenleaf Pharmacy', 'Health/Pharmacy');
    if (rand() < 0.5) spend(alexCard, between(1, 28), between(2000, 6000), 'Paws & Claws Pet Supply', 'Personal/Pets');
    if (rand() < 0.3) spend(jordanCard, between(1, 28), between(1200, 3500), 'Paper Lantern Books', 'Entertainment/Books');

    // Alex's private spending (household view only ever sees the transfer in)
    onDay(between(2, 27), (d) => add(alexPrivate, d, -between(2000, 7000), 'Pixel Forge Games', 'Entertainment/Games'));
    onDay(between(2, 27), (d) => add(alexPrivate, d, -between(1500, 4500), 'Hobby Haven', 'Personal/Gifts'));
    // Jordan's wallet
    onDay(1, (d) => transfer(checking, cash, d, 2000, 'ATM withdrawal', 'Cash from ATM'));
    onDay(between(2, 27), (d) => add(cash, d, -between(500, 2500), 'Farmers market', 'Food/Groceries', { source: 'manual', createdBy: jordan.id }));
  }

  // A few one-offs
  const oneOff = (monthsAgo: number, dayN: number, m: DMoneyline, cents: number, payee: string, category: string | null, extra: Partial<DTxn> = {}) => {
    const d = addMonths(today.slice(0, 8) + String(dayN).padStart(2, '0'), -monthsAgo);
    if (inRange(d)) add(m, d, cents, payee, category, extra);
  };
  oneOff(7, 11, checking, -64500, 'Main St Auto Repair', 'Transport/Fuel', { notes: 'Brakes. Categorized as fuel by mistake: fix me in the demo!' });
  oneOff(5, 3, alexCard, -89000, 'Skyway Airlines', 'Entertainment/Events', { notes: 'Flights for the summer trip' });
  oneOff(3, 19, checking, 42000, 'State Tax Refund', 'Income/Other income');
  oneOff(2, 7, jordanCard, -24999, 'Brightside Electronics', 'Shopping/Electronics');
  oneOff(1, 14, checking, -12000, 'Riverside Pediatrics', 'Health/Medical');

  // Recent uncategorized rows, two pending card charges and one possible duplicate.
  add(alexCard, addDays(today, -3), -2350, 'SQ *MARKET STALL 22', null);
  add(jordanCard, addDays(today, -4), -4780, 'AMZ MKTP US*2K4', null);
  add(checking, addDays(today, -6), -3000, 'Venmo cashout', null, { description: 'VENMO PAYMENT 1029384' });
  add(jordanCard, addDays(today, -1), -1865, 'Bean There Coffee', null, { pending: true });
  add(alexCard, today, -5412, 'Fresh Basket Market', null, { pending: true });
  const original = add(jordanCard, addDays(today, -9), -6240, 'Lantern Noodle House', 'Food/Dining out');
  add(jordanCard, addDays(today, -8), -6240, 'LANTERN NOODLE HSE', null, { source: 'import', duplicateOf: original.id, reviewStatus: 'possible_duplicate', externalId: 'csv:dup1' });

  // A split: Costco-style run, part groceries part household
  const split = add(checking, addDays(today, -12), -21480, 'Bulk Barn Warehouse', null, { notes: 'Split between food and household' });
  split.splits = [
    { id: newId(), categoryId: cat['Food/Groceries'], amountCents: -14200, note: '' },
    { id: newId(), categoryId: cat['Shopping/Household'], amountCents: -7280, note: 'Paper towels etc.' },
  ];

  // Import batch: the last 2 weeks of checking came from a CSV
  const batch: DBatch = { id: newId(), moneylineId: checking.id, filename: 'riverbend-checking.csv', format: 'csv', rowCount: 0, createdBy: 'Alex', createdAt: addDays(today, -2) + 'T19:30:00Z' };
  for (const t of txns) if (t.moneylineId === checking.id && t.postedOn >= addDays(today, -14) && !t.transferPeerId) {
    t.importBatchId = batch.id;
    batch.rowCount++;
  }

  // Savings plans
  const buckets: DBucket[] = [];
  const entries: DEntry[] = [];
  const bucket = (p: Partial<DBucket> & Pick<DBucket, 'name' | 'moneylineId'>, startCents: number, monthsAgo: number) => {
    const created = addMonths(today, -monthsAgo);
    const b: DBucket = {
      id: newId(), targetCents: null, targetDate: null, monthlyContributionCents: 0, autoContribute: false, contributionDay: 2,
      lastAutoOn: today, color: null, icon: null, notes: '', archived: false, sortOrder: buckets.length, createdAt: created + 'T12:00:00Z',
      createdBy: alex.id, isPrivate: false, ...p,
    };
    buckets.push(b);
    const maker = b.createdBy === jordan.id ? 'Jordan' : 'Alex';
    if (startCents) entries.push({ id: newId(), bucketId: b.id, occurredOn: created, amountCents: startCents, kind: 'contribution', note: 'Starting amount', createdBy: maker, createdAt: b.createdAt });
    for (let m = 1; m <= monthsAgo; m++) {
      const d = addMonths(created.slice(0, 8) + String(b.contributionDay).padStart(2, '0'), m);
      if (d > today || !b.monthlyContributionCents) continue;
      entries.push({ id: newId(), bucketId: b.id, occurredOn: d, amountCents: b.monthlyContributionCents, kind: b.autoContribute ? 'auto' : 'contribution',
        note: b.autoContribute ? 'Monthly contribution' : '', createdBy: b.autoContribute ? null : b.isPrivate ? maker : pick(['Alex', 'Jordan']), createdAt: d + 'T12:00:00Z' });
    }
    return b;
  };
  bucket({ name: 'Emergency fund', moneylineId: savings.id, targetCents: 1500000, monthlyContributionCents: 30000, color: '#338ced', icon: 'shield', notes: 'Six months of essentials.' }, 900000, 12);
  const vacation = bucket({ name: 'Summer vacation', moneylineId: savings.id, targetCents: 450000, targetDate: addMonths(today.slice(0, 7) + '-01', 7), monthlyContributionCents: 25000, autoContribute: true, color: '#e76624', icon: 'flight' }, 50000, 6);
  bucket({ name: 'New laptop', moneylineId: savings.id, targetCents: 180000, monthlyContributionCents: 10000, color: '#00a888', icon: 'laptop' }, 20000, 4);
  const gifts = bucket({ name: 'Holiday gifts', moneylineId: savings.id, targetCents: 80000, targetDate: addMonths(today.slice(0, 7) + '-01', 11), monthlyContributionCents: 5000, color: '#d28e05', icon: 'redeem' }, 0, 10);
  entries.push({ id: newId(), bucketId: gifts.id, occurredOn: addMonths(today, -2), amountCents: -30000, kind: 'withdrawal', note: 'Early birthday gifts', createdBy: 'Jordan', createdAt: addMonths(today, -2) + 'T12:00:00Z' });
  entries.push({ id: newId(), bucketId: vacation.id, occurredOn: addMonths(today, -1), amountCents: 1830, kind: 'interest', note: 'Share of interest', createdBy: 'Alex', createdAt: addMonths(today, -1) + 'T12:00:00Z' });
  // Jordan's secret plan in the joint account: Alex sees only "private plans".
  bucket({ name: 'Anniversary gift for Alex', moneylineId: savings.id, targetCents: 40000, targetDate: addMonths(today.slice(0, 7) + '-01', 4), monthlyContributionCents: 5000,
    color: '#9887ef', icon: 'redeem', createdBy: jordan.id, isPrivate: true }, 10000, 3);
  // Jordan's plans add up to more than the account holds: flagged, not blocked.
  bucket({ name: 'Road bike', moneylineId: jordanSavings.id, createdBy: jordan.id, targetCents: 140000, monthlyContributionCents: 10000, color: '#0aac23', icon: 'pedal_bike' }, 30000, 9);
  bucket({ name: 'Concert tickets', moneylineId: jordanSavings.id, createdBy: jordan.id, targetCents: 90000, targetDate: addMonths(today.slice(0, 7) + '-01', 3), monthlyContributionCents: 10000, color: '#e24d8b', icon: 'music_note' }, 30000, 5);

  // SimpleFIN accounts as the bridge reports them
  const bal = (m: DMoneyline) => {
    let b = balances.filter((x) => x.moneylineId === m.id).reduce((s, x) => s + x.balanceCents, 0);
    for (const t of txns) if (t.moneylineId === m.id && !t.pending && t.reviewStatus === 'ok') b += t.amountCents;
    return b;
  };
  const sfAccounts: DSfAccount[] = [
    { id: 'NS-CARD-4471', connectionId: conn.id, name: 'Cashback Visa ...4471', institutionName: 'Northstar Bank', currency: 'USD', balanceCents: bal(jordanCard), balanceDate: today, moneylineId: jordanCard.id, ignored: false },
    { id: 'NS-SAV-0932', connectionId: conn.id, name: 'High Yield Savings ...0932', institutionName: 'Northstar Bank', currency: 'USD', balanceCents: bal(jordanSavings), balanceDate: today, moneylineId: jordanSavings.id, ignored: false },
    { id: 'NS-CHK-1180', connectionId: conn.id, name: 'Everyday Checking ...1180', institutionName: 'Northstar Bank', currency: 'USD', balanceCents: 31275, balanceDate: today, moneylineId: null, ignored: false },
  ];

  const rules: Rule[] = [
    { id: newId(), field: 'payee', matchType: 'contains', pattern: 'fresh basket', categoryId: cat['Food/Groceries'], markTransfer: false, priority: 0 },
    { id: newId(), field: 'payee', matchType: 'contains', pattern: 'bean there', categoryId: cat['Food/Coffee'], markTransfer: false, priority: 0 },
    { id: newId(), field: 'payee', matchType: 'contains', pattern: 'payroll', categoryId: cat['Income/Paycheck'], markTransfer: false, priority: 0 },
    { id: newId(), field: 'any', matchType: 'regex', pattern: '^(autopay|online payment)', categoryId: null, markTransfer: true, priority: 10 },
  ];

  const profiles: DProfile[] = [{
    id: newId(), name: 'Riverbend CSV', moneylineId: checking.id,
    mapping: { delimiter: ',', hasHeader: true, skipRows: 0, dateColumn: 0, dateFormat: 'MDY', amountMode: 'single', amountColumn: 2, debitColumn: -1,
      creditColumn: -1, invert: false, payeeColumn: 1, descriptionColumn: 3, externalIdColumn: -1 },
  }];

  return {
    version: DEMO_VERSION, me: null, users: [alex, jordan], institutions: [riverbend, northstar, summit, pine], moneylines, balances, categories,
    txns, dismissals: [], rules, buckets, entries, batches: [batch], profiles, connections: [conn], sfAccounts, ignored: [],
  };
}
