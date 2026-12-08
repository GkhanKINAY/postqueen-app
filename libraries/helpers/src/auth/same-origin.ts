/**
 * CSRF check for cookie-authenticated mutations. Session cookies are
 * SameSite=None when secured, so Origin/Referer must match FRONTEND_URL.
 */
export const isSameFrontendOrigin = (
  headers: { origin?: string | string[]; referer?: string | string[] },
  frontendUrl = process.env.FRONTEND_URL
) => {
  if (!frontendUrl) {
    return false;
  }

  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(frontendUrl).origin;
  } catch {
    return false;
  }

  const headerValue = (value?: string | string[]) =>
    Array.isArray(value) ? value[0] : value;

  const origin = headerValue(headers.origin);
  if (origin) {
    try {
      return new URL(origin).origin === expectedOrigin;
    } catch {
      return false;
    }
  }

  const referer = headerValue(headers.referer);
  if (referer) {
    try {
      return new URL(referer).origin === expectedOrigin;
    } catch {
      return false;
    }
  }

  return false;
};

const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/**
 * The CSRF rule for every route the session signs in to (AuthMiddleware), so
 * a route added later is covered without remembering a guard.
 *
 * The session cookie is `SameSite=None` (see auth.controller.ts), so the
 * browser attaches it to a form another site submits. A request that changes
 * something and is signed in by that cookie must therefore come from the
 * app's own pages: an Origin, or a Referer when there is no Origin, on
 * FRONTEND_URL, the same test `SameOriginGuard` makes.
 *
 * Left alone:
 * - reads (GET, HEAD, OPTIONS);
 * - requests without the session cookie: the public API and MCP (API key or
 *   OAuth token), webhooks, and every route that signs nobody in;
 * - requests that carry the `auth` header and no Origin: the mobile apps and
 *   the app's own server-side fetches. A browser sends Origin with every
 *   request a page makes that is not a GET, and the CORS allow-list lets a
 *   few origins besides the app add that header (main.ts), so a request with
 *   both is held to the Origin test like any other.
 */
export const isSessionWriteAllowed = (
  req: {
    method?: string;
    headers: {
      origin?: string | string[];
      referer?: string | string[];
      auth?: string | string[];
    };
    cookies?: { auth?: unknown };
  },
  frontendUrl = process.env.FRONTEND_URL
) => {
  if (!req.cookies?.auth) {
    return true;
  }

  if (SAFE_METHODS.includes((req.method || 'GET').toUpperCase())) {
    return true;
  }

  if (req.headers.auth && !req.headers.origin) {
    return true;
  }

  return isSameFrontendOrigin(req.headers, frontendUrl);
};
