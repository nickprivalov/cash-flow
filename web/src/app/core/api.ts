import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type {
  BackupFile, BalanceSnapshot, Bucket, BucketDetail, BucketInput, Budget, CashFlowMonth, Category, CategoryAmount, CategoryTrend,
  Dashboard, ImportBatch, ImportPreview, ImportProfile, ImportRequest, ImportResult, Institution, Moneyline,
  MoneylineAmount, MoneylineInput, NetWorthPoint, Page, Payoff, Point, RestoreResult, Review, ReviewCount, Rule, SavingsAccount,
  SimpleFinConnection, SyncResult, Transaction, TransactionInput, TxnFilters, User,
} from './models';

type Params = Record<string, string | number | boolean | null | undefined>;

/** Thin promise-based wrapper over the REST API. */
@Injectable({ providedIn: 'root' })
export class Api {
  private http = inject(HttpClient);

  private get<T>(url: string, params?: Params) {
    let p = new HttpParams();
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== null && v !== '') p = p.set(k, String(v));
    return firstValueFrom(this.http.get<T>(`/api${url}`, { params: p }));
  }
  private send<T>(method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: unknown) {
    return firstValueFrom(this.http.request<T>(method, `/api${url}`, { body }));
  }

  // auth & users
  authState = () => this.get<{ needsSetup: boolean; user: User | null }>('/auth/state');
  setup = (b: { username: string; displayName: string; password: string }) => this.send<User>('POST', '/auth/setup', b);
  login = (username: string, password: string) => this.send<User>('POST', '/auth/login', { username, password });
  logout = () => this.send<{ ok: true }>('POST', '/auth/logout');
  users = () => this.get<User[]>('/users');
  addUser = (b: { username: string; displayName: string; password: string }) => this.send<User>('POST', '/users', b);
  // admin
  backup = () => this.get<BackupFile>('/admin/backup');
  restore = (b: BackupFile) => this.send<RestoreResult>('POST', '/admin/restore', b);
  updateMe = (b: { displayName?: string; currentPassword?: string; newPassword?: string }) => this.send<User>('PATCH', '/users/me', b);

  // moneylines
  moneylines = (view: string, includeArchived = false) => this.get<Moneyline[]>('/moneylines', { view, includeArchived });
  moneyline = (id: string) => this.get<{ moneyline: Moneyline; payoff?: Payoff }>(`/moneylines/${id}`);
  createMoneyline = (b: MoneylineInput) => this.send<Moneyline>('POST', '/moneylines', b);
  updateMoneyline = (id: string, b: MoneylineInput) => this.send<Moneyline>('PATCH', `/moneylines/${id}`, b);
  deleteMoneyline = (id: string) => this.send<{ ok: true }>('DELETE', `/moneylines/${id}`);
  moneylineHistory = (id: string, months = 12) => this.get<Point[]>(`/moneylines/${id}/history`, { months });
  balances = (id: string) => this.get<BalanceSnapshot[]>(`/moneylines/${id}/balances`);
  setBalance = (id: string, b: { asOf: string; balanceCents: number; availableCents?: number | null }) =>
    this.send<Moneyline>('POST', `/moneylines/${id}/balances`, b);
  deleteBalance = (id: string) => this.send<{ ok: true }>('DELETE', `/balances/${id}`);

  // transactions
  transactions = (f: TxnFilters) => this.get<Page<Transaction>>('/transactions', f as Params);
  createTransaction = (b: TransactionInput) => this.send<Transaction>('POST', '/transactions', b);
  updateTransaction = (id: string, b: TransactionInput) => this.send<Transaction>('PATCH', `/transactions/${id}`, b);
  deleteTransaction = (id: string) => this.send<{ ok: true }>('DELETE', `/transactions/${id}`);
  bulkTransactions = (ids: string[], action: 'categorize' | 'delete', categoryId?: string | null) =>
    this.send<{ updated: number }>('POST', '/transactions/bulk', { ids, action, categoryId });
  setTransfer = (id: string, isTransfer: boolean, peerId: string | null = null) =>
    this.send<Transaction>('POST', `/transactions/${id}/transfer`, { isTransfer, peerId });
  transferCandidates = (id: string) => this.get<Transaction[]>(`/transactions/${id}/transfer-candidates`);

  // categories & rules
  categories = () => this.get<Category[]>('/categories');
  createCategory = (b: Partial<Category>) => this.send<{ id: string }>('POST', '/categories', b);
  updateCategory = (id: string, b: Partial<Category>) => this.send<{ ok: true }>('PATCH', `/categories/${id}`, b);
  deleteCategory = (id: string) => this.send<{ ok: true }>('DELETE', `/categories/${id}`);
  rules = () => this.get<Rule[]>('/rules');
  createRule = (b: Omit<Rule, 'id'>) => this.send<{ id: string }>('POST', '/rules', b);
  updateRule = (id: string, b: Omit<Rule, 'id'>) => this.send<{ ok: true }>('PUT', `/rules/${id}`, b);
  deleteRule = (id: string) => this.send<{ ok: true }>('DELETE', `/rules/${id}`);
  applyRules = () => this.send<{ updated: number }>('POST', '/rules/apply', {});

  // review queue
  reviewCount = () => this.get<ReviewCount>('/review/count');
  review = () => this.get<Review>('/review');
  resolveDuplicate = (id: string, action: 'keep' | 'discard') => this.send<{ ok: true }>('POST', `/review/duplicates/${id}`, { action });
  resolveTransfer = (outId: string, inId: string, action: 'link' | 'dismiss') =>
    this.send<{ ok: true }>('POST', '/review/transfers', { outId, inId, action });

  // imports
  previewImport = (b: ImportRequest) => this.send<ImportPreview>('POST', '/imports/preview', b);
  commitImport = (b: ImportRequest) => this.send<ImportResult>('POST', '/imports/commit', b);
  importBatches = () => this.get<ImportBatch[]>('/imports');
  undoImport = (id: string) => this.send<{ ok: true }>('DELETE', `/imports/${id}`);
  importProfiles = () => this.get<ImportProfile[]>('/import-profiles');
  deleteImportProfile = (id: string) => this.send<{ ok: true }>('DELETE', `/import-profiles/${id}`);

  // savings buckets
  savings = (view: string) => this.get<SavingsAccount[]>('/savings', { view });
  bucket = (id: string) => this.get<BucketDetail>(`/buckets/${id}`);
  createBucket = (b: BucketInput) => this.send<Bucket>('POST', '/buckets', b);
  updateBucket = (id: string, b: BucketInput) => this.send<Bucket>('PATCH', `/buckets/${id}`, b);
  deleteBucket = (id: string) => this.send<{ ok: true }>('DELETE', `/buckets/${id}`);
  addBucketEntry = (id: string, b: { amountCents: number; kind: 'contribution' | 'withdrawal' | 'interest'; occurredOn?: string; note?: string }) =>
    this.send<Bucket>('POST', `/buckets/${id}/entries`, b);
  deleteBucketEntry = (id: string) => this.send<{ ok: true }>('DELETE', `/bucket-entries/${id}`);
  moveBetweenBuckets = (b: { fromId: string; toId: string; amountCents: number; note?: string }) =>
    this.send<{ ok: true }>('POST', '/buckets/transfer', b);
  distributeInterest = (moneylineId: string, amountCents: number) =>
    this.send<{ distributedCents: number }>('POST', `/moneylines/${moneylineId}/distribute-interest`, { amountCents });

  // reports
  dashboard = (view: string) => this.get<Dashboard>('/dashboard', { view });
  netWorth = (view: string, months = 12) => this.get<NetWorthPoint[]>('/reports/net-worth', { view, months });
  cashFlow = (view: string, months = 12) => this.get<CashFlowMonth[]>('/reports/cash-flow', { view, months });
  spending = (view: string, from: string, to: string, by: 'parent' | 'category' = 'parent', kind: 'expense' | 'income' = 'expense') =>
    this.get<CategoryAmount[]>('/reports/spending', { view, from, to, by, kind });
  spendingByMoneyline = (view: string, from: string, to: string) =>
    this.get<MoneylineAmount[]>('/reports/spending', { view, from, to, by: 'moneyline' });
  categoryTrend = (view: string, months = 6) => this.get<CategoryTrend>('/reports/category-trend', { view, months });
  budget = (view: string, month: string) => this.get<Budget>('/budget', { view, month });

  // institutions & SimpleFIN
  institutions = () => this.get<Institution[]>('/institutions');
  createInstitution = (name: string) => this.send<{ id: string }>('POST', '/institutions', { name });
  updateInstitution = (id: string, name: string) => this.send<{ ok: true }>('PATCH', `/institutions/${id}`, { name });
  deleteInstitution = (id: string) => this.send<{ ok: true }>('DELETE', `/institutions/${id}`);
  connections = () => this.get<SimpleFinConnection[]>('/simplefin/connections');
  addConnection = (setupToken: string, label: string) =>
    this.send<{ id: string; sync: SyncResult | null; syncError?: string }>('POST', '/simplefin/connections', { setupToken, label });
  renameConnection = (id: string, label: string) => this.send<{ ok: true }>('PATCH', `/simplefin/connections/${id}`, { label });
  deleteConnection = (id: string) => this.send<{ ok: true }>('DELETE', `/simplefin/connections/${id}`);
  syncConnection = (id: string) => this.send<SyncResult>('POST', `/simplefin/connections/${id}/sync`);
  syncAll = () => this.send<(SyncResult | { connectionId: string; error: string })[]>('POST', '/simplefin/sync');
  linkAccount = (
    id: string,
    b: { moneylineId?: string | null; ignored?: boolean; create?: { name: string; kind: string; ownerId: string | null; isPrivate: boolean } },
  ) => this.send<{ moneylineId: string | null; sync?: SyncResult; syncError?: string }>('PATCH', `/simplefin/accounts/${encodeURIComponent(id)}`, b);
}

/** Extracts the server's {error} message from an HttpErrorResponse. */
export function errorMessage(e: unknown): string {
  const err = e as { error?: { error?: string }; message?: string };
  return err?.error?.error ?? err?.message ?? 'Something went wrong';
}
