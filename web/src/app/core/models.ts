// Shapes of the JSON API (mirrors server/internal/api). Money is integer cents.

export interface User {
  id: string;
  username: string;
  displayName: string;
  /** Can download and restore full backups. */
  isAdmin: boolean;
}

export type MoneylineKind =
  | 'checking' | 'savings' | 'cash' | 'investment' | 'retirement' | 'crypto' | 'property' | 'other_asset'
  | 'credit_card' | 'mortgage' | 'auto_loan' | 'student_loan' | 'personal_loan' | 'other_liability';

export interface Moneyline {
  id: string;
  name: string;
  kind: MoneylineKind;
  class: 'asset' | 'liability';
  ownerId: string | null;
  ownerName: string | null;
  isPrivate: boolean;
  institutionId: string | null;
  institutionName: string | null;
  currency: string;
  interestRate: number | null;
  creditLimitCents: number | null;
  paymentCents: number | null;
  color: string | null;
  notes: string;
  /** Short note shown on cards, e.g. "0% APR until 03/2027". */
  callout: string;
  /** Optional end date (YYYY-MM-DD) for the callout. */
  calloutUntil: string | null;
  archived: boolean;
  sortOrder: number;
  linked: boolean;
  /** Net-worth sign: liabilities are negative. */
  balanceCents: number;
  availableCents: number | null;
  balanceAsOf: string | null;
  allocatedCents: number;
  bucketCount: number;
  createdAt: string;
}

export interface MoneylineInput {
  name?: string;
  kind?: MoneylineKind;
  ownerId?: string | null;
  isPrivate?: boolean;
  institutionId?: string | null;
  interestRate?: number | null;
  creditLimitCents?: number | null;
  paymentCents?: number | null;
  color?: string | null;
  notes?: string;
  callout?: string;
  calloutUntil?: string | null;
  archived?: boolean;
  openingBalanceCents?: number | null;
  openingBalanceDate?: string;
}

export interface Point {
  date: string;
  cents: number;
}

export interface Payoff {
  paidOffOn: string | null;
  months: number;
  totalInterestCents: number;
  points: Point[];
}

export interface BalanceSnapshot {
  id: string;
  asOf: string;
  balanceCents: number;
  availableCents: number | null;
  source: 'manual' | 'simplefin' | 'import';
}

export interface Category {
  id: string;
  name: string;
  parentId: string | null;
  kind: 'expense' | 'income';
  color: string | null;
  icon: string | null;
  monthlyTargetCents: number | null;
  archived: boolean;
  sortOrder: number;
}

export interface Split {
  id?: string;
  categoryId: string | null;
  categoryName?: string | null;
  amountCents: number;
  note: string;
}

export interface TransferPeer {
  id: string | null;
  moneylineId: string | null;
  moneylineName: string | null;
  hidden: boolean;
}

export interface Transaction {
  id: string;
  moneylineId: string;
  moneylineName: string;
  postedOn: string;
  amountCents: number;
  payee: string;
  description: string;
  categoryId: string | null;
  categoryName: string | null;
  categoryColor: string | null;
  notes: string;
  pending: boolean;
  isTransfer: boolean;
  transferPeer: TransferPeer | null;
  source: 'manual' | 'import' | 'simplefin';
  importBatchId: string | null;
  reviewStatus: 'ok' | 'possible_duplicate';
  duplicateOf: string | null;
  createdBy: string | null;
  createdAt: string;
  splits: Split[];
}

export interface TransactionInput {
  moneylineId?: string;
  postedOn?: string;
  amountCents?: number;
  payee?: string;
  description?: string;
  categoryId?: string | null;
  notes?: string;
  pending?: boolean;
  splits?: Split[] | null;
}

export interface TxnFilters {
  view?: string;
  moneylineId?: string;
  categoryId?: string;
  q?: string;
  from?: string;
  to?: string;
  type?: '' | 'expense' | 'income' | 'transfer' | 'nontransfer';
  sort?: string;
  limit?: number;
  offset?: number;
}

export interface Page<T> {
  items: T[];
  total: number;
}

export interface Rule {
  id: string;
  field: 'payee' | 'description' | 'any';
  matchType: 'contains' | 'equals' | 'regex';
  pattern: string;
  categoryId: string | null;
  markTransfer: boolean;
  priority: number;
}

export interface Projection {
  reachedOn: string | null;
  months: number;
  points: Point[];
}

export interface Forecast {
  apy: number;
  planned: Projection;
  historical: Projection;
  requiredMonthlyCents: number | null;
  onTrack: boolean | null;
}

export interface Bucket {
  id: string;
  moneylineId: string;
  name: string;
  targetCents: number | null;
  targetDate: string | null;
  monthlyContributionCents: number;
  autoContribute: boolean;
  contributionDay: number;
  color: string | null;
  icon: string | null;
  notes: string;
  archived: boolean;
  sortOrder: number;
  /** Visible only to its maker; others see just a "private plans" total. */
  isPrivate: boolean;
  /** User id of the maker (the only one who can change privacy). */
  createdBy: string | null;
  createdAt: string;
  balanceCents: number;
  historicalMonthlyCents: number;
  forecast: Forecast | null;
}

export interface BucketInput {
  moneylineId?: string;
  name?: string;
  targetCents?: number | null;
  targetDate?: string | null;
  monthlyContributionCents?: number;
  autoContribute?: boolean;
  contributionDay?: number;
  color?: string | null;
  icon?: string | null;
  notes?: string;
  archived?: boolean;
  isPrivate?: boolean;
  startingCents?: number;
}

export interface BucketEntry {
  id: string;
  occurredOn: string;
  amountCents: number;
  kind: 'contribution' | 'withdrawal' | 'interest' | 'auto' | 'transfer';
  note: string;
  createdBy: string | null;
  createdAt: string;
}

export interface BucketDetail {
  bucket: Bucket;
  entries: BucketEntry[];
  history: Point[];
}

export interface SavingsAccount {
  moneyline: Moneyline;
  allocatedCents: number;
  unallocatedCents: number;
  overAllocated: boolean;
  buckets: Bucket[];
  /** Plans hidden from this view (other members' private ones): count and money only. */
  privateCount: number;
  privateCents: number;
}

export interface CategoryAmount {
  categoryId: string | null;
  name: string;
  parentId: string | null;
  parentName: string | null;
  color: string | null;
  kind: 'expense' | 'income';
  amountCents: number;
}

export interface MoneylineAmount {
  moneylineId: string;
  name: string;
  color: string | null;
  amountCents: number;
}

export interface NetWorthPoint {
  date: string;
  assetsCents: number;
  liabilitiesCents: number;
  netCents: number;
}

export interface CashFlowMonth {
  month: string;
  incomeCents: number;
  expenseCents: number;
  netCents: number;
}

export interface CategoryTrend {
  months: string[];
  series: { categoryId: string | null; name: string; color: string | null; values: number[] }[];
}

export interface BudgetLine extends Category {
  actualCents: number;
  averageCents: number;
}

export interface Budget {
  month: string;
  lines: BudgetLine[];
  uncategorized: { expenseCents: number; incomeCents: number };
}

export interface Dashboard {
  netWorthCents: number;
  assetsCents: number;
  liabilitiesCents: number;
  monthSpendingCents: number;
  monthIncomeCents: number;
  monthTargetCents: number;
  topCategories: CategoryAmount[];
  moneylines: Moneyline[];
  reviewCount: number;
  uncategorizedCount: number;
}

export interface ReviewCount {
  duplicates: number;
  transfers: number;
  total: number;
}

export interface Review {
  duplicates: { incoming: Transaction; existing: Transaction | null }[];
  transfers: { out: Transaction; in: Transaction }[];
}

export interface ImportMapping {
  delimiter: string;
  hasHeader: boolean;
  skipRows: number;
  dateColumn: number;
  dateFormat: 'auto' | 'YMD' | 'MDY' | 'DMY';
  amountMode: 'single' | 'split';
  amountColumn: number;
  debitColumn: number;
  creditColumn: number;
  invert: boolean;
  payeeColumn: number;
  descriptionColumn: number;
  externalIdColumn: number;
}

export interface ImportRow {
  row: number;
  date: string;
  amountCents: number;
  payee: string;
  description: string;
  externalId: string;
  error?: string;
  status: 'new' | 'exact' | 'possible' | 'error';
  duplicate?: { id: string; postedOn: string; payee: string; amountCents: number };
}

export interface ImportPreview {
  format: 'csv' | 'ofx';
  headers: string[] | null;
  sampleRows: string[][] | null;
  mapping: ImportMapping | null;
  rows: ImportRow[];
  balanceCents: number | null;
  balanceDate: string;
}

export interface ImportRequest {
  moneylineId: string;
  filename: string;
  content: string;
  mapping?: ImportMapping | null;
  skipRows?: number[];
  notDuplicateRows?: number[];
  saveProfile?: string;
}

export interface ImportResult {
  batchId: string;
  inserted: number;
  flagged: number;
  skipped: number;
}

export interface ImportBatch {
  id: string;
  moneylineId: string;
  moneylineName: string;
  filename: string;
  format: string;
  rowCount: number;
  createdBy: string | null;
  createdAt: string;
}

export interface ImportProfile {
  id: string;
  name: string;
  moneylineId: string | null;
  mapping: ImportMapping;
}

export interface Institution {
  id: string;
  name: string;
  domain: string | null;
  connectionId: string | null;
  moneylineCount: number;
}

export interface SimpleFinAccount {
  id: string;
  name: string;
  institutionName: string | null;
  currency: string;
  balanceCents: number;
  balanceDate: string | null;
  moneylineId: string | null;
  moneylineName: string | null;
  ignored: boolean;
}

export interface SimpleFinConnection {
  id: string;
  label: string;
  lastSyncedAt: string | null;
  lastError: string | null;
  createdBy: string | null;
  createdAt: string;
  accounts: SimpleFinAccount[];
}

export interface SyncResult {
  connectionId: string;
  accounts: number;
  added: number;
  updated: number;
  flagged: number;
  errors: string[];
}

/** A full backup as GET /api/admin/backup returns it (and restore accepts). */
export interface BackupFile {
  format: string;
  version: number;
  schema: string;
  createdAt: string;
  tables: Record<string, unknown[]>;
}

export interface RestoreResult {
  restored: Record<string, number>;
  schema: string;
}
