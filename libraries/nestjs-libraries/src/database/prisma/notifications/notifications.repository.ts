import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';

@Injectable()
export class NotificationsRepository {
  constructor(
    private _notifications: PrismaRepository<'notifications'>,
    private _user: PrismaRepository<'user'>
  ) {}

  getLastReadNotification(userId: string) {
    return this._user.model.user.findFirst({
      where: {
        id: userId,
      },
      select: {
        lastReadNotifications: true,
      },
    });
  }

  async getMainPageCount(organizationId: string, userId: string) {
    const { lastReadNotifications } = (await this.getLastReadNotification(
      userId
    ))!;

    return {
      total: await this._notifications.model.notifications.count({
        where: {
          organizationId,
          createdAt: {
            gt: lastReadNotifications!,
          },
        },
      }),
    };
  }

  createNotification(
    organizationId: string,
    content: string,
    link?: string | null
  ) {
    return this._notifications.model.notifications.create({
      data: {
        organizationId,
        content,
        ...(link ? { link } : {}),
      },
      select: {
        id: true,
        createdAt: true,
        content: true,
        link: true,
      },
    });
  }

  async getNotificationsSince(organizationId: string, since: string) {
    return this._notifications.model.notifications.findMany({
      where: {
        organizationId,
        createdAt: {
          gte: new Date(since),
        },
      },
    });
  }

  /** Whether the organization got this same notice, with this link, since `since`. */
  async hasNotificationSince(
    organizationId: string,
    content: string,
    link: string,
    since: Date
  ) {
    return !!(await this._notifications.model.notifications.findFirst({
      where: {
        organizationId,
        content,
        link,
        deletedAt: null,
        createdAt: {
          gte: since,
        },
      },
      select: { id: true },
    }));
  }

  async getNotificationsPaginated(organizationId: string, page: number) {
    const limit = 100;
    const skip = page * limit;

    const where = {
      organizationId,
      deletedAt: null as Date | null,
    };

    const [notifications, total] = await Promise.all([
      this._notifications.model.notifications.findMany({
        where,
        orderBy: {
          createdAt: 'desc',
        },
        skip,
        take: limit,
        select: {
          id: true,
          content: true,
          link: true,
          createdAt: true,
        },
      }),
      this._notifications.model.notifications.count({ where }),
    ]);

    return {
      notifications,
      total,
      page,
      limit,
      hasMore: skip + notifications.length < total,
    };
  }

  async getNotifications(
    organizationId: string,
    userId: string,
    markRead = true
  ) {
    const { lastReadNotifications } = (await this.getLastReadNotification(
      userId
    ))!;

    // Opening the list is reading it, as in Postiz: the badge count starts
    // again from now. The cutoff from before is what the panel paints the
    // unread rows from, so it goes back with the list. The panel asks for the
    // list only when it opens.
    if (markRead) {
      await this._user.model.user.update({
        where: {
          id: userId,
        },
        data: {
          lastReadNotifications: new Date(),
        },
      });
    }

    return {
      lastReadNotifications,
      notifications: await this._notifications.model.notifications.findMany({
        orderBy: {
          createdAt: 'desc',
        },
        take: 10,
        where: {
          organizationId,
        },
        select: {
          id: true,
          createdAt: true,
          content: true,
          link: true,
        },
      }),
    };
  }
}
