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
// The rows are made now: a pushed notice is on time.
const createdAt = () => new Date();
const service = () =>
  new NotificationService(
    {
      createNotification: async (
        organizationId: string,
        content: string,
        link?: string | null
      ) => ({
        id: `n${++created}`,
        createdAt: createdAt(),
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
    controller.stream({ id: organizationId }, { id: 'user-1' }, res)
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

  /** A response the stream can write to, without a server. */
  const fakeResponse = () => {
    const written: string[] = [];
    const state = { ended: 0 };
    const res: any = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      status: () => res,
      setHeader: () => res,
      flushHeaders: () => undefined,
      write: (chunk: string) => written.push(chunk),
      end: () => {
        state.ended++;
        res.writableEnded = true;
        res.emit('close');
      },
    });
    return { res, written, state };
  };

  it('answers with an unbuffered event stream that opens at once', async () => {
    const served = track(await serve(service(), 'org-a'));
    const stream = await open(served.url);
    await wait(20);

    assert.equal(stream.res.statusCode, 200);
    assert.match(String(stream.res.headers['content-type']), /^text\/event-stream/);
    assert.equal(stream.res.headers['x-accel-buffering'], 'no');
    assert.match(String(stream.res.headers['cache-control']), /no-cache/);
    assert.match(stream.text(), /^event: ping\ndata: \{\}\n\n/);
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

    const event = mine
      .text()
      .split('\n\n')
      .find((e) => e.startsWith('event: notification'));
    assert.ok(event, mine.text());
    const [eventLine, dataLine] = event.split('\n');
    assert.equal(eventLine, 'event: notification');
    const sent = JSON.parse(dataLine.replace(/^data: /, ''));
    assert.deepEqual(
      { ...sent, createdAt: typeof sent.createdAt },
      {
        id: `n${created}`,
        createdAt: 'string',
        content: 'Your post went live',
        link: 'https://example.com/p/1',
        late: false,
      }
    );
    assert.doesNotMatch(theirs.text(), /event: notification/);

    mine.close();
    theirs.close();
  });

  // Held up on the way (Redis was away): the server's clock says so, so a
  // browser clock that is off cannot hide every toast.
  it('marks a notice handed over more than two minutes after it was made as late', () => {
    const { res, written } = fakeResponse();
    let deliver: any;
    new NotificationsController({
      subscribeLive: (_org: string, _user: string, listener: any) => {
        deliver = listener.deliver;
        return () => {};
      },
    }).stream({ id: 'org-late' }, { id: 'user-late' }, res);
    const now = Date.now();
    deliver({ id: 'fresh', createdAt: new Date(now - 5_000).toISOString(), content: 'x', link: null });
    deliver({ id: 'held', createdAt: new Date(now - 3 * 60_000).toISOString(), content: 'x', link: null });
    const sent = written
      .filter((w) => w.startsWith('event: notification'))
      .map((w) => JSON.parse(w.split('\n')[1].replace(/^data: /, '')));
    assert.deepEqual(
      sent.map((n) => [n.id, n.late]),
      [
        ['fresh', false],
        ['held', true],
      ]
    );
    res.end();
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

  it('pings every 25 s, and says bye after about a minute so the tab signs in again', () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
      const { res, written, state } = fakeResponse();
      const before = liveNotifications.size();
      new NotificationsController(service()).stream(
        { id: 'org-timers' },
        { id: 'user-timers' },
        res
      );
      assert.equal(liveNotifications.size(), before + 1);
      const pings = () =>
        written.filter((w) => w === 'event: ping\ndata: {}\n\n').length;
      assert.equal(pings(), 1, 'one at once');

      mock.timers.tick(25_000);
      assert.equal(pings(), 2);
      mock.timers.tick(34_000);
      assert.equal(state.ended, 0);
      mock.timers.tick(12_000);
      assert.equal(state.ended, 1);
      assert.equal(written.at(-1), 'event: bye\ndata: {}\n\n');
      // and once closed, nothing is left behind
      assert.equal(liveNotifications.size(), before);
      const count = written.length;
      mock.timers.tick(60_000);
      assert.equal(written.length, count);
    } finally {
      mock.timers.reset();
    }
  });

  it('refuses a 21st stream for one person with a 429, and takes one again once a stream ends', () => {
    const open = Array.from({ length: 20 }, () => fakeResponse());
    const controller = new NotificationsController(service());
    for (const { res } of open) {
      controller.stream({ id: 'org-cap' }, { id: 'user-cap' }, res);
    }
    assert.throws(
      () =>
        controller.stream({ id: 'org-cap' }, { id: 'user-cap' }, fakeResponse().res),
      (err: any) => err.getStatus() === 429
    );
    // another person in the same workspace is not counted with them
    controller.stream({ id: 'org-cap' }, { id: 'user-other' }, fakeResponse().res);

    open[0].res.end();
    controller.stream({ id: 'org-cap' }, { id: 'user-cap' }, fakeResponse().res);
    for (const { res } of open.slice(1)) {
      res.end();
    }
  });

  it('tells the open streams to read again when Redis was away', () => {
    const { res, written } = fakeResponse();
    const stop = (fn: any) => fn;
    new NotificationsController({
      subscribeLive: (_org: string, _user: string, listener: any) => {
        setImmediate(() => listener.resync());
        return stop(() => {});
      },
    }).stream({ id: 'org-resync' }, { id: 'user-resync' }, res);
    return new Promise<void>((resolve) =>
      setImmediate(() => {
        assert.ok(written.includes('event: resync\ndata: {}\n\n'));
        res.end();
        resolve();
      })
    );
  });

  it('subscribes nothing for a tab that went away while it was signed in', () => {
    const before = liveNotifications.size();
    const res = Object.assign(new EventEmitter(), {
      destroyed: true,
      status: () => {
        throw new Error('nothing is written to a closed response');
      },
    });
    new NotificationsController(service()).stream(
      { id: 'org-gone' },
      { id: 'user-gone' },
      res
    );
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

describe('GET /notifications/list', () => {
  const asked: boolean[] = [];
  const controller = () =>
    new NotificationsController({
      getNotifications: async (_org: string, _user: string, markRead: boolean) => {
        asked.push(markRead);
        return { notifications: [] };
      },
    });

  // GETs pass the session's CSRF rule, and reading the list marks it read.
  it('marks it read for the app, and lists it without marking for another site', async () => {
    const previous = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'https://app.example.com';
    asked.length = 0;
    const read = (headers: Record<string, string>) =>
      controller().notifications({ id: 'user' }, { id: 'org' }, { headers });

    await read({ 'sec-fetch-site': 'same-origin' });
    await read({});
    await read({ 'sec-fetch-site': 'cross-site', origin: 'https://app.example.com' });
    await read({ 'sec-fetch-site': 'cross-site' });
    await read({ 'sec-fetch-site': 'cross-site', referer: 'https://evil.example/x' });

    assert.deepEqual(asked, [true, true, true, false, false]);
    if (previous === undefined) {
      delete process.env.FRONTEND_URL;
    } else {
      process.env.FRONTEND_URL = previous;
    }
  });
});
