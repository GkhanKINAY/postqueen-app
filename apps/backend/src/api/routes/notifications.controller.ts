import { Controller, Get, HttpException, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { Organization, User } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { ApiTags } from '@nestjs/swagger';
import { isForeignCrossSiteRequest } from '@gitroom/helpers/auth/same-origin';

/**
 * Below every proxy's idle limit (nginx reads time out after 60 s by default),
 * so a quiet stream is never cut for being quiet. A ping is an event, not a
 * comment, so the browser sees it too and can tell a dead stream from a quiet
 * one.
 */
const HEARTBEAT_MS = 25_000;
/**
 * A stream is signed in once, when it opens. Ending it after a minute (and a
 * random part of another ten seconds, so tabs opened together do not come
 * back together) makes the browser open a new one through the auth
 * middleware again: a session that was signed out or ended by a password
 * reset, a member who was removed or disabled, or an impersonation that
 * ended, stops getting the workspace's notices within about a minute.
 */
const LIFETIME_MS = 60_000;
/**
 * A notice handed over this long after it was made was held up on the way
 * (Redis was away): it still lights the dot, but pops no toast. Measured here,
 * on one clock, never against the browser's, which can be minutes off.
 */
const LATE_MS = 2 * 60_000;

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

  /**
   * Also marks them read: the bell asks for it only when it opens. Not for a
   * page on another site, which GETs let through (the list itself is no use
   * to it: CORS keeps the answer from it).
   */
  @Get('/list')
  async notifications(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Req() req: Request
  ) {
    return this._notificationsService.getNotifications(
      organization.id,
      user.id,
      !isForeignCrossSiteRequest(req.headers)
    );
  }

  /**
   * Server-sent events: each notification created for this organization, the
   * moment it is created, to every open tab of it. A GET, so the same-origin
   * rule for session writes has nothing to refuse, and the session cookie
   * signs it in like any other route.
   *
   * `ping` every 25 s keeps proxies from closing a quiet stream and tells the
   * browser it is alive; `resync` after Redis was away, when notices may have
   * been lost; `bye` before the stream ends after its minute, so the browser
   * opens the next one at once. nginx buffers proxied responses unless the
   * response opts out, which `X-Accel-Buffering` does (see
   * copilot.controller.ts); main.ts leaves `text/event-stream` uncompressed.
   */
  @Get('/stream')
  stream(
    @GetOrgFromRequest() organization: Organization,
    @GetUserFromRequest() user: User,
    @Res() res: Response
  ) {
    // A tab that went away while the auth middleware ran already fired
    // 'close', so nothing below would ever be let go (as start.mcp.ts).
    if (res.destroyed) {
      return;
    }
    const send = (event: string, data: unknown) =>
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const stop = this._notificationsService.subscribeLive(
      organization.id,
      user.id,
      {
        deliver: (notification) =>
          send('notification', {
            ...notification,
            late:
              Date.now() - new Date(notification.createdAt).getTime() >
              LATE_MS,
          }),
        resync: () => send('resync', {}),
        close: () => res.end(),
      }
    );
    if (!stop) {
      throw new HttpException(
        'Too many notification streams are open for this account. Close some tabs and reload.',
        429
      );
    }
    // The process is shutting down and the listener was ended at once.
    if (res.writableEnded) {
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    // Opens the stream at once, so the browser knows it is connected.
    send('ping', {});

    const heartbeat = setInterval(() => send('ping', {}), HEARTBEAT_MS);
    const lifetime = setTimeout(() => {
      send('bye', {});
      res.end();
    }, LIFETIME_MS + Math.random() * 10_000);
    // The response's close, not the request's: it is the one that fires when
    // the browser goes away (or the stream is ended above).
    res.on('close', () => {
      clearInterval(heartbeat);
      clearTimeout(lifetime);
      stop();
    });
  }
}
