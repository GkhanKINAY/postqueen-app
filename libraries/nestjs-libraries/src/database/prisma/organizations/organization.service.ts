import { CreateOrgUserDto } from '@gitroom/nestjs-libraries/dtos/auth/create.org.user.dto';
import { emailContent } from '@gitroom/nestjs-libraries/emails/email.content';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { OrganizationRepository } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.repository';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { AddTeamMemberDto } from '@gitroom/nestjs-libraries/dtos/settings/add.team.member.dto';
import { AdminAddTeamMemberDto } from '@gitroom/nestjs-libraries/dtos/settings/admin.add.team.member.dto';
import {
  normalizeTier,
  pricing,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { Organization, Role, ShortLinkPreference, User, UserOrganization } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { AutopostService } from '@gitroom/nestjs-libraries/database/prisma/autopost/autopost.service';
import { isEmailActivationRequired } from '@gitroom/helpers/utils/activation.required';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import {
  canChangeRole,
  canLeaveWorkspace,
  canRemoveMember,
  canTransferOwnership,
  isLastSuperAdmin,
} from '@gitroom/nestjs-libraries/database/prisma/organizations/team-roles';

dayjs.extend(utc);

// How long an invite link works: two days.
const INVITE_LIFETIME_SECONDS = 2 * 24 * 60 * 60;

/**
 * Why an invite link joined nobody, for the person who opened it: someone
 * joined with it already, the workspace's plan has no team members, or the
 * admin who made it is no longer one (it reads as a link no longer valid).
 */
export type InviteRefusal = 'used' | 'no_team_seats' | 'expired';

@Injectable()
export class OrganizationService {
  private readonly _logger = new Logger(OrganizationService.name);

  constructor(
    private _organizationRepository: OrganizationRepository,
    private _notificationsService: NotificationService
  ) {}
  async createOrgAndUser(
    body: Omit<CreateOrgUserDto, 'providerToken'> & { providerId?: string },
    ip: string,
    userAgent: string
  ) {
    return this._organizationRepository.createOrgAndUser(
      body,
      // Must match the condition /auth/register answers with, or the row says
      // the account needs activating while the response waves it through.
      isEmailActivationRequired() &&
        this._notificationsService.hasEmailProvider(),
      // Must match the app's `legalUrl`: the sign-up screens show the Terms
      // line only when there are Terms to link, and a self-hosted install
      // without LEGAL_URL shows none, so it records no agreement either.
      !!process.env.LEGAL_URL || isBillingEnabled(),
      ip,
      userAgent
    );
  }

  async getCount() {
    return this._organizationRepository.getCount();
  }

  async createMaxUser(id: string, name: string, saasName: string, email: string) {
    return this._organizationRepository.createMaxUser(id, name, saasName, email);
  }

  endTrial(orgId: string) {
    return this._organizationRepository.endTrial(orgId);
  }

  withdrawTrial(orgId: string) {
    return this._organizationRepository.withdrawTrial(orgId);
  }

  /**
   * Joins a workspace through an invite link, once.
   *
   * The link is single use: the first accept claims it in Redis for as long
   * as the link lives, and only a join that did not happen gives it back.
   * `User.inviteId`, which the repository still checks, held only the last
   * invite each person accepted, so an older link worked again once its
   * user had accepted another.
   *
   * With billing on, a workspace with no live subscription is on FREE, which
   * has no team members: the invite was sent under a plan that has since
   * ended, and accepting it must not add a member.
   *
   * The link is the admin's who made it (`invitedBy`): once they are no
   * longer an admin of the workspace (removed, disabled, made a member, or
   * their account deleted), it joins nobody. A link made before links named
   * their admin carries no `invitedBy` and works for the two days it has.
   *
   * A refusal the person can do something about is named (`InviteRefusal`);
   * one with nothing to tell them, such as a member already there, is false.
   */
  async acceptInvite(
    userId: string,
    invite: {
      id: string;
      orgId: string;
      role: 'USER' | 'ADMIN';
      timeLimit?: string;
      invitedBy?: string;
    }
  ): Promise<UserOrganization | InviteRefusal | false> {
    // Present whenever the link carries it, an empty value included.
    if (
      invite.invitedBy !== undefined &&
      !(await this.getInviter(invite.orgId, invite.invitedBy))
    ) {
      return 'expired';
    }

    if (await this.hasNoTeamSeats(invite.orgId)) {
      return 'no_team_seats';
    }

    const key = this.inviteUsedKey(invite);
    const ttl = Math.max(
      1,
      invite.timeLimit
        ? dayjs(invite.timeLimit).diff(dayjs(), 'second')
        : INVITE_LIFETIME_SECONDS
    );
    // The claim keeps who made it: the person who joined with the link and
    // opens it again is not told it was used by someone else.
    if (!(await ioRedis.set(key, userId, 'EX', ttl, 'NX'))) {
      return (await ioRedis.get(key)) === userId ? false : 'used';
    }

    try {
      const added = await this._organizationRepository.addUserToOrg(
        userId,
        invite.id,
        invite.orgId,
        invite.role
      );
      if (!added) {
        await ioRedis.del(key);
      }
      return added;
    } catch (err) {
      // The membership is written before the user's `inviteId`: when only
      // that later write failed, the person joined, and the link stays used.
      const member = await this._organizationRepository
        .getMembership(invite.orgId, userId)
        .catch(() => null);
      if (member) {
        return member;
      }
      await ioRedis.del(key);
      if (err instanceof Error && err.message === 'EMAIL_ALREADY_IN_ORG') {
        throw new HttpException(
          'A member with this email is already in the workspace',
          409
        );
      }
      throw err;
    }
  }

  /**
   * The admin an invite link acts for, while they still are one: a member
   * removed, disabled, made a USER or with their account deleted is not.
   */
  private async getInviter(orgId: string, invitedBy: string) {
    const inviter = await this._organizationRepository.getMembership(
      orgId,
      invitedBy
    );
    return inviter &&
      !inviter.disabled &&
      !inviter.user.deletedAt &&
      ['ADMIN', 'SUPERADMIN'].includes(inviter.role)
      ? inviter
      : null;
  }

  /** With billing on, a workspace whose plan has no team members. */
  private async hasNoTeamSeats(orgId: string) {
    if (!isBillingEnabled()) {
      return false;
    }
    const tier = await this._organizationRepository.getLiveSubscriptionTier(
      orgId
    );
    return !pricing[tier || 'FREE']?.team_members;
  }

  /** Who claimed an invite link (acceptInvite), for as long as it lives. */
  private inviteUsedKey(invite: { orgId: string; id: string }) {
    return `invite:used:${invite.orgId}:${invite.id}`;
  }

  /**
   * The workspace an invite link joins and the admin who made it, for the
   * question the app asks before joining: only when acceptInvite would join
   * this person, read without claiming the link. Otherwise its refusal, in
   * the order acceptInvite makes them (a workspace that is gone reads as
   * `expired`), or false where the join has nothing to tell: the person is
   * a member already, or joined with this link.
   *
   * The admin is named by their address only on an emailed invite, which
   * reaches this account alone and whose email shows that address too. A
   * copied link can be passed on, so it names the admin by name or not at
   * all. A link made before links named their admin names the workspace.
   */
  async getInvitePreview(
    userId: string,
    invite: { id: string; orgId: string; email?: string; invitedBy?: string }
  ): Promise<{ organization: string; inviter?: string } | InviteRefusal | false> {
    const [organization, inviter, claimedBy, member] = await Promise.all([
      this._organizationRepository.getOrgById(invite.orgId),
      // Present whenever the link carries it, as acceptInvite reads it.
      invite.invitedBy !== undefined
        ? this.getInviter(invite.orgId, invite.invitedBy)
        : undefined,
      ioRedis.get(this.inviteUsedKey(invite)),
      this._organizationRepository.getMembership(invite.orgId, userId),
    ]);
    if (
      !organization ||
      organization.deletedAt ||
      (invite.invitedBy !== undefined && !inviter)
    ) {
      return 'expired';
    }
    if (await this.hasNoTeamSeats(invite.orgId)) {
      return 'no_team_seats';
    }
    if (claimedBy && claimedBy !== userId) {
      return 'used';
    }
    if (claimedBy || member) {
      return false;
    }
    const inviterName =
      inviter?.user.name || (invite.email?.trim() ? inviter?.user.email : '');
    return {
      organization: organization.name,
      ...(inviterName ? { inviter: inviterName } : {}),
    };
  }

  getOrgById(id: string) {
    return this._organizationRepository.getOrgById(id);
  }

  getOrgByIdWithSubscription(id: string) {
    return this._organizationRepository.getOrgByIdWithSubscription(id);
  }

  getOrgByApiKey(api: string) {
    return this._organizationRepository.getOrgByApiKey(api);
  }

  // A platform superuser's organization, and only one where every other
  // privileged member is a superuser too: a customer workspace a superuser
  // was invited into has its owner as SUPERADMIN and does not qualify
  async canUseSuperAdminApi(orgId: string) {
    const [superAdmin, privilegedOther] = await Promise.all([
      this._organizationRepository.getSuperAdminUser(orgId),
      this._organizationRepository.getPrivilegedNonSuperAdminUser(orgId),
    ]);

    return !!superAdmin && !privilegedOther;
  }

  getAccountOverview(orgId: string) {
    return this._organizationRepository.getAccountOverview(orgId);
  }

  getUserOrg(id: string) {
    return this._organizationRepository.getUserOrg(id);
  }

  getOrgsByUserId(userId: string) {
    return this._organizationRepository.getOrgsByUserId(userId);
  }

  updateApiKey(orgId: string) {
    return this._organizationRepository.updateApiKey(orgId);
  }

  getTeam(orgId: string) {
    return this._organizationRepository.getTeam(orgId);
  }

  async setStreak(organizationId: string, type: 'start' | 'end') {
    return this._organizationRepository.setStreak(organizationId, type);
  }

  getOrgByCustomerId(customerId: string) {
    return this._organizationRepository.getOrgByCustomerId(customerId);
  }

  async inviteTeamMember(org: Organization, user: User, body: AddTeamMemberDto) {
    if (body.email) {
      const existing = await this._organizationRepository.findOrgMemberByEmail(
        org.id,
        body.email
      );
      if (existing) {
        throw new HttpException(
          'A member with this email is already in the workspace',
          409
        );
      }
    }

    const timeLimit = dayjs()
      .add(INVITE_LIFETIME_SECONDS, 'second')
      .format('YYYY-MM-DD HH:mm:ss');
    const id = makeId(5);
    // The fields the invite actually needs, named rather than spread.
    // `{ ...body }` copied whatever else the caller sent: the global
    // ValidationPipe runs with `transform: true` and no `whitelist`, so
    // undeclared keys survive into the DTO instance. This endpoint returns the
    // signed URL in its response even when `sendEmail` is false, which turned
    // it into a way for any org admin to obtain a token signed with
    // `JWT_SECRET` carrying claims of their choosing — and several
    // unauthenticated endpoints in this app authorize on nothing more than
    // "signed with JWT_SECRET". `orgId` and `id` being written after the spread
    // is what kept that from being cross-tenant; that is a narrow margin to
    // rely on. `invitedBy` is the admin the link acts for (acceptInvite).
    const url =
      process.env.FRONTEND_URL +
      `/?org=${AuthService.signJWT({
        email: body.email,
        role: body.role,
        orgId: org.id,
        timeLimit,
        id,
        invitedBy: user.id,
      })}`;
    if (body.sendEmail) {
      const inviter = user.name || user.email;
      // Everything here is text the inviter typed (their name, the workspace
      // name) going to someone else's inbox. The layout escapes it; it used to
      // be pasted into the HTML as is, so a workspace name could carry a link.
      //
      // The link exists whether or not the email goes out. A failure to
      // queue it (Temporal unreachable) used to answer 500 and lose the link;
      // now the link comes back with `emailFailed`, and the teams screen
      // copies it for the inviter to share.
      try {
        await this._notificationsService.sendEmail(
          body.email,
          `${inviter} invited you to ${org.name} on PostQueen`,
          emailContent({
            stream: 'account',
            category: 'Invitation',
            preheader:
              'Join the team to plan and publish posts together. The invitation works for 2 days.',
            tone: 'brand',
            initial: org.name,
            title: `Join ${org.name}`,
            accent: 'on PostQueen.',
            lead: `**${inviter}**${
              user.name ? ` (${user.email})` : ''
            } invited you to plan and publish posts with the ${org.name} team.`,
            blocks: [
              {
                type: 'details',
                rows: [
                  ['Workspace', org.name],
                  ['Invited by', inviter],
                  ['Expires', 'In 2 days'],
                ],
              },
              { type: 'button', link: { label: 'Accept invitation', url } },
              { type: 'fallback', url },
              {
                type: 'note',
                text: `Don’t know ${inviter}? Ignore this email. The invitation expires on its own.`,
              },
            ],
            footer: 'invite',
          })
        );
      } catch (err) {
        this._logger.error(
          `Could not queue the invitation email for workspace ${org.id}`,
          err as Error
        );
        return { url, emailFailed: true };
      }
    }
    return { url };
  }

  /** Tells the team inbox that a workspace cancelled, and why. Replies go to the admin. */
  async sendCancellationFeedback(
    org: Organization,
    email: string,
    feedback?: string
  ) {
    await this._notificationsService.sendEmail(
      process.env.EMAIL_FROM_ADDRESS!,
      `Cancelled: ${org.name}`,
      emailContent({
        stream: 'account',
        category: 'Internal',
        preheader: `Reason: ${feedback || 'none given'}`,
        tone: 'brand',
        icon: 'x-circle',
        title: `${org.name} cancelled`,
        lead: 'The workspace admin cancelled the subscription and gave this reason:',
        blocks: [
          { type: 'callout', text: feedback || 'No reason given.' },
          {
            type: 'details',
            rows: [
              ['Workspace', org.name],
              ['Cancelled by', email],
            ],
          },
          {
            type: 'button',
            link: { label: 'Reply to the customer', url: `mailto:${email}` },
          },
        ],
        footer: 'internal',
      }),
      email
    );
  }

  /**
   * Confirms a cancellation to the admin who made it: what plan, and until
   * when it keeps working. A cancellation that ends the plan at once (a
   * failed payment, a founding-member trial) says so instead.
   */
  async sendCancellationConfirmation(
    org: Organization,
    email: string,
    cancelAt: Date
  ) {
    const plan =
      // @ts-ignore
      pricing[normalizeTier(org?.subscription?.subscriptionTier)]?.label ||
      'PostQueen';
    const endsNow = dayjs(cancelAt).isBefore(dayjs().add(1, 'hour'));
    // Billing shows the date in the user's own timezone, so the two can be a
    // day apart: the email says which one it is.
    const date = `${dayjs.utc(cancelAt).format('MMMM D, YYYY')} (UTC)`;
    await this._notificationsService.sendEmail(
      email,
      'Your PostQueen subscription is cancelled',
      emailContent({
        stream: 'account',
        category: 'Billing',
        preheader: endsNow
          ? 'Your plan has ended. You won’t be charged again.'
          : `Your ${plan} plan stays active until ${date}. You won’t be charged again.`,
        tone: 'brand',
        icon: 'check',
        title: 'Your subscription is cancelled',
        lead: endsNow
          ? 'Your plan has ended and you won’t be charged again. Your account and posts stay, and you can pick a plan again any time from Billing.'
          : `Your ${plan} plan stays active until the end of the period you paid for. After that it won’t renew, and you won’t be charged again.`,
        blocks: [
          {
            type: 'details',
            rows: endsNow
              ? [
                  ['Plan', plan],
                  ['Ended', date],
                ]
              : [
                  ['Plan', plan],
                  ['Active until', date],
                  ['Next charge', 'None'],
                ],
          },
          ...(endsNow
            ? []
            : [
                {
                  type: 'text' as const,
                  text: `Changed your mind? You can keep your plan from Billing before ${date}.`,
                },
              ]),
          { type: 'button', link: { label: 'Go to Billing', url: '/billing' } },
          {
            type: 'note',
            text: 'Questions about a charge? Reply to this email.',
          },
        ],
        footer: 'billing',
      })
    );
  }

  async addTeamMemberByEmail(org: Organization, body: AdminAddTeamMemberDto) {
    // Self-host without Stripe: every feature via the top sellable tier,
    // whatever Subscription row is left. Same test as the rest of billing.
    const tier = !isBillingEnabled()
      ? 'ULTIMATE'
      : // @ts-ignore
        org?.subscription?.subscriptionTier || 'FREE';

    if (!pricing[tier].team_members) {
      throw new HttpException(
        'The organization plan does not include team members',
        400
      );
    }

    const users = await this._organizationRepository.getUsersByEmail(
      body.email
    );
    if (!users.length) {
      throw new HttpException('No PostQueen account found for this email', 400);
    }

    if (users.length > 1) {
      throw new HttpException(
        'Multiple accounts exist for this email (different login providers)',
        400
      );
    }

    const [user] = users;

    const duplicateEmail = await this._organizationRepository.findOrgMemberByEmail(
      org.id,
      user.email
    );
    if (duplicateEmail) {
      throw new HttpException(
        'A member with this email is already in the workspace',
        409
      );
    }

    const userOrgs = await this._organizationRepository.getOrgsByUserId(
      user.id
    );
    if (userOrgs.some((current) => current.id === org.id)) {
      throw new HttpException(
        'User is already a member of this organization',
        400
      );
    }

    const added = await this._organizationRepository.addUserToOrg(
      user.id,
      makeId(5),
      org.id,
      body.role as 'USER' | 'ADMIN'
    );

    if (!added) {
      throw new HttpException(
        'Could not add the user to the organization',
        400
      );
    }

    return { added: true };
  }

  async deleteTeamMember(org: Organization, userId: string, callerUserId: string) {
    const userOrgs = await this._organizationRepository.getOrgsByUserId(userId);
    const findOrgToDelete = userOrgs.find((orgUser) => orgUser.id === org.id);
    if (!findOrgToDelete) {
      throw new HttpException('User is not part of this organization', 400);
    }

    // @ts-ignore
    const myRole = org.users[0].role;
    const userRole = findOrgToDelete.users[0].role;

    if (userId === callerUserId) {
      throw new HttpException('Use leave workspace to remove yourself', 400);
    }

    if (!canRemoveMember(myRole, userRole)) {
      throw new HttpException(
        'You do not have permission to delete this user',
        403
      );
    }

    const superAdminCount =
      await this._organizationRepository.countSuperAdmins(org.id);
    if (isLastSuperAdmin(superAdminCount, userRole)) {
      throw new HttpException(
        'The last Super Admin cannot be removed',
        400
      );
    }

    return this._organizationRepository.deleteTeamMember(org.id, userId);
  }

  async changeTeamRole(
    org: Organization,
    userId: string,
    role: 'USER' | 'ADMIN'
  ) {
    const membership = await this._organizationRepository.getMembership(
      org.id,
      userId
    );
    if (!membership || membership.disabled || membership.user.deletedAt) {
      throw new HttpException('User is not part of this organization', 400);
    }

    // @ts-ignore
    const myRole = org.users[0].role;
    if (
      !canChangeRole({
        myRole,
        targetRole: membership.role,
        nextRole: role,
      })
    ) {
      throw new HttpException(
        membership.role === 'SUPERADMIN'
          ? 'The Super Admin role cannot be changed'
          : 'Only the Super Admin can change team member roles',
        403
      );
    }

    if (membership.role === role) {
      return { role };
    }

    await this._organizationRepository.updateMemberRole(
      org.id,
      userId,
      role as Role
    );

    // The member is told, as upstream tells them. The role is changed
    // whether or not the email goes out: a failure to queue it answers
    // `emailFailed`, and the teams screen says so.
    const label = role === 'ADMIN' ? 'Admin' : 'User';
    const article = role === 'ADMIN' ? 'an' : 'a';
    try {
      await this._notificationsService.sendEmail(
        membership.user.email,
        `Your role in ${org.name} changed`,
        emailContent({
          stream: 'account',
          category: 'Account',
          preheader: `You are now ${article} ${label} of the ${org.name} workspace on PostQueen.`,
          tone: 'brand',
          icon: 'user-cog',
          title: 'Your role changed',
          lead: `The Super Admin of **${org.name}** made you ${article} **${label}** of the workspace.`,
          blocks: [
            {
              type: 'details',
              rows: [
                ['Workspace', org.name],
                ['New role', label],
              ],
            },
            {
              type: 'note',
              text: 'Questions about the change? Ask the Super Admin of the workspace.',
            },
          ],
          footer: 'security',
        })
      );
    } catch (err) {
      this._logger.error(
        `Could not queue the role change email for workspace ${org.id}`,
        err as Error
      );
      return { role, emailFailed: true };
    }

    return { role };
  }

  async transferOwnership(
    org: Organization,
    callerUserId: string,
    targetUserId: string,
    confirm: boolean
  ) {
    const target = await this._organizationRepository.getMembership(
      org.id,
      targetUserId
    );
    if (!target || target.disabled || target.user.deletedAt) {
      throw new HttpException('User is not part of this organization', 400);
    }

    // @ts-ignore
    const myRole = org.users[0].role;
    if (
      !canTransferOwnership({
        myRole,
        targetRole: target.role,
        confirm,
      })
    ) {
      throw new HttpException('Ownership can only be transferred to an Admin', 400);
    }

    await this._organizationRepository.transferOwnership(
      org.id,
      callerUserId,
      targetUserId
    );
    // The new owner, for the caller to move the billing email to
    return { transferred: true, owner: target.user };
  }

  async leaveWorkspace(org: Organization, userId: string) {
    const membership = await this._organizationRepository.getMembership(
      org.id,
      userId
    );
    if (!membership) {
      throw new HttpException('User is not part of this organization', 400);
    }

    const superAdminCount =
      await this._organizationRepository.countSuperAdmins(org.id);
    if (
      !canLeaveWorkspace({
        myRole: membership.role,
        superAdminCount,
      })
    ) {
      throw new HttpException(
        'The last Super Admin cannot leave the workspace',
        400
      );
    }

    // The auth middleware signs every request into one of the user's
    // workspaces, from this same list. With none left, every request is
    // refused and the account cannot be used at all.
    const otherWorkspaces = (
      await this._organizationRepository.getOrgsByUserId(userId)
    ).filter((f) => f.id !== org.id && !f.users[0]?.disabled);
    if (!otherWorkspaces.length) {
      throw new HttpException('You cannot leave your only workspace', 400);
    }

    return this._organizationRepository.deleteTeamMember(org.id, userId);
  }

  async updateOrganizationName(org: Organization, name: string) {
    // @ts-ignore
    if (org.users[0].role !== 'SUPERADMIN') {
      throw new HttpException('Only a Super Admin can rename the workspace', 403);
    }

    return this._organizationRepository.updateOrganizationName(org.id, name);
  }

  disableOrEnableNonSuperAdminUsers(orgId: string, disable: boolean) {
    return this._organizationRepository.disableOrEnableNonSuperAdminUsers(
      orgId,
      disable
    );
  }

  getShortlinkPreference(orgId: string) {
    return this._organizationRepository.getShortlinkPreference(orgId);
  }

  updateShortlinkPreference(orgId: string, shortlink: ShortLinkPreference) {
    return this._organizationRepository.updateShortlinkPreference(
      orgId,
      shortlink
    );
  }
}
