import { HttpErrorResponse, type HttpInterceptorFn } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import { catchError, throwError } from 'rxjs';
import { Api } from './api';
import type { Category, User } from './models';

const VIEW_KEY = 'cashflow.view';

/**
 * Who is signed in, the household members, and which view (household / one member) the numbers are for.
 * Also caches categories and the review-queue badge, which many pages need.
 */
@Injectable({ providedIn: 'root' })
export class Session {
  private api = inject(Api);

  readonly user = signal<User | null>(null);
  readonly users = signal<User[]>([]);
  readonly needsSetup = signal(false);
  private checked = false;

  /** 'household' or a user id. */
  readonly view = signal<string>(localStorage.getItem(VIEW_KEY) ?? 'household');
  readonly viewLabel = computed(() => {
    const v = this.view();
    if (v === 'household') return 'Household';
    return this.users().find((u) => u.id === v)?.displayName ?? 'Member';
  });

  readonly categories = signal<Category[]>([]);
  readonly reviewCount = signal(0);

  setView(v: string) {
    this.view.set(v);
    localStorage.setItem(VIEW_KEY, v);
  }

  async check(): Promise<boolean> {
    if (!this.checked) {
      try {
        const s = await this.api.authState();
        this.needsSetup.set(s.needsSetup);
        this.user.set(s.user);
        this.checked = true;
      } catch {
        this.user.set(null);
      }
    }
    if (this.user()) await this.loadShared();
    return !!this.user();
  }

  async signedIn(u: User) {
    this.user.set(u);
    this.needsSetup.set(false);
    this.checked = true;
    await this.loadShared();
  }

  async logout() {
    await this.api.logout().catch(() => {});
    this.user.set(null);
    this.users.set([]);
  }

  signedOut() {
    this.user.set(null);
  }

  private async loadShared() {
    const [users, cats] = await Promise.all([this.api.users(), this.api.categories()]);
    this.users.set(users);
    this.categories.set(cats);
    const v = this.view();
    if (v !== 'household' && !users.some((u) => u.id === v)) this.setView('household');
    this.refreshReviewCount();
  }

  async refreshCategories() {
    this.categories.set(await this.api.categories());
  }

  async refreshReviewCount() {
    try {
      this.reviewCount.set((await this.api.reviewCount()).total);
    } catch {
      /* not fatal */
    }
  }
}

export const authGuard: CanActivateFn = async () => {
  const session = inject(Session);
  const router = inject(Router); // inject before any await
  return (await session.check()) || router.parseUrl('/login');
};

/** Any 401 from the API (other than auth endpoints) bounces to /login. */
export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const router = inject(Router);
  const session = inject(Session);
  return next(req).pipe(
    catchError((e) => {
      if (e instanceof HttpErrorResponse && e.status === 401 && !req.url.includes('/auth/')) {
        session.signedOut();
        router.navigateByUrl('/login');
      }
      return throwError(() => e);
    }),
  );
};
