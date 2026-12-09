import { Controller, Get, Res } from '@nestjs/common';
import { Response } from 'express';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { Organization, User } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { ApiTags } from '@nestjs/swagger';

/**
 * Below every proxy's idle limit (nginx reads time out after 60 s by default),
 * so a quiet stream is never cut for being quiet.
 */
const HEARTBEAT_MS = 25_000;
/**
 * A stream is signed in once, when it opens. Ending it after this long (and a
 * random minute, so tabs opened together do not come back together) makes the
 * browser open a new one through the auth middleware again, so a session that
 * ended or a member who was removed stops getting the workspace's notices.
 */
const LIFETIME_MS = 10 * 60_000;

@ApiTags('Notifications')
@Controller('/notifications')
export class NotificationsController {
  constructor(private _notificationsService: NotificationService) {}
  @Get('/')
  async mainPageList(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization
  ) {
    return this._notificationsService.getMainPageCount(
      organization.id,
      user.id
    );
  }

  /** Also marks them read: the bell asks for it only when it opens. */
  @Get('/list')
  async notifications(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization
  ) {
    return this._notificationsService.getNotifications(
      organization.id,
      user.id
    );
  }

  /**
   * Server-sent events: each notification created for this organization, the
   * moment it is created, to every open tab of it. A GET, so the same-origin
   * rule for session writes has nothing to refuse, and the session cookie
   * signs it in like any other route.
   *
   * Comments every 25 s keep proxies from closing a quiet stream. nginx
   * buffers proxied responses unless the response opts out, which
   * `X-Accel-Buffering` does (see copilot.controller.ts); main.ts leaves
   * `text/event-stream` uncompressed.
   */
  @Get('/stream')
  stream(
    @GetOrgFromRequest() organization: Organization,
    @Res() res: Response
  ) {
    // A tab that went away while the auth middleware ran already fired
    // 'close', so nothing below would ever be let go (as start.mcp.ts).
    if (res.destroyed) {
      return;
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    // Opens the stream at once, so the browser knows it is connected.
    res.write(': connected\n\n');

    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
    const lifetime = setTimeout(
      () => res.end(),
      LIFETIME_MS + Math.random() * 60_000
    );
    const stop = this._notificationsService.subscribeLive(
      organization.id,
      (notification) =>
        res.write(
          `event: notification\ndata: ${JSON.stringify(notification)}\n\n`
        ),
      () => res.end()
    );
    // The response's close, not the request's: it is the one that fires when
    // the browser goes away (or the stream is ended above).
    res.on('close', () => {
      clearInterval(heartbeat);
      clearTimeout(lifetime);
      stop();
    });
  }
}
