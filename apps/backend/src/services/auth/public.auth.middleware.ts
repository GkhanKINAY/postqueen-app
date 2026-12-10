import { HttpStatus, Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { Organization } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { OAuthService } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service';
import { HttpForbiddenException } from '@gitroom/nestjs-libraries/services/exception.filter';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import { setSentryUserContext } from '@gitroom/nestjs-libraries/sentry/initialize.sentry';

@Injectable()
export class PublicAuthMiddleware implements NestMiddleware {
  constructor(
    private _organizationService: OrganizationService,
    private _oauthService: OAuthService
  ) {}

  private setOrg(req: Request, org: Organization, isOAuthApp: boolean) {
    // @ts-ignore
    req.org = { ...org, users: [{ role: 'SUPERADMIN' }] };
    // Read by SuperAdminGuard: an OAuth app never counts as a superadmin
    // caller, and the organization it authenticated as is the one the guard
    // authorizes (nothing else may replace it later in the request)
    // @ts-ignore
    req.isOAuthApp = isOAuthApp;
    // @ts-ignore
    req.authOrgId = org.id;
  }

  async use(req: Request, res: Response, next: NextFunction) {
    const auth = (
      ((req.headers.authorization || req.headers.Authorization) as string) || ''
    ).replace(/^Bearer\s+/i, '');
    if (!auth) {
      res.status(HttpStatus.UNAUTHORIZED).json({ msg: 'No API Key found' });
      return;
    }
    try {
      let org: Organization & { subscription?: unknown };
      const isOAuthApp = auth.startsWith('pos_');

      if (isOAuthApp) {
        const grant = await this._oauthService.getOAuthGrant(auth);
        if (!('authorization' in grant)) {
          // A grant whose approver is no longer an admin works again once
          // an admin approves the app; say so instead of "invalid".
          res.status(HttpStatus.UNAUTHORIZED).json({
            msg:
              grant.refused === 'not_admin'
                ? 'A workspace admin needs to approve this app again'
                : 'Invalid OAuth token',
          });
          return;
        }
        const { authorization } = grant;

        org = authorization.organization;
        // The user who approved the OAuth app, so /me can say who is connected
        // @ts-ignore
        req.oauthUserId = authorization.userId;
      } else {
        org = await this._organizationService.getOrgByApiKey(auth);
        if (!org) {
          res
            .status(HttpStatus.UNAUTHORIZED)
            .json({ msg: 'Invalid API key' });
          return;
        }
      }

      if (isBillingEnabled() && !org.subscription) {
        res
          .status(HttpStatus.UNAUTHORIZED)
          .json({ msg: 'No subscription found' });
        return;
      }

      this.setOrg(req, org, isOAuthApp);
    } catch (err) {
      throw new HttpForbiddenException();
    }

    setSentryUserContext({
      // @ts-ignore
      orgId: req.org.id,
      // @ts-ignore
      paymentId: req.org.paymentId,
    });
    next();
  }
}
