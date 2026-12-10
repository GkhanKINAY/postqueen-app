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

/**
 * Whether another site's page sent this request: the browser says so
 * (`Sec-Fetch-Site: cross-site`) and it does not come from FRONTEND_URL
 * either. GETs pass the session's CSRF rule (`isSessionWriteAllowed`), so a
 * read that also changes something (opening the bell's list marks it read)
 * leaves that part out for such a request. An app whose API is on another
 * site sends its own Origin with its requests, which passes.
 */
export const isForeignCrossSiteRequest = (
  headers: {
    origin?: string | string[];
    referer?: string | string[];
    'sec-fetch-site'?: string | string[];
  },
  frontendUrl = process.env.FRONTEND_URL
) => {
  const site = headers['sec-fetch-site'];
  return (
    (Array.isArray(site) ? site[0] : site) === 'cross-site' &&
    !isSameFrontendOrigin(headers, frontendUrl)
  );
};

/**
 * Where a request says it came from, as an origin only (never a path or a
 * query, which can carry tokens): the Origin header, else the Referer's.
 */
export const requestOriginOf = (headers: {
  origin?: string | string[];
  referer?: string | string[];
}) => {
  const value = (header?: string | string[]) =>
    Array.isArray(header) ? header[0] : header;
  const source = value(headers.origin) || value(headers.referer);
  if (!source) {
    return 'none';
  }
  try {
    return new URL(source).origin;
  } catch {
    return 'unreadable';
  }
};

/**
 * The MCP Inspector's origin, for CORS on an install whose FRONTEND_URL is on
 * this machine (localhost or 127.0.0.1) only. A server cannot tell from
 * NODE_ENV that it is in production (the image runs without it), and a page
 * on a visitor's own machine has no business calling a live install with
 * their cookie.
 */
export const localToolOrigins = (frontendUrl = process.env.FRONTEND_URL) => {
  try {
    const { hostname } = new URL(frontendUrl || '');
    return ['localhost', '127.0.0.1'].includes(hostname)
      ? ['http://localhost:6274']
      : [];
  } catch {
    return [];
  }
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

/**
 * Where a channel connect may send the browser once it is done (the
 * `redirectUrl` of GET /integrations/social/:provider, which the callback page
 * follows on its own): a page of this app, as a path or an address on
 * FRONTEND_URL, or the mobile app's `postqueen:` deep link, which its WebView
 * hands back to the phone. A path is read against FRONTEND_URL, so
 * `//other.site` is that site and is refused like any other.
 */
export const isAppRedirectTarget = (
  url: unknown,
  frontendUrl = process.env.FRONTEND_URL
) => {
  if (typeof url !== 'string' || !url || !frontendUrl) {
    return false;
  }
  try {
    const base = new URL(frontendUrl);
    const target = new URL(url, base);
    // Every address that is not http(s) has the origin "null", so an
    // install whose FRONTEND_URL is not one compares as nothing at all.
    return (
      (/^https?:$/.test(base.protocol) && target.origin === base.origin) ||
      target.protocol === 'postqueen:'
    );
  } catch {
    return false;
  }
};
