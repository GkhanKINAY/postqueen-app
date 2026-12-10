import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes, randomInt } from 'crypto';
import {
  OtpPurpose,
  Provider,
  User,
} from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import {
  CreateOrgUserDto,
  SIGNUP_AD_KEYS,
  SignupAttributionDto,
} from '@gitroom/nestjs-libraries/dtos/auth/create.org.user.dto';
import { LoginUserDto } from '@gitroom/nestjs-libraries/dtos/auth/login.user.dto';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';
import {
  InviteRefusal,
  OrganizationService,
} from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { AuthService as AuthChecker } from '@gitroom/helpers/auth/auth.service';
import { AuthProviderManager } from '@gitroom/backend/services/auth/providers/providers.manager';
import dayjs from 'dayjs';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { ForgotReturnPasswordDto } from '@gitroom/nestjs-libraries/dtos/auth/forgot-return.password.dto';
import { EmailService } from '@gitroom/nestjs-libraries/services/email.service';
import { emailContent } from '@gitroom/nestjs-libraries/emails/email.content';
import { NewsletterService } from '@gitroom/nestjs-libraries/newsletter/newsletter.service';
import { isProductNewsEnabled } from '@gitroom/helpers/utils/product.news.enabled';
import { OtpService } from '@gitroom/nestjs-libraries/database/prisma/otp/otp.service';
import { AbuseGuardService } from '@gitroom/nestjs-libraries/services/abuse-guard.service';
import { isEmailActivationRequired } from '@gitroom/helpers/utils/activation.required';
import { isWalletLoginEnabled } from '@gitroom/helpers/utils/wallet.login';
import { areCookiesSecured } from '@gitroom/helpers/utils/cookies.secured';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { TrackService } from '@gitroom/nestjs-libraries/track/track.service';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import {
  existingAccountForEmail,
  findExistingOauthUser,
  provesAccountEmail,
  shouldBlockLocalRegister,
  shouldCompleteOauthWithoutOrgForm,
} from '@gitroom/backend/services/auth/oauth-local-link';
import {
  emailsMatch,
  hasPasswordHash,
  oauthLinkTicketMatchesState,
  oauthWorkspaceName,
  UNVERIFIED_PROVIDER_EMAIL,
} from '@gitroom/helpers/auth/account-security';

// A session lasts as long as the cookie that carries it (one year, set in
// auth.controller). Before this no token had an expiry at all, so a copied
// session was good forever.
const SESSION_LIFETIME = '365d';
const ACTIVATION_LIFETIME = '7d';
const RESET_LIFETIME = '20m';

// Compared against when there is no password to compare with, so a login for
// an unknown address costs the same bcrypt round as a wrong password and the
// response time no longer says which addresses exist. Made on first use:
// hashing at import would put a bcrypt round in every process's boot.
let dummyPasswordHash: Promise<string> | undefined;
const passwordHashToCompare = async (hash?: string | null) =>
  hash ||
  (dummyPasswordHash ??= AuthChecker.hashPasswordAsync(
    randomBytes(16).toString('hex'),
  ));

// A team invite opened while logged out, as `getOrgFromCookie` reads it from
// the `org` cookie. `email` is the address an emailed invite was sent to; a
// copied invite link carries none. `invitedBy` is the admin who made it,
// absent from a link made before links named one.
type InviteToOrg =
  | boolean
  | {
      orgId: string;
      role: 'USER' | 'ADMIN';
      id: string;
      email?: string;
      timeLimit?: string;
      invitedBy?: string;
    };

// Why a signed-in visit to an invite link joined nobody (joinInviteLink):
// the workspace's own refusals, `expired` among them for a link that is no
// longer valid or not an invite at all, and an emailed invite opened by
// another account.
export type InviteLinkRefusal = InviteRefusal | 'other_email';

@Injectable()
export class AuthService {
  private readonly _logger = new Logger(AuthService.name);

  constructor(
    private _userService: UsersService,
    private _organizationService: OrganizationService,
    private _notificationService: NotificationService,
    private _emailService: EmailService,
    private _providerManager: AuthProviderManager,
    private _otpService: OtpService,
    private _abuseGuardService: AbuseGuardService,
    private _trackService: TrackService,
  ) {}

  // Passwordless email-code login (cloud). Kept behind PASSWORDLESS_LOGIN so
  // self-hosters keep the email+password + OAuth flow unchanged.
  private otpCode() {
    return randomInt(0, 1_000_000).toString().padStart(6, '0');
  }

  async requestOtp(email: string, ip: string, captchaToken?: string) {
    if (!this._emailService.hasProvider()) {
      throw new Error('Email delivery is not configured');
    }

    email = email.toLowerCase();

    const decision = await this._abuseGuardService.challenge({
      action: 'otp_request',
      ip,
      email,
      captchaToken,
    });
    if (!decision.allow) {
      throw new Error(
        decision.reason === 'rate_limited'
          ? 'Too many requests, please try again later'
          : decision.reason === 'captcha_failed'
          ? "We couldn't check the verification, please try again"
          : 'Please complete the verification and try again',
      );
    }

    const code = this.otpCode();

    await this._otpService.invalidateActive(email, OtpPurpose.LOGIN);
    await this._otpService.create({
      email,
      codeHash: await AuthChecker.hashPasswordAsync(code),
      purpose: OtpPurpose.LOGIN,
      expiresAt: dayjs().add(10, 'minutes').toDate(),
      ip,
    });

    // Sent here rather than queued: someone is waiting on the sign-in page
    // for it, and every request sends, account or not.
    await this._emailService.sendEmailSync(
      email,
      'Your PostQueen sign-in code',
      emailContent({
        stream: 'account',
        category: 'Sign-in',
        preheader: `Use it within 10 minutes to sign in as ${email}.`,
        tone: 'brand',
        icon: 'key',
        title: 'Your sign-in code',
        lead: `Enter this code on the PostQueen sign-in page to continue as **${email}**.`,
        blocks: [
          { type: 'code', code, note: 'Expires in 10 minutes' },
          {
            type: 'note',
            text: 'Didn’t ask for a code? You can ignore this email. Your account stays as it is.',
          },
        ],
        footer: 'security',
      }),
    );

    // Never reveal whether the email maps to an existing account.
    return { sent: true };
  }

  async verifyOtp(
    email: string,
    code: string,
    ip: string,
    userAgent: string,
    addToOrg?: InviteToOrg,
    pixel?: ReturnType<TrackService['identify']>,
  ) {
    email = email.toLowerCase();

    // Rate limiting only — the captcha is solved when the code is requested,
    // and its token is single-use so none exists by this point. Guessing the
    // code is separately capped at 5 attempts below.
    const decision = await this._abuseGuardService.challenge({
      action: 'otp_verify',
      ip,
      email,
    });
    if (!decision.allow) {
      throw new Error(
        decision.reason === 'rate_limited'
          ? 'Too many attempts, please try again later'
          : 'Verification blocked, please request a new code',
      );
    }

    const record = await this._otpService.getLatestActive(
      email,
      OtpPurpose.LOGIN,
    );

    if (!record || dayjs(record.expiresAt).isBefore(dayjs())) {
      throw new Error('Invalid or expired code');
    }

    if (record.attempts >= 5) {
      await this._otpService.consume(record.id);
      throw new Error('Too many attempts, request a new code');
    }

    if (!(await AuthChecker.comparePasswordAsync(code, record.codeHash))) {
      await this._otpService.incrementAttempts(record.id);
      throw new Error('Invalid or expired code');
    }

    await this._otpService.consume(record.id);
    // The guard's daily count is of wrong codes, not of sign-ins.
    await this._abuseGuardService.succeeded({ action: 'otp_verify', ip, email });

    const local = await this._userService.getUserByEmail(email);
    let user: User | null = existingAccountForEmail(
      local,
      local ?? (await this._userService.getUserByEmailAnyProvider(email)),
    );
    let isNew = false;

    if (!user) {
      // Only the account-creation branch is gated; an existing user signing in
      // never reaches it. Without this the flag was cosmetic — the signup page
      // said registration was closed while this route happily created accounts.
      if (!(await this.canRegister(Provider.LOCAL))) {
        throw new Error('Registration is disabled');
      }

      const company = oauthWorkspaceName(email);
      const create = await this._organizationService.createOrgAndUser(
        {
          email,
          password: '',
          provider: Provider.LOCAL,
          company,
          datafast_visitor_id: '',
        },
        ip,
        userAgent,
      );

      user = create.users[0].user as User;
      isNew = true;
      this._track('register', email, '').catch(() => {});
      this.trackRegistration(user, ip, userAgent, pixel);
      await this.keepSignupVisit(user.id, undefined, pixel);
      await NewsletterService.registerAtSignup(email);
      await this.sendWelcome(email);
    }

    // The code proves ownership of the inbox, so the account is verified
    // and activated, and one nobody had proven before loses what someone
    // else could have set on it (proveEmail).
    const waitedOnActivation = !user.activated && !isNew;
    user = await this._userService.proveEmail(user, 'code');
    // An account made earlier that never followed its activation link is
    // ready from here; a new one had its welcome above.
    if (waitedOnActivation) {
      await NewsletterService.registerAtSignup(email);
      await this.sendWelcome(email);
    }

    const addedOrg = await this.joinInvitedOrg(user, addToOrg);

    return { addedOrg, jwt: await this.jwt(user), isNew };
  }
  async canRegister(provider: string) {
    if (
      process.env.DISABLE_REGISTRATION !== 'true' ||
      provider === Provider.GENERIC
    ) {
      return true;
    }

    return (await this._organizationService.getCount()) === 0;
  }

  async routeAuth(
    provider: Provider,
    body: CreateOrgUserDto | LoginUserDto,
    ip: string,
    userAgent: string,
    addToOrg?: InviteToOrg,
    pixel?: ReturnType<TrackService['identify']>,
  ) {
    if (provider === Provider.LOCAL) {
      if (process.env.DISALLOW_PLUS && body.email.includes('+')) {
        throw new Error('Email with plus sign is not allowed');
      }
      if (body instanceof CreateOrgUserDto) {
        body.email = body.email.toLowerCase();
      }
      const user = await this._userService.getUserByEmail(body.email);
      const loginUser =
        user && hasPasswordHash(user.password)
          ? user
          : await this._userService.getUserByEmailWithPassword(body.email);
      if (body instanceof CreateOrgUserDto) {
        const any = existingAccountForEmail(
          user,
          user ??
            (await this._userService.getUserByEmailAnyProvider(body.email)),
        );
        if (shouldBlockLocalRegister(any)) {
          throw new Error('Email already exists');
        }

        if (!(await this.canRegister(provider))) {
          throw new Error('Registration is disabled');
        }

        const create = await this._organizationService.createOrgAndUser(
          body,
          ip,
          userAgent,
        );

        this.trackRegistration(create.users[0].user, ip, userAgent, pixel);
        await this.keepSignupVisit(
          create.users[0].user.id,
          body.attribution,
          pixel,
        );

        const addedOrg = await this.joinInvitedOrg(
          create.users[0].user,
          addToOrg,
        );

        const obj = { addedOrg, jwt: await this.jwt(create.users[0].user) };
        // The account is already activated when this install does not gate on
        // it, so the link would point at a no-op. Sending it anyway told the
        // user to do something that does not exist and spent sender reputation
        // on an address nothing else needs to reach yet. The same condition
        // the row (createOrgAndUser) and the response (/auth/register) use:
        // with no email provider nothing waits on the link.
        if (isEmailActivationRequired() && this._emailService.hasProvider()) {
          // Sent here rather than queued: the next screen asks for it.
          await this._emailService.sendEmailSync(
            body.email,
            'Activate your PostQueen account',
            this.activationEmail(create.users[0].user),
          );
        } else {
          // Ready to use now; with activation, the welcome waits for it.
          await NewsletterService.registerAtSignup(body.email);
          await this.sendWelcome(body.email);
        }
        return obj;
      }

      // Always one bcrypt round, whether or not the address exists: skipping
      // it for an unknown address answered in ~1 ms instead of ~100 ms.
      const passwordMatches = await AuthChecker.comparePasswordAsync(
        body.password,
        await passwordHashToCompare(loginUser?.password),
      );
      if (!hasPasswordHash(loginUser?.password) || !passwordMatches) {
        throw new Error('Invalid user name or password');
      }

      // Before the activation gate on purpose: a new account made through an
      // invite is a member while still unactivated, and an existing one is
      // the same. Activation is still needed to use it: the throw below and
      // the auth middleware keep an unactivated user out.
      const addedOrg = await this.joinInvitedOrg(loginUser, addToOrg);

      if (!loginUser.activated) {
        throw new Error('User is not activated');
      }

      return { addedOrg, jwt: await this.jwt(loginUser) };
    }

    // A provider sign-in finishes on /auth/oauth/:provider/exists, which also
    // opens the account for Google and Apple. All that is left for these
    // routes is the company form the other providers come back to, and that
    // form registers: a provider on the login form, or Google or Apple on the
    // register form, is never one of our own clients.
    if (
      !(body instanceof CreateOrgUserDto) ||
      shouldCompleteOauthWithoutOrgForm(provider)
    ) {
      throw new Error('Invalid provider token');
    }

    const user = await this.loginOrRegisterProvider(
      provider,
      body as CreateOrgUserDto,
      ip,
      userAgent,
      pixel,
    );

    const addedOrg = await this.joinInvitedOrg(user, addToOrg);
    return { addedOrg, jwt: await this.jwt(user) };
  }

  /**
   * Joins the workspace an emailed invite opened while logged out was sent
   * for, on whichever path signs the person in. The join comes with the
   * sign-in, so it never fails it: an invite already used, a member already
   * there (409), a plan without team members or a database error signs the
   * person in to their own workspace as before.
   *
   * The invite rides in a cookie that lives two days, so on a shared browser
   * the next person to sign in would take someone else's invite. An emailed
   * invite therefore joins only the account with the address it was sent to.
   * A copied link names no one, so signing in joins nothing with it: the app
   * asks first, as it does for a signed-in visit (isLinkInvite).
   */
  async joinInvitedOrg(
    user: { id: string; email: string },
    addToOrg?: InviteToOrg,
  ) {
    if (this.isLinkInvite(addToOrg)) {
      return false as const;
    }
    const joined = await this.joinInvite(user, addToOrg);
    return typeof joined === 'string' ? (false as const) : joined;
  }

  /**
   * A copied invite link, which names no address. Signing in with one joins
   * nothing: the `org` cookie stays, and the first page after the sign-in
   * hands it to the app as `?join=` (proxy.ts), which asks before it joins
   * (InviteJoin, POST /user/join-org).
   */
  isLinkInvite(invite?: InviteToOrg) {
    return !!invite && typeof invite !== 'boolean' && !invite.email?.trim();
  }

  /**
   * What an invite link names, for the question the app asks before joining
   * with it (InviteJoin): the workspace and the admin who made the link
   * (getInvitePreview). A link that would join nobody names nothing: it says
   * why, as the join would, or answers empty where the join would have
   * nothing to tell either.
   */
  async previewInviteLink(
    user: { id: string; email: string },
    cookie?: string,
  ): Promise<
    { organization: string; inviter?: string } | { reason?: InviteLinkRefusal }
  > {
    const invite = this.getOrgFromCookie(cookie);
    if (!invite) {
      return { reason: 'expired' };
    }
    if (this.isInviteForAnotherAddress(user, invite)) {
      return { reason: 'other_email' };
    }
    const preview = await this._organizationService.getInvitePreview(
      user.id,
      invite,
    );
    return typeof preview === 'string' ? { reason: preview } : preview || {};
  }

  /**
   * The join the app asks about (InviteJoin posts it to /user/join-org), for
   * a signed-in visit to an invite link and for a copied link a sign-in left
   * unjoined. An emailed invite joins only the account it was sent to, as on
   * sign-in; a copied link joins whoever said yes. Answers the workspace it
   * joined, or why it joined none, for the app to say (InviteNotice).
   * `expired` is also a link that is not an invite at all. A refusal with
   * nothing to tell the person, such as a member already there or a
   * database error, has no reason, as before.
   */
  async joinInviteLink(
    user: { id: string; email: string },
    cookie?: string,
  ): Promise<{ id: string | null; reason?: InviteLinkRefusal }> {
    const invite = this.getOrgFromCookie(cookie);
    if (!invite) {
      return { id: null, reason: 'expired' };
    }
    const joined = await this.joinInvite(user, invite);
    if (typeof joined === 'string') {
      return { id: null, reason: joined };
    }
    return { id: joined ? joined.organizationId : null };
  }

  private async joinInvite(
    user: { id: string; email: string },
    addToOrg?: InviteToOrg,
  ) {
    if (!addToOrg || typeof addToOrg === 'boolean') {
      return false as const;
    }

    if (this.isInviteForAnotherAddress(user, addToOrg)) {
      this._logger.warn(
        `Invite to ${addToOrg.orgId} not joined: it was sent to another address`,
      );
      return 'other_email' as const;
    }

    try {
      return await this._organizationService.acceptInvite(user.id, addToOrg);
    } catch (err) {
      this._logger.warn(
        `Invite to ${addToOrg.orgId} not joined: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false as const;
    }
  }

  /** An emailed invite opened by an account with another address. */
  isInviteForAnotherAddress(
    user: { email: string },
    invite: { email?: string },
  ) {
    const invited = invite.email?.trim();
    return !!invited && !emailsMatch(invited, user.email || '');
  }

  public getOrgFromCookie(cookie?: string) {
    if (!cookie) {
      return false;
    }

    try {
      const getOrg: any = AuthChecker.verifyJWT(cookie);
      // Presence first, for the same reason as `forgotReturn`: `dayjs(undefined)`
      // is now, and `now.isBefore(now)` is false, so a token with no `timeLimit`
      // passed the window check instead of failing it.
      if (!getOrg?.orgId || !getOrg?.timeLimit) {
        return false;
      }
      // Only what inviteTeamMember signs: string ids and a role a member can
      // be given, never whatever else a token might carry.
      if (
        typeof getOrg.orgId !== 'string' ||
        typeof getOrg.id !== 'string' ||
        !['USER', 'ADMIN'].includes(getOrg.role) ||
        (getOrg.invitedBy !== undefined && typeof getOrg.invitedBy !== 'string')
      ) {
        return false;
      }
      if (dayjs(getOrg.timeLimit).isBefore(dayjs())) {
        return false;
      }

      return getOrg as {
        email: string;
        role: 'USER' | 'ADMIN';
        orgId: string;
        id: string;
        timeLimit: string;
        invitedBy?: string;
      };
    } catch (err) {
      return false;
    }
  }

  private oauthUserStore() {
    return {
      getUserByProvider: (providerId: string, name: string) =>
        this._userService.getUserByProvider(providerId, name as Provider),
      getUserByEmail: (email: string) =>
        this._userService.getUserByEmail(email),
      attachProviderId: (userId: string, providerId: string) =>
        this._userService.attachProviderId(userId, providerId),
      attachAppleProviderId: (userId: string, appleProviderId: string) =>
        this._userService.attachAppleProviderId(userId, appleProviderId),
      activateUser: (id: string) => this._userService.activateUser(id),
      proveEmail: (user: User, provider: 'GOOGLE' | 'APPLE') =>
        this._userService.proveEmail(user, provider),
      markEmailVerified: (id: string) =>
        this._userService.markEmailVerified(id),
    };
  }

  private async loginOrRegisterProvider(
    provider: Provider,
    body: CreateOrgUserDto,
    ip: string,
    userAgent: string,
    pixel?: ReturnType<TrackService['identify']>,
  ) {
    const providerInstance = this._providerManager.getProvider(provider);
    const providerToken = await this.loadProviderToken(
      provider,
      body.providerToken,
    );
    const providerUser = await providerInstance.getUser(providerToken);

    // Farcaster and the wallet answer a refusal with an empty identity rather
    // than none: an empty id names nobody, so it signs nobody in.
    if (!providerUser || !providerUser.id) {
      throw new Error('Invalid provider token');
    }

    const user = await findExistingOauthUser(
      provider,
      providerUser,
      this.oauthUserStore(),
    );
    if (user) {
      await this._userService.ensureIdentity(
        user.id,
        provider,
        providerUser.id,
      );
      await this.spendProviderToken(provider, body.providerToken);
      return user;
    }

    if (!(await this.canRegister(provider))) {
      throw new Error('Registration is disabled');
    }

    const create = await this._organizationService.createOrgAndUser(
      {
        company: body.company,
        email: providerUser.email,
        password: '',
        provider,
        providerId: providerUser.id,
        datafast_visitor_id: body.datafast_visitor_id,
      },
      ip,
      userAgent,
    );

    // Spent once the account exists, not before: a request that fails on the
    // way there leaves the form to be sent again with the same handle.
    await this.spendProviderToken(provider, body.providerToken);

    this._track('register', providerUser.email, body.datafast_visitor_id).catch(
      (err) => {},
    );

    this.trackRegistration(create.users[0].user, ip, userAgent, pixel);
    await this.keepSignupVisit(create.users[0].user.id, body.attribution, pixel);

    await NewsletterService.registerAtSignup(providerUser.email);
    await this.sendWelcome(providerUser.email);

    try {
      if (providerInstance?.postRegistration) {
        await providerInstance.postRegistration(providerToken, create.id);
      }
    } catch (err) {
      // Don't fail registration if postRegistration fails
    }

    return create.users[0].user;
  }

  // When the account still needs the company form, `checkExists` gives the
  // client a random handle for the provider token instead of the token, and
  // the form posts the handle back. So the only provider token that ever
  // signs anyone in is one this server got from its own code exchange. The
  // provider is part of the key, so a handle works for its own provider only.
  // The handle itself is stored as its sha256, like a connect link, so the
  // Redis keys alone sign nobody in.
  private providerTokenKey(provider: string, handle: string) {
    return `providerToken:${provider.toUpperCase()}:${createHash('sha256')
      .update(handle)
      .digest('hex')}`;
  }

  private async storeProviderToken(provider: string, token: string) {
    const handle = makeId(64);
    await ioRedis.set(
      this.providerTokenKey(provider, handle),
      token,
      'EX',
      3600,
    );
    return handle;
  }

  private async loadProviderToken(provider: string, handle: string) {
    // Only the shape `storeProviderToken` makes reaches Redis.
    const token = /^[A-Za-z0-9]{64}$/.test(String(handle ?? ''))
      ? await ioRedis.get(this.providerTokenKey(provider, handle))
      : null;
    if (!token) {
      throw new Error('Invalid provider token');
    }

    return token;
  }

  // Single use: deleted once the sign-in or the registration it was issued
  // for has gone through.
  private async spendProviderToken(provider: string, handle: string) {
    await ioRedis.del(this.providerTokenKey(provider, handle));
  }

  // The sign-up goes to the ads platforms from here, where the user (and the
  // email every platform matches with) exists, with the event id the browser
  // pixels get in the response. Only with the visitor's ids (`pixel`), which
  // the routes read only with the visitor's yes to ads measurement
  // (adsConsent): the sign-up form while a pixel is on (trackSignup), Google,
  // Apple and the emailed code while a platform is configured.
  private trackRegistration(
    user: User,
    ip: string,
    userAgent: string,
    pixel?: ReturnType<TrackService['identify']>,
  ) {
    if (!pixel) {
      return;
    }

    this._trackService
      .track({
        eventId: pixel.eventId,
        event: TrackEnum.CompleteRegistration,
        ip,
        userAgent,
        user,
        identifiers: pixel.identifiers,
      })
      .catch(() => {});
  }

  // What the sign-up knew of its visit (the form's attribution, the ids the
  // server read), kept for the checkout, which may run in another browser
  // (UsersService.keepSignupAttribution). The ad click and browser ids only
  // with the visitor's yes to ads measurement, which is when the routes read
  // the visitor (`pixel`), and only while an ads platform is configured to
  // send them to (TrackService.isEnabled): the sign-up form asks for the
  // visitor while a browser pixel is set up, which needs no server token.
  // Otherwise the form's own are left out too. Never fails the sign-up.
  private async keepSignupVisit(
    userId: string,
    attribution?: SignupAttributionDto,
    pixel?: ReturnType<TrackService['identify']>,
  ) {
    if (!attribution && !pixel) {
      return;
    }
    const measured = !!pixel && this._trackService.isEnabled();
    const visit =
      measured || !attribution
        ? attribution
        : (Object.fromEntries(
            Object.entries(attribution).filter(
              ([key]) => !(SIGNUP_AD_KEYS as readonly string[]).includes(key),
            ),
          ) as SignupAttributionDto);
    await this._userService
      .keepSignupAttribution(
        userId,
        visit,
        measured ? pixel.identifiers : undefined,
      )
      .catch((err) => this._logger.warn(`Sign-up attribution not kept: ${err}`));
  }

  private async _track(
    name: string,
    email: string,
    datafast_visitor_id: string,
  ) {
    if (email && datafast_visitor_id && process.env.DATAFAST_API_KEY) {
      try {
        await fetch('https://datafa.st/api/v1/goals', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.DATAFAST_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            datafast_visitor_id: datafast_visitor_id,
            name: name,
            metadata: {
              email,
            },
          }),
        });
      } catch (err) {}
    }
  }

  async forgot(email: string) {
    const user = await this._userService.getUserByEmailWithPassword(email);
    if (!user) {
      return false;
    }

    const resetValues = AuthChecker.signJWT(
      {
        id: user.id,
        purpose: 'reset',
        expires: dayjs().add(20, 'minutes').format('YYYY-MM-DD HH:mm:ss'),
      },
      { expiresIn: RESET_LIFETIME },
    );

    const link = `${process.env.FRONTEND_URL}/auth/forgot/${resetValues}`;
    // Queued, not sent here: /auth/forgot answers the same whether or not the
    // address has an account, and waiting on the email provider only when it
    // does would let the response time say which.
    await this._notificationService.sendEmail(
      user.email,
      'Reset your PostQueen password',
      emailContent({
        stream: 'account',
        category: 'Sign-in',
        preheader: 'Choose a new password. The link works for 20 minutes.',
        tone: 'brand',
        icon: 'lock',
        title: 'Reset your password',
        lead: `We got a request to reset the password for **${user.email}**. Choose a new one with the button below.`,
        blocks: [
          { type: 'button', link: { label: 'Choose a new password', url: link } },
          { type: 'fallback', url: link, note: 'It works for 20 minutes.' },
          {
            type: 'note',
            text: 'Didn’t ask for this? Ignore this email. Your password stays the same.',
          },
        ],
        footer: 'security',
      }),
    );
  }

  async forgotReturn(body: ForgotReturnPasswordDto) {
    let user: {
      id?: string;
      expires?: string;
      purpose?: string;
      iat?: number;
    };
    try {
      user = AuthChecker.verifyJWT(body.token) as typeof user;
    } catch {
      // Expired (reset links now carry `exp`) or not ours: the same answer as
      // a link past its 20 minutes, not a 500.
      return false;
    }

    // `expires` has to be *present*, not just in the future. `dayjs(undefined)`
    // is now, and `now.isBefore(now)` is false, so a token carrying no `expires`
    // at all sailed straight through the check below.
    //
    // That matters because every token this app signs uses the same key, a
    // session declares no purpose, and the session cookie is the whole User
    // row, which has an `id` and no `expires` and no expiry of its own. So any
    // place a session token leaked (a log line, a Referer header, the plaintext
    // `auth` response header under NOT_SECURED) it could be replayed here as a
    // password reset, forever. The token being signed is not the same as the
    // token being a reset token.
    if (!user?.id || typeof user.id !== 'string' || !user.expires) {
      return false;
    }

    // Only a reset link sets a password: a token minted for anything else,
    // or one that names no purpose, is refused. The last links sent without
    // a purpose are long past their 20 minutes.
    if (user.purpose !== 'reset') {
      return false;
    }

    if (dayjs(user.expires).isBefore(dayjs())) {
      return false;
    }

    // A link works once. The reset it makes moves `sessionsNotBefore` to now,
    // which ends this link and every other one sent before it, the same way
    // it ends the sessions signed before it. The check and the write are one
    // conditional update, so of two submits at the same moment only one lands.
    if (typeof user.iat !== 'number') {
      return false;
    }
    const reset = await this._userService.resetPassword(
      user.id,
      body.password,
      new Date(user.iat * 1000),
    );
    // The link went to the account's inbox, so the password set from it is
    // that inbox's own, and the account waits on no activation link. One
    // nobody had proven before also loses the sign-ins someone else could
    // have linked to it (proveEmail).
    if (reset) {
      const row = await this._userService.getUserById(user.id);
      if (row) {
        await this._userService.proveEmail(row, 'reset');
      }
    }
    return reset;
  }

  async activate(code: string, tracking: string) {
    let token: {
      id?: string;
      email?: string;
      activated?: boolean;
      purpose?: string;
    };
    try {
      token = AuthChecker.verifyJWT(code) as typeof token;
    } catch {
      // Expired, or not a token of ours. The page handles `{ can: false }`;
      // a throw here was a 500.
      return false;
    }

    // `purpose: 'activate'` since activation links stopped being sessions.
    // Links sent before that are the session token of an account that was not
    // activated yet, so a token without a purpose is honoured only in that
    // shape.
    const isActivation =
      token?.purpose === 'activate' ||
      (!token?.purpose && token?.activated === false);
    if (!token?.id || !isActivation) {
      return false;
    }

    const user = await this._userService.getUserById(token.id);
    if (!user || user.activated) {
      return false;
    }

    await this._userService.activateUser(user.id);
    await this._userService.markEmailVerified(user.id);
    user.activated = true;
    // The link may be opened in another browser than the sign-up's.
    const { datafast_visitor_id } =
      await this._userService.withSignupAttribution(user.id, {
        datafast_visitor_id: tracking,
      });
    this._track('register', user.email, datafast_visitor_id || '').catch(
      (err) => {},
    );
    await NewsletterService.registerAtSignup(user.email);
    await this.sendWelcome(user.email);
    // Signed from the row, not from the link, so none of the link's claims
    // end up in the session.
    return this.jwt(user);
  }

  async resendActivationEmail(email: string) {
    const user = await this._userService.getUserByEmail(email);

    if (!user) {
      throw new Error('User not found');
    }

    if (user.activated) {
      throw new Error('Account is already activated');
    }

    // Queued for the same reason as the reset email in forgot().
    await this._emailService.sendEmail(
      user.email,
      'Activate your PostQueen account',
      this.activationEmail(user),
      'top',
    );

    return true;
  }

  oauthLink(provider: string, query?: any) {
    if (provider.toUpperCase() === 'WALLET' && !isWalletLoginEnabled()) {
      throw new Error('Wallet login is disabled');
    }
    const providerInstance = this._providerManager.getProvider(provider);
    return providerInstance.generateLink(query);
  }

  isLinkOauthState(state?: string) {
    return !!state && state.startsWith('link-');
  }

  /** Signed cookie: userId + nonce from `link-${nonce}`. Not a raw user id. */
  oauthLinkTicket(userId: string, nonce: string) {
    return AuthChecker.signJWT(
      {
        id: userId,
        nonce,
        purpose: 'oauth_link',
        expires: dayjs().add(10, 'minutes').format('YYYY-MM-DD HH:mm:ss'),
      },
      { expiresIn: '10m' },
    );
  }

  readOauthLinkUser(ticket: string | undefined, state?: string) {
    if (!ticket) {
      return undefined;
    }
    try {
      const payload = AuthChecker.verifyJWT(ticket) as {
        id?: string;
        nonce?: string;
        purpose?: string;
        expires?: string;
      };
      if (
        payload?.purpose !== 'oauth_link' ||
        !payload.id ||
        !payload.nonce ||
        !payload.expires ||
        dayjs(payload.expires).isBefore(dayjs()) ||
        !oauthLinkTicketMatchesState(payload.nonce, state)
      ) {
        return undefined;
      }
      return payload.id;
    } catch {
      return undefined;
    }
  }

  stepUpJwt(userId: string) {
    return AuthChecker.signJWT(
      {
        id: userId,
        purpose: 'stepup',
        expires: dayjs().add(20, 'minutes').format('YYYY-MM-DD HH:mm:ss'),
      },
      { expiresIn: '20m' },
    );
  }

  isFreshOauth(token: string | undefined, userId: string) {
    if (!token) {
      return false;
    }
    try {
      const payload = AuthChecker.verifyJWT(token) as {
        id?: string;
        purpose?: string;
        expires?: string;
      };
      if (
        payload?.purpose !== 'stepup' ||
        payload.id !== userId ||
        !payload.expires ||
        dayjs(payload.expires).isBefore(dayjs())
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async checkExists(
    provider: string,
    code: string,
    redirectUri?: string,
    state?: string,
    stateCookie?: string,
    ip?: string,
    userAgent?: string,
    linkTicket?: string,
    addToOrg?: InviteToOrg,
    pixel?: ReturnType<TrackService['identify']>,
  ) {
    // the mobile app passes redirect_uri and keeps no cookies, the web flow
    // never passes it, so the state nonce is only enforced for the web flow.
    // `areCookiesSecured()`, as everywhere else: NOT_SECURED=false is secured.
    if (
      areCookiesSecured() &&
      !redirectUri &&
      (!state || state !== stateCookie)
    ) {
      throw new Error('Invalid state');
    }

    if (provider.toUpperCase() === 'WALLET' && !isWalletLoginEnabled()) {
      throw new Error('Wallet login is disabled');
    }

    const providerInstance = this._providerManager.getProvider(provider);
    const token = await providerInstance.getToken(code, redirectUri);
    const identity = await providerInstance.getUser(token);
    // An empty id names nobody (see loginOrRegisterProvider): it neither signs
    // in, nor links to the account below, nor opens one.
    if (!identity || !identity.id) {
      throw new Error('Invalid user');
    }

    if (this.isLinkOauthState(state)) {
      const linkUserId = this.readOauthLinkUser(linkTicket, state);
      if (!linkUserId) {
        throw new Error('Invalid link session');
      }
      await this._userService.linkIdentity(
        linkUserId,
        provider.toUpperCase(),
        identity.id,
      );
      const linkedUser = await this._userService.getUserById(linkUserId);
      if (!linkedUser) {
        throw new Error('Invalid user');
      }
      // Linked from Settings by the person signed in: a provider that names
      // this account's own address as verified proves its inbox.
      if (provesAccountEmail(identity, linkedUser.email)) {
        await this._userService.markEmailVerified(linkedUser.id);
      }
      if (!linkedUser.activated) {
        await this._userService.activateUser(linkedUser.id);
        linkedUser.activated = true;
      }
      return {
        jwt: await this.jwt(linkedUser),
        isNew: false,
        linked: true,
        stepUp: this.stepUpJwt(linkedUser.id),
      };
    }

    const existing = await findExistingOauthUser(
      provider as Provider,
      identity,
      this.oauthUserStore(),
    );
    if (existing) {
      await this._userService.ensureIdentity(
        existing.id,
        provider.toUpperCase() as Provider,
        identity.id,
      );
      // This path does not go through routeAuth, so the invite is joined here.
      const addedOrg = await this.joinInvitedOrg(existing, addToOrg);
      return {
        jwt: await this.jwt(existing),
        isNew: false,
        stepUp: this.stepUpJwt(existing.id),
        addedOrg,
      };
    }

    // Sign in and Create account both land here after Google (and Apple).
    // Existing inbox → already returned above (linked if it was email-only).
    // No account → open one with a workspace name from the email, no extra form.
    if (
      shouldCompleteOauthWithoutOrgForm(provider.toUpperCase()) &&
      identity.email
    ) {
      // An address the provider did not verify opens no account under it:
      // anyone could have typed it. Such a sign-in still reaches an account
      // it is already linked to, above.
      if (!identity.emailVerified) {
        throw new Error(UNVERIFIED_PROVIDER_EMAIL);
      }

      if (!(await this.canRegister(provider))) {
        throw new Error('Registration is disabled');
      }

      const create = await this._organizationService.createOrgAndUser(
        {
          company: oauthWorkspaceName(identity.email),
          email: identity.email,
          password: '',
          provider: provider.toUpperCase() as Provider,
          providerId: identity.id,
          datafast_visitor_id: '',
        },
        ip || '',
        userAgent || '',
      );

      this._track('register', identity.email, '').catch(() => {});
      this.trackRegistration(
        create.users[0].user,
        ip || '',
        userAgent || '',
        pixel,
      );
      await this.keepSignupVisit(create.users[0].user.id, undefined, pixel);
      await NewsletterService.registerAtSignup(identity.email);
      await this.sendWelcome(identity.email);

      const addedOrg = await this.joinInvitedOrg(
        create.users[0].user,
        addToOrg,
      );

      return {
        jwt: await this.jwt(create.users[0].user),
        isNew: true,
        stepUp: this.stepUpJwt(create.users[0].user.id),
        addedOrg,
      };
    }

    // No handle for an empty token, which answers "Invalid user" as it did
    // before, nor for Google or Apple without an address: the register route
    // takes neither, so the company form could only fail.
    if (!token || shouldCompleteOauthWithoutOrgForm(provider.toUpperCase())) {
      throw new Error('Invalid user');
    }

    return { token: await this.storeProviderToken(provider, token) };
  }

  // The link used to be the session token itself, so the email carried a
  // session. It holds only what `activate` needs, and a `purpose` the auth
  // middleware refuses.
  private activationLink(user: { id: string; email: string }) {
    const token = AuthChecker.signJWT(
      { id: user.id, email: user.email, purpose: 'activate' },
      { expiresIn: ACTIVATION_LIFETIME },
    );
    return `${process.env.FRONTEND_URL}/auth/activate/${token}`;
  }

  /**
   * Sent once, when an account is ready to use: at sign-up, or at activation
   * where the install requires it. On the bulk email queue, behind the
   * sign-in and security emails, and from the support address, so a reply
   * reaches a person.
   */
  private async sendWelcome(email: string) {
    // A welcome that cannot be queued must not fail the sign-up it follows.
    await this._emailService
      .sendEmail(
        email,
        'Welcome to PostQueen',
        emailContent({
          stream: 'account',
          category: 'Welcome',
          preheader:
            'Your account is ready. Here is how to get your first post out.',
          tone: 'brand',
          title: 'Welcome to',
          accent: 'PostQueen.',
          lead: 'Your account is ready. Three steps and your first post is on its way.',
          blocks: [
            {
              type: 'steps',
              items: [
                {
                  title: 'Connect your channels',
                  text: 'Instagram, TikTok, X, YouTube and more. Each one connects with the network’s own sign-in.',
                },
                {
                  title: 'Bring your AI agent',
                  text: 'Connect Claude, ChatGPT, Grok Bot, Muse or another agent. It works inside the chat you already use.',
                },
                {
                  title: 'Write and schedule your first post',
                  text: 'Ask your agent to write it, or write it yourself. Then schedule it, or post it right away.',
                },
              ],
            },
            {
              type: 'button',
              link: { label: 'Open my calendar', url: '/launches' },
            },
            {
              type: 'note',
              text: 'Stuck on a step? Reply to this email and we’ll help.',
            },
            // Said again where the address was given, as the sign-up form does.
            ...(isProductNewsEnabled()
              ? [
                  {
                    type: 'note' as const,
                    text: 'Now and then we’ll also email you product news. Turn it off in Settings under Notifications, or in one click from any of those emails.',
                  },
                ]
              : []),
          ],
          footer: 'welcome',
        }),
        'bottom',
      )
      .catch((err) => console.error('[auth] welcome email not queued', err));
  }

  private activationEmail(user: { id: string; email: string }) {
    const link = this.activationLink(user);
    return emailContent({
      stream: 'account',
      category: 'Account',
      preheader:
        'Confirm your email to finish signing up. The link works for 7 days.',
      tone: 'brand',
      icon: 'mail-check',
      title: 'Confirm your email',
      lead: `Thanks for signing up. Confirm that **${user.email}** is your email, and your account is ready to use.`,
      blocks: [
        { type: 'button', link: { label: 'Activate my account', url: link } },
        { type: 'fallback', url: link, note: 'It works for 7 days.' },
        {
          type: 'note',
          text: 'Didn’t sign up for PostQueen? Ignore this email and the account won’t be activated.',
        },
      ],
      footer: 'security',
    });
  }

  // Also the new session of the browser that just ended every other one
  // (UsersController, after `sessionsNotBefore` moved to now).
  async jwt(user: User) {
    // The row, never claims left over from a token it was read out of: `sign`
    // refuses a payload that already has `exp` when `expiresIn` is given, and
    // a `purpose` would make the middleware refuse the session issued here.
    const session: Record<string, unknown> = { ...user };
    for (const claim of ['password', 'iat', 'exp', 'purpose', 'expires']) {
      delete session[claim];
    }
    return AuthChecker.signJWT(session, { expiresIn: SESSION_LIFETIME });
  }
}
