import { Routes } from '@angular/router';
import { authGuard } from './core/session';

export const routes: Routes = [
  { path: 'login', loadComponent: () => import('./features/login/login').then((m) => m.LoginPage) },
  {
    path: '',
    canActivate: [authGuard],
    loadComponent: () => import('./layout/shell').then((m) => m.Shell),
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'dashboard' },
      { path: 'dashboard', loadComponent: () => import('./features/dashboard/dashboard').then((m) => m.DashboardPage) },
      { path: 'moneylines', loadComponent: () => import('./features/moneylines/moneylines').then((m) => m.MoneylinesPage) },
      { path: 'moneylines/:id', loadComponent: () => import('./features/moneylines/moneyline-detail').then((m) => m.MoneylineDetailPage) },
      { path: 'transactions', loadComponent: () => import('./features/transactions/transactions').then((m) => m.TransactionsPage) },
      { path: 'budget', loadComponent: () => import('./features/budget/budget').then((m) => m.BudgetPage) },
      { path: 'savings', loadComponent: () => import('./features/savings/savings').then((m) => m.SavingsPage) },
      { path: 'savings/:id', loadComponent: () => import('./features/savings/bucket-detail').then((m) => m.BucketDetailPage) },
      { path: 'reports', loadComponent: () => import('./features/reports/reports').then((m) => m.ReportsPage) },
      { path: 'import', loadComponent: () => import('./features/import/import').then((m) => m.ImportPage) },
      { path: 'review', loadComponent: () => import('./features/review/review').then((m) => m.ReviewPage) },
      { path: 'institutions', loadComponent: () => import('./features/institutions/institutions').then((m) => m.InstitutionsPage) },
      { path: 'settings', loadComponent: () => import('./features/settings/settings').then((m) => m.SettingsPage) },
    ],
  },
  { path: '**', redirectTo: '' },
];
