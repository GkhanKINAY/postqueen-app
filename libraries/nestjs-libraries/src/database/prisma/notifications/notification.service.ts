import { Injectable } from '@nestjs/common';
import { NotificationsRepository } from '@gitroom/nestjs-libraries/database/prisma/notifications/notifications.repository';
import { EmailService } from '@gitroom/nestjs-libraries/services/email.service';
import { OrganizationRepository } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.repository';
import { TemporalService } from 'nestjs-temporal-core';
import { TypedSearchAttributes } from '@temporalio/common';
import { organizationId } from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import {
  DigestItem,
  EmailContent,
  EmailRow,
  emailContent,
  noticeEmail,
} from '@gitroom/nestjs-libraries/emails/email.content';
import {
  LiveChannel,
  LiveListener,
} from '@gitroom/nestjs-libraries/redis/live.channel';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { timer } from '@gitroom/helpers/utils/timer';

export type NotificationType = 'success' | 'fail' | 'info';

/** What a browser's notification stream gets the moment a row is created. */
export type LiveNotification = {
  id: string;
  createdAt: Date | string;
  content: string;
  link: string | null;
};

/**
 * Every new notification, pushed to the open tabs of its organization. One for
 * the process: the backend's streams listen on it, and the orchestrator (where
 * most notifications are made) only publishes. `main.ts` ends its streams on
 * shutdown. One person holds at most 20 streams in a process: a tab keeps one
 * while it is visible, so more is something other than tabs.
 */
export const liveNotifications = new LiveChannel<LiveNotification>(
  'notifications:live',
  { maxPerOwner: 20 }
);

/**
 * Whether a notification is also emailed, and to whom: `true` to every
 * member, `'admins'` only to the admins and super admins. Anything about the
 * plan (a trial, a refused card, a dispute, channels a plan change switched
 * off) goes to the people who can change the plan; the whole team still sees
 * it in the app. `'admins'` applies to emails sent at once, not to the digest.
 */
export type NotificationEmail = boolean | 'admins';

/** How long one run holds a channel's notice (claimChannelNotice). */
const CHANNEL_NOTICE_CLAIM_SECONDS = 120;
// The Redis client holds a command until Redis is back; a notice never waits
// on that longer than this.
const REDIS_ANSWER_MS = 1000;

const channelNoticeKey = (
  orgId: string,
  integrationId: string,
  notice: string
) => `channel-notice:${orgId}:${integrationId}:${notice}`;

// undefined when Redis failed or did not answer in time
const redisAnswer = <T>(command: Promise<T>) =>
  Promise.race([
    command.catch(() => undefined),
    timer(REDIS_ANSWER_MS).then(() => undefined),
  ]);

@Injectable()
export class NotificationService {
  constructor(
    private _notificationRepository: NotificationsRepository,
    private _emailService: EmailService,
    private _organizationRepository: OrganizationRepository,
    private _temporalService: TemporalService
  ) {}

  getMainPageCount(organizationId: string, userId: string) {
    return this._notificationRepository.getMainPageCount(
      organizationId,
      userId
    );
  }

  getNotificationsPaginated(organizationId: string, page: number) {
    return this._notificationRepository.getNotificationsPaginated(
      organizationId,
      page
    );
  }

  /** `markRead` false lists them without moving the person's read time. */
  getNotifications(organizationId: string, userId: string, markRead = true) {
    return this._notificationRepository.getNotifications(
      organizationId,
      userId,
      markRead
    );
  }

  /**
   * Hands each notification created for the organization from now on to the
   * listener. Returns the function that stops it, or undefined when the
   * person already holds as many streams as one may.
   */
  subscribeLive(
    organizationId: string,
    userId: string,
    listener: LiveListener<LiveNotification>
  ) {
    return liveNotifications.subscribe(organizationId, listener, userId);
  }

  /**
   * Holds the notice of one channel for two minutes, so two runs that reach
   * it at the same moment send it once (the notice row, hasNotificationSince,
   * stays the lasting limit). True when this caller holds it, and when Redis
   * did not answer: the notice then goes out as it did without the hold.
   */
  async claimChannelNotice(
    orgId: string,
    integrationId: string,
    notice: string
  ) {
    const answer = await redisAnswer(
      ioRedis.set(
        channelNoticeKey(orgId, integrationId, notice),
        '1',
        'EX',
        CHANNEL_NOTICE_CLAIM_SECONDS,
        'NX'
      )
    );
    return answer !== null;
  }

  /** Lets the channel go when its notice could not be written. */
  async releaseChannelNotice(
    orgId: string,
    integrationId: string,
    notice: string
  ) {
    await redisAnswer(ioRedis.del(channelNoticeKey(orgId, integrationId, notice)));
  }

  hasNotificationSince(
    organizationId: string,
    content: string,
    link: string,
    since: Date
  ) {
    return this._notificationRepository.hasNotificationSince(
      organizationId,
      content,
      link,
      since
    );
  }

  /**
   * `email` is what the email says when the in-app line alone would make a poor
   * one. Without it the email is drawn from the subject, message and link.
   *
   * `digest` sends it with the hourly publishing summary instead of right away.
   */
  async inAppNotification(
    orgId: string,
    subject: string,
    message: string,
    sendEmail: NotificationEmail = false,
    digest = false,
    type: NotificationType = 'success',
    link?: string | null,
    email?: EmailContent,
    row?: EmailRow,
  ) {
    const created = await this._notificationRepository.createNotification(
      orgId,
      message,
      link
    );
    // Not awaited: the Redis client holds commands until Redis is back, and
    // the activity that made this notice must never wait on that. It never
    // throws, and a tab that missed the push still finds the row in the bell.
    if (created) {
      void liveNotifications.publish(orgId, created);
    }
    if (!sendEmail) {
      return;
    }

    const item: DigestItem = {
      title: subject,
      message,
      type,
      link,
      email,
      row,
    };

    if (digest) {
      try {
        // v3 is v2 (one summary drawn from these items) with the review ask
        // at its bottom. Each version runs under its own id, and nothing
        // signals the older ones any more: a v2 execution
        // (`digest_email_v2_<org>`) sends what it already holds at the end of
        // its hour and then waits empty, like the v1 ones before it, so no
        // item goes out twice and none is dropped.
        await this._temporalService.client
          .getRawClient()
          ?.workflow.signalWithStart('digestEmailWorkflowV3', {
            workflowId: 'digest_email_v3_' + orgId,
            signal: 'email',
            signalArgs: [[item]],
            taskQueue: 'main',
            workflowIdConflictPolicy: 'USE_EXISTING',
            args: [{ organizationId: orgId }],
            typedSearchAttributes: new TypedSearchAttributes([
              {
                key: organizationId,
                value: orgId,
              },
            ]),
          });
      } catch (err) {}

      return;
    }

    const content = email || noticeEmail(item);
    await this.sendEmailsToOrg(
      orgId,
      subject,
      emailContent(content),
      type,
      sendEmail === 'admins',
      content.footer === 'channel'
    );
  }

  /**
   * `channelStatus`: a channel status email (the 'channel' footer), which
   * goes only to members who keep sendInfoEmails on. Every other 'info'
   * email, a plan, trial or billing notice among them, goes to all of them.
   */
  async sendEmailsToOrg(
    orgId: string,
    subject: string,
    message: string,
    type?: NotificationType,
    adminsOnly = false,
    channelStatus = false
  ) {
    const userOrg = await this._organizationRepository.getAllUsersOrgs(orgId);
    for (const user of userOrg?.users || []) {
      // The member list holds people whose seat was switched off, whom the
      // digest and the streak email already skip (`getTeam`), and deleted
      // accounts, whose anonymized address the provider drops anyway.
      if (user.disabled || user.user.deletedAt) {
        continue;
      }
      if (adminsOnly && user.role !== 'ADMIN' && user.role !== 'SUPERADMIN') {
        continue;
      }
      // 'info' is sent regardless of the success and failure preferences
      if (type !== 'info') {
        // Filter users based on their email preferences
        if (type === 'success' && !user.user.sendSuccessEmails) {
          continue;
        }
        if (type === 'fail' && !user.user.sendFailureEmails) {
          continue;
        }
      }
      if (channelStatus && !user.user.sendInfoEmails) {
        continue;
      }
      await this.sendEmail(user.user.email, subject, message);
    }
  }

  async sendEmail(to: string, subject: string, html: string, replyTo?: string) {
    await this._emailService.sendEmail(to, subject, html, 'top', replyTo);
  }

  hasEmailProvider() {
    return this._emailService.hasProvider();
  }
}
