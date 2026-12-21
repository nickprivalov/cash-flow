// In-browser stand-in for the Go API, used only by the static demo build (GitHub Pages).
// State lives in localStorage. The logic is a simplified port of server/internal; keep the JSON shapes in sync with core/models.ts.
import type {
  Category, ImportMapping, ImportPreview, ImportRow, MoneylineInput, Point, Rule, Split, TransactionInput,
} from '../core/models';
import {
  DEMO_VERSION, type DBucket, type DMoneyline, type DUser, type DTxn, type DemoDB, addDays, addMonths, buildSeed, localToday, newId,
} from './demo-data';

export class DemoError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface DemoRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
}
export interface DemoResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

type Body = Record<string, unknown>;
type Handler = (p: Record<string, string>, q: Record<string, string>, b: Body) => unknown;
type View = 'household' | 'all' | string;

const KEY = 'cashflow.demo';
const BACKUP_FORMAT = 'cash-flow-backup';
const LIABILITY = new Set(['credit_card', 'mortgage', 'auto_loan', 'student_loan', 'personal_loan', 'other_liability']);
const KINDS = new Set(['checking', 'savings', 'cash', 'investment', 'retirement', 'crypto', 'property', 'other_asset', ...LIABILITY]);
const bad = (msg: string) => new DemoError(400, msg);
const notFound = () => new DemoError(404, 'not found');
const has = (b: Body, k: string) => Object.prototype.hasOwnProperty.call(b, k);
const str = (v: unknown, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const validDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000);
const fmtCents = (c: number) => (c < 0 ? '-' : '') + '$' + (Math.abs(c) / 100).toFixed(2);

// ---------- finance (port of server/internal/finance) ----------

interface Projection { reachedOn: string | null; months: number; points: Point[] }

function project(balance: number, target: number, monthly: number, apy: number, start: string): Projection {
  const r = apy / 100 / 12;
  const p: Projection = { reachedOn: null, months: 0, points: [{ date: start, cents: balance }] };
  if (target > 0 && balance >= target) return { ...p, reachedOn: start };
  if (monthly <= 0 && (r <= 0 || balance <= 0)) return p;
  let bal = balance;
  for (let m = 1; m <= 600; m++) {
    bal += bal * r + monthly;
    const d = addMonths(start, m);
    p.points.push({ date: d, cents: Math.round(bal) });
    if (target > 0 && Math.round(bal) >= target) return { ...p, reachedOn: d, months: m };
    if (target <= 0 && m >= 24) return p;
  }
  return p;
}

function requiredMonthly(balance: number, target: number, apy: number, months: number) {
  const gap = target - balance;
  if (gap <= 0) return 0;
  if (months <= 0) return gap;
  const r = apy / 100 / 12;
  if (r <= 0) return Math.ceil(gap / months);
  const g = Math.pow(1 + r, months);
  return Math.max(0, Math.ceil(((target - balance * g) * r) / (g - 1)));
}

function monthsUntil(from: string, to: string) {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  let m = (ty - fy) * 12 + tm - fm;
  if (td < fd) m--;
  return Math.max(0, m);
}

function projectPayoff(owed: number, payment: number, apr: number, start: string) {
  const r = apr / 100 / 12;
  const p = { paidOffOn: null as string | null, months: 0, totalInterestCents: 0, points: [{ date: start, cents: owed }] };
  if (owed <= 0) return { ...p, paidOffOn: start };
  if (payment <= 0 || payment <= owed * r) return p;
  let bal = owed;
  let interest = 0;
  for (let m = 1; m <= 600; m++) {
    const i = bal * r;
    interest += i;
    bal = bal + i - payment;
    const d = addMonths(start, m);
    if (bal <= 0) {
      p.points.push({ date: d, cents: 0 });
      p.paidOffOn = d;
      p.months = m;
      break;
    }
    p.points.push({ date: d, cents: Math.round(bal) });
  }
  p.totalInterestCents = Math.round(interest);
  return p;
}

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const tokens = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1 && !/^\d+$/.test(t)));
function similarPayee(a: string, b: string) {
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  if (na.length >= 6 && nb.length >= 6 && na.slice(0, 6) === nb.slice(0, 6)) return true;
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return false;
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  return common / (ta.size + tb.size - common) >= 0.5;
}
function isProbableDuplicate(a: { date: string; amount: number; payee: string }, b: { date: string; amount: number; payee: string }) {
  if (a.amount !== b.amount) return false;
  const days = Math.abs(daysBetween(a.date, b.date));
  return days === 0 || (days <= 3 && similarPayee(a.payee, b.payee));
}

function ruleMatches(r: Rule, payee: string, description: string) {
  const fields = r.field === 'payee' ? [payee] : r.field === 'description' ? [description] : [payee, description];
  return fields.some((f) => {
    const v = f.toLowerCase();
    const pat = r.pattern.toLowerCase();
    if (r.matchType === 'equals') return v.trim() === pat.trim();
    if (r.matchType === 'regex') {
      try {
        return new RegExp(r.pattern, 'i').test(f);
      } catch {
        return false;
      }
    }
    return v.includes(pat);
  });
}

// ---------- file import (port of server/internal/importer, simplified) ----------

interface ParsedTxn { row: number; date: string; amountCents: number; payee: string; description: string; externalId: string; error?: string }
interface Parsed { format: 'csv' | 'ofx'; headers: string[] | null; sampleRows: string[][] | null; mapping: ImportMapping | null; txns: ParsedTxn[]; balanceCents: number | null; balanceDate: string }

function parseCSVText(text: string, delim: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === delim) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      if (row.some((x) => x.trim())) rows.push(row.map((x) => x.trim()));
      row = [];
      cell = '';
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row.map((x) => x.trim()));
  return rows;
}

function parseAmount(s: string): number | null {
  let t = s.replace(/[$,\s]/g, '');
  if (!t) return null;
  let neg = false;
  if (/^\(.*\)$/.test(t)) {
    neg = true;
    t = t.slice(1, -1);
  }
  if (t.endsWith('-')) {
    neg = true;
    t = t.slice(0, -1);
  }
  if (/cr$/i.test(t)) t = t.slice(0, -2);
  else if (/dr$/i.test(t)) {
    neg = true;
    t = t.slice(0, -2);
  }
  if (!/^[-+]?\d*\.?\d+$/.test(t)) return null;
  const v = Math.round(parseFloat(t) * 100);
  return neg ? -Math.abs(v) : v;
}

function parseDate(s: string, fmt: ImportMapping['dateFormat']): string | null {
  const t = s.trim().split(/[ T]/)[0];
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(t);
  let y: number, mo: number, d: number;
  if (m) [y, mo, d] = [+m[1], +m[2], +m[3]];
  else if ((m = /^(\d{4})(\d{2})(\d{2})/.exec(t))) [y, mo, d] = [+m[1], +m[2], +m[3]];
  else if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(t))) {
    const a = +m[1];
    const b = +m[2];
    y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    const dmy = fmt === 'DMY' || (fmt === 'auto' && a > 12);
    [mo, d] = dmy ? [b, a] : [a, b];
  } else return null;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function guessMapping(headers: string[], delimiter: string): ImportMapping {
  const h = headers.map((x) => x.toLowerCase());
  const find = (...keys: string[]) => {
    for (const k of keys) {
      const i = h.findIndex((x) => x.includes(k));
      if (i >= 0) return i;
    }
    return -1;
  };
  const amount = find('amount');
  const debit = find('debit', 'withdrawal');
  const credit = find('credit', 'deposit');
  const payee = find('payee', 'merchant', 'name', 'description');
  const desc = h.findIndex((x, i) => i !== payee && (x.includes('memo') || x.includes('description') || x.includes('details')));
  return {
    delimiter, hasHeader: true, skipRows: 0, dateColumn: Math.max(0, find('posted', 'date')), dateFormat: 'auto',
    amountMode: amount < 0 && debit >= 0 && credit >= 0 ? 'split' : 'single', amountColumn: amount >= 0 ? amount : 1,
    debitColumn: debit, creditColumn: credit, invert: false, payeeColumn: payee, descriptionColumn: desc,
    externalIdColumn: find('transaction id', 'reference', 'fitid'),
  };
}

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

function withExternalIds(txns: ParsedTxn[], prefix: string) {
  const seen = new Map<string, number>();
  for (const t of txns) {
    if (t.externalId) {
      t.externalId = `${prefix}:${t.externalId}`;
      continue;
    }
    const base = hash(`${t.date}|${t.amountCents}|${t.payee}|${t.description}`);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    t.externalId = `${prefix}:${base}:${n}`;
  }
}

function parseFile(name: string, content: string, mapping: ImportMapping | null): Parsed {
  const isOFX = /\.(ofx|qfx)$/i.test(name) || /<OFX>/i.test(content) || /OFXHEADER/i.test(content);
  if (isOFX) {
    const tag = (block: string, t: string) => new RegExp(`<${t}>([^<\\r\\n]*)`, 'i').exec(block)?.[1]?.trim() ?? '';
    const starts: number[] = [];
    const re = /<STMTTRN>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content))) starts.push(m.index);
    const txns: ParsedTxn[] = starts.map((s, i) => {
      let block = content.slice(s, starts[i + 1] ?? content.length);
      const end = block.search(/<\/STMTTRN>|<\/BANKTRANLIST>/i);
      if (end >= 0) block = block.slice(0, end);
      const date = parseDate(tag(block, 'DTPOSTED').slice(0, 8), 'YMD');
      const amt = parseAmount(tag(block, 'TRNAMT'));
      return {
        row: i + 1, date: date ?? '', amountCents: amt ?? 0, payee: tag(block, 'NAME'), description: tag(block, 'MEMO'), externalId: tag(block, 'FITID'),
        error: !date ? 'bad date' : amt === null ? 'bad amount' : undefined,
      };
    });
    withExternalIds(txns, 'ofx');
    const ledger = /<LEDGERBAL>([\s\S]*?)(<\/LEDGERBAL>|<AVAILBAL>|$)/i.exec(content)?.[1] ?? '';
    const bal = ledger ? parseAmount(tag(ledger, 'BALAMT')) : null;
    return { format: 'ofx', headers: null, sampleRows: null, mapping: null, txns, balanceCents: bal, balanceDate: parseDate(tag(ledger, 'DTASOF').slice(0, 8), 'YMD') ?? localToday() };
  }
  const firstLine = content.split(/\r?\n/).find((l) => l.trim()) ?? '';
  const delimiter = mapping?.delimiter || [',', ';', '\t', '|'].sort((a, b) => firstLine.split(b).length - firstLine.split(a).length)[0];
  let rows = parseCSVText(content, delimiter);
  const skip = mapping?.skipRows ?? 0;
  rows = rows.slice(skip);
  const headerGuess = rows[0] ?? [];
  const mp = mapping ?? guessMapping(headerGuess, delimiter);
  const headers = mp.hasHeader ? headerGuess : null;
  const body = mp.hasHeader ? rows.slice(1) : rows;
  const col = (r: string[], i: number) => (i >= 0 ? (r[i] ?? '') : '');
  const txns: ParsedTxn[] = body.map((r, i) => {
    const date = parseDate(col(r, mp.dateColumn), mp.dateFormat);
    let amt: number | null;
    if (mp.amountMode === 'split') {
      const d = parseAmount(col(r, mp.debitColumn));
      const c = parseAmount(col(r, mp.creditColumn));
      amt = d === null && c === null ? null : (c ? Math.abs(c) : 0) - (d ? Math.abs(d) : 0);
    } else amt = parseAmount(col(r, mp.amountColumn));
    if (amt !== null && mp.invert) amt = -amt;
    return {
      row: i + 1 + skip + (mp.hasHeader ? 1 : 0), date: date ?? '', amountCents: amt ?? 0, payee: col(r, mp.payeeColumn), description: col(r, mp.descriptionColumn),
      externalId: col(r, mp.externalIdColumn), error: !date ? 'unreadable date' : amt === null || amt === 0 ? 'unreadable amount' : undefined,
    };
  });
  withExternalIds(txns, 'csv');
  return { format: 'csv', headers, sampleRows: body.slice(0, 5), mapping: mp, txns, balanceCents: null, balanceDate: '' };
}

// ---------- the backend ----------

export class DemoBackend {
  private db!: DemoDB;
  private routes: { method: string; re: RegExp; keys: string[]; fn: Handler; open?: boolean }[] = [];
  private seriesCache = new Map<string, (d: string) => number>();

  constructor(private storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = localStorage) {
    this.load();
    this.register();
  }

  // --- persistence ---
  private load() {
    try {
      const raw = this.storage.getItem(KEY);
      const db = raw ? (JSON.parse(raw) as DemoDB) : null;
      if (db && db.version === DEMO_VERSION) {
        this.db = db;
        this.runAutoContributions();
        return;
      }
    } catch {
      /* fall through to a fresh seed */
    }
    this.db = buildSeed();
    this.save();
  }
  private save() {
    try {
      this.storage.setItem(KEY, JSON.stringify(this.db));
    } catch {
      /* storage full: keep working in memory */
    }
  }
  reset() {
    this.storage.removeItem(KEY);
    this.db = buildSeed();
    this.save();
  }

  handle(req: DemoRequest): DemoResponse {
    this.seriesCache.clear();
    for (const r of this.routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(req.path);
      if (!m) continue;
      if (!r.open && !this.me()) throw new DemoError(401, 'sign in first');
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const out = r.fn(params, req.query, (req.body ?? {}) as Body);
      if (req.method !== 'GET') this.save();
      return { status: 200, body: out };
    }
    throw notFound();
  }

  private on(method: string, pattern: string, fn: Handler, open = false) {
    const keys: string[] = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '/?$');
    this.routes.push({ method, re, keys, fn, open });
  }

  // --- helpers ---
  private today = () => localToday();
  private requireAdmin() {
    if (!this.me()?.isAdmin) throw new DemoError(403, 'only the household admin can do this');
  }
  private me() {
    return this.db.users.find((u) => u.id === this.db.me) ?? null;
  }
  private meId() {
    return this.db.me as string;
  }
  private userName = (id: string | null) => (id ? (this.db.users.find((u) => u.id === id)?.displayName ?? null) : null);
  private visible = (m: DMoneyline) => !m.isPrivate || m.ownerId === this.meId();
  private parseView(q: Record<string, string>): View {
    const v = q['view'] || 'household';
    if (v === 'household' || v === 'all') return v;
    if (!this.db.users.some((u) => u.id === v)) throw bad('unknown view');
    return v;
  }
  private inScope(m: DMoneyline, v: View) {
    if (!this.visible(m)) return false;
    if (v === 'all') return true;
    if (v === 'household') return !m.isPrivate;
    return m.ownerId === v || m.ownerId === null;
  }
  private ml(id: string) {
    return this.db.moneylines.find((m) => m.id === id);
  }
  private requireMl(id: unknown) {
    const m = typeof id === 'string' ? this.ml(id) : undefined;
    if (!m || !this.visible(m)) throw notFound();
    return m;
  }
  private requireTxn(id: string) {
    const t = this.db.txns.find((x) => x.id === id);
    if (!t) throw notFound();
    this.requireMl(t.moneylineId);
    return t;
  }
  /** Other members' private plans don't exist, as far as you can tell. */
  private bucketVisible(b: DBucket) {
    return !b.isPrivate || b.createdBy === this.meId();
  }
  private requireBucket(id: string) {
    const b = this.db.buckets.find((x) => x.id === id);
    if (!b || !this.bucketVisible(b)) throw notFound();
    this.requireMl(b.moneylineId);
    return b;
  }
  private cat(id: string | null | undefined) {
    return id ? this.db.categories.find((c) => c.id === id) : undefined;
  }

  /** Balance on any date, from snapshots plus settled transactions (port of finance.BalanceSeries). */
  private series(mid: string) {
    const cached = this.seriesCache.get(mid);
    if (cached) return cached;
    const snaps = this.db.balances.filter((b) => b.moneylineId === mid).sort((a, b) => a.asOf.localeCompare(b.asOf));
    const txns = this.db.txns.filter((t) => t.moneylineId === mid && !t.pending && t.reviewStatus === 'ok');
    const sum = (pred: (d: string) => boolean) => txns.reduce((s, t) => (pred(t.postedOn) ? s + t.amountCents : s), 0);
    const at = (d: string) => {
      let snap = null;
      for (const s of snaps) if (s.asOf <= d) snap = s;
      if (snap) return snap.balanceCents + sum((x) => x > snap.asOf && x <= d);
      if (snaps.length) return snaps[0].balanceCents - sum((x) => x > d && x <= snaps[0].asOf);
      return sum((x) => x <= d);
    };
    this.seriesCache.set(mid, at);
    return at;
  }

  private bucketBalance = (id: string) => this.db.entries.reduce((s, e) => (e.bucketId === id ? s + e.amountCents : s), 0);

  /** Mirrors the server: visible note ≤ 80 chars, end date YYYY-MM-DD or none. */
  private calloutFields(b: Record<string, unknown>) {
    const raw = typeof b['callout'] === 'string' ? b['callout'].trim() : '';
    if (raw.length > 80) throw bad('visible note is limited to 80 characters');
    const until = b['calloutUntil'];
    if (until != null && until !== '' && !validDate(until)) throw bad('invalid visible note date');
    return { callout: raw, calloutUntil: validDate(until) ? until : null };
  }

  private moneylineOut(m: DMoneyline) {
    const snaps = this.db.balances.filter((b) => b.moneylineId === m.id).sort((a, b) => b.asOf.localeCompare(a.asOf));
    const buckets = this.db.buckets.filter((b) => b.moneylineId === m.id && !b.archived);
    const lastTxn = this.db.txns.filter((t) => t.moneylineId === m.id && !t.pending).reduce((d, t) => (t.postedOn > d ? t.postedOn : d), '');
    return {
      ...m, createdAt: m.createdAt, class: LIABILITY.has(m.kind) ? 'liability' : 'asset', ownerName: this.userName(m.ownerId),
      institutionName: this.db.institutions.find((i) => i.id === m.institutionId)?.name ?? null, currency: 'USD',
      linked: this.db.sfAccounts.some((a) => a.moneylineId === m.id), balanceCents: this.series(m.id)(this.today()),
      availableCents: snaps[0]?.availableCents ?? null, balanceAsOf: [snaps[0]?.asOf ?? '', lastTxn].sort().pop() || null,
      allocatedCents: buckets.reduce((s, b) => s + this.bucketBalance(b.id), 0), bucketCount: buckets.length,
    };
  }

  private listMoneylines(v: View, includeArchived = false) {
    return this.db.moneylines
      .filter((m) => this.inScope(m, v) && (includeArchived || !m.archived))
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
      .map((m) => this.moneylineOut(m));
  }

  private txnOut(t: DTxn, v: View) {
    const c = this.cat(t.categoryId);
    const parent = this.cat(c?.parentId);
    let peer = null;
    if (t.transferPeerId) {
      const p = this.db.txns.find((x) => x.id === t.transferPeerId);
      const pm = p ? this.ml(p.moneylineId) : undefined;
      peer = p && pm && this.inScope(pm, v)
        ? { id: p.id, moneylineId: pm.id, moneylineName: pm.name, hidden: false }
        : { id: null, moneylineId: null, moneylineName: null, hidden: true };
    }
    return {
      ...t, moneylineName: this.ml(t.moneylineId)?.name ?? '', categoryName: c?.name ?? null, categoryColor: c?.color ?? parent?.color ?? null,
      transferPeer: peer, createdBy: this.userName(t.createdBy) ?? t.createdBy,
      splits: t.splits.map((s) => ({ ...s, categoryName: this.cat(s.categoryId)?.name ?? null })),
    };
  }

  private applyRules(t: DTxn) {
    if (t.categoryId || t.isTransfer || t.splits.length) return false;
    const rule = [...this.db.rules].sort((a, b) => b.priority - a.priority).find((r) => ruleMatches(r, t.payee, t.description));
    if (!rule) return false;
    if (rule.markTransfer) t.isTransfer = true;
    else t.categoryId = rule.categoryId;
    return true;
  }

  private newTxn(p: Partial<DTxn> & Pick<DTxn, 'moneylineId' | 'postedOn' | 'amountCents'>): DTxn {
    return {
      id: newId(), payee: '', description: '', categoryId: null, notes: '', pending: false, isTransfer: false, transferPeerId: null,
      source: 'manual', externalId: null, importBatchId: null, reviewStatus: 'ok', duplicateOf: null, createdBy: this.meId(),
      createdAt: new Date().toISOString(), splits: [], ...p,
    };
  }

  private linkTransfer(id: string, isTransfer: boolean, peerId: string | null) {
    const ids = [id, ...(peerId ? [peerId] : [])];
    for (const t of this.db.txns) if ((t.transferPeerId && ids.includes(t.transferPeerId)) || ids.includes(t.id)) t.transferPeerId = null;
    const t = this.db.txns.find((x) => x.id === id)!;
    if (!isTransfer) {
      t.isTransfer = false;
      return;
    }
    for (const x of this.db.txns.filter((x) => ids.includes(x.id))) {
      x.isTransfer = true;
      x.categoryId = null;
      x.splits = [];
    }
    if (peerId) {
      t.transferPeerId = peerId;
      this.db.txns.find((x) => x.id === peerId)!.transferPeerId = id;
    }
  }

  private deleteTxns(ids: string[], remember = true) {
    const set = new Set(ids);
    for (const t of this.db.txns) {
      if (set.has(t.id)) {
        if (remember && t.externalId) this.db.ignored.push(`${t.moneylineId}|${t.externalId}`);
        continue;
      }
      if (t.transferPeerId && set.has(t.transferPeerId)) t.transferPeerId = null;
      if (t.duplicateOf && set.has(t.duplicateOf)) t.duplicateOf = null;
    }
    this.db.txns = this.db.txns.filter((t) => !set.has(t.id));
  }

  private checkSplits(t: DTxn) {
    if (!t.splits.length) return;
    const sum = t.splits.reduce((s, x) => s + x.amountCents, 0);
    if (sum !== t.amountCents) throw bad(`splits add up to ${fmtCents(sum)} but the transaction is ${fmtCents(t.amountCents)}`);
  }

  private transferPairs(limit = 100): [string, string][] {
    const since = addDays(this.today(), -120);
    const ok = (t: DTxn) => !t.isTransfer && t.reviewStatus === 'ok' && !t.pending && this.visible(this.ml(t.moneylineId)!);
    const dismissed = new Set(this.db.dismissals);
    const ins = new Map<number, DTxn[]>();
    for (const t of this.db.txns) if (t.amountCents > 0 && ok(t)) ins.set(t.amountCents, [...(ins.get(t.amountCents) ?? []), t]);
    const out: [string, string][] = [];
    const outs = this.db.txns.filter((t) => t.amountCents < 0 && t.postedOn > since && ok(t)).sort((a, b) => b.postedOn.localeCompare(a.postedOn));
    for (const a of outs) {
      for (const b of ins.get(-a.amountCents) ?? []) {
        if (b.moneylineId === a.moneylineId || Math.abs(daysBetween(a.postedOn, b.postedOn)) > 4) continue;
        if (dismissed.has([a.id, b.id].sort().join('|'))) continue;
        out.push([a.id, b.id]);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  // --- reports ---
  private lines(v: View, from: string, to: string) {
    const scope = new Set(this.db.moneylines.filter((m) => this.inScope(m, v)).map((m) => m.id));
    const out: { moneylineId: string; postedOn: string; amountCents: number; categoryId: string | null }[] = [];
    for (const t of this.db.txns) {
      if (!scope.has(t.moneylineId) || t.isTransfer || t.pending || t.reviewStatus !== 'ok' || t.postedOn < from || t.postedOn > to) continue;
      if (t.splits.length) for (const s of t.splits) out.push({ moneylineId: t.moneylineId, postedOn: t.postedOn, amountCents: s.amountCents, categoryId: s.categoryId });
      else out.push({ moneylineId: t.moneylineId, postedOn: t.postedOn, amountCents: t.amountCents, categoryId: t.categoryId });
    }
    return out;
  }
  private isIncomeLine(l: { amountCents: number; categoryId: string | null }) {
    const c = this.cat(l.categoryId);
    return c ? c.kind === 'income' : l.amountCents > 0;
  }

  private categoryTotals(v: View, from: string, to: string) {
    const map = new Map<string, { categoryId: string | null; name: string; parentId: string | null; parentName: string | null; color: string | null; kind: 'income' | 'expense'; amountCents: number }>();
    for (const l of this.lines(v, from, to)) {
      const c = this.cat(l.categoryId);
      const income = this.isIncomeLine(l);
      const name = c?.name ?? (l.amountCents > 0 ? 'Uncategorized income' : 'Uncategorized');
      const key = c ? c.id : name;
      let row = map.get(key);
      if (!row) {
        const p = this.cat(c?.parentId);
        row = { categoryId: c?.id ?? null, name, parentId: c?.parentId ?? null, parentName: p?.name ?? null, color: c?.color ?? p?.color ?? null, kind: income ? 'income' : 'expense', amountCents: 0 };
        map.set(key, row);
      }
      row.amountCents += income ? l.amountCents : -l.amountCents;
    }
    return [...map.values()];
  }

  private rollUp(list: ReturnType<DemoBackend['categoryTotals']>) {
    const idx = new Map<string, (typeof list)[number]>();
    for (const c of list) {
      const key = !c.categoryId ? 'none:' + c.kind : (c.parentId ?? c.categoryId);
      const found = idx.get(key);
      if (found) {
        found.amountCents += c.amountCents;
        continue;
      }
      idx.set(key, c.parentId ? { categoryId: c.parentId, name: c.parentName!, parentId: null, parentName: null, color: c.color, kind: c.kind, amountCents: c.amountCents } : { ...c });
    }
    return [...idx.values()];
  }

  private monthRange(n: number) {
    const first = this.today().slice(0, 7) + '-01';
    return Array.from({ length: n }, (_, i) => addMonths(first, i - n + 1).slice(0, 7));
  }
  private monthEnds(n: number) {
    const first = this.today().slice(0, 7) + '-01';
    const out: string[] = [];
    for (let i = n - 1; i >= 1; i--) out.push(addDays(addMonths(first, -i + 1), -1));
    return [...out, this.today()];
  }

  private bucketOut(b: DBucket) {
    const today = this.today();
    const balance = this.bucketBalance(b.id);
    const since = addMonths(today, -6);
    const recent = this.db.entries.reduce((s, e) => (e.bucketId === b.id && e.kind !== 'interest' && e.occurredOn > since ? s + e.amountCents : s), 0);
    const months = Math.min(6, Math.max(1, (Date.parse(today) - Date.parse(b.createdAt)) / 86400000 / 30.44));
    const historical = Math.round(recent / months);
    const apy = this.ml(b.moneylineId)?.interestRate ?? 0;
    const target = b.targetCents ?? 0;
    const planned = project(balance, target, b.monthlyContributionCents, apy, today);
    const forecast = {
      apy, planned, historical: project(balance, target, historical, apy, today),
      requiredMonthlyCents: null as number | null, onTrack: null as boolean | null,
    };
    if (b.targetDate && target > 0) {
      forecast.requiredMonthlyCents = requiredMonthly(balance, target, apy, monthsUntil(today, b.targetDate));
      forecast.onTrack = planned.reachedOn !== null && planned.reachedOn <= b.targetDate;
    }
    const { lastAutoOn: _skip, ...rest } = b;
    void _skip;
    return { ...rest, balanceCents: balance, historicalMonthlyCents: historical, forecast };
  }

  private runAutoContributions() {
    const today = this.today();
    for (const b of this.db.buckets) {
      if (!b.autoContribute || b.archived || b.monthlyContributionCents <= 0) continue;
      const last = b.lastAutoOn ?? b.createdAt.slice(0, 10);
      for (let cur = last.slice(0, 7) + '-01'; cur <= today; cur = addMonths(cur, 1)) {
        const d = cur.slice(0, 8) + String(b.contributionDay).padStart(2, '0');
        if (d > last && d <= today) {
          this.db.entries.push({ id: newId(), bucketId: b.id, occurredOn: d, amountCents: b.monthlyContributionCents, kind: 'auto', note: 'Monthly contribution', createdBy: null, createdAt: new Date().toISOString() });
        }
      }
      b.lastAutoOn = today;
    }
    this.save();
  }

  // --- routes ---
  private register() {
    const db = () => this.db;

    // auth & users
    this.on('GET', '/auth/state', () => ({ needsSetup: false, user: this.me() }), true);
    this.on('POST', '/auth/login', (_p, _q, b) => {
      const name = str(b['username']).toLowerCase();
      const u = db().users.find((x) => x.username === name || x.displayName.toLowerCase() === name) ?? db().users[0];
      db().me = u.id;
      return u;
    }, true);
    this.on('POST', '/auth/setup', () => {
      db().me = db().users[0].id;
      return db().users[0];
    }, true);
    this.on('POST', '/auth/logout', () => {
      db().me = null;
      return { ok: true };
    }, true);
    this.on('GET', '/users', () => db().users);
    this.on('POST', '/users', (_p, _q, b) => {
      const username = str(b['username'], 64).toLowerCase();
      if (!username || !str(b['displayName'])) throw bad('username and display name are required');
      if (str(b['password']).length < 8) throw bad('password must be at least 8 characters');
      if (db().users.some((u) => u.username === username)) throw new DemoError(409, 'already exists');
      const u: DUser = { id: newId(), username, displayName: str(b['displayName'], 80), isAdmin: false };
      db().users.push(u);
      return u;
    });
    // admin: backup & restore (demo backups only; same file shape as the server's)
    this.on('GET', '/admin/backup', () => {
      this.requireAdmin();
      const { version: _v, me: _me, ...tables } = db();
      return { format: BACKUP_FORMAT, version: 1, schema: `demo-${DEMO_VERSION}`, createdAt: new Date().toISOString(), tables: structuredClone(tables) };
    });
    this.on('POST', '/admin/restore', (_p, _q, b) => {
      this.requireAdmin();
      if (b['format'] !== BACKUP_FORMAT) throw bad('this is not a Cash Flow backup file');
      if (b['schema'] !== `demo-${DEMO_VERSION}`) throw bad('the demo can only restore backups made by this version of the demo');
      const tables = b['tables'] as Record<string, unknown> | undefined;
      const fresh = buildSeed();
      const keys = Object.keys(fresh).filter((k) => k !== 'version' && k !== 'me');
      if (!tables || keys.some((k) => !Array.isArray(tables[k]))) throw bad('backup is missing data');
      if (!(tables['users'] as unknown[]).length) throw bad('backup has no members');
      const restored = { version: DEMO_VERSION, me: null, ...structuredClone(Object.fromEntries(keys.map((k) => [k, tables[k]]))) } as DemoDB;
      this.db = restored;
      const counts = Object.fromEntries(keys.map((k) => [k, (tables[k] as unknown[]).length]));
      return { restored: counts, schema: b['schema'] };
    });
    this.on('PATCH', '/users/me', (_p, _q, b) => {
      const u = this.me()!;
      if (has(b, 'displayName')) {
        if (!str(b['displayName'])) throw bad('display name is required');
        u.displayName = str(b['displayName'], 80);
      }
      if (has(b, 'newPassword')) {
        if (str(b['newPassword']).length < 8) throw bad('password must be at least 8 characters');
        if (!str(b['currentPassword'])) throw bad('current password is wrong');
      }
      return u;
    });

    // moneylines
    this.on('GET', '/moneylines', (_p, q) => this.listMoneylines(this.parseView(q), q['includeArchived'] === 'true'));
    this.on('POST', '/moneylines', (_p, _q, b) => {
      const name = str(b['name'], 120);
      if (!name) throw bad('name is required');
      if (!KINDS.has(b['kind'] as string)) throw bad('unknown kind');
      const ownerId = (b['ownerId'] as string | null) ?? null;
      if (ownerId && !db().users.some((u) => u.id === ownerId)) throw bad('unknown owner');
      const isPrivate = !!b['isPrivate'];
      if (isPrivate && ownerId !== this.meId()) throw bad('only your own moneylines can be private');
      const m: DMoneyline = {
        id: newId(), name, kind: b['kind'] as DMoneyline['kind'], ownerId, isPrivate, institutionId: (b['institutionId'] as string) ?? null,
        interestRate: (b['interestRate'] as number) ?? null, creditLimitCents: (b['creditLimitCents'] as number) ?? null,
        paymentCents: (b['paymentCents'] as number) ?? null, color: (b['color'] as string) ?? null, notes: str(b['notes'], 2000), ...this.calloutFields(b), archived: false,
        sortOrder: db().moneylines.length, createdAt: new Date().toISOString(),
      };
      db().moneylines.push(m);
      const opening = (b as MoneylineInput).openingBalanceCents;
      if (opening !== undefined && opening !== null) {
        const asOf = validDate(b['openingBalanceDate']) ? (b['openingBalanceDate'] as string) : this.today();
        db().balances.push({ id: newId(), moneylineId: m.id, asOf, balanceCents: opening, availableCents: null, source: 'manual' });
      }
      return this.moneylineOut(m);
    });
    this.on('GET', '/moneylines/:id', (p) => {
      const m = this.requireMl(p['id']);
      const out = this.moneylineOut(m);
      const payoff = LIABILITY.has(m.kind) && m.paymentCents && out.balanceCents < 0
        ? projectPayoff(-out.balanceCents, m.paymentCents, m.interestRate ?? 0, this.today()) : undefined;
      return { moneyline: out, payoff };
    });
    this.on('PATCH', '/moneylines/:id', (p, _q, b) => {
      const m = this.requireMl(p['id']);
      if (has(b, 'name')) {
        if (!str(b['name'])) throw bad('name is required');
        m.name = str(b['name'], 120);
      }
      if (has(b, 'kind')) {
        if (!KINDS.has(b['kind'] as string)) throw bad('unknown kind');
        m.kind = b['kind'] as DMoneyline['kind'];
      }
      for (const k of ['ownerId', 'institutionId', 'interestRate', 'creditLimitCents', 'paymentCents', 'color'] as const) {
        if (has(b, k)) (m as unknown as Record<string, unknown>)[k] = b[k] ?? null;
      }
      if (has(b, 'notes')) m.notes = str(b['notes'], 2000);
      if (has(b, 'callout') || has(b, 'calloutUntil')) {
        const c = this.calloutFields({ callout: has(b, 'callout') ? b['callout'] : m.callout, calloutUntil: has(b, 'calloutUntil') ? b['calloutUntil'] : m.calloutUntil });
        m.callout = c.callout;
        m.calloutUntil = c.calloutUntil;
      }
      if (has(b, 'archived')) m.archived = !!b['archived'];
      if (has(b, 'isPrivate')) m.isPrivate = !!b['isPrivate'];
      if (m.isPrivate && m.ownerId !== this.meId()) throw bad('only your own moneylines can be private');
      return this.moneylineOut(m);
    });
    this.on('DELETE', '/moneylines/:id', (p) => {
      const m = this.requireMl(p['id']);
      this.deleteTxns(db().txns.filter((t) => t.moneylineId === m.id).map((t) => t.id), false);
      const buckets = new Set(db().buckets.filter((b) => b.moneylineId === m.id).map((b) => b.id));
      db().entries = db().entries.filter((e) => !buckets.has(e.bucketId));
      db().buckets = db().buckets.filter((b) => !buckets.has(b.id));
      db().balances = db().balances.filter((b) => b.moneylineId !== m.id);
      db().batches = db().batches.filter((b) => b.moneylineId !== m.id);
      for (const a of db().sfAccounts) if (a.moneylineId === m.id) a.moneylineId = null;
      db().moneylines = db().moneylines.filter((x) => x.id !== m.id);
      return { ok: true };
    });
    this.on('GET', '/moneylines/:id/history', (p, q) => {
      const m = this.requireMl(p['id']);
      const months = Math.min(120, Math.max(2, Number(q['months']) || 12));
      const at = this.series(m.id);
      return this.monthEnds(months).map((d) => ({ date: d, cents: at(d) }));
    });
    this.on('GET', '/moneylines/:id/balances', (p) => {
      const m = this.requireMl(p['id']);
      return db().balances.filter((b) => b.moneylineId === m.id).sort((a, b) => b.asOf.localeCompare(a.asOf));
    });
    this.on('POST', '/moneylines/:id/balances', (p, _q, b) => {
      const m = this.requireMl(p['id']);
      if (!validDate(b['asOf'])) throw bad('asOf must be YYYY-MM-DD');
      if (typeof b['balanceCents'] !== 'number') throw bad('balance is required');
      const existing = db().balances.find((x) => x.moneylineId === m.id && x.asOf === b['asOf']);
      const row = { balanceCents: b['balanceCents'] as number, availableCents: (b['availableCents'] as number) ?? null, source: 'manual' as const };
      if (existing) Object.assign(existing, row);
      else db().balances.push({ id: newId(), moneylineId: m.id, asOf: b['asOf'] as string, ...row });
      this.seriesCache.clear();
      return this.moneylineOut(m);
    });
    this.on('DELETE', '/balances/:id', (p) => {
      const b = db().balances.find((x) => x.id === p['id']);
      if (!b) throw notFound();
      this.requireMl(b.moneylineId);
      db().balances = db().balances.filter((x) => x.id !== b.id);
      return { ok: true };
    });

    // transactions
    this.on('GET', '/transactions', (_p, q) => {
      const v = this.parseView(q);
      const scope = new Set(db().moneylines.filter((m) => this.inScope(m, v)).map((m) => m.id));
      const text = (q['q'] ?? '').trim().toLowerCase();
      const catId = q['categoryId'];
      const inCat = (id: string | null) => !!id && (id === catId || this.cat(id)?.parentId === catId);
      let list = db().txns.filter((t) => {
        if (!scope.has(t.moneylineId)) return false;
        if (q['moneylineId'] && t.moneylineId !== q['moneylineId']) return false;
        if (catId === 'none' && (t.categoryId || t.isTransfer || t.splits.length)) return false;
        if (catId && catId !== 'none' && (t.isTransfer || !(inCat(t.categoryId) || t.splits.some((s) => inCat(s.categoryId))))) return false;
        if (validDate(q['from']) && t.postedOn < q['from']) return false;
        if (validDate(q['to']) && t.postedOn > q['to']) return false;
        if (text && ![t.payee, t.description, t.notes].some((f) => f.toLowerCase().includes(text))) return false;
        switch (q['type']) {
          case 'expense': if (t.isTransfer || t.amountCents >= 0) return false; break;
          case 'income': if (t.isTransfer || t.amountCents <= 0) return false; break;
          case 'transfer': if (!t.isTransfer) return false; break;
          case 'nontransfer': if (t.isTransfer) return false; break;
        }
        return q['includeDuplicates'] === 'true' || t.reviewStatus === 'ok';
      });
      const byDate = (a: DTxn, b: DTxn) => b.postedOn.localeCompare(a.postedOn) || b.createdAt.localeCompare(a.createdAt);
      const sorts: Record<string, (a: DTxn, b: DTxn) => number> = {
        amount: (a, b) => a.amountCents - b.amountCents || byDate(a, b),
        '-amount': (a, b) => b.amountCents - a.amountCents || byDate(a, b),
        date: (a, b) => -byDate(a, b),
      };
      list = list.sort(sorts[q['sort']] ?? byDate);
      const limit = Math.min(500, Math.max(1, Number(q['limit']) || 50));
      const offset = Math.max(0, Number(q['offset']) || 0);
      return { items: list.slice(offset, offset + limit).map((t) => this.txnOut(t, v)), total: list.length };
    });
    this.on('POST', '/transactions', (_p, _q, raw) => {
      const b = raw as TransactionInput;
      const m = this.requireMl(b.moneylineId);
      if (!validDate(b.postedOn)) throw bad('postedOn must be YYYY-MM-DD');
      if (!b.amountCents) throw bad('amount cannot be zero');
      const t = this.newTxn({
        moneylineId: m.id, postedOn: b.postedOn, amountCents: b.amountCents, payee: str(b.payee, 300), description: str(b.description, 1000),
        categoryId: b.categoryId ?? null, notes: str(b.notes, 2000), pending: !!b.pending,
        splits: (b.splits ?? []).map((s: Split) => ({ id: newId(), categoryId: s.categoryId, amountCents: s.amountCents, note: str(s.note, 300) })),
      });
      if (t.splits.length) t.categoryId = null;
      this.checkSplits(t);
      this.applyRules(t);
      db().txns.push(t);
      return this.txnOut(t, 'all');
    });
    this.on('PATCH', '/transactions/:id', (p, _q, b) => {
      const t = this.requireTxn(p['id']);
      const before = structuredClone(t);
      if (has(b, 'moneylineId')) t.moneylineId = this.requireMl(b['moneylineId']).id;
      if (has(b, 'postedOn')) {
        if (!validDate(b['postedOn'])) throw bad('postedOn must be YYYY-MM-DD');
        t.postedOn = b['postedOn'];
      }
      if (has(b, 'amountCents')) {
        if (!b['amountCents']) throw bad('amount cannot be zero');
        t.amountCents = b['amountCents'] as number;
      }
      if (has(b, 'payee')) t.payee = str(b['payee'], 300);
      if (has(b, 'description')) t.description = str(b['description'], 1000);
      if (has(b, 'notes')) t.notes = str(b['notes'], 2000);
      if (has(b, 'pending')) t.pending = !!b['pending'];
      if (has(b, 'categoryId')) {
        t.categoryId = (b['categoryId'] as string | null) ?? null;
        if (t.categoryId && t.isTransfer) this.linkTransfer(t.id, false, null);
      }
      if (has(b, 'splits')) {
        t.splits = ((b['splits'] as Split[] | null) ?? []).map((s) => ({ id: newId(), categoryId: s.categoryId, amountCents: s.amountCents, note: str(s.note, 300) }));
        if (t.splits.length) {
          t.categoryId = null;
          if (t.isTransfer) this.linkTransfer(t.id, false, null);
        }
      }
      try {
        this.checkSplits(t);
      } catch (e) {
        Object.assign(t, before);
        throw e;
      }
      return this.txnOut(t, 'all');
    });
    this.on('DELETE', '/transactions/:id', (p) => {
      this.deleteTxns([this.requireTxn(p['id']).id]);
      return { ok: true };
    });
    this.on('POST', '/transactions/bulk', (_p, _q, b) => {
      const ids = ((b['ids'] as string[]) ?? []).filter((id) => {
        try {
          return !!this.requireTxn(id);
        } catch {
          return false;
        }
      });
      if (b['action'] === 'delete') {
        this.deleteTxns(ids);
        return { updated: ids.length };
      }
      if (b['action'] !== 'categorize') throw bad('unknown action');
      const catId = (b['categoryId'] as string | null) ?? null;
      let updated = 0;
      for (const id of ids) {
        const t = db().txns.find((x) => x.id === id)!;
        if (t.splits.length) continue; // split rows keep their splits, as on the server
        if (t.isTransfer) this.linkTransfer(t.id, false, null);
        t.categoryId = catId;
        updated++;
      }
      return { updated };
    });
    this.on('POST', '/transactions/:id/transfer', (p, _q, b) => {
      const t = this.requireTxn(p['id']);
      const peerId = (b['peerId'] as string | null) ?? null;
      if (peerId) {
        if (!b['isTransfer'] || peerId === t.id) throw bad('bad peerId');
        if (this.requireTxn(peerId).moneylineId === t.moneylineId) throw bad('a transfer needs two different moneylines');
      }
      this.linkTransfer(t.id, !!b['isTransfer'], peerId);
      return this.txnOut(t, 'all');
    });
    this.on('GET', '/transactions/:id/transfer-candidates', (p) => {
      const t = this.requireTxn(p['id']);
      return db().txns
        .filter((x) => x.id !== t.id && !x.transferPeerId && x.reviewStatus === 'ok' && x.moneylineId !== t.moneylineId && x.amountCents === -t.amountCents
          && Math.abs(daysBetween(x.postedOn, t.postedOn)) <= 7 && this.visible(this.ml(x.moneylineId)!))
        .sort((a, b) => Math.abs(daysBetween(a.postedOn, t.postedOn)) - Math.abs(daysBetween(b.postedOn, t.postedOn)))
        .slice(0, 20)
        .map((x) => this.txnOut(x, 'all'));
    });

    // categories & rules
    this.on('GET', '/categories', () => [...db().categories].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)));
    this.on('POST', '/categories', (_p, _q, b) => {
      const name = str(b['name'], 80);
      if (!name) throw bad('name is required');
      const parent = this.cat(b['parentId'] as string);
      if (b['parentId'] && !parent) throw bad('unknown parent');
      if (parent?.parentId) throw bad('categories go two levels deep');
      const kind = parent?.kind ?? (b['kind'] === 'income' ? 'income' : 'expense');
      const c: Category = {
        id: newId(), name, parentId: parent?.id ?? null, kind, color: (b['color'] as string) ?? null, icon: (b['icon'] as string) ?? null,
        monthlyTargetCents: (b['monthlyTargetCents'] as number) ?? null, archived: false,
        sortOrder: db().categories.filter((x) => x.parentId === (parent?.id ?? null)).length,
      };
      db().categories.push(c);
      return { id: c.id };
    });
    this.on('PATCH', '/categories/:id', (p, _q, b) => {
      const c = this.cat(p['id']);
      if (!c) throw notFound();
      if (has(b, 'name')) {
        if (!str(b['name'])) throw bad('name is required');
        c.name = str(b['name'], 80);
      }
      for (const k of ['color', 'icon', 'monthlyTargetCents'] as const) if (has(b, k)) (c as unknown as Record<string, unknown>)[k] = b[k] ?? null;
      if (has(b, 'archived')) c.archived = !!b['archived'];
      if (has(b, 'sortOrder')) c.sortOrder = Number(b['sortOrder']) || 0;
      return { ok: true };
    });
    this.on('DELETE', '/categories/:id', (p) => {
      const c = this.cat(p['id']);
      if (!c) throw notFound();
      const gone = new Set([c.id, ...db().categories.filter((x) => x.parentId === c.id).map((x) => x.id)]);
      db().categories = db().categories.filter((x) => !gone.has(x.id));
      for (const t of db().txns) {
        if (t.categoryId && gone.has(t.categoryId)) t.categoryId = null;
        for (const s of t.splits) if (s.categoryId && gone.has(s.categoryId)) s.categoryId = null;
      }
      for (const r of db().rules) if (r.categoryId && gone.has(r.categoryId)) r.categoryId = null;
      db().rules = db().rules.filter((r) => r.categoryId || r.markTransfer);
      return { ok: true };
    });
    const ruleBody = (b: Body): Omit<Rule, 'id'> => {
      const field = b['field'] as Rule['field'];
      const matchType = b['matchType'] as Rule['matchType'];
      const pattern = str(b['pattern'], 300);
      if (!['payee', 'description', 'any'].includes(field) || !['contains', 'equals', 'regex'].includes(matchType)) throw bad('bad rule');
      if (!pattern) throw bad('pattern is required');
      if (matchType === 'regex') {
        try {
          new RegExp(pattern);
        } catch {
          throw bad('pattern is not a valid regular expression');
        }
      }
      const markTransfer = !!b['markTransfer'];
      const categoryId = markTransfer ? null : ((b['categoryId'] as string | null) ?? null);
      if (!markTransfer && !this.cat(categoryId)) throw bad('choose a category or mark as transfer');
      return { field, matchType, pattern, categoryId, markTransfer, priority: Number(b['priority']) || 0 };
    };
    this.on('GET', '/rules', () => [...db().rules].sort((a, b) => b.priority - a.priority));
    this.on('POST', '/rules', (_p, _q, b) => {
      const r = { id: newId(), ...ruleBody(b) };
      db().rules.push(r);
      return { id: r.id };
    });
    this.on('PUT', '/rules/:id', (p, _q, b) => {
      const r = db().rules.find((x) => x.id === p['id']);
      if (!r) throw notFound();
      Object.assign(r, ruleBody(b));
      return { ok: true };
    });
    this.on('DELETE', '/rules/:id', (p) => {
      db().rules = db().rules.filter((x) => x.id !== p['id']);
      return { ok: true };
    });
    this.on('POST', '/rules/apply', () => {
      let updated = 0;
      for (const t of db().txns) if (t.reviewStatus === 'ok' && this.visible(this.ml(t.moneylineId)!) && this.applyRules(t)) updated++;
      return { updated };
    });

    // review
    this.on('GET', '/review/count', () => {
      const duplicates = db().txns.filter((t) => t.reviewStatus === 'possible_duplicate' && this.visible(this.ml(t.moneylineId)!)).length;
      const transfers = this.transferPairs().length;
      return { duplicates, transfers, total: duplicates + transfers };
    });
    this.on('GET', '/review', () => {
      const byId = (id: string | null) => db().txns.find((t) => t.id === id);
      const duplicates = db().txns
        .filter((t) => t.reviewStatus === 'possible_duplicate' && this.visible(this.ml(t.moneylineId)!))
        .map((t) => {
          const e = byId(t.duplicateOf);
          return { incoming: this.txnOut(t, 'all'), existing: e ? this.txnOut(e, 'all') : null };
        });
      const transfers = this.transferPairs().map(([a, b]) => ({ out: this.txnOut(byId(a)!, 'all'), in: this.txnOut(byId(b)!, 'all') }));
      return { duplicates, transfers };
    });
    this.on('POST', '/review/duplicates/:id', (p, _q, b) => {
      const t = this.requireTxn(p['id']);
      if (t.reviewStatus !== 'possible_duplicate') throw bad('not waiting for review');
      if (b['action'] === 'keep') {
        t.reviewStatus = 'ok';
        t.duplicateOf = null;
      } else if (b['action'] === 'discard') {
        const e = db().txns.find((x) => x.id === t.duplicateOf);
        if (e && !e.notes && t.notes) e.notes = t.notes;
        this.deleteTxns([t.id]);
      } else throw bad('action must be keep or discard');
      return { ok: true };
    });
    this.on('POST', '/review/transfers', (_p, _q, b) => {
      const out = this.requireTxn(b['outId'] as string);
      const into = this.requireTxn(b['inId'] as string);
      if (b['action'] === 'link') this.linkTransfer(out.id, true, into.id);
      else if (b['action'] === 'dismiss') db().dismissals.push([out.id, into.id].sort().join('|'));
      else throw bad('action must be link or dismiss');
      return { ok: true };
    });

    // imports
    const previewRows = (b: Body) => {
      const m = this.requireMl(b['moneylineId']);
      const content = typeof b['content'] === 'string' ? b['content'] : '';
      if (!content.trim()) throw bad('the file is empty');
      const parsed = parseFile(str(b['filename'], 200), content, (b['mapping'] as ImportMapping) ?? null);
      const existing = db().txns.filter((t) => t.moneylineId === m.id);
      const ext = new Set([...existing.map((t) => t.externalId), ...db().ignored.filter((k) => k.startsWith(m.id + '|')).map((k) => k.slice(m.id.length + 1))]);
      const settled = existing.filter((t) => t.reviewStatus === 'ok' && !t.pending);
      const rows: ImportRow[] = parsed.txns.map((t) => {
        if (t.error) return { ...t, status: 'error' };
        if (ext.has(t.externalId)) return { ...t, status: 'exact' };
        const d = settled.find((x) => isProbableDuplicate({ date: t.date, amount: t.amountCents, payee: t.payee }, { date: x.postedOn, amount: x.amountCents, payee: x.payee }));
        return d ? { ...t, status: 'possible', duplicate: { id: d.id, postedOn: d.postedOn, payee: d.payee, amountCents: d.amountCents } } : { ...t, status: 'new' };
      });
      return { m, parsed, rows };
    };
    this.on('POST', '/imports/preview', (_p, _q, b): ImportPreview => {
      const { parsed, rows } = previewRows(b);
      return { format: parsed.format, headers: parsed.headers, sampleRows: parsed.sampleRows, mapping: parsed.mapping, rows, balanceCents: parsed.balanceCents, balanceDate: parsed.balanceDate };
    });
    this.on('POST', '/imports/commit', (_p, _q, b) => {
      const { m, parsed, rows } = previewRows(b);
      const skip = new Set((b['skipRows'] as number[]) ?? []);
      const notDup = new Set((b['notDuplicateRows'] as number[]) ?? []);
      const batch = { id: newId(), moneylineId: m.id, filename: str(b['filename'], 200) || 'import', format: parsed.format, rowCount: 0, createdBy: this.me()!.displayName, createdAt: new Date().toISOString() };
      let inserted = 0;
      let flagged = 0;
      let skipped = 0;
      for (const r of rows) {
        if (r.status === 'error' || r.status === 'exact' || skip.has(r.row)) {
          skipped++;
          continue;
        }
        const t = this.newTxn({ moneylineId: m.id, postedOn: r.date, amountCents: r.amountCents, payee: r.payee, description: r.description, source: 'import', externalId: r.externalId, importBatchId: batch.id });
        if (r.status === 'possible' && !notDup.has(r.row)) {
          t.reviewStatus = 'possible_duplicate';
          t.duplicateOf = r.duplicate?.id ?? null;
          flagged++;
        }
        this.applyRules(t);
        db().txns.push(t);
        inserted++;
      }
      batch.rowCount = inserted;
      db().batches.unshift(batch);
      if (parsed.balanceCents !== null) {
        db().balances = db().balances.filter((x) => !(x.moneylineId === m.id && x.asOf === parsed.balanceDate));
        db().balances.push({ id: newId(), moneylineId: m.id, asOf: parsed.balanceDate, balanceCents: parsed.balanceCents, availableCents: null, source: 'import' });
      }
      const profile = str(b['saveProfile'], 80);
      if (profile && parsed.mapping) {
        const existing = db().profiles.find((x) => x.name === profile);
        if (existing) Object.assign(existing, { moneylineId: m.id, mapping: parsed.mapping });
        else db().profiles.push({ id: newId(), name: profile, moneylineId: m.id, mapping: parsed.mapping });
      }
      return { batchId: batch.id, inserted, flagged, skipped };
    });
    this.on('GET', '/imports', () =>
      db().batches
        .filter((b) => this.visible(this.ml(b.moneylineId)!))
        .map((b) => ({ ...b, moneylineName: this.ml(b.moneylineId)?.name ?? '' }))
        .slice(0, 50),
    );
    this.on('DELETE', '/imports/:id', (p) => {
      const b = db().batches.find((x) => x.id === p['id']);
      if (!b) throw notFound();
      this.requireMl(b.moneylineId);
      this.deleteTxns(db().txns.filter((t) => t.importBatchId === b.id).map((t) => t.id), false);
      db().batches = db().batches.filter((x) => x.id !== b.id);
      return { ok: true };
    });
    this.on('GET', '/import-profiles', () => [...db().profiles].sort((a, b) => a.name.localeCompare(b.name)));
    this.on('DELETE', '/import-profiles/:id', (p) => {
      db().profiles = db().profiles.filter((x) => x.id !== p['id']);
      return { ok: true };
    });

    // savings
    this.on('GET', '/savings', (_p, q) => {
      const v = this.parseView(q);
      return this.listMoneylines(v)
        .map((m) => {
          // Like the server: your own private plans show outside the household view; the rest are totals only.
          const shown = (b: DBucket) => (v === 'household' ? !b.isPrivate : this.bucketVisible(b));
          const all = db().buckets.filter((b) => b.moneylineId === m.id && !b.archived).sort((a, b) => a.sortOrder - b.sortOrder);
          const buckets = all.filter(shown).map((b) => this.bucketOut(b));
          const hidden = all.filter((b) => !shown(b));
          if (m.kind !== 'savings' && !buckets.length && !hidden.length) return null;
          const privateCents = hidden.reduce((s, b) => s + this.bucketBalance(b.id), 0);
          const alloc = buckets.reduce((s, b) => s + b.balanceCents, 0) + privateCents;
          return {
            moneyline: m, allocatedCents: alloc, unallocatedCents: m.balanceCents - alloc, overAllocated: alloc > m.balanceCents, buckets,
            privateCount: hidden.length, privateCents,
          };
        })
        .filter((x) => x !== null);
    });
    const bucketFields = (b: Body, target: Partial<DBucket>) => {
      if (has(b, 'name')) {
        if (!str(b['name'])) throw bad('name is required');
        target.name = str(b['name'], 120);
      }
      for (const k of ['targetCents', 'targetDate', 'color', 'icon'] as const) if (has(b, k)) (target as Record<string, unknown>)[k] = b[k] ?? null;
      if (target.targetDate && !validDate(target.targetDate)) throw bad('targetDate must be YYYY-MM-DD');
      if (has(b, 'monthlyContributionCents')) target.monthlyContributionCents = Math.max(0, Number(b['monthlyContributionCents']) || 0);
      if (has(b, 'autoContribute')) target.autoContribute = !!b['autoContribute'];
      if (has(b, 'contributionDay')) {
        const d = Number(b['contributionDay']);
        if (!(d >= 1 && d <= 28)) throw bad('contribution day must be 1-28');
        target.contributionDay = d;
      }
      if (has(b, 'notes')) target.notes = str(b['notes'], 2000);
      if (has(b, 'archived')) target.archived = !!b['archived'];
      if (has(b, 'isPrivate') && !!b['isPrivate'] !== !!target.isPrivate) {
        if (target.createdBy !== this.meId()) throw new DemoError(403, 'only the person who made a plan can change its privacy');
        target.isPrivate = !!b['isPrivate'];
      }
    };
    this.on('POST', '/buckets', (_p, _q, b) => {
      const m = this.requireMl(b['moneylineId']);
      if (!str(b['name'])) throw bad('name is required');
      const bucket: DBucket = {
        id: newId(), moneylineId: m.id, name: '', targetCents: null, targetDate: null, monthlyContributionCents: 0, autoContribute: false,
        contributionDay: 1, lastAutoOn: this.today(), color: null, icon: null, notes: '', archived: false,
        sortOrder: db().buckets.filter((x) => x.moneylineId === m.id).length, createdAt: new Date().toISOString(),
        createdBy: this.meId(), isPrivate: false,
      };
      bucketFields(b, bucket);
      db().buckets.push(bucket);
      const start = Number(b['startingCents']) || 0;
      if (start > 0) db().entries.push({ id: newId(), bucketId: bucket.id, occurredOn: this.today(), amountCents: start, kind: 'contribution', note: 'Starting amount', createdBy: this.me()!.displayName, createdAt: new Date().toISOString() });
      return this.bucketOut(bucket);
    });
    this.on('GET', '/buckets/:id', (p) => {
      const b = this.requireBucket(p['id']);
      const entries = db().entries.filter((e) => e.bucketId === b.id).sort((x, y) => y.occurredOn.localeCompare(x.occurredOn) || y.createdAt.localeCompare(x.createdAt));
      const byDay = new Map<string, number>();
      for (const e of entries) byDay.set(e.occurredOn, (byDay.get(e.occurredOn) ?? 0) + e.amountCents);
      let run = 0;
      const history = [...byDay.keys()].sort().map((d) => ({ date: d, cents: (run += byDay.get(d)!) }));
      return { bucket: this.bucketOut(b), entries: entries.slice(0, 500), history };
    });
    this.on('PATCH', '/buckets/:id', (p, _q, b) => {
      const bucket = this.requireBucket(p['id']);
      if (has(b, 'moneylineId')) bucket.moneylineId = this.requireMl(b['moneylineId']).id;
      bucketFields(b, bucket);
      return this.bucketOut(bucket);
    });
    this.on('DELETE', '/buckets/:id', (p) => {
      const b = this.requireBucket(p['id']);
      db().entries = db().entries.filter((e) => e.bucketId !== b.id);
      db().buckets = db().buckets.filter((x) => x.id !== b.id);
      return { ok: true };
    });
    this.on('POST', '/buckets/:id/entries', (p, _q, b) => {
      const bucket = this.requireBucket(p['id']);
      const kind = b['kind'] as 'contribution' | 'withdrawal' | 'interest';
      if (!['contribution', 'withdrawal', 'interest'].includes(kind)) throw bad('bad kind');
      const amt = Math.abs(Number(b['amountCents']) || 0);
      if (!amt) throw bad('amount cannot be zero');
      db().entries.push({
        id: newId(), bucketId: bucket.id, occurredOn: validDate(b['occurredOn']) ? (b['occurredOn'] as string) : this.today(),
        amountCents: kind === 'withdrawal' ? -amt : amt, kind, note: str(b['note'], 300), createdBy: this.me()!.displayName, createdAt: new Date().toISOString(),
      });
      return this.bucketOut(bucket);
    });
    this.on('DELETE', '/bucket-entries/:id', (p) => {
      const e = db().entries.find((x) => x.id === p['id']);
      if (!e) throw notFound();
      this.requireBucket(e.bucketId);
      db().entries = db().entries.filter((x) => x.id !== e.id);
      return { ok: true };
    });
    this.on('POST', '/buckets/transfer', (_p, _q, b) => {
      const from = this.requireBucket(b['fromId'] as string);
      const to = this.requireBucket(b['toId'] as string);
      if (from.id === to.id) throw bad('pick two different plans');
      const amt = Math.abs(Number(b['amountCents']) || 0);
      if (!amt) throw bad('amount cannot be zero');
      const base = { occurredOn: this.today(), kind: 'transfer' as const, createdBy: this.me()!.displayName, createdAt: new Date().toISOString() };
      db().entries.push({ id: newId(), bucketId: from.id, amountCents: -amt, note: str(b['note'], 300) || `Moved to ${to.name}`, ...base });
      db().entries.push({ id: newId(), bucketId: to.id, amountCents: amt, note: str(b['note'], 300) || `Moved from ${from.name}`, ...base });
      return { ok: true };
    });
    this.on('POST', '/moneylines/:id/distribute-interest', (p, _q, b) => {
      const m = this.requireMl(p['id']);
      const total = Math.abs(Number(b['amountCents']) || 0);
      const buckets = db().buckets.filter((x) => x.moneylineId === m.id && !x.archived);
      if (!buckets.length) throw bad('this moneyline has no plans');
      const weights = buckets.map((x) => Math.max(0, this.bucketBalance(x.id)));
      const sum = weights.reduce((s, w) => s + w, 0);
      const amounts = weights.map((w) => (sum > 0 ? Math.floor((total * w) / sum) : Math.floor(total / buckets.length)));
      const rest = total - amounts.reduce((s, a) => s + a, 0);
      amounts[weights.indexOf(Math.max(...weights))] += rest;
      buckets.forEach((x, i) => {
        if (amounts[i]) db().entries.push({ id: newId(), bucketId: x.id, occurredOn: this.today(), amountCents: amounts[i], kind: 'interest', note: 'Share of interest', createdBy: this.me()!.displayName, createdAt: new Date().toISOString() });
      });
      return { distributedCents: total }; // per-plan shares would reveal private plans
    });

    // reports
    this.on('GET', '/reports/net-worth', (_p, q) => {
      const v = this.parseView(q);
      const lines = this.listMoneylines(v, true);
      return this.monthEnds(Math.min(120, Math.max(2, Number(q['months']) || 12))).map((d) => {
        let assets = 0;
        let liabilities = 0;
        for (const m of lines) {
          const bal = this.series(m.id)(d);
          if (m.class === 'liability') liabilities -= bal;
          else assets += bal;
        }
        return { date: d, assetsCents: assets, liabilitiesCents: liabilities, netCents: assets - liabilities };
      });
    });
    this.on('GET', '/reports/cash-flow', (_p, q) => {
      const v = this.parseView(q);
      const keys = this.monthRange(Math.min(120, Math.max(1, Number(q['months']) || 12)));
      const rows = new Map(keys.map((k) => [k, { month: k, incomeCents: 0, expenseCents: 0, netCents: 0 }]));
      for (const l of this.lines(v, keys[0] + '-01', '9999-12-31')) {
        const r = rows.get(l.postedOn.slice(0, 7));
        if (!r) continue;
        if (this.isIncomeLine(l)) r.incomeCents += l.amountCents;
        else r.expenseCents -= l.amountCents;
      }
      return [...rows.values()].map((r) => ({ ...r, netCents: r.incomeCents - r.expenseCents }));
    });
    const range = (q: Record<string, string>, days: number) => ({
      from: validDate(q['from']) ? q['from'] : addDays(this.today(), -days),
      to: validDate(q['to']) ? q['to'] : this.today(),
    });
    this.on('GET', '/reports/spending', (_p, q) => {
      const v = this.parseView(q);
      const { from, to } = range(q, 30);
      if (q['by'] === 'moneyline') {
        const map = new Map<string, number>();
        for (const l of this.lines(v, from, to)) if (!this.isIncomeLine(l)) map.set(l.moneylineId, (map.get(l.moneylineId) ?? 0) - l.amountCents);
        return [...map.entries()]
          .map(([id, amt]) => ({ moneylineId: id, name: this.ml(id)?.name ?? '', color: this.ml(id)?.color ?? null, amountCents: amt }))
          .sort((a, b) => b.amountCents - a.amountCents);
      }
      let list = this.categoryTotals(v, from, to);
      if (q['by'] !== 'category') list = this.rollUp(list);
      const kind = q['kind'] || 'expense';
      return list.filter((c) => (kind === 'all' || c.kind === kind) && c.amountCents !== 0).sort((a, b) => b.amountCents - a.amountCents);
    });
    this.on('GET', '/reports/category-trend', (_p, q) => {
      const v = this.parseView(q);
      const keys = this.monthRange(Math.min(36, Math.max(1, Number(q['months']) || 6)));
      const col = new Map(keys.map((k, i) => [k, i]));
      const by = new Map<string, { categoryId: string | null; name: string; color: string | null; values: number[]; total: number }>();
      for (const l of this.lines(v, keys[0] + '-01', '9999-12-31')) {
        if (this.isIncomeLine(l)) continue;
        const c = this.cat(l.categoryId);
        const top = c?.parentId ? this.cat(c.parentId) : c;
        const key = top?.id ?? 'Uncategorized';
        let s = by.get(key);
        if (!s) {
          s = { categoryId: top?.id ?? null, name: top?.name ?? 'Uncategorized', color: top?.color ?? null, values: keys.map(() => 0), total: 0 };
          by.set(key, s);
        }
        s.values[col.get(l.postedOn.slice(0, 7))!] -= l.amountCents;
        s.total -= l.amountCents;
      }
      let list = [...by.values()].sort((a, b) => b.total - a.total);
      if (list.length > 8) {
        const other = { categoryId: null, name: 'Other', color: null, values: keys.map(() => 0), total: 0 };
        for (const s of list.slice(7)) s.values.forEach((x, i) => (other.values[i] += x));
        list = [...list.slice(0, 7), other];
      }
      return { months: keys, series: list.map(({ total: _t, ...s }) => (void _t, s)) };
    });
    this.on('GET', '/budget', (_p, q) => {
      const v = this.parseView(q);
      const month = /^\d{4}-\d{2}$/.test(q['month'] ?? '') ? q['month'] : this.today().slice(0, 7);
      const start = month + '-01';
      const end = addDays(addMonths(start, 1), -1);
      const key = (c: { categoryId: string | null; kind: string }) => c.categoryId ?? 'none:' + c.kind;
      const act = new Map<string, number>();
      const avg = new Map<string, number>();
      for (const c of this.categoryTotals(v, start, end)) act.set(key(c), (act.get(key(c)) ?? 0) + c.amountCents);
      for (const c of this.categoryTotals(v, addMonths(start, -3), addDays(start, -1))) avg.set(key(c), (avg.get(key(c)) ?? 0) + c.amountCents);
      const lines = db().categories
        .filter((c) => !c.archived)
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((c) => ({ ...c, actualCents: act.get(c.id) ?? 0, averageCents: Math.trunc((avg.get(c.id) ?? 0) / 3) }));
      return { month, lines, uncategorized: { expenseCents: act.get('none:expense') ?? 0, incomeCents: act.get('none:income') ?? 0 } };
    });
    this.on('GET', '/dashboard', (_p, q) => {
      const v = this.parseView(q);
      const lines = this.listMoneylines(v);
      let assets = 0;
      let liabilities = 0;
      for (const m of lines) {
        if (m.class === 'liability') liabilities -= m.balanceCents;
        else assets += m.balanceCents;
      }
      const cats = this.categoryTotals(v, this.today().slice(0, 7) + '-01', this.today());
      const spent = cats.filter((c) => c.kind === 'expense').reduce((s, c) => s + c.amountCents, 0);
      const income = cats.filter((c) => c.kind === 'income').reduce((s, c) => s + c.amountCents, 0);
      const top = this.rollUp(cats).filter((c) => c.kind === 'expense' && c.amountCents > 0).sort((a, b) => b.amountCents - a.amountCents).slice(0, 6);
      const target = db().categories.filter((c) => c.kind === 'expense' && !c.archived).reduce((s, c) => s + (c.monthlyTargetCents ?? 0), 0);
      const dups = db().txns.filter((t) => t.reviewStatus === 'possible_duplicate' && this.visible(this.ml(t.moneylineId)!)).length;
      const scope = new Set(lines.map((m) => m.id));
      const uncategorized = db().txns.filter((t) => scope.has(t.moneylineId) && !t.categoryId && !t.isTransfer && t.reviewStatus === 'ok' && !t.splits.length).length;
      return {
        netWorthCents: assets - liabilities, assetsCents: assets, liabilitiesCents: liabilities, monthSpendingCents: spent, monthIncomeCents: income,
        monthTargetCents: target, topCategories: top, moneylines: lines, reviewCount: dups + this.transferPairs().length, uncategorizedCount: uncategorized,
      };
    });

    // institutions & SimpleFIN (pretend: nothing leaves the browser)
    this.on('GET', '/institutions', () =>
      db().institutions
        .map((i) => ({ ...i, moneylineCount: db().moneylines.filter((m) => m.institutionId === i.id && this.visible(m)).length }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    );
    this.on('POST', '/institutions', (_p, _q, b) => {
      if (!str(b['name'])) throw bad('name is required');
      const i = { id: newId(), name: str(b['name'], 120), domain: null, connectionId: null };
      db().institutions.push(i);
      return { id: i.id };
    });
    this.on('PATCH', '/institutions/:id', (p, _q, b) => {
      const i = db().institutions.find((x) => x.id === p['id']);
      if (!i) throw notFound();
      if (!str(b['name'])) throw bad('name is required');
      i.name = str(b['name'], 120);
      return { ok: true };
    });
    this.on('DELETE', '/institutions/:id', (p) => {
      const i = db().institutions.find((x) => x.id === p['id']);
      if (!i) throw notFound();
      if (i.connectionId) throw bad('managed by SimpleFIN');
      for (const m of db().moneylines) if (m.institutionId === i.id) m.institutionId = null;
      db().institutions = db().institutions.filter((x) => x.id !== i.id);
      return { ok: true };
    });
    const connOut = (c: DemoDB['connections'][number]) => ({
      ...c,
      accounts: db().sfAccounts.filter((a) => a.connectionId === c.id).map(({ connectionId: _c, ...a }) => {
        void _c;
        const m = a.moneylineId ? this.ml(a.moneylineId) : undefined;
        return { ...a, moneylineName: m && this.visible(m) ? m.name : null };
      }),
    });
    const fakeSync = (c: DemoDB['connections'][number]) => {
      c.lastSyncedAt = new Date().toISOString();
      c.lastError = null;
      for (const a of db().sfAccounts.filter((x) => x.connectionId === c.id && x.moneylineId)) {
        a.balanceCents = this.series(a.moneylineId!)(this.today());
        a.balanceDate = this.today();
      }
      return { connectionId: c.id, accounts: db().sfAccounts.filter((x) => x.connectionId === c.id).length, added: 0, updated: 0, flagged: 0, errors: [] };
    };
    this.on('GET', '/simplefin/connections', () => db().connections.map(connOut));
    this.on('POST', '/simplefin/connections', () => {
      throw bad('Connecting to SimpleFIN is turned off in the demo: nothing leaves your browser.');
    });
    this.on('PATCH', '/simplefin/connections/:id', (p, _q, b) => {
      const c = db().connections.find((x) => x.id === p['id']);
      if (!c) throw notFound();
      if (!str(b['label'])) throw bad('label is required');
      c.label = str(b['label'], 80);
      return { ok: true };
    });
    this.on('DELETE', '/simplefin/connections/:id', (p) => {
      db().sfAccounts = db().sfAccounts.filter((a) => a.connectionId !== p['id']);
      for (const i of db().institutions) if (i.connectionId === p['id']) i.connectionId = null;
      db().connections = db().connections.filter((x) => x.id !== p['id']);
      return { ok: true };
    });
    this.on('POST', '/simplefin/connections/:id/sync', (p) => {
      const c = db().connections.find((x) => x.id === p['id']);
      if (!c) throw notFound();
      return fakeSync(c);
    });
    this.on('POST', '/simplefin/sync', () => db().connections.map(fakeSync));
    this.on('PATCH', '/simplefin/accounts/:id', (p, _q, b) => {
      const a = db().sfAccounts.find((x) => x.id === p['id']);
      if (!a) throw notFound();
      const create = b['create'] as { name: string; kind: string; ownerId: string | null; isPrivate: boolean } | undefined;
      let target: string | null = null;
      if (create) {
        if (!str(create.name) || !KINDS.has(create.kind)) throw bad('name and type are required');
        if (create.isPrivate && create.ownerId !== this.meId()) throw bad('only your own moneylines can be private');
        const inst = db().institutions.find((i) => i.connectionId === a.connectionId && i.name === a.institutionName);
        const m: DMoneyline = {
          id: newId(), name: str(create.name, 120), kind: create.kind as DMoneyline['kind'], ownerId: create.ownerId, isPrivate: create.isPrivate,
          institutionId: inst?.id ?? null, interestRate: null, creditLimitCents: null, paymentCents: null, color: null, notes: '', callout: '', calloutUntil: null, archived: false,
          sortOrder: db().moneylines.length, createdAt: new Date().toISOString(),
        };
        db().moneylines.push(m);
        db().balances.push({ id: newId(), moneylineId: m.id, asOf: this.today(), balanceCents: a.balanceCents, availableCents: null, source: 'simplefin' });
        target = m.id;
      } else if (b['moneylineId']) {
        target = this.requireMl(b['moneylineId']).id;
        if (db().sfAccounts.some((x) => x.moneylineId === target && x.id !== a.id)) throw new DemoError(409, 'already linked to another bank account');
      }
      a.ignored = !create && !!b['ignored'];
      a.moneylineId = a.ignored ? null : target;
      const c = db().connections.find((x) => x.id === a.connectionId)!;
      return { moneylineId: a.moneylineId, sync: target ? fakeSync(c) : undefined };
    });
  }
}

export const demoBackend = new DemoBackend();
