import {
  HttpException,
  Injectable,
  Logger,
  NestMiddleware,
} from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { User } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';
import { getCookieUrlFromDomain } from '@gitroom/helpers/subdomain/subdomain.management';
import { HttpForbiddenException } from '@gitroom/nestjs-libraries/services/exception.filter';
import { MastraService } from '@gitroom/nestjs-libraries/chat/mastra.service';
import { areCookiesSecured } from '@gitroom/helpers/utils/cookies.secured';
import { effectiveIsTrailing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { setSentryUserContext } from '@gitroom/nestjs-libraries/sentry/initialize.sentry';
import {
  isSessionWriteAllowed,
  requestOriginOf,
} from '@gitroom/helpers/auth/same-origin';

export const removeAuth = (res: Response) => {
  res.cookie('auth', '', {
    domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
    ...(areCookiesSecured()
      ? {
          secure: true,
          httpOnly: true,
          sameSite: 'none',
        }
      : {}),
    expires: new Date(0),
    maxAge: -1,
  });
  res.header('logout', 'true');
};

// the selected org or impersonated user is gone: refuse the request instead
// of running it elsewhere, and let the app reload without the stale cookie
const refuseStaleSelection = (
  res: Response,
  cookie: 'showorg' | 'impersonate'
) => {
  res.cookie(cookie, '', {
    domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
    ...(areCookiesSecured()
      ? {
          secure: true,
          httpOnly: true,
          sameSite: 'none',
        }
      : {}),
    expires: new Date(0),
    maxAge: -1,
  });
  res.header('reload', 'true');
  res.status(403).send();
};

// How long a session is good for, as sign-in signs it (SESSION_LIFETIME in
// auth.service.ts) and as long as the cookie that carries it lives.
const SESSION_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;

// When the app's own address and FRONTEND_URL differ (a self-hosted install
// opened at another address), every change is refused and the operator needs
// to see why. Once a minute per address the request came from, so a page
// that keeps posting cannot flood the log.
const REFUSED_ORIGIN_LOG_MS = 60_000;
const refusedOriginLogged = new Map<string, number>();
const logRefusedOrigin = (req: Request) => {
  const received = requestOriginOf(req.headers);
  const now = Date.now();
  if (now - (refusedOriginLogged.get(received) || 0) < REFUSED_ORIGIN_LOG_MS) {
    return;
  }
  if (refusedOriginLogged.size >= 500) {
    refusedOriginLogged.clear();
  }
  refusedOriginLogged.set(received, now);
  let expected = 'not set';
  try {
    expected = new URL(process.env.FRONTEND_URL || '').origin;
  } catch {
    // stays 'not set'
  }
  Logger.warn(
    `Refused a ${req.method} signed in by the session cookie from origin ${received}; FRONTEND_URL is ${expected}. If that is where the app is opened, set FRONTEND_URL to the address in the browser.`,
    'AuthMiddleware'
  );
};

/**
 * `req.org.isTrailing` is the derived flag, not the stored one: every consumer
 * downstream (the X lock, trial-only video, the trial banner,
 * `/billing/is-trial-finished`) reads it, and none of them should have to know
 * about the clock. `effectiveIsTrailing` holds the rule.
 *
 * Both paths below go through it. Impersonation used to pass the raw flag,
 * so support opening an account whose seven days ran out long ago saw a trial
 * still running that the customer did not.
 */
@Injectable()
export class AuthMiddleware implements NestMiddleware {
  constructor(
    private _organizationService: OrganizationService,
    private _userService: UsersService
  ) {}
  async use(req: Request, res: Response, next: NextFunction) {
    // The browser's own (httpOnly) session first: a page can set the header,
    // so it never replaces the visitor's account. Clients without cookies
    // (server-side fetches, the /provider/ pages' ?loggedAuth=) send the header.
    const auth = req.cookies.auth || req.headers.auth;
    if (!auth) {
      throw new HttpForbiddenException();
    }
    // Before anything runs as the session: a change another site asked for
    // is refused here, on every authenticated route. A plain 403, not
    // HttpForbiddenException, which would sign the visitor out.
    if (!isSessionWriteAllowed(req)) {
      logRefusedOrigin(req);
      throw new HttpException('Invalid origin', 403);
    }
    try {
      // Verify the JWT signature only. Never trust authorization-relevant
      // claims (id, isSuperAdmin, activated) from the token body — always
      // re-resolve the user from the database using the id.
      const payload = AuthService.verifyJWT(auth) as
        | (User & {
            purpose?: string;
            expires?: string;
            iat?: number;
            exp?: number;
          })
        | null;
      const orgHeader = req.cookies.showorg || req.headers.showorg;

      // Only a session authenticates. Reset and activation links are signed
      // with the same key and carry a `purpose` (reset links from before that
      // carry `expires`), and both used to pass here as a session that never
      // expired — found in browser history or a mail scanner's log, pasted
      // into the cookie.
      if (
        !payload?.id ||
        typeof payload.id !== 'string' ||
        payload.purpose ||
        payload.expires
      ) {
        throw new HttpForbiddenException();
      }

      // An activation link from before those links carried a purpose is the
      // account's row as it was at sign-up: `activated: false`, and no `exp`,
      // like every token signed before sessions had a lifetime. Once the
      // account is activated the row below lets it through, so it is refused
      // by its shape. Sessions signed before v3.6.0 carry the row's
      // `activated` value at signing time, and no sign-in handed one out for
      // an account that was not activated; those from before 2024-06 carry
      // no `activated` key at all. Every session signed since carries `exp`.
      // So no session is refused here.
      if (payload.activated === false && payload.exp === undefined) {
        throw new HttpForbiddenException();
      }

      // A session signed before sessions had a lifetime has no `exp`, so
      // nothing ended it. It lasts as long as one signed now: a year from
      // when it was signed. `jsonwebtoken` writes `iat` into every token it
      // signs, so a session without one was not signed by any sign-in.
      if (
        payload.exp === undefined &&
        (typeof payload.iat !== 'number' ||
          payload.iat * 1000 < Date.now() - SESSION_LIFETIME_MS)
      ) {
        throw new HttpForbiddenException();
      }

      let user = (await this._userService.getUserById(payload.id)) as User | null;

      if (!user) {
        throw new HttpForbiddenException();
      }

      if (!user.activated) {
        throw new HttpForbiddenException();
      }

      // Signed before the password last changed. A reset ends every session
      // that existed, including one somebody else was holding. `iat` is in
      // seconds; `sessionsNotBefore` is stored rounded down to one.
      if (AuthService.issuedBefore(payload, user.sessionsNotBefore)) {
        throw new HttpForbiddenException();
      }

      const impersonate = req.cookies.impersonate || req.headers.impersonate;
      if (user?.isSuperAdmin && impersonate) {
        const loadImpersonate = await this._organizationService.getUserOrg(
          impersonate
        );

        if (loadImpersonate) {
          user = loadImpersonate.user;
          user.isSuperAdmin = true;
          delete user.password;

          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-expect-error
          req.user = user;

          // @ts-ignore
          loadImpersonate.organization.users =
            loadImpersonate.organization.users.filter(
              (f) => f.userId === user.id
            );
          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-expect-error
          req.org = {
            ...loadImpersonate.organization,
            isTrailing: effectiveIsTrailing(loadImpersonate.organization),
          };

          setSentryUserContext({
            userId: user.id,
            email: user.email,
            orgId: loadImpersonate.organization.id,
            paymentId: loadImpersonate.organization.paymentId,
          });
          next();
          return;
        }

        refuseStaleSelection(res, 'impersonate');
        return;
      }

      delete user.password;
      const organization = (
        await this._organizationService.getOrgsByUserId(user.id)
      ).filter((f) => !f.users[0].disabled);
      const selectedOrg = orgHeader
        ? organization.find((org) => org.id === orgHeader)
        : undefined;

      if (orgHeader && !selectedOrg) {
        refuseStaleSelection(res, 'showorg');
        return;
      }

      const setOrg =
        selectedOrg ||
        organization.find((org) => org.subscription) ||
        organization[0];

      if (!setOrg) {
        throw new HttpForbiddenException();
      }

      if (!setOrg.apiKey) {
        await this._organizationService.updateApiKey(setOrg.id);
      }

      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-expect-error
      req.user = user;

      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-expect-error
      req.org = {
        ...setOrg,
        isTrailing: effectiveIsTrailing(setOrg),
      };

      // Not on the impersonation path above: support opening an account is
      // not its owner coming back. Not awaited, so a failed write never turns
      // into a 403.
      this._userService.markOnline(user).catch(() => {});

      setSentryUserContext({
        userId: user.id,
        email: user.email,
        orgId: setOrg.id,
        paymentId: setOrg.paymentId,
      });
    } catch (err) {
      throw new HttpForbiddenException();
    }
    next();
  }
}
