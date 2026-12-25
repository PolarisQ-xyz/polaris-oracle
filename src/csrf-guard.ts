import type { NextFunction, Request, Response } from 'express';

/** Cookie set by `EmailAuthController`; its presence means the request is cookie-authenticated. */
export const SESSION_COOKIE = 'polaris_session';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Blocks cross-site request forgery on cookie-authenticated requests.
 *
 * CORS alone does not stop CSRF: a plain cross-site `<form method=POST>`
 * (urlencoded or multipart, or a `text/plain` fetch) is a "simple" request,
 * so the browser sends it, with the `SameSite=None` session cookie, and
 * no preflight. CORS only hides the response, and by then the handler
 * (e.g. `/auth/email/trade`) has already acted.
 *
 * So every state-changing request that carries the session cookie must:
 *  1. come from an allowlisted `Origin` (browsers always send `Origin` on
 *     cross-origin POSTs; a missing one with a cookie is rejected too), and
 *  2. declare `application/json`, which a cross-site page can only send
 *     after a CORS preflight that the allowlist already refuses.
 *
 * The same rules apply to every write under `/auth/email/`, cookie or not,
 * because those routes create the session (login CSRF).
 *
 * Other requests without the cookie (passkey relay, admin API-key calls,
 * scripts) are unaffected: there is no ambient credential to forge.
 */
export function createCsrfGuard(allowedOrigins: readonly string[]) {
  const allowed = new Set(allowedOrigins);
  return function csrfGuard(req: Request, res: Response, next: NextFunction): void {
    if (SAFE_METHODS.has(req.method.toUpperCase())) {
      next();
      return;
    }
    // Login routes set the session cookie, so they need the same protection
    // even when no cookie is present yet: otherwise a cross-site form can
    // POST the attacker's email+code to /auth/email/verify and sign the
    // victim into the attacker's wallet (login CSRF).
    if (!isEmailAuthPath(req.path ?? req.url ?? '') && !hasSessionCookie(req.headers.cookie)) {
      next();
      return;
    }
    const origin = req.headers.origin;
    if (!origin || !allowed.has(origin)) {
      reject(res, 'origin not allowed');
      return;
    }
    const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      reject(res, 'content-type must be application/json');
      return;
    }
    next();
  };
}

function isEmailAuthPath(path: string): boolean {
  // Lowercased: Express routes case-insensitively by default, so
  // /AUTH/EMAIL/verify reaches the same handler.
  const p = path.toLowerCase();
  return p === '/auth/email' || p.startsWith('/auth/email/');
}

function hasSessionCookie(header: string | undefined): boolean {
  if (!header) return false;
  return header.split(';').some((part) => {
    const eq = part.indexOf('=');
    return eq !== -1 && part.slice(0, eq).trim() === SESSION_COOKIE;
  });
}

function reject(res: Response, reason: string): void {
  // Logged without cookie/body: enough to spot an attack or a misconfigured
  // CORS_ORIGINS, nothing that identifies or authenticates the user.
  // eslint-disable-next-line no-console
  console.warn(`[csrf] rejected cookie-authenticated request: ${reason}`);
  res.status(403).json({ statusCode: 403, error: 'Forbidden', message: `cross-site request rejected: ${reason}` });
}
