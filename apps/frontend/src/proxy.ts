import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getCookieUrlFromDomain } from '@gitroom/helpers/subdomain/subdomain.management';
import acceptLanguage from 'accept-language';
import { areCookiesSecured } from '@gitroom/helpers/utils/cookies.secured';
import { isRegistrationDisabled } from '@gitroom/helpers/utils/registration.disabled';
import {
  cookieName,
  headerName,
  languages,
} from '@gitroom/react/translation/i18n.config';
import {
  isLoginOauthCallback,
  loginOauthAuthPath,
} from '@gitroom/frontend/components/auth/google-login-return';
import { unauthenticatedRootNeedsShareHtml } from '@gitroom/frontend/components/auth/auth.open-graph';
acceptLanguage.languages(languages);

// This function can be marked `async` if using `await` inside
export async function proxy(request: NextRequest) {
  const nextUrl = request.nextUrl;
  // ?loggedAuth= signs in only the /provider/ pages (customFetch), which are
  // let through below without a session.
  const authCookie = request.cookies.get('auth') || request.headers.get('auth');
  const lng = request.cookies.has(cookieName)
    ? acceptLanguage.get(request.cookies.get(cookieName).value)
    : acceptLanguage.get(
        request.headers.get('Accept-Language') ||
          request.headers.get('accept-language')
      );

  const requestHeaders = new Headers(request.headers);
  if (lng) {
    requestHeaders.set(headerName, lng);
  }

  const topResponse = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  if (lng) {
    topResponse.headers.set(cookieName, lng);
  }

  if (nextUrl.pathname.startsWith('/modal/') && !authCookie) {
    return NextResponse.redirect(new URL(`/auth/login-required`, nextUrl.href));
  }

  if (
    nextUrl.pathname.startsWith('/uploads/') ||
    nextUrl.pathname.startsWith('/p/') ||
    // The status link a platform's data deletion answer hands the person who
    // asked, who may have no PostQueen account at all.
    nextUrl.pathname.startsWith('/data-deletion/') ||
    nextUrl.pathname.startsWith('/provider/') ||
    nextUrl.pathname.startsWith('/icons/') ||
    // The logo and icons in our emails, fetched by mail clients with no session.
    nextUrl.pathname.startsWith('/email/') ||
    // "Turn off these emails", opened from an inbox that may not be signed in.
    nextUrl.pathname === '/unsubscribe' ||
    // The review ask links of the digest email, from that same inbox.
    nextUrl.pathname.startsWith('/review-ask/')
  ) {
    return topResponse;
  }

  // Google sign-in returns to the YouTube redirect URI with state=login-….
  // /auth (not /auth/login) is the page that exchanges the code.
  if (isLoginOauthCallback(nextUrl.pathname, nextUrl.searchParams) && !authCookie) {
    return NextResponse.redirect(
      new URL(loginOauthAuthPath(nextUrl.searchParams), nextUrl.href)
    );
  }

  if (
    nextUrl.pathname.startsWith('/integrations/social/') &&
    !isLoginOauthCallback(nextUrl.pathname, nextUrl.searchParams)
  ) {
    return topResponse;
  }

  // The page of a connect link (public API, MCP), opened by people who may
  // have no PostQueen account.
  if (nextUrl.pathname.startsWith('/integrations/connect/')) {
    return topResponse;
  }

  // If the URL is logout, delete the cookie and redirect to login. The path
  // itself: a page whose query or path merely contains it is not a sign-out.
  if (nextUrl.pathname === '/auth/logout') {
    const response = NextResponse.redirect(
      new URL('/auth/login', nextUrl.href)
    );
    response.cookies.set('auth', '', {
      path: '/',
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: false,
          }
        : {}),
      maxAge: -1,
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
    });
    return response;
  }

  if (
    nextUrl.pathname.startsWith('/auth/register') &&
    isRegistrationDisabled()
  ) {
    return NextResponse.redirect(new URL('/auth/login', nextUrl.href));
  }

  const org = nextUrl.searchParams.get('org');
  const url = new URL(nextUrl).search;
  if (!nextUrl.pathname.startsWith('/auth') && !authCookie) {
    // Logged-out `/` used to 307 with no HTML. Share crawlers scrape the
    // homepage URL and may read that first response. Rewrite so `/` is 200
    // with the sign-up page and its og:* / fb:app_id head. `?org=` still 307s.
    if (
      unauthenticatedRootNeedsShareHtml(nextUrl.pathname, {
        hasAuth: false,
        hasOrgQuery: !!org,
      })
    ) {
      return NextResponse.rewrite(new URL('/auth', nextUrl.href), {
        request: { headers: requestHeaders },
      });
    }
    // The OAuth consent page (MCP connectors, the postqueen CLI) has to come
    // back once the person has signed in, and the login page keeps only the
    // query. Hand it over as returnUrl, which ReturnUrlComponent stores and the
    // login opens. A path, not FRONTEND_URL: it is only followed on the origin
    // the browser is on, and the two need not be spelled the same.
    if (nextUrl.pathname === '/oauth/authorize') {
      const returnUrl = `/oauth/authorize${url}`;
      return NextResponse.redirect(
        new URL(
          `/auth/login?returnUrl=${encodeURIComponent(returnUrl)}`,
          nextUrl.href
        )
      );
    }
    // An OAuth sign-in that returns to /settings (GitHub, generic OIDC) or a
    // Google address carries its `code`: the sign-up page exchanges it under
    // that provider. Without a code it is a plain visit (an email's
    // /settings link), and a provider would leave sign-up on its spinner.
    const providers = ['google', 'settings'];
    const findIndex = nextUrl.searchParams.has('code')
      ? providers.find((p) => nextUrl.href.indexOf(p) > -1)
      : undefined;
    const additional = !findIndex
      ? ''
      : (url.indexOf('?') > -1 ? '&' : '?') +
        `provider=${(findIndex === 'settings'
          ? process.env.POSTQUEEN_GENERIC_OAUTH
            ? 'generic'
            : 'github'
          : findIndex
        ).toUpperCase()}`;
    // A signed-out visit lands on the sign-up page, as upstream's does; it
    // links to Sign in for an account that exists.
    return NextResponse.redirect(
      new URL(`/auth${url}${additional}`, nextUrl.href)
    );
  }

  // If the url is /auth and the cookie exists, redirect to /
  if (nextUrl.pathname.startsWith('/auth') && authCookie) {
    return NextResponse.redirect(new URL(`/${url}`, nextUrl.href));
  }
  // The invite of a link opened while signed out, kept for two days for the
  // sign-in that follows. The same options clear it once it is handed on.
  const inviteCookie = (expires: Date) => ({
    ...(areCookiesSecured()
      ? {
          path: '/',
          secure: true,
          httpOnly: true,
          sameSite: false as const,
          domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        }
      : {}),
    expires,
  });
  if (nextUrl.pathname.startsWith('/auth') && !authCookie) {
    if (org) {
      const redirect = NextResponse.redirect(new URL(`/`, nextUrl.href));
      redirect.cookies.set(
        'org',
        org,
        inviteCookie(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000))
      );
      return redirect;
    }
    return topResponse;
  }
  try {
    const home = () =>
      new URL(
        !!process.env.IS_GENERAL
          ? `/launches?now=${Date.now()}`
          : `/analytics`,
        nextUrl.href
      );
    // A signed-in visit to an invite link joins nothing by itself: opening a
    // link is not asking to join. The app asks first (InviteJoin) and joins
    // on that click, through POST /user/join-org from its own page.
    if (org) {
      const ask = home();
      ask.searchParams.set('join', org);
      return NextResponse.redirect(ask);
    }
    // The same for a link opened while signed out: signing in joined nothing
    // with a copied link (the backend keeps its cookie), so the first app
    // page after it asks, and the cookie goes. The consent screen and the
    // extension's modal are not app pages and cannot ask: it waits for one,
    // as it does behind a page that is asking about another link already.
    // It is handed on to a full page load only. A navigation inside a page
    // (a prefetch among them) carries the `rsc` header and keeps the tags
    // that page loaded, which would read the address with the link in it.
    const held = request.cookies.get('org')?.value;
    if (
      held &&
      !request.headers.has('rsc') &&
      !nextUrl.searchParams.has('join') &&
      !nextUrl.pathname.startsWith('/oauth/') &&
      !nextUrl.pathname.startsWith('/modal/')
    ) {
      const ask = nextUrl.pathname === '/' ? home() : new URL(nextUrl.href);
      ask.searchParams.set('join', held);
      const redirect = NextResponse.redirect(ask);
      redirect.cookies.set('org', '', inviteCookie(new Date(0)));
      return redirect;
    }
    if (nextUrl.pathname === '/') {
      return NextResponse.redirect(home());
    }

    return topResponse;
  } catch (err) {
    console.log('err', err);
    return NextResponse.redirect(new URL('/auth/logout', nextUrl.href));
  }
}

// See "Matching Paths" below to learn more
export const config = {
  matcher: '/((?!api/|_next/|_static/|_vercel|[\\w-]+\\.\\w+).*)',
};