import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { getCookieUrlFromDomain } from '@gitroom/helpers/subdomain/subdomain.management';
import { internalFetch } from '@gitroom/helpers/utils/internal.fetch';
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

// Why /user/join-org joined nothing (InviteLinkRefusal on the backend), each
// of which the app explains (InviteNotice).
const INVITE_REFUSALS: string[] = [
  'other_email',
  'expired',
  'used',
  'no_team_seats',
];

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

  // If the URL is logout, delete the cookie and redirect to login
  if (nextUrl.href.indexOf('/auth/logout') > -1) {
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
  if (nextUrl.pathname.startsWith('/auth') && !authCookie) {
    if (org) {
      const redirect = NextResponse.redirect(new URL(`/`, nextUrl.href));
      redirect.cookies.set('org', org, {
        ...(areCookiesSecured()
          ? {
              path: '/',
              secure: true,
              httpOnly: true,
              sameSite: false,
              domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
            }
          : {}),
        expires: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
      });
      return redirect;
    }
    return topResponse;
  }
  try {
    if (org) {
      const { id, reason } = await (
        await internalFetch('/user/join-org', {
          body: JSON.stringify({
            org,
          }),
          method: 'POST',
          // joining doesn't depend on the selected org, and a stale one
          // would be refused
          headers: { showorg: '' },
        })
      ).json();
      // An invite that joined nothing says why (InviteNotice) instead of
      // landing on the calendar in silence.
      const redirect = NextResponse.redirect(
        new URL(
          INVITE_REFUSALS.includes(reason)
            ? `/?invite=${reason}`
            : `/?added=true`,
          nextUrl.href
        )
      );
      if (id) {
        redirect.cookies.set('showorg', id, {
          ...(areCookiesSecured()
            ? {
                path: '/',
                secure: true,
                httpOnly: true,
                sameSite: false,
                domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
              }
            : {}),
          expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
        });
      }
      return redirect;
    }
    if (nextUrl.pathname === '/') {
      const home = new URL(
        !!process.env.IS_GENERAL
          ? `/launches?now=${Date.now()}`
          : `/analytics`,
        nextUrl.href
      );
      // the notices the join above hands on
      const invite = nextUrl.searchParams.get('invite');
      if (invite && INVITE_REFUSALS.includes(invite)) {
        home.searchParams.set('invite', invite);
      }
      return NextResponse.redirect(home);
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