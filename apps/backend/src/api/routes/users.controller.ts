import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  Logger,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { Organization, User } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { PaymentService } from '@gitroom/nestjs-libraries/services/payment/payment.service';
import { StripeService } from '@gitroom/nestjs-libraries/services/stripe.service';
import { Response, Request } from 'express';
import { AuthService } from '@gitroom/backend/services/auth/auth.service';
import { AuthService as AuthChecker } from '@gitroom/helpers/auth/auth.service';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import { getCookieUrlFromDomain } from '@gitroom/helpers/subdomain/subdomain.management';
import {
  pricing,
  trialWindow,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { ApiTags } from '@nestjs/swagger';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';
import { UserDetailDto } from '@gitroom/nestjs-libraries/dtos/users/user.details.dto';
import { EmailNotificationsDto } from '@gitroom/nestjs-libraries/dtos/users/email-notifications.dto';
import { TimezoneDto } from '@gitroom/nestjs-libraries/dtos/users/timezone.dto';
import { ProductNewsDto } from '@gitroom/nestjs-libraries/dtos/users/product-news.dto';
import { ReviewAskDto } from '@gitroom/nestjs-libraries/dtos/users/review-ask.dto';
import { ChangePasswordDto } from '@gitroom/nestjs-libraries/dtos/users/change.password.dto';
import { RequestEmailChangeDto } from '@gitroom/nestjs-libraries/dtos/users/request.email.change.dto';
import { ConfirmEmailChangeDto } from '@gitroom/nestjs-libraries/dtos/users/confirm.email.change.dto';
import { DeleteAccountDto } from '@gitroom/nestjs-libraries/dtos/users/delete.account.dto';
import { SameOriginGuard } from '@gitroom/backend/services/auth/same-origin.guard';
import { AbuseGuardService } from '@gitroom/nestjs-libraries/services/abuse-guard.service';
import {
  isLinkableProvider,
  oauthLinkNonceFromState,
} from '@gitroom/helpers/auth/account-security';
import { HttpForbiddenException } from '@gitroom/nestjs-libraries/services/exception.filter';
import { ClientIp } from '@gitroom/nestjs-libraries/user/client.ip';
import { Throttle } from '@nestjs/throttler';
import { ThrottlerRealIpGuard } from '@gitroom/nestjs-libraries/throttler/throttler.provider';
import { UserAgent } from '@gitroom/nestjs-libraries/user/user.agent';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { TrackService } from '@gitroom/nestjs-libraries/track/track.service';
import { adsConsent } from '@gitroom/nestjs-libraries/track/track.cookies';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import { areCookiesSecured } from '@gitroom/helpers/utils/cookies.secured';

@ApiTags('User')
@Controller('/user')
export class UsersController {
  constructor(
    private _subscriptionService: SubscriptionService,
    private _paymentService: PaymentService,
    // Stripe-only reads (the discount banner, a refused renewal, the
    // founding fee) have no counterpart on other providers.
    private _stripeService: StripeService,
    private _authService: AuthService,
    private _orgService: OrganizationService,
    private _userService: UsersService,
    private _trackService: TrackService,
    private _abuseGuardService: AbuseGuardService
  ) {}

  @Get('/self')
  async getSelf(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Req() req: Request
  ) {
    if (!organization) {
      throw new HttpForbiddenException();
    }

    // Deferred founding purchase: charge the founding fee once the 7-day window closes even
    // if the user never opens FinishTrial (that overlay was the only caller).
    // Early-returns inside settle when nothing is owed; idempotent when due.
    // @ts-ignore
    if (isBillingEnabled() && organization?.subscription?.isLifetime) {
      try {
        await this._stripeService.settleFoundingLifetimeAfterTrial(
          organization.id
        );
      } catch (err) {}
    }

    // Lock-until-paid: deferred founding fee still owed after the trial window
    // closes. Mid-trial failures keep DB isTrailing set; after the window,
    // middleware-derived isTrailing is false — this flag keeps founding locks
    // and the Billing strip honest until settle succeeds.
    let lifetimePaymentPending = false;
    // @ts-ignore
    if (isBillingEnabled() && organization?.subscription?.isLifetime) {
      try {
        const owed = await this._stripeService.isDeferredFoundingFeeOwed(
          organization.id
        );
        lifetimePaymentPending =
          owed && !trialWindow(organization.createdAt).open;
      } catch (err) {}
    }

    const impersonate = req.cookies.impersonate || req.headers.impersonate;
    const { password: _password, ...safeUser } = user as User & {
      password?: string | null;
    };
    void _password;
    // @ts-ignore
    return {
      ...safeUser,
      orgId: organization.id,
      // Billing off: the top tier's own number, which the UI renders as
      // "Unlimited" (10000 was shown as a literal 10000).
      totalChannels: !isBillingEnabled()
        ? pricing.ULTIMATE.channel
        : // @ts-ignore
          organization?.subscription?.totalChannels || pricing.FREE.channel,
      // Self-host / billing off: everything is open, so the top sellable tier,
      // whatever Subscription row the database still holds. A row left from a
      // time billing was on (or from testing) used to win here and put a paid
      // tier's feature locks and the founding chip on an instance that sells
      // nothing — the same reason totalChannels and isTrailing ignore it.
      tier: !isBillingEnabled()
        ? 'ULTIMATE'
        : // @ts-ignore
          organization?.subscription?.subscriptionTier || 'FREE',
      // @ts-ignore
      role: organization?.users[0]?.role,
      isLifetime:
        // @ts-ignore
        isBillingEnabled() && !!organization?.subscription?.isLifetime,
      admin: !!user.isSuperAdmin,
      impersonate: !!impersonate,
      isTrailing: !isBillingEnabled()
        ? false
        : organization?.isTrailing,
      lifetimePaymentPending,
      // Billing off: no trial to offer and no subscription to have ended.
      allowTrial: isBillingEnabled() && !!organization?.allowTrial,
      streakSince: organization?.streakSince || null,
      // Paid-then-cancelled: Subscription row is hard-deleted, so cancel day
      // lives on the org. Active cancel-at-period-end still has cancelAt on
      // the subscription include when present.
      // @ts-ignore
      subscriptionEndedAt: !isBillingEnabled()
        ? null
        : // @ts-ignore
          organization?.subscriptionEndedAt ||
          // @ts-ignore
          organization?.subscription?.cancelAt ||
          null,
      // Whether Stripe holds a customer for this organization, so Billing can
      // show past invoices after a plan has lapsed.
      hasBillingCustomer:
        isBillingEnabled() && !!organization?.paymentId?.startsWith('cus_'),
      publicApi:
        // @ts-ignore
        organization?.users[0]?.role === 'SUPERADMIN' ||
        // @ts-ignore
        organization?.users[0]?.role === 'ADMIN'
          ? organization?.apiKey
          : '',
      orgName: organization.name,
    };
  }

  @Get('/personal')
  async getPersonalInformation(@GetUserFromRequest() user: User) {
    return this._userService.getPersonal(user.id);
  }

  @Get('/impersonate')
  async getImpersonate(
    @GetUserFromRequest() user: User,
    @Query('name') name: string
  ) {
    if (!user.isSuperAdmin) {
      throw new HttpException('Unauthorized', 400);
    }

    return this._userService.getImpersonateUser(name);
  }

  @Post('/impersonate')
  async setImpersonate(
    @GetUserFromRequest() user: User,
    @Body('id') id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) response: Response
  ) {
    if (!user.isSuperAdmin) {
      throw new HttpException('Unauthorized', 400);
    }

    // The only record of who acted inside whose account. While impersonating,
    // `user` is the account being impersonated, so the admin comes from the
    // token. An empty id is "stop impersonating".
    Logger.warn(
      `admin ${this.getRequestUserId(req) || user.id} ${
        id ? `started impersonating user-organization ${id}` : 'stopped impersonating'
      }`,
      'Impersonation'
    );

    response.cookie('impersonate', id, {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
    });

    if (!areCookiesSecured()) {
      response.header('impersonate', id);
    }
  }

  @Post('/switch')
  async switchUser(
    @GetUserFromRequest() user: User,
    @Body('id') id: string,
    @Req() req: Request
  ) {
    if (!user.isSuperAdmin) {
      throw new HttpException('Unauthorized', 400);
    }

    // `user` is the impersonated account, so the admin id comes from the token.
    // Require an active impersonation session and never allow the admin's own
    // account in the swap — either would trade away the admin's login.
    const adminId = this.getRequestUserId(req);
    if (
      !id ||
      !adminId ||
      id === user.id ||
      adminId === user.id ||
      adminId === id
    ) {
      throw new HttpException('Invalid user to switch to', 400);
    }

    const { kept, switched } = await this._userService.switchUser(
      user.id,
      id,
      adminId
    );

    await this._paymentService.syncCustomerEmailsAfterSwitch([kept, switched]);

    return { success: true };
  }

  private getRequestUserId(req: Request): string | null {
    try {
      // The same token the auth middleware signed the request in with.
      const auth = req.cookies?.auth || (req.headers.auth as string);
      const payload = AuthChecker.verifyJWT(auth) as { id?: string } | null;
      return payload?.id || null;
    } catch {
      return null;
    }
  }

  @Post('/personal')
  @UseGuards(SameOriginGuard)
  async changePersonal(
    @GetUserFromRequest() user: User,
    @Body() body: UserDetailDto
  ) {
    return this._userService.changePersonal(user.id, body);
  }

  @Get('/identities')
  async getIdentities(@GetUserFromRequest() user: User) {
    return this._userService.getIdentities(user.id);
  }

  @Post('/identities/:provider/link')
  @UseGuards(SameOriginGuard)
  async linkIdentity(
    @GetUserFromRequest() user: User,
    @Param('provider') provider: string,
    @Req() req: Request,
    @Res({ passthrough: true }) response: Response,
    @ClientIp() ip: string
  ) {
    this.assertNotImpersonating(req);
    if (!isLinkableProvider(provider)) {
      throw new HttpException('Unknown provider', 400);
    }
    await this.assertAbuse('identity_link', user.email, ip);

    const state = `link-${makeId(16)}`;
    const nonce = oauthLinkNonceFromState(state);
    if (!nonce) {
      throw new HttpException('Could not start the link session', 400);
    }
    const ticket = this._authService.oauthLinkTicket(user.id, nonce);
    response.cookie('oauth_state', state, {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      expires: new Date(Date.now() + 1000 * 60 * 10),
    });
    response.cookie('oauth_link_user', ticket, {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      expires: new Date(Date.now() + 1000 * 60 * 10),
    });

    const url = await this._authService.oauthLink(provider, { state });
    return { url };
  }

  @Delete('/identities/:provider')
  @UseGuards(SameOriginGuard)
  async unlinkIdentity(
    @GetUserFromRequest() user: User,
    @Param('provider') provider: string,
    @Req() req: Request,
    @ClientIp() ip: string
  ) {
    this.assertNotImpersonating(req);
    await this.assertAbuse('identity_link', user.email, ip);
    return this._userService.unlinkIdentity(user.id, provider);
  }

  @Post('/password')
  @UseGuards(SameOriginGuard)
  async changePassword(
    @GetUserFromRequest() user: User,
    @Body() body: ChangePasswordDto,
    @Req() req: Request,
    @ClientIp() ip: string,
    @Res({ passthrough: true }) response: Response
  ) {
    this.assertNotImpersonating(req);
    await this.assertAbuse('password_change', user.email, ip);
    const result = await this._userService.changePassword(
      user.id,
      body,
      this.isStepUp(req, user.id)
    );
    // A new password ends every session signed until now, this browser's
    // too. "Other sessions were signed out", the screen says: this one is
    // handed a new session, as after signing out of all devices.
    if ('changed' in result) {
      this.setAuthCookie(response, await this._authService.jwt(user));
    }
    return result;
  }

  // "Sign out of all devices": every session signed until now stops working,
  // as after a password change, and this browser is handed a new one so it
  // stays signed in. Workspace API keys and the apps connected with OAuth
  // (MCP clients among them) are not sessions, and keep working.
  @Post('/logout-all')
  @UseGuards(SameOriginGuard)
  async logoutAll(
    @GetUserFromRequest() user: User,
    @Req() req: Request,
    @ClientIp() ip: string,
    @Res({ passthrough: true }) response: Response
  ) {
    // The session handed out below would be the impersonated account's.
    this.assertNotImpersonating(req);
    await this.assertAbuse('sign_out_all', user.email, ip);
    await this._userService.endSessions(user.id);
    // Signed after the write, so it is not refused like the ones before it
    this.setAuthCookie(response, await this._authService.jwt(user));
    return { signedOut: true };
  }

  @Post('/email/request')
  @UseGuards(SameOriginGuard)
  async requestEmailChange(
    @GetUserFromRequest() user: User,
    @Body() body: RequestEmailChangeDto,
    @Req() req: Request,
    @ClientIp() ip: string
  ) {
    this.assertNotImpersonating(req);
    await this.assertAbuse('email_change', user.email, ip);
    return this._userService.requestEmailChange(
      user.id,
      body.email,
      body.password,
      this.isStepUp(req, user.id)
    );
  }

  @Post('/email/confirm')
  @UseGuards(SameOriginGuard)
  async confirmEmailChange(
    @GetUserFromRequest() user: User,
    @Body() body: ConfirmEmailChangeDto,
    @Req() req: Request
  ) {
    this.assertNotImpersonating(req);
    const changed = await this._userService.confirmEmailChange(
      user.id,
      body.token
    );
    // Receipts and payment reminders go to the Stripe customer's email, which
    // was the old address. The change is already made: a sync that fails is
    // logged, not answered.
    try {
      const updated = await this._userService.getUserById(user.id);
      if (updated) {
        await this._paymentService.syncCustomerEmailsAfterSwitch([
          { id: updated.id, email: updated.email },
        ]);
      }
    } catch (err) {
      Logger.error(
        `Could not move the billing email of ${user.id}: ${
          (err as Error)?.message || err
        }`
      );
    }
    return changed;
  }

  private assertNotImpersonating(req: Request) {
    const impersonate = req.cookies.impersonate || req.headers.impersonate;
    if (impersonate) {
      throw new HttpException(
        'This action is not allowed while impersonating',
        400
      );
    }
  }

  private isStepUp(req: Request, userId: string) {
    const token =
      (req.cookies?.stepup as string | undefined) ||
      (req.headers.stepup as string | undefined);
    return this._authService.isFreshOauth(token, userId);
  }

  private async assertAbuse(
    action:
      | 'password_change'
      | 'email_change'
      | 'identity_link'
      | 'sign_out_all',
    email: string,
    ip: string
  ) {
    const decision = await this._abuseGuardService.challenge({
      action,
      email,
      ip,
    });
    if (!decision.allow) {
      throw new HttpException('Too many requests, please try again later', 429);
    }
  }

  // As AuthController hands a session out at sign-in
  private setAuthCookie(response: Response, jwt: string) {
    response.cookie('auth', jwt, {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
    });

    if (!areCookiesSecured()) {
      response.header('auth', jwt);
    }
  }

  @Get('/email-notifications')
  async getEmailNotifications(@GetUserFromRequest() user: User) {
    return this._userService.getEmailNotifications(user.id);
  }

  @Post('/email-notifications')
  @UseGuards(SameOriginGuard)
  async updateEmailNotifications(
    @GetUserFromRequest() user: User,
    @Body() body: EmailNotificationsDto
  ) {
    return this._userService.updateEmailNotifications(user.id, body);
  }

  // Only the web app reads it, to show dates in this timezone
  @Post('/timezone')
  @UseGuards(SameOriginGuard)
  async updateTimezone(
    @GetUserFromRequest() user: User,
    @Body() body: TimezoneDto
  ) {
    return this._userService.updateTimezone(user.id, body);
  }

  @Get('/product-news')
  async getProductNews(@GetUserFromRequest() user: User) {
    return this._userService.getProductNews(user.email);
  }

  @Post('/product-news')
  @UseGuards(SameOriginGuard)
  async updateProductNews(
    @GetUserFromRequest() user: User,
    @Body() body: ProductNewsDto
  ) {
    return this._userService.updateProductNews(user.email, body);
  }

  // The banner above the calendar. Answers { show: false } while
  // REVIEW_ASK_URL is unset, and the POST then records nothing. The answer is
  // the person's own, so staff impersonating them cannot give it.
  @Get('/review-ask')
  async getReviewAsk(@GetUserFromRequest() user: User) {
    return this._userService.getReviewAsk(user.id);
  }

  @Post('/review-ask')
  @UseGuards(SameOriginGuard)
  async setReviewAsk(
    @GetUserFromRequest() user: User,
    @Body() body: ReviewAskDto,
    @Req() req: Request
  ) {
    this.assertNotImpersonating(req);
    return this._userService.setReviewAsk(user.id, body);
  }

  @Post('/api-key/rotate')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async rotateApiKey(@GetOrgFromRequest() organization: Organization) {
    // `{ id }`, as upstream answers: the screen reads the new key back from
    // /user/self, which shows it to admins only. The repository selects the
    // id alone, never the key or the rest of the organization row.
    return this._orgService.updateApiKey(organization.id);
  }

  @Get('/subscription')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async getSubscription(@GetOrgFromRequest() organization: Organization) {
    // Billing off: no subscription to report, whatever row is left.
    if (!isBillingEnabled()) {
      return { subscription: undefined };
    }

    const subscription = await this._paymentService.getSubscription(
      organization.id
    );

    if (!subscription) {
      return { subscription: undefined };
    }

    // Both facts live in Stripe and nowhere local, so without them the Billing
    // screen cannot tell that 50% off was accepted, or that the last renewal
    // was refused.
    const [discount, paymentFailed] = await Promise.all([
      this._stripeService.getActiveDiscount(organization.paymentId),
      this._stripeService.hasFailedPayment(organization.paymentId),
    ]);

    return { subscription, discount, paymentFailed };
  }

  @Get('/subscription/tiers')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async tiers() {
    return this._paymentService.getDefaultProvider('web').getPackages();
  }

  @Post('/join-org')
  async joinOrg(
    @GetUserFromRequest() user: User,
    @Body('org') org: string,
    @Req() req: Request,
    @Res({ passthrough: true }) response: Response
  ) {
    // The app posts this from the page (InviteJoin), so an impersonation the
    // browser holds would make the impersonated account join.
    this.assertNotImpersonating(req);

    // The same join as signing in with the invite: an emailed invite joins
    // only the account it was sent to, and a refused join is `id: null`.
    // Saying which refusal it was lets the app tell the person what to do
    // (sign in with the invited address, ask for a new invite, ...).
    response
      .status(200)
      .json(await this._authService.joinInviteLink(user, org));
  }

  // What the invite link names, for the question InviteJoin asks before it
  // posts /user/join-org: the workspace and the admin who made the link, or
  // why the join would refuse. A POST, as the join is, so the link stays out
  // of the address the request is logged under.
  @Post('/invite-preview')
  invitePreview(@GetUserFromRequest() user: User, @Body('org') org: string) {
    return this._authService.previewInviteLink(user, org);
  }

  @Get('/organizations')
  async getOrgs(@GetUserFromRequest() user: User) {
    // The organization switcher needs an id, a name and the member's role, and
    // that is all this returns. It used to hand back whole rows, so every
    // member — a USER included — received the public API key and Stripe
    // customer id of each organization they belong to, although /user/self
    // shows the key to admins only and the key acts as the organization's
    // super-admin on the public API.
    return (await this._orgService.getOrgsByUserId(user.id))
      .filter((f) => !f.users[0].disabled)
      .map(({ id, name, users }) => ({ id, name, users }));
  }

  @Post('/change-org')
  changeOrg(
    @Body('id') id: string,
    @Res({ passthrough: true }) response: Response
  ) {
    response.cookie('showorg', id, {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
    });

    if (!areCookiesSecured()) {
      response.header('showorg', id);
    }

    response.status(200).send();
  }

  // What deleting the account also does, for the confirmation: the
  // subscription it cancels, the team members it removes and a plan it leaves
  // renewing in an organization owned with someone else.
  @Get('/delete-account-info')
  getDeleteAccountInfo(@GetUserFromRequest() user: User) {
    return this._userService.getDeleteAccountInfo(user.id);
  }

  @Post('/delete-account')
  @UseGuards(SameOriginGuard)
  async deleteAccount(
    @GetUserFromRequest() user: User,
    @Body() body: DeleteAccountDto,
    @Req() req: Request,
    @Res({ passthrough: true }) response: Response
  ) {
    this.assertNotImpersonating(req);

    await this._userService.confirmDeleteAccount(
      user.id,
      body.email,
      body.password,
      this.isStepUp(req, user.id)
    );

    // Cancel billing before scrubbing the account — once the account is
    // deleted there is no way to retry a failed cancellation
    const ownedOrgs = await this._userService.getOrgsToDeleteForAccount(
      user.id
    );

    for (const org of ownedOrgs) {
      try {
        await this._paymentService.cancelAllSubscriptions(org.id);
      } catch (err) {
        console.log(err);
        throw new HttpException(
          'Could not cancel your subscription, please try again or contact support',
          400
        );
      }
    }

    await this._userService.deleteAccount(user.id);

    return this.logout(response);
  }

  @Post('/logout')
  logout(@Res({ passthrough: true }) response: Response) {
    response.header('logout', 'true');
    response.cookie('auth', '', {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      maxAge: -1,
      expires: new Date(0),
    });

    response.cookie('showorg', '', {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      maxAge: -1,
      expires: new Date(0),
    });

    response.cookie('impersonate', '', {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      maxAge: -1,
      expires: new Date(0),
    });

    response.status(200).send();
  }

  // Called by the app at most a few times per visit, and only while an ads
  // pixel is on; capped per client address, as /public/t is.
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 60, ttl: 3600000 } })
  @Post('/t')
  async trackEvent(
    @Res({ passthrough: true }) res: Response,
    @Req() req: Request,
    @GetUserFromRequest() user: User,
    @ClientIp() ip: string,
    @UserAgent() userAgent: string,
    @Body()
    body: {
      tt: TrackEnum;
      fbclid?: string;
      twclid?: string;
      li_fat_id?: string;
      ttclid?: string;
      additional: Record<string, any>;
      ads_consent?: string;
    }
  ) {
    // Without the visitor's yes to ads measurement nothing is sent and no
    // cookie is set, and with no id the browser pixels fire nothing either.
    // The ids an earlier yes kept are removed, as on /public/t.
    if (adsConsent(req, body) !== '1') {
      this._trackService.forget(req, res);
      res.status(200).json({});
      return;
    }

    const { eventId, identifiers } = this._trackService.identify(
      req,
      res,
      body
    );
    this._trackService
      .trackBrowserEvent({
        eventId,
        event: body?.tt,
        ip,
        userAgent,
        user,
        value: body?.additional?.value,
        currency: body?.additional?.currency,
        identifiers,
      })
      .catch(() => {});

    // the event's own id, for the browser pixels' copy of it
    res.status(200).json({
      track: eventId,
    });
  }
}
