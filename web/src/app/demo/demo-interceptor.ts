import { HttpErrorResponse, HttpHeaders, HttpResponse, type HttpInterceptorFn } from '@angular/common/http';
import { delay, from, mergeMap, of, throwError } from 'rxjs';

/** Routes /api/* to the in-browser DemoBackend (demo build only). */
export const demoInterceptor: HttpInterceptorFn = (req, next) => {
  const url = new URL(req.urlWithParams, 'http://demo.local');
  if (!url.pathname.startsWith('/api/')) return next(req);
  return from(import('./demo-backend')).pipe(
    delay(60), // feel like a network round-trip
    mergeMap(({ demoBackend, DemoError }) => {
      try {
        const res = demoBackend.handle({
          method: req.method,
          path: url.pathname.slice('/api'.length),
          query: Object.fromEntries(url.searchParams),
          body: req.body,
        });
        // Deep-copy so components can't mutate backend state by reference.
        const body = JSON.parse(JSON.stringify(res.body ?? null));
        return of(new HttpResponse({ status: res.status, body, url: req.url, headers: new HttpHeaders(res.headers ?? {}) }));
      } catch (e) {
        const status = e instanceof DemoError ? e.status : 500;
        if (!(e instanceof DemoError)) console.error(e);
        return throwError(() => new HttpErrorResponse({ status, error: { error: (e as Error).message }, url: req.url }));
      }
    }),
  );
};
