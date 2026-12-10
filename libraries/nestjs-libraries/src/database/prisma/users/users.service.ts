import { HttpException, Injectable, Logger } from '@nestjs/common';
import {
  EMAIL_UNSUBSCRIBE_FIELDS,
  EmailBlock,
  emailContent,
  isEmailUnsubscribeKind,
} from '@gitroom/nestjs-libraries/emails/email.content';
import { UsersRepository } from '@gitroom/nestjs-libraries/database/prisma/users/users.repository';
import { Provider, Role } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { UserDetailDto } from '@gitroom/nestjs-libraries/dtos/users/user.details.dto';
import { EmailNotificationsDto } from '@gitroom/nestjs-libraries/dtos/users/email-notifications.dto';
import { TimezoneDto } from '@gitroom/nestjs-libraries/dtos/users/timezone.dto';
import { ProductNewsDto } from '@gitroom/nestjs-libraries/dtos/users/product-news.dto';
import {
  ReviewAskDto,
  ReviewAskLinkDto,
} from '@gitroom/nestjs-libraries/dtos/users/review-ask.dto';
import { ChangePasswordDto } from '@gitroom/nestjs-libraries/dtos/users/change.password.dto';
import { OrganizationRepository } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.repository';
import { IntegrationRepository } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.repository';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { isWalletLoginEnabled } from '@gitroom/helpers/utils/wallet.login';
import { NewsletterService } from '@gitroom/nestjs-libraries/newsletter/newsletter.service';
import { STRIPE_PROVIDER } from '@gitroom/nestjs-libraries/services/payment/payment.providers';
import { reviewAskUrl } from '@gitroom/helpers/utils/review.ask.enabled';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import {
  SIGNUP_ATTRIBUTION_KEYS,
  SignupAttributionDto,
} from '@gitroom/nestjs-libraries/dtos/auth/create.org.user.dto';
import dayjs from 'dayjs';
import {
  canCompleteSetPasswordWithToken,
  canUnlinkIdentity,
  decideLinkIdentity,
  emailsMatch,
  hasPasswordHash,
  isLinkableProvider,
  nextProviderNameAfterUnlink,
  normalizeEmail,
  signInsBesidesInbox,
} from '@gitroom/helpers/auth/account-security';

/**
 * The review ask, on upstream's rules (88de107f3): asked first 30 days after
 * sign-up, then by the digest email at most every 30 days and 3 times a year,
 * until the person clicks through or says "Don't ask me again". Everyone is on
 * the same schedule, whatever their posts did: review sites do not allow
 * asking only the customers who are happy. Off unless REVIEW_ASK_URL holds an
 * https address.
 */
const REVIEW_ASK = { firstDays: 30, intervalDays: 30, maxPerYear: 3 };

const REVIEW_ASK_FIELD = {
  review: 'reviewClickedAt',
  stop: 'reviewOptOutAt',
  close: 'reviewBannerClosedAt',
} as const;

// Review sites by a label of their host, so country hosts match too
// (uk.trustpilot.com, capterra.co.uk). Any other host gets copy that names no
// site.
const REVIEW_SITES: Record<string, string> = {
  trustpilot: 'Trustpilot',
  g2: 'G2',
  capterra: 'Capterra',
  getapp: 'GetApp',
  softwareadvice: 'Software Advice',
  trustradius: 'TrustRadius',
  producthunt: 'Product Hunt',
  saashub: 'SaaSHub',
  alternativeto: 'AlternativeTo',
};

/**
 * What proved the inbox of an account found by its address: a sign-in, or
 * a reset link, which reaches the account by address too.
 */
export type InboxProof = 'code' | 'GOOGLE' | 'APPLE' | 'reset';

type ProvableUser = {
  id: string;
  email: string;
  providerName: Provider;
  password?: string | null;
  providerId?: string | null;
  appleProviderId?: string | null;
  activated: boolean;
  emailVerifiedAt?: Date | null;
};

// How long the visit an email sign-up came from waits for its checkout:
// longer than the activation link lives (7 days), and its resends.
const SIGNUP_ATTRIBUTION_SECONDS = 30 * 24 * 60 * 60;
const signupAttributionKey = (userId: string) => `signupAttribution:${userId}`;

const INBOX_PROOF_LEAD: Record<InboxProof, (email: string) => string> = {
  code: (email) => `You just signed in as **${email}** with a code we emailed you.`,
  GOOGLE: (email) => `You just signed in as **${email}** with Google.`,
  APPLE: (email) => `You just signed in as **${email}** with Apple.`,
  reset: (email) =>
    `You just chose a new password for **${email}** from a reset link.`,
};

const reviewSite = (url: string) => {
  const label = new URL(url).hostname
    .toLowerCase()
    .split('.')
    .find((part) => Object.prototype.hasOwnProperty.call(REVIEW_SITES, part));
  return label ? REVIEW_SITES[label] : null;
};

@Injectable()
export class UsersService {
  constructor(
    private _usersRepository: UsersRepository,
    private _organizationRepository: OrganizationRepository,
    private _integrationRepository: IntegrationRepository,
    private _notificationService: NotificationService,
    private _integrationService: IntegrationService
  ) {}

  private readonly _logger = new Logger(UsersService.name);

  getUserByEmail(email: string) {
    return this._usersRepository.getUserByEmail(email);
  }

  getUserByEmailAnyProvider(email: string) {
    return this._usersRepository.getUserByEmailAnyProvider(email);
  }

  getUserByEmailWithPassword(email: string) {
    return this._usersRepository.getUserByEmailWithPassword(email);
  }

  getUserById(id: string) {
    return this._usersRepository.getUserById(id);
  }

  getUserWithActiveSubscriptionByEmail(email: string, excludeUserId: string) {
    return this._usersRepository.getUserWithActiveSubscriptionByEmail(
      email,
      excludeUserId
    );
  }

  getImpersonateUser(name: string) {
    return this._organizationRepository.getImpersonateUser(name);
  }

  getUserByProvider(providerId: string, provider: Provider) {
    return this._usersRepository.getUserByProvider(providerId, provider);
  }

  attachProviderId(userId: string, providerId: string) {
    return this._usersRepository.attachProviderId(userId, providerId);
  }

  attachAppleProviderId(userId: string, appleProviderId: string) {
    return this._usersRepository.attachAppleProviderId(userId, appleProviderId);
  }

  ensureIdentity(userId: string, provider: Provider, providerAccountId: string) {
    return this._usersRepository.ensureIdentity(
      userId,
      provider,
      providerAccountId
    );
  }

  async switchUser(
    currentUserId: string,
    targetUserId: string,
    adminId: string
  ) {
    const { kept, switched } =
      await this._usersRepository.switchUserCredentials(
        currentUserId,
        targetUserId
      );

    this._logger.log(
      `User login switch performed by admin ${adminId}: account ${
        kept.id
      } login ${switched.email} -> ${kept.email}; account ${
        switched.id
      } login ${kept.email} -> ${switched.email}`
    );

    // the swap is already committed; a notification failure must not fail it
    if (this._notificationService.hasEmailProvider()) {
      await Promise.all(
        [kept, switched].map((account) =>
          this._notificationService
            .sendEmail(
              account.email,
              'Your PostQueen login was changed',
              emailContent({
                stream: 'account',
                category: 'Account',
                preheader: `You now sign in with ${account.email}. Your plan did not change.`,
                tone: 'brand',
                icon: 'user-cog',
                title: 'Your login was changed',
                lead: 'A PostQueen administrator changed the login for your account. From now on, you sign in with:',
                blocks: [
                  { type: 'address', text: account.email },
                  {
                    type: 'callout',
                    text: 'Your subscription and plan did not change. If you meant to cancel a subscription, do that from Billing.',
                  },
                  {
                    type: 'button',
                    link: { label: 'Sign in', url: '/auth/login' },
                  },
                  {
                    type: 'note',
                    text: 'Didn’t expect this? Reply to this email and we’ll look into it.',
                  },
                ],
                footer: 'security',
              }),
            )
            .catch((err) =>
              this._logger.error(`Failed to notify ${account.email}`, err)
            )
        )
      );
    }

    return { kept, switched };
  }

  /**
   * The organizations deleting this account deletes: the ones it owns, unless
   * another owner (SUPERADMIN) is in it too. Such an organization is left as
   * it is, and the account only leaves it. Only a live owner counts, the way
   * `countSuperAdmins` counts them: a disabled membership or a deleted user
   * would otherwise keep an organization nobody can reach, and its
   * subscription, which is cancelled only for the organizations deleted.
   *
   * Other members no longer block the deletion. A plan without team members
   * only disables them, so the owner of a lapsed organization could not even
   * reach the team settings to remove them, and could never delete the
   * account. They are removed with the organization instead, and the
   * confirmation says so (`getDeleteAccountInfo`).
   */
  async getOrgsToDeleteForAccount(userId: string) {
    const orgs = await this._organizationRepository.getOrgsByUserId(userId);
    const ownedOrgs = orgs.filter(
      (org) => org.users[0].role === Role.SUPERADMIN
    );
    const members = await Promise.all(
      ownedOrgs.map((org) => this._organizationRepository.getAllUsersOrgs(org.id))
    );

    return ownedOrgs.filter(
      (org, index) =>
        !members[index]?.users?.some(
          (member) =>
            member.user.id !== userId &&
            member.role === Role.SUPERADMIN &&
            !member.disabled &&
            !member.user.deletedAt
        )
    );
  }

  /**
   * What deleting this account does besides deleting it, for the
   * confirmation: a subscription that is cancelled now, members, disabled
   * ones included, who are removed from the organizations it deletes, and a
   * plan that goes on renewing in an organization owned with someone else,
   * which is left rather than deleted. That plan's card may well be the one of
   * the person leaving, who could not cancel it afterwards.
   */
  async getDeleteAccountInfo(userId: string) {
    const ownedOrgs = await this.getOrgsToDeleteForAccount(userId);
    const members = await Promise.all(
      ownedOrgs.map((org) => this._organizationRepository.getAllUsersOrgs(org.id))
    );
    const deleted = new Set(ownedOrgs.map((org) => org.id));
    // Only owners are told: an admin who was invited to the team should not
    // be asked to cancel its plan. An owner who handed ownership on and stayed
    // an admin is not told either, although the card may be theirs; Stripe's
    // customer is not tied to a member, so that case cannot be told apart.
    const sharedOrgs = (
      await this._organizationRepository.getOrgsByUserId(userId)
    ).filter(
      (org) => org.users[0].role === Role.SUPERADMIN && !deleted.has(org.id)
    );

    // Only a plan that cancelling really ends: a Stripe one. A lifetime row or
    // a `manual` grant is a local entitlement, and an app store plan is
    // cancelled in the store, not here.
    const isStripePlan = ({
      subscription,
    }: (typeof ownedOrgs)[number]) =>
      !!subscription &&
      !subscription.deletedAt &&
      !subscription.isLifetime &&
      (subscription.provider ?? STRIPE_PROVIDER) === STRIPE_PROVIDER;

    return {
      hasSubscription: ownedOrgs.some(isStripePlan),
      hasAdditionalMembers: members.some((team) =>
        team?.users?.some(
          (member) => member.user.id !== userId && !member.user.deletedAt
        )
      ),
      // A plan already set to end at its period end does not renew.
      sharedPlanRenews: sharedOrgs.some(
        (org) => isStripePlan(org) && !org.subscription?.cancelAt
      ),
    };
  }

  async deleteAccount(userId: string) {
    const user = await this._usersRepository.getUserById(userId);
    const deletedOrgs = await this.getOrgsToDeleteForAccount(userId);
    const orgs = await this._organizationRepository.getOrgsByUserId(userId);

    for (const org of orgs) {
      if (deletedOrgs.some((deletedOrg) => deletedOrg.id === org.id)) {
        // Everyone else goes with the organization, so nobody is left a
        // member of a deleted one (and the purge, which waits for no active
        // member, can run).
        const team = await this._organizationRepository.getAllUsersOrgs(
          org.id
        );
        for (const member of team?.users || []) {
          if (member.user.id !== userId) {
            await this._organizationRepository.deleteTeamMember(
              org.id,
              member.user.id
            );
          }
        }
        // Cancelling billing switches these off on the way to the free tier,
        // but a lifetime plan is never cancelled, and its rules would keep
        // polling feeds for a workspace that no longer exists.
        await this._integrationService.changeActiveCron(org.id);
        // Before the tokens are replaced, while they can still end the access.
        await this._integrationService.revokeAccessForAccount(org.id);
        await this._integrationRepository.deleteIntegrationsForAccount(org.id);
        await this._organizationRepository.deleteOrganization(org.id);
      } else {
        await this._organizationRepository.deleteTeamMember(org.id, userId);
      }
    }

    await this._usersRepository.deleteAccount(userId);

    if (user) {
      await this.leaveProductNews(user.email, userId);
    }

    this._logger.log(
      `Account ${userId} deleted, organizations removed: ${deletedOrgs
        .map((org) => org.id)
        .join(', ')}`
    );

    return { deletedOrgs };
  }

  activateUser(id: string) {
    return this._usersRepository.activateUser(id);
  }

  /**
   * Someone showed they read this account's inbox through a link or a
   * provider: the activation link, a set-password link, or a sign-in that
   * names the account's own address as verified.
   */
  markEmailVerified(id: string) {
    return this._usersRepository.markEmailVerified(id);
  }

  /**
   * Something that found this account by its address proved its inbox: an
   * emailed code, Google or Apple naming the address as verified, or a reset
   * link. An account nobody had proven before may hold a password or a
   * linked sign-in that somebody else set up under that address, before
   * sign-ups waited on their activation link or while one still waits.
   * Those go, with every session signed so far, before this sign-in opens
   * it, and the inbox is told why, unless the account was still waiting on
   * its activation link: nobody could sign in with it, and the person
   * signing in now is most likely the one who chose its password, so there
   * is nothing to warn about. A reset keeps the password it just set, which
   * is the inbox owner's own. An account with nothing else to sign in with
   * is only marked, and one proven before is left as it is. The account is
   * activated either way, as proving the inbox always did.
   */
  async proveEmail<T extends ProvableUser>(user: T, proof: InboxProof) {
    const wasUsable = user.activated;
    if (!user.emailVerifiedAt) {
      const keepPassword = proof === 'reset';
      const identities = await this._usersRepository.getIdentities(user.id);
      const besides = signInsBesidesInbox(
        keepPassword ? { ...user, password: null } : user,
        identities
      );
      if (!besides.any) {
        await this._usersRepository.markEmailVerified(user.id);
      } else if (
        await this._usersRepository.claimUnprovenEmail(
          user.id,
          user.providerName,
          besides.identities,
          keepPassword
        )
      ) {
        if (!keepPassword) {
          user.password = null;
        }
        if (user.providerName === Provider.LOCAL) {
          user.providerId = null;
        }
        if (user.providerName !== Provider.APPLE) {
          user.appleProviderId = null;
        }
        if (wasUsable) {
          await this.sendInboxClaimedNotice(user.email, proof, besides).catch(
            (err) =>
              this._logger.error(
                `Failed to tell ${user.id} their old sign-ins were removed`,
                err
              )
          );
        }
      }
      user.emailVerifiedAt = new Date();
      user.activated = true;
    }

    if (!user.activated) {
      await this._usersRepository.activateUser(user.id);
      user.activated = true;
    }

    return user;
  }

  /**
   * The checkout may run in another browser than the sign-up: an activation
   * link opened in a phone's mail app, or another device altogether, where
   * none of the visit the sign-up came from is stored. What the sign-up form
   * sent about it, and the ad click and browser ids the server read from the
   * sign-up's own request (`identifiers`, TrackService.identify), are kept
   * for that checkout (withSignupAttribution), and nothing else. What the
   * form sent wins over what the server read.
   */
  async keepSignupAttribution(
    userId: string,
    attribution?: SignupAttributionDto,
    identifiers?: Record<string, string | undefined>
  ) {
    // Only these keys: the pipe passes on whatever else a body carries. And
    // only what fits a Stripe metadata value (500): an id the server read
    // from a cookie has no DTO to cap it, and a longer one would make Stripe
    // refuse the checkout it fills.
    const values = Object.fromEntries(
      SIGNUP_ATTRIBUTION_KEYS.map((key) => [
        key,
        attribution?.[key] || identifiers?.[key],
      ]).filter(
        ([, value]) => typeof value === 'string' && value && value.length <= 500
      )
    );
    if (!Object.keys(values).length) {
      return;
    }
    await ioRedis.set(
      signupAttributionKey(userId),
      JSON.stringify(values),
      'EX',
      SIGNUP_ATTRIBUTION_SECONDS
    );
  }

  /**
   * The checkout's body, with the visit the sign-up came from filling in
   * what this browser did not send. What the browser sends always wins.
   */
  async withSignupAttribution<T extends object>(userId: string, body: T) {
    let kept: Record<string, unknown> = {};
    try {
      kept = JSON.parse(
        (await ioRedis.get(signupAttributionKey(userId))) || '{}'
      );
    } catch (err) {
      // Attribution never stops a checkout.
      this._logger.warn(`No sign-up attribution for ${userId}: ${err}`);
    }
    const filled = { ...body } as Record<string, unknown>;
    for (const key of SIGNUP_ATTRIBUTION_KEYS) {
      const value = kept[key];
      if (typeof value === 'string' && value && !filled[key]) {
        filled[key] = value;
      }
    }
    return filled as T;
  }

  private sendInboxClaimedNotice(
    email: string,
    proof: InboxProof,
    removed: { password: boolean; others: boolean }
  ) {
    const what =
      removed.password && removed.others
        ? 'its password and the other sign-in methods linked to it'
        : removed.password
        ? 'its password'
        : 'the other sign-in methods linked to it';
    return this._notificationService.sendEmail(
      email,
      removed.password
        ? 'Your old PostQueen password was removed'
        : 'Your old PostQueen sign-in methods were removed',
      emailContent({
        stream: 'account',
        category: 'Security',
        preheader: 'Only someone who can read this inbox can sign in now.',
        tone: 'warn',
        icon: 'shield-alert',
        title: removed.password
          ? 'Your old password was removed'
          : 'Your old sign-in methods were removed',
        lead: `${INBOX_PROOF_LEAD[proof](
          email
        )} This address had not been confirmed on the account before, so we removed ${what} and signed out every other session.`,
        blocks: [
          {
            type: 'text',
            text:
              proof === 'reset'
                ? 'Only someone who can read this inbox, or knows the password you just chose, can sign in now. You can link another sign-in method again in Settings.'
                : 'Only someone who can read this inbox can sign in now. Want a password? Set a new one in Settings.',
          },
          {
            type: 'button',
            link: { label: 'Open Settings', url: '/settings?tab=account' },
          },
          {
            type: 'note',
            text:
              proof === 'reset'
                ? 'Didn’t reset your password? Reply to this email and we’ll help.'
                : 'Didn’t sign in just now? Reply to this email and we’ll help.',
          },
        ],
        footer: 'security',
      })
    );
  }

  /**
   * `lastOnline` had no writer since upstream removed the marketplace
   * messages, so every account showed its signup time as its last visit.
   * Every authenticated request reaches here; one write per five minutes is
   * plenty for "when was this person last in the app". A page load sends
   * several requests at once, all holding the same stale value, so the write
   * is conditional and only one of them lands.
   */
  async markOnline(user: { id: string; lastOnline: Date }) {
    const staleBefore = dayjs().subtract(5, 'minute').toDate();
    if (dayjs(user.lastOnline).isAfter(staleBefore)) {
      return;
    }
    await this._usersRepository.markOnline(user.id, staleBefore);
  }

  updatePassword(id: string, password: string) {
    return this._usersRepository.updatePassword(id, password);
  }

  resetPassword(id: string, password: string, linkIssuedAt: Date) {
    return this._usersRepository.resetPassword(id, password, linkIssuedAt);
  }

  endSessions(id: string) {
    return this._usersRepository.endSessions(id);
  }

  getPersonal(userId: string) {
    return this._usersRepository.getPersonal(userId);
  }

  changePersonal(userId: string, body: UserDetailDto) {
    return this._usersRepository.changePersonal(userId, body);
  }

  getEmailNotifications(userId: string) {
    return this._usersRepository.getEmailNotifications(userId);
  }

  updateEmailNotifications(userId: string, body: EmailNotificationsDto) {
    return this._usersRepository.updateEmailNotifications(userId, body);
  }

  updateTimezone(userId: string, body: TimezoneDto) {
    return this._usersRepository.updateTimezone(userId, body);
  }

  async getProductNews(email: string) {
    return { subscribed: await NewsletterService.subscribed(email) };
  }

  async updateProductNews(email: string, body: ProductNewsDto) {
    return {
      subscribed: await NewsletterService.setSubscribed(email, body.subscribed),
    };
  }

  /**
   * Takes an address this account no longer has off the product news list,
   * unless another live account still signs in with it. The row no longer
   * says which address it was, so a failure names it for removal by hand.
   */
  private async leaveProductNews(email: string, userId: string) {
    if (await this._usersRepository.findEmailConflict(email, userId)) {
      return;
    }
    await NewsletterService.remove(email).catch((err) =>
      this._logger.error(
        `Failed to take ${email} off product news; remove the contact in Resend`,
        err
      )
    );
  }

  /**
   * The unsubscribe token EmailService puts in a notification email. It names
   * an address rather than a user: every account at that address stops getting
   * that kind of email, since they all land in the same inbox. It carries no
   * expiry, because an unsubscribe link has to keep working.
   */
  private readUnsubscribeToken(token: string) {
    let payload: { email?: string; purpose?: string; kind?: string };
    try {
      payload = AuthService.verifyJWT(token) as typeof payload;
    } catch {
      return null;
    }
    if (
      payload?.purpose !== 'email_off' ||
      !payload.email ||
      !isEmailUnsubscribeKind(payload.kind)
    ) {
      return null;
    }
    return { email: payload.email, kind: payload.kind };
  }

  emailUnsubscribeKind(token: string) {
    return { kind: this.readUnsubscribeToken(token)?.kind || null };
  }

  async emailUnsubscribe(token: string) {
    const payload = this.readUnsubscribeToken(token);
    if (!payload) {
      throw new HttpException('This link is not valid', 400);
    }
    await this._usersRepository.turnOffEmails(
      payload.email,
      EMAIL_UNSUBSCRIBE_FIELDS[payload.kind]
    );
    return { kind: payload.kind };
  }

  private reviewAskLink(userId: string, action: 'review' | 'stop') {
    const params = new URLSearchParams({
      user: userId,
      sig: AuthService.signLink('review ask', `${action}:${userId}`),
    });
    return `${process.env.FRONTEND_URL}/review-ask/${action}?${params}`;
  }

  // Neither clicked through nor stopped, and old enough to be asked.
  private reviewAskOpen(
    user: Awaited<ReturnType<UsersRepository['getReviewAsk']>>
  ): user is NonNullable<typeof user> {
    return (
      !!user &&
      !user.reviewClickedAt &&
      !user.reviewOptOutAt &&
      dayjs(user.createdAt).add(REVIEW_ASK.firstDays, 'day').isBefore(dayjs())
    );
  }

  /** The banner above the calendar, until it is clicked, stopped or closed. */
  async getReviewAsk(userId: string) {
    const url = reviewAskUrl();
    if (!url) {
      return { show: false };
    }

    const user = await this._usersRepository.getReviewAsk(userId);
    return this.reviewAskOpen(user) && !user.reviewBannerClosedAt
      ? { show: true, url, platform: reviewSite(url) }
      : { show: false };
  }

  async setReviewAsk(userId: string, body: ReviewAskDto) {
    if (!reviewAskUrl()) {
      return;
    }
    await this._usersRepository.setReviewAsk(
      userId,
      REVIEW_ASK_FIELD[body.action]
    );
  }

  /**
   * Sent by the page a review ask email link opens, rather than done on the
   * link itself: mail scanners open every link of an email. A 404 while the
   * ask is off.
   */
  async reviewAskLinkOpened(action: string, body: ReviewAskLinkDto) {
    const url = reviewAskUrl();
    if (!url || (action !== 'review' && action !== 'stop')) {
      throw new HttpException('Not found', 404);
    }

    const valid = AuthService.verifyLink(
      'review ask',
      `${action}:${body.user}`,
      body.sig
    );
    if (valid) {
      await this._usersRepository.setReviewAsk(
        body.user,
        REVIEW_ASK_FIELD[action]
      );
    }

    // A link that does not check out still takes the person to the review page.
    return action === 'review' ? { url } : { done: valid };
  }

  /**
   * Claims the ask for one digest email and returns the block for its
   * bottom, or null when the ask is off or this person is not due. Never
   * throws: the digest goes out either way.
   */
  async claimReviewAskEmail(userId: string): Promise<EmailBlock | null> {
    const url = reviewAskUrl();
    if (!url) {
      return null;
    }

    try {
      const user = await this._usersRepository.getReviewAsk(userId);
      if (!this.reviewAskOpen(user)) {
        return null;
      }

      const lastAsked = user.reviewAskedAt ? dayjs(user.reviewAskedAt) : null;
      if (
        lastAsked &&
        lastAsked.add(REVIEW_ASK.intervalDays, 'day').isAfter(dayjs())
      ) {
        return null;
      }

      // The count starts over a year after the last ask.
      const count =
        lastAsked && lastAsked.add(1, 'year').isAfter(dayjs())
          ? user.reviewAskCount
          : 0;
      if (count >= REVIEW_ASK.maxPerYear) {
        return null;
      }

      if (
        !(await this._usersRepository.claimReviewAsk(
          userId,
          user.reviewAskedAt,
          count + 1
        ))
      ) {
        return null;
      }

      const site = reviewSite(url);
      return {
        type: 'ask',
        title: 'How is PostQueen working for you?',
        text: site
          ? `We’d love an honest review on ${site}. It takes about 2 minutes.`
          : 'We’d love an honest review. It takes about 2 minutes.',
        link: {
          label: site ? `Review us on ${site}` : 'Write a review',
          url: this.reviewAskLink(userId, 'review'),
        },
        stop: {
          label: 'Don’t ask me again',
          url: this.reviewAskLink(userId, 'stop'),
        },
      };
    } catch (err) {
      this._logger.error(`Could not prepare the review ask of ${userId}`, err);
      return null;
    }
  }

  enabledOauthProviders() {
    return [
      { provider: Provider.GOOGLE, enabled: !!process.env.YOUTUBE_CLIENT_ID },
      { provider: Provider.GITHUB, enabled: !!process.env.GITHUB_CLIENT_ID },
      { provider: Provider.APPLE, enabled: !!process.env.APPLE_CLIENT_ID },
      {
        provider: Provider.GENERIC,
        enabled: !!process.env.POSTQUEEN_GENERIC_OAUTH,
      },
      { provider: Provider.FARCASTER, enabled: !!process.env.NEYNAR_CLIENT_ID },
      { provider: Provider.WALLET, enabled: isWalletLoginEnabled() },
    ];
  }

  async getIdentities(userId: string) {
    const user = await this._usersRepository.getUserById(userId);
    const identities = await this._usersRepository.getIdentities(userId);
    const linked = new Set(identities.map((row) => row.provider));
    const hasPassword = hasPasswordHash(user?.password);
    return {
      email: user?.email,
      name: user?.name,
      hasPassword,
      canUnlink: canUnlinkIdentity(hasPassword, identities.length),
      providers: this.enabledOauthProviders().map((row) => ({
        ...row,
        linked: linked.has(row.provider),
      })),
    };
  }

  async unlinkIdentity(userId: string, providerName: string) {
    const provider = providerName.toUpperCase() as Provider;
    if (!isLinkableProvider(provider)) {
      throw new HttpException('Unknown provider', 400);
    }

    const user = await this._usersRepository.getUserById(userId);
    if (!user) {
      throw new HttpException('User not found', 400);
    }

    const identities = await this._usersRepository.getIdentities(userId);
    const existing = identities.find((row) => row.provider === provider);
    if (!existing) {
      throw new HttpException('Identity is not linked', 400);
    }

    if (!canUnlinkIdentity(hasPasswordHash(user.password), identities.length)) {
      throw new HttpException(
        'Set a password or keep another sign-in method before unlinking',
        400
      );
    }

    await this._usersRepository.deleteIdentity(userId, provider);
    await this._usersRepository.clearLinkedProvider(userId, provider);

    const remaining = identities
      .filter((row) => row.provider !== provider)
      .map((row) => row.provider);
    const nextName = nextProviderNameAfterUnlink({
      nativeProvider: user.providerName,
      unlinkedProvider: provider,
      hasPassword: hasPasswordHash(user.password),
      remainingProviders: remaining,
    });
    if (nextName) {
      await this._usersRepository.updateProviderName(
        userId,
        nextName as Provider
      );
    }

    return { unlinked: true };
  }

  async linkIdentity(
    userId: string,
    providerName: string,
    providerAccountId: string
  ) {
    const provider = providerName.toUpperCase() as Provider;
    if (!isLinkableProvider(provider) || !providerAccountId) {
      throw new HttpException('Unknown provider', 400);
    }

    const existing = await this._usersRepository.findIdentity(
      provider,
      providerAccountId
    );
    const current = await this._usersRepository.findUserIdentity(
      userId,
      provider
    );
    const decision = decideLinkIdentity({
      currentUserId: userId,
      existingOwnerId: existing?.userId,
      currentProviderOwnerId: current?.userId,
    });

    if (!decision.ok) {
      throw new HttpException(
        decision.reason === 'taken'
          ? 'This account is already linked to another user'
          : 'This provider is already linked',
        409
      );
    }

    if (decision.reason === 'already') {
      return { linked: true };
    }

    await this._usersRepository.createIdentity(
      userId,
      provider,
      providerAccountId
    );

    if (provider === Provider.GOOGLE) {
      await this._usersRepository.attachProviderId(userId, providerAccountId);
    }
    if (provider === Provider.APPLE) {
      await this._usersRepository.attachAppleProviderId(
        userId,
        providerAccountId
      );
    }

    return { linked: true };
  }

  private readPurposeToken(
    token: string,
    purpose: 'email_change' | 'set_password'
  ) {
    let payload: {
      id?: string;
      email?: string;
      purpose?: string;
      expires?: string;
    };
    try {
      payload = AuthService.verifyJWT(token) as typeof payload;
    } catch {
      return null;
    }
    if (
      !payload?.id ||
      payload.purpose !== purpose ||
      !payload.expires ||
      dayjs(payload.expires).isBefore(dayjs())
    ) {
      return null;
    }
    return payload;
  }

  async changePassword(
    userId: string,
    body: ChangePasswordDto,
    stepUp: boolean
  ) {
    const user = await this._usersRepository.getUserById(userId);
    if (!user) {
      throw new HttpException('User not found', 400);
    }

    // A leftover set-password email must not skip current-password once a
    // hash exists. Ignore the token and fall through to bcrypt instead of
    // 400ing a caller who also sent the correct current password.
    if (
      body.token &&
      canCompleteSetPasswordWithToken(hasPasswordHash(user.password))
    ) {
      const payload = this.readPurposeToken(body.token, 'set_password');
      if (!payload || payload.id !== userId) {
        throw new HttpException('Invalid or expired token', 400);
      }
      await this._usersRepository.updatePassword(userId, body.password);
      // The link went to the account's inbox.
      await this._usersRepository.markEmailVerified(userId);
      return { changed: true };
    }

    if (hasPasswordHash(user.password)) {
      // Always bcrypt, including a missing current password, so timing does
      // not say whether the field was omitted.
      if (
        !(await AuthService.comparePasswordAsync(
          body.currentPassword || '',
          user.password!
        ))
      ) {
        throw new HttpException('Current password is incorrect', 400);
      }
      await this._usersRepository.updatePassword(userId, body.password);
      return { changed: true };
    }

    if (stepUp) {
      await this._usersRepository.updatePassword(userId, body.password);
      return { changed: true };
    }

    if (!this._notificationService.hasEmailProvider()) {
      throw new HttpException(
        'Re-authenticate with a connected account to set a password',
        400
      );
    }

    const token = AuthService.signJWT(
      {
        id: user.id,
        purpose: 'set_password',
        expires: dayjs().add(20, 'minutes').format('YYYY-MM-DD HH:mm:ss'),
      },
      { expiresIn: '20m' }
    );
    const link = `${process.env.FRONTEND_URL}/settings?tab=account&setPassword=${token}`;
    await this._notificationService.sendEmail(
      user.email,
      'Set a password for PostQueen',
      emailContent({
        stream: 'account',
        category: 'Account',
        preheader:
          'Add a password to your account. The link works for 20 minutes.',
        tone: 'brand',
        icon: 'key',
        title: 'Set your password',
        lead: 'You asked to add a password to your PostQueen account. Once it is set, you can also sign in with your email and password.',
        blocks: [
          { type: 'button', link: { label: 'Set my password', url: link } },
          { type: 'fallback', url: link, note: 'It works for 20 minutes.' },
          {
            type: 'note',
            text: 'Didn’t ask for this? Ignore this email. Nothing changes on your account.',
          },
        ],
        footer: 'security',
      }),
    );
    return { emailed: true };
  }

  async requestEmailChange(
    userId: string,
    nextEmail: string,
    password: string | undefined,
    stepUp: boolean
  ) {
    const user = await this._usersRepository.getUserById(userId);
    if (!user) {
      throw new HttpException('User not found', 400);
    }

    const email = normalizeEmail(nextEmail);
    if (emailsMatch(user.email, email)) {
      throw new HttpException('That is already your email', 400);
    }

    const conflict = await this._usersRepository.findEmailConflict(
      email,
      userId
    );
    if (conflict) {
      throw new HttpException('Email is already in use', 409);
    }

    if (hasPasswordHash(user.password)) {
      const passwordOk = await AuthService.comparePasswordAsync(
        password || '',
        user.password!
      );
      if (!passwordOk && !stepUp) {
        throw new HttpException('Current password is incorrect', 400);
      }
    } else if (!stepUp) {
      throw new HttpException(
        'Re-authenticate with a connected account to change email',
        400
      );
    }

    if (!this._notificationService.hasEmailProvider()) {
      throw new HttpException('Email delivery is not configured', 400);
    }

    const token = AuthService.signJWT(
      {
        id: user.id,
        email,
        purpose: 'email_change',
        expires: dayjs().add(20, 'minutes').format('YYYY-MM-DD HH:mm:ss'),
      },
      { expiresIn: '20m' }
    );

    const link = `${process.env.FRONTEND_URL}/settings?tab=account&confirmEmail=${token}`;
    await this._notificationService.sendEmail(
      email,
      'Confirm your new PostQueen email',
      emailContent({
        stream: 'account',
        category: 'Account',
        preheader: 'One click and this address becomes your PostQueen login.',
        tone: 'brand',
        icon: 'mail',
        title: 'Confirm your new email',
        lead: `You asked to use **${email}** for your PostQueen account. Confirm it to finish the change. Until then, you sign in with ${user.email}.`,
        blocks: [
          { type: 'button', link: { label: 'Confirm new email', url: link } },
          { type: 'fallback', url: link, note: 'It works for 20 minutes.' },
          {
            type: 'note',
            text: 'Didn’t ask for this? Ignore this email and nothing changes.',
          },
        ],
        footer: 'security',
      }),
    );
    await this._notificationService
      .sendEmail(
        user.email,
        'Your PostQueen email is being changed',
        emailContent({
          stream: 'account',
          category: 'Security',
          preheader: `Someone asked to move your account to ${email}. Not you? Change your password.`,
          tone: 'warn',
          icon: 'shield-alert',
          title: 'Your email is being changed',
          lead: 'Someone asked to change the email on your PostQueen account to:',
          blocks: [
            { type: 'address', text: email },
            {
              type: 'text',
              text: 'The change only happens after the new address is confirmed. Not you? Sign in and change your password now.',
            },
            {
              type: 'button',
              link: {
                label: 'Change my password',
                url: '/settings?tab=account',
              },
            },
            {
              type: 'note',
              text: 'If you asked for this change, there is nothing else to do.',
            },
          ],
          footer: 'security',
        }),
      )
      .catch((err) =>
        this._logger.error(`Failed to notify ${user.email} of email change`, err)
      );

    return { sent: true };
  }

  async confirmEmailChange(userId: string, token: string) {
    const payload = this.readPurposeToken(token, 'email_change');
    if (!payload?.email || payload.id !== userId) {
      throw new HttpException('Invalid or expired token', 400);
    }
    const user = await this._usersRepository.getUserById(userId);

    const conflict = await this._usersRepository.findEmailConflict(
      payload.email,
      userId
    );
    if (conflict) {
      throw new HttpException('Email is already in use', 409);
    }

    await this._usersRepository.updateEmail(userId, normalizeEmail(payload.email));
    if (user) {
      await NewsletterService.changeEmail(
        user.email,
        normalizeEmail(payload.email)
      ).catch((err) =>
        this._logger.error(`Failed to move ${userId} on product news`, err)
      );
      await this.leaveProductNews(user.email, userId);
    }
    return { changed: true };
  }

  async confirmDeleteAccount(
    userId: string,
    email: string,
    password: string | undefined,
    stepUp: boolean
  ) {
    const user = await this._usersRepository.getUserById(userId);
    if (!user) {
      throw new HttpException('User not found', 400);
    }
    if (!emailsMatch(user.email, email)) {
      throw new HttpException('Email does not match this account', 400);
    }
    if (hasPasswordHash(user.password)) {
      const passwordOk = await AuthService.comparePasswordAsync(
        password || '',
        user.password!
      );
      if (!passwordOk && !stepUp) {
        throw new HttpException('Current password is incorrect', 400);
      }
    } else if (!stepUp) {
      throw new HttpException(
        'Re-authenticate with a connected account to delete your account',
        400
      );
    }
  }
}
