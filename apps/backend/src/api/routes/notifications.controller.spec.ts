import 'reflect-metadata';
import assert from 'node:assert/strict';
import { request, type IncomingMessage, type Server } from 'node:http';
import { after, before, describe, it, mock } from 'node:test';
import { EventEmitter } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import express from 'express';

// Delivered in this process, whatever the shell's REDIS_URL: no Redis here.
let NotificationsController: any;
let NotificationService: any;
let liveNotifications: any;
before(async () => {
  delete process.env.REDIS_URL;
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  ({ NotificationsController } = await import('./notifications.controller.ts'));
  ({ NotificationService, liveNotifications } = await import(
    '../../../../../libraries/nestjs-libraries/src/database/prisma/notifications/notification.service.ts'
  ));
});

let created = 0;
const service = () =>
  new NotificationService(
    {
      createNotification: async (
        organizationId: string,
        content: string,
        link?: string | null
      ) => ({
        id: `n${++created}`,
        createdAt: new Date('2026-12-09T10:00:00Z'),
        content,
        link: link || null,
      }),
    } as any,
    {} as any,
    {} as any,
    {} as any
  );

/** The stream route on a real server, signed in as the organization given. */
const serve = async (notifications: any, organizationId: string) => {
  const controller = new NotificationsController(notifications);
  const app = express();
  app.get('/notifications/stream', (req, res) =>
    controller.stream({ id: organizationId }, res)
  );
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as { port: number };
  return { server, url: `http://127.0.0.1:${port}/notifications/stream` };
};

/** Opens the stream and collects what arrives on it. */
const open = (url: string) =>
  new Promise<{ res: IncomingMessage; text: () => string; close: () => void }>(
    (resolve, reject) => {
      let body = '';
      const req = request(url, (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        resolve({ res, text: () => body, close: () => req.destroy() });
      });
      req.on('error', (err: any) => {
        if (err?.code !== 'ECONNRESET') reject(err);
      });
      req.end();
    }
  );

/** Until the server has seen every closed stream go. */
const settled = async () => {
  let last = -1;
  while (last !== liveNotifications.size()) {
    last = liveNotifications.size();
    await wait(30);
  }
};

describe('GET /notifications/stream', () => {
  const servers: Server[] = [];
  const track = <T extends { server: Server }>(served: T) => {
    servers.push(served.server);
    return served;
  };
  after(() => {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  });

  it('answers with an unbuffered event stream that opens at once', async () => {
    const served = track(await serve(service(), 'org-a'));
    const stream = await open(served.url);
    await wait(20);

    assert.equal(stream.res.statusCode, 200);
    assert.match(String(stream.res.headers['content-type']), /^text\/event-stream/);
    assert.equal(stream.res.headers['x-accel-buffering'], 'no');
    assert.match(String(stream.res.headers['cache-control']), /no-cache/);
    assert.match(stream.text(), /^: connected\n\n/);
    stream.close();
  });

  it('pushes a notification the moment it is created, to its organization only', async () => {
    const notifications = service();
    const served = track(await serve(notifications, 'org-a'));
    const mine = await open(served.url);
    const other = track(await serve(notifications, 'org-b'));
    const theirs = await open(other.url);
    await wait(20);

    await notifications.inAppNotification(
      'org-a',
      'Post went live',
      'Your post went live',
      false,
      false,
      'success',
      'https://example.com/p/1'
    );
    await wait(20);

    const event = mine.text().split('\n\n').find((e) => e.startsWith('event:'));
    assert.ok(event, mine.text());
    const [eventLine, dataLine] = event.split('\n');
    assert.equal(eventLine, 'event: notification');
    assert.deepEqual(JSON.parse(dataLine.replace(/^data: /, '')), {
      id: `n${created}`,
      createdAt: '2026-12-09T10:00:00.000Z',
      content: 'Your post went live',
      link: 'https://example.com/p/1',
    });
    assert.doesNotMatch(theirs.text(), /event:/);

    mine.close();
    theirs.close();
  });

  it('lets go of the subscription when the tab goes away', async () => {
    const served = track(await serve(service(), 'org-gone'));
    await settled();
    const before = liveNotifications.size();
    const stream = await open(served.url);
    await wait(20);
    assert.equal(liveNotifications.size(), before + 1);

    stream.close();
    await settled();
    assert.equal(liveNotifications.size(), before);
  });

  it('never fails the notification when the push cannot be made', async () => {
    const notifications = new NotificationService(
      { createNotification: async () => undefined } as any,
      {} as any,
      {} as any,
      {} as any
    );
    await notifications.inAppNotification('org-a', 'Subject', 'Message');
  });

  it('comments every 25 s, and ends after about ten minutes so the tab signs in again', () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
      const written: string[] = [];
      let ended = 0;
      const res = Object.assign(new EventEmitter(), {
        status: () => res,
        setHeader: () => res,
        flushHeaders: () => undefined,
        write: (chunk: string) => written.push(chunk),
        end: () => {
          ended++;
          res.emit('close');
        },
      });
      const before = liveNotifications.size();
      new NotificationsController(service()).stream({ id: 'org-timers' }, res);
      assert.equal(liveNotifications.size(), before + 1);

      mock.timers.tick(25_000);
      assert.equal(written.filter((w) => w === ': ping\n\n').length, 1);
      mock.timers.tick(9 * 60_000);
      assert.equal(ended, 0);
      mock.timers.tick(2 * 60_000);
      assert.equal(ended, 1);
      // and once closed, nothing is left behind
      assert.equal(liveNotifications.size(), before);
      const pings = written.length;
      mock.timers.tick(60_000);
      assert.equal(written.length, pings);
    } finally {
      mock.timers.reset();
    }
  });

  it('subscribes nothing for a tab that went away while it was signed in', () => {
    const before = liveNotifications.size();
    const res = Object.assign(new EventEmitter(), {
      destroyed: true,
      status: () => {
        throw new Error('nothing is written to a closed response');
      },
    });
    new NotificationsController(service()).stream({ id: 'org-gone' }, res);
    assert.equal(liveNotifications.size(), before);
  });

  // Last: the channel stays closed afterwards, as the process exits.
  it('ends every stream on shutdown, so the server can close', async () => {
    const served = track(await serve(service(), 'org-shutdown'));
    const stream = await open(served.url);
    await wait(20);
    const ended = new Promise((resolve) => stream.res.on('end', resolve));

    liveNotifications.closeAll();

    await ended;
    assert.equal(liveNotifications.size(), 0);
  });
});
