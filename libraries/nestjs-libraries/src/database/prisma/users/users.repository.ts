import {
  PrismaRepository,
  PrismaTransaction,
} from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import {
  Prisma,
  Provider,
  Role,
} from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { UserDetailDto } from '@gitroom/nestjs-libraries/dtos/users/user.details.dto';
import { EmailNotificationsDto } from '@gitroom/nestjs-libraries/dtos/users/email-notifications.dto';
import { TimezoneDto } from '@gitroom/nestjs-libraries/dtos/users/timezone.dto';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import type { EmailPreference } from '@gitroom/nestjs-libraries/emails/email.content';
import {
  pickUserWithPassword,
  sessionsNotBeforeFrom,
  exactEmail,
} from '@gitroom/helpers/auth/account-security';

const NOTICE_RECIPIENT = {
  deletedAt: null,
  purgedAt: null,
  activated: true,
  email: { contains: '@' },
} satisfies Prisma.UserWhereInput;

@Injectable()
export class UsersRepository {
  constructor(
    private _user: PrismaRepository<'user'>,
    private _userIdentity: PrismaRepository<'userIdentity'>,
    private _transaction: PrismaTransaction
  ) {}

  async switchUserCredentials(currentUserId: string, targetUserId: string) {
    const current = await this._user.model.user.findUnique({
      where: { id: currentUserId },
    });
    const target = await this._user.model.user.findUnique({
      where: { id: targetUserId },
    });

    if (!current || !target) {
      throw new Error('User not found');
    }

    const currentCredentials = {
      email: current.email,
      emailVerifiedAt: current.emailVerifiedAt,
      password: current.password,
      providerName: current.providerName,
      providerId: current.providerId,
      appleProviderId: current.appleProviderId,
      account: current.account,
      connectedAccount: current.connectedAccount,
      activated: current.activated,
    };
    const targetCredentials = {
      email: target.email,
      emailVerifiedAt: target.emailVerifiedAt,
      password: target.password,
      providerName: target.providerName,
      providerId: target.providerId,
      appleProviderId: target.appleProviderId,
      account: target.account,
      connectedAccount: target.connectedAccount,
      activated: target.activated,
    };

    // (email, providerName) is unique and checked per-statement, so park the
    // current user on a throwaway email first, then fill each freed slot
    await this._transaction.model.$transaction([
      this._user.model.user.update({
        where: { id: current.id },
        data: {
          email: `switch-${makeId(10)}-${current.email}`,
          appleProviderId: null,
        },
      }),
      this._user.model.user.update({
        where: { id: target.id },
        data: currentCredentials,
      }),
      this._user.model.user.update({
        where: { id: current.id },
        data: targetCredentials,
      }),
    ]);

    return {
      kept: { id: current.id, email: targetCredentials.email },
      switched: { id: target.id, email: currentCredentials.email },
    };
  }

  getImpersonateUser(name: string) {
    return this._user.model.user.findMany({
      where: {
        deletedAt: null,
        OR: [
          {
            name: {
              contains: name,
            },
          },
          {
            email: {
              contains: name,
            },
          },
          {
            id: {
              contains: name,
            },
          },
        ],
      },
      select: {
        id: true,
        name: true,
        email: true,
      },
      take: 10,
    });
  }

  getUserById(id: string) {
    // Prisma drops an `undefined` filter rather than matching nothing, so
    // `where: { id: undefined }` is an unfiltered query that returns whichever
    // user happens to be first. Callers reach this with metadata read straight
    // off a Stripe event (`stripe.service.ts:661`, `:1197`), and invoice events
    // are deliberately exempt from the service-tag filter — so an invoice from
    // any other integration sharing the Stripe account could attribute a
    // purchase to a stranger. Harmless at one user; not a property to keep.
    if (!id) {
      return null;
    }
    return this._user.model.user.findFirst({
      where: {
        id,
        deletedAt: null,
      },
      include: {
        // Surfaces the uploaded avatar on /user/self so the top-bar UserMenu
        // can render it instead of the initial fallback.
        picture: {
          select: {
            id: true,
            path: true,
          },
        },
      },
    });
  }

  getUserByEmail(email: string) {
    return this._user.model.user.findFirst({
      where: {
        email: {
          equals: exactEmail(email),
          mode: 'insensitive',
        },
        providerName: Provider.LOCAL,
        deletedAt: null,
      },
      include: {
        picture: {
          select: {
            id: true,
            path: true,
          },
        },
      },
    });
  }

  // Any sign-in method that has proved this inbox. LOCAL wins if both exist
  // so Google-then-email does not create a second password user.
  async getUserByEmailAnyProvider(email: string) {
    const rows = await this._user.model.user.findMany({
      where: {
        email: {
          equals: exactEmail(email),
          mode: 'insensitive',
        },
        deletedAt: null,
      },
      include: {
        picture: {
          select: {
            id: true,
            path: true,
          },
        },
      },
    });
    return (
      rows.find((row) => row.providerName === Provider.LOCAL) || rows[0] || null
    );
  }

  async getUserByEmailWithPassword(email: string) {
    const rows = await this._user.model.user.findMany({
      where: {
        email: {
          equals: exactEmail(email),
          mode: 'insensitive',
        },
        deletedAt: null,
      },
      include: {
        picture: {
          select: {
            id: true,
            path: true,
          },
        },
      },
    });
    return pickUserWithPassword(rows);
  }

  getUserWithActiveSubscriptionByEmail(email: string, excludeUserId: string) {
    return this._user.model.user.findFirst({
      where: {
        email,
        id: { not: excludeUserId },
        deletedAt: null,
        organizations: {
          some: {
            role: Role.SUPERADMIN,
            organization: {
              subscription: { is: { deletedAt: null } },
            },
          },
        },
      },
      select: { id: true, email: true, providerName: true },
    });
  }

  activateUser(id: string) {
    return this._user.model.user.update({
      where: {
        id,
      },
      data: {
        activated: true,
      },
    });
  }

  /**
   * The first time someone showed they read this account's inbox, which
   * also opens an account that was waiting on its activation link. Nothing
   * on an account proven before.
   */
  markEmailVerified(id: string) {
    return this._user.model.user.updateMany({
      where: { id, emailVerifiedAt: null, deletedAt: null },
      data: { emailVerifiedAt: new Date(), activated: true },
    });
  }

  /**
   * An account nobody had proven the inbox of, proven now by a sign-in. In
   * the same step that marks it proven, its password, the sign-ins linked
   * to it (`identities`, and the Google and Apple ids a LOCAL row keeps on
   * itself) and every session signed so far stop working. Only while it is
   * still unproven, so of two sign-ins at the same moment one does this,
   * and only the identities that were read, never one attached since. A
   * reset link keeps the password it just set (`keepPassword`). True when
   * it did.
   */
  claimUnprovenEmail(
    id: string,
    providerName: Provider,
    identities: { provider: Provider; providerAccountId: string }[],
    keepPassword = false
  ) {
    return this._transaction.model.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({
        where: { id, emailVerifiedAt: null, deletedAt: null },
        data: {
          ...(keepPassword ? {} : { password: null }),
          // As a password change does (updatePassword): every session
          // signed before this second is refused from now on.
          sessionsNotBefore: sessionsNotBeforeFrom(),
          emailVerifiedAt: new Date(),
          activated: true,
          ...(providerName === Provider.LOCAL ? { providerId: null } : {}),
          ...(providerName !== Provider.APPLE ? { appleProviderId: null } : {}),
        },
      });
      if (count && identities.length) {
        await tx.userIdentity.deleteMany({
          where: {
            userId: id,
            OR: identities.map(({ provider, providerAccountId }) => ({
              provider,
              providerAccountId,
            })),
          },
        });
      }
      return count > 0;
    });
  }

  markOnline(id: string, staleBefore: Date) {
    return this._user.model.user.updateMany({
      where: {
        id,
        deletedAt: null,
        lastOnline: { lt: staleBefore },
      },
      data: {
        lastOnline: new Date(),
      },
    });
  }

  getIdentities(userId: string) {
    return this._userIdentity.model.userIdentity.findMany({
      where: { userId },
      select: {
        provider: true,
        providerAccountId: true,
        createdAt: true,
      },
    });
  }

  findIdentity(provider: Provider, providerAccountId: string) {
    return this._userIdentity.model.userIdentity.findUnique({
      where: {
        provider_providerAccountId: {
          provider,
          providerAccountId,
        },
      },
    });
  }

  findUserIdentity(userId: string, provider: Provider) {
    return this._userIdentity.model.userIdentity.findUnique({
      where: {
        userId_provider: {
          userId,
          provider,
        },
      },
    });
  }

  createIdentity(
    userId: string,
    provider: Provider,
    providerAccountId: string
  ) {
    return this._userIdentity.model.userIdentity.create({
      data: {
        userId,
        provider,
        providerAccountId,
      },
    });
  }

  deleteIdentity(userId: string, provider: Provider) {
    return this._userIdentity.model.userIdentity.deleteMany({
      where: {
        userId,
        provider,
      },
    });
  }

  deleteIdentitiesForUser(userId: string) {
    return this._userIdentity.model.userIdentity.deleteMany({
      where: { userId },
    });
  }

  findEmailConflict(email: string, excludeUserId: string) {
    return this._user.model.user.findFirst({
      where: {
        email: {
          equals: exactEmail(email),
          mode: 'insensitive',
        },
        id: { not: excludeUserId },
        deletedAt: null,
      },
      select: { id: true, email: true },
    });
  }

  // Only ever the address a confirmation link was opened from, so the new
  // address is proven as it is set.
  updateEmail(id: string, email: string) {
    return this._user.model.user.update({
      where: { id },
      data: { email, emailVerifiedAt: new Date() },
    });
  }

  async getUserByProvider(providerId: string, provider: Provider) {
    const identity = await this._userIdentity.model.userIdentity.findUnique({
      where: {
        provider_providerAccountId: {
          provider,
          providerAccountId: providerId,
        },
      },
      include: {
        user: true,
      },
    });
    if (identity?.user && !identity.user.deletedAt) {
      return identity.user;
    }

    // Google ids can live on a LOCAL row after we attach them so password
    // login keeps working. Prefer that row over a leftover GOOGLE duplicate.
    if (provider === Provider.GOOGLE) {
      const linkedLocal = await this._user.model.user.findFirst({
        where: {
          providerId,
          providerName: Provider.LOCAL,
          deletedAt: null,
        },
      });
      if (linkedLocal) {
        return linkedLocal;
      }
    }

    if (provider === Provider.APPLE) {
      const linkedLocal = await this._user.model.user.findFirst({
        where: {
          appleProviderId: providerId,
          providerName: Provider.LOCAL,
          deletedAt: null,
        },
      });
      if (linkedLocal) {
        return linkedLocal;
      }
    }

    return this._user.model.user.findFirst({
      where: {
        providerId,
        providerName: provider,
        deletedAt: null,
      },
    });
  }

  async attachProviderId(userId: string, providerId: string) {
    await this._user.model.user.updateMany({
      where: {
        id: userId,
        providerName: Provider.LOCAL,
        deletedAt: null,
      },
      data: {
        providerId,
      },
    });
    await this.ensureIdentity(userId, Provider.GOOGLE, providerId);
  }

  async attachAppleProviderId(userId: string, appleProviderId: string) {
    await this._user.model.user.updateMany({
      where: {
        id: userId,
        providerName: Provider.LOCAL,
        deletedAt: null,
      },
      data: {
        appleProviderId,
      },
    });
    await this.ensureIdentity(userId, Provider.APPLE, appleProviderId);
  }

  async clearLinkedProvider(userId: string, provider: Provider) {
    if (provider === Provider.GOOGLE) {
      await this._user.model.user.updateMany({
        where: { id: userId, deletedAt: null },
        data: { providerId: null },
      });
    }
    if (provider === Provider.APPLE) {
      await this._user.model.user.updateMany({
        where: { id: userId, deletedAt: null },
        data: { appleProviderId: null },
      });
    }
  }

  updateProviderName(userId: string, providerName: Provider) {
    return this._user.model.user.update({
      where: { id: userId },
      data: { providerName },
    });
  }

  async ensureIdentity(
    userId: string,
    provider: Provider,
    providerAccountId: string
  ) {
    if (provider === Provider.LOCAL || !providerAccountId) {
      return;
    }

    const existing = await this.findIdentity(provider, providerAccountId);
    if (existing) {
      return existing.userId === userId ? existing : null;
    }

    const sameProvider = await this.findUserIdentity(userId, provider);
    if (sameProvider) {
      return sameProvider;
    }

    try {
      return await this.createIdentity(userId, provider, providerAccountId);
    } catch {
      return this.findIdentity(provider, providerAccountId);
    }
  }

  async deleteAccount(userId: string) {
    const user = await this._user.model.user.findUnique({
      where: {
        id: userId,
      },
    });

    if (!user || user.deletedAt) {
      return;
    }

    const hash = (value: string) =>
      createHash('md5').update(value).digest('hex');

    await this.deleteIdentitiesForUser(userId);

    // Hash the identifying fields instead of removing the row, the random
    // suffix keeps [email, providerName] unique if the same email is deleted
    // more than once
    return this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        email: `deleted_${hash(user.email.toLowerCase())}_${makeId(5)}`,
        password: null,
        name: user.name ? hash(user.name) : null,
        lastName: user.lastName ? hash(user.lastName) : null,
        providerId: user.providerId ? hash(user.providerId) : null,
        appleProviderId: user.appleProviderId
          ? hash(user.appleProviderId)
          : null,
        bio: null,
        ip: null,
        agent: null,
        account: null,
        pictureId: null,
        deletedAt: new Date(),
      },
    });
  }

  async updatePassword(id: string, password: string) {
    return this._user.model.user.update({
      where: {
        id,
      },
      data: {
        password: await AuthService.hashPasswordAsync(password),
        // Every session signed before this second stops working (see the auth
        // middleware), so a reset also locks out whoever else held one.
        // Rounded down because a token's `iat` has one-second resolution.
        sessionsNotBefore: sessionsNotBeforeFrom(),
      },
    });
  }

  /**
   * The password a reset link sets, only while nothing has moved
   * `sessionsNotBefore` past the second the link was signed (an earlier reset
   * or password change). One conditional write, so of two submits of the same
   * link at the same moment only the first lands. True when it did.
   */
  async resetPassword(id: string, password: string, linkIssuedAt: Date) {
    const { count } = await this._user.model.user.updateMany({
      where: {
        id,
        // A deleted account is not reset, as getUserById does not find it.
        deletedAt: null,
        OR: [
          { sessionsNotBefore: null },
          { sessionsNotBefore: { lte: linkIssuedAt } },
        ],
      },
      data: {
        password: await AuthService.hashPasswordAsync(password),
        // As in updatePassword: also ends every session signed before now.
        sessionsNotBefore: sessionsNotBeforeFrom(),
      },
    });
    return count > 0;
  }

  /**
   * "Sign out of all devices": what a password change does to sessions,
   * without the password. Every session signed before this second is
   * refused from now on (see the auth middleware), and so is a password
   * reset link sent before it (resetPassword), as after a password change.
   */
  endSessions(id: string) {
    return this._user.model.user.update({
      where: {
        id,
      },
      data: {
        sessionsNotBefore: sessionsNotBeforeFrom(),
      },
    });
  }

  changeAudienceSize(userId: string, audience: number) {
    return this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        audience,
      },
    });
  }

  async getPersonal(userId: string) {
    const user = await this._user.model.user.findUnique({
      where: {
        id: userId,
      },
      select: {
        id: true,
        name: true,
        bio: true,
        picture: {
          select: {
            id: true,
            path: true,
          },
        },
      },
    });

    return user;
  }

  async changePersonal(userId: string, body: UserDetailDto) {
    await this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        name: body.fullname,
        bio: body.bio,
        ...(body.picture
          ? {
              picture: {
                connect: {
                  id: body.picture.id,
                },
              },
            }
          : {}),
      },
    });
  }

  async getEmailNotifications(userId: string) {
    return this._user.model.user.findUnique({
      where: {
        id: userId,
      },
      select: {
        sendSuccessEmails: true,
        sendFailureEmails: true,
        sendStreakEmails: true,
        sendInfoEmails: true,
      },
    });
  }

  /** Every account at the address, whatever the case it was typed in. */
  turnOffEmails(email: string, fields: readonly EmailPreference[]) {
    return this._user.model.user.updateMany({
      where: {
        email: {
          equals: exactEmail(email),
          mode: 'insensitive',
        },
      },
      data: Object.fromEntries(fields.map((field) => [field, false])),
    });
  }

  /**
   * Every account a service notice goes to, oldest first, so a notice keeps
   * the first account of an address that has several. Live, activated
   * accounts with a real address: wallet and Farcaster sign-ins keep an id in
   * `email`. Ids and addresses only.
   */
  listNoticeRecipients() {
    return this._user.model.user.findMany({
      where: NOTICE_RECIPIENT,
      select: { id: true, email: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  /** One of listNoticeRecipients, read again when its email is sent. */
  getNoticeRecipient(id: string) {
    return this._user.model.user.findFirst({
      where: { ...NOTICE_RECIPIENT, id },
      select: { id: true, email: true },
    });
  }

  async updateEmailNotifications(userId: string, body: EmailNotificationsDto) {
    await this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        sendSuccessEmails: body.sendSuccessEmails,
        sendFailureEmails: body.sendFailureEmails,
        sendStreakEmails: body.sendStreakEmails,
        // Left out by a client that does not know it: unchanged
        sendInfoEmails: body.sendInfoEmails,
      },
    });
  }

  getReviewAsk(userId: string) {
    return this._user.model.user.findFirst({
      where: {
        id: userId,
        deletedAt: null,
      },
      select: {
        createdAt: true,
        reviewAskCount: true,
        reviewAskedAt: true,
        reviewClickedAt: true,
        reviewOptOutAt: true,
        reviewBannerClosedAt: true,
      },
    });
  }

  /**
   * Records an ask, only if nobody recorded one since `lastAskedAt` was read:
   * a person in several workspaces gets their digests at the same time, and
   * only one of them carries the ask.
   */
  async claimReviewAsk(
    userId: string,
    lastAskedAt: Date | null,
    reviewAskCount: number
  ) {
    const { count } = await this._user.model.user.updateMany({
      where: {
        id: userId,
        deletedAt: null,
        reviewAskedAt: lastAskedAt,
      },
      data: {
        reviewAskedAt: new Date(),
        reviewAskCount,
      },
    });

    return count > 0;
  }

  /** Set once: the first click, opt-out or close is the one kept. */
  async setReviewAsk(
    userId: string,
    field: 'reviewClickedAt' | 'reviewOptOutAt' | 'reviewBannerClosedAt'
  ) {
    await this._user.model.user.updateMany({
      where: {
        id: userId,
        deletedAt: null,
        [field]: null,
      },
      data: {
        [field]: new Date(),
      },
    });
  }

  async updateTimezone(userId: string, body: TimezoneDto) {
    await this._user.model.user.update({
      where: {
        id: userId,
      },
      data: {
        timezoneName: body.timezoneName || null,
      },
      select: {
        id: true,
      },
    });
  }
}
