import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { before, describe, it } from 'node:test';

// The in-memory stand-in, whatever the shell's REDIS_URL: the Redis these
// tests talk to is the fake below, never a real one.
let LiveChannel: typeof import('./live.channel.ts').LiveChannel;
before(async () => {
  delete process.env.REDIS_URL;
  ({ LiveChannel } = await import('./live.channel.ts'));
});

/** One Redis server: every subscriber hears what anyone publishes. */
const fakeRedis = () => {
  const server = new EventEmitter();
  const subscribers: (EventEmitter & { channels: string[] })[] = [];
  return {
    subscribers,
    publish: async (channel: string, message: string) => {
      server.emit('message', channel, message);
      return 1;
    },
    subscriber: () => {
      const connection = Object.assign(new EventEmitter(), {
        channels: [] as string[],
        subscribe: async (channel: string) => {
          connection.channels.push(channel);
          server.on('message', (sent: string, message: string) => {
            if (connection.channels.includes(sent)) {
              connection.emit('message', sent, message);
            }
          });
          return 1;
        },
        disconnect: () => {
          connection.channels = [];
        },
      });
      subscribers.push(connection);
      return connection as any;
    },
  };
};

const inProcess = () =>
  new LiveChannel<{ id: string }>('test', {
    redis: fakeRedis(),
    hasRedis: () => false,
  });
const collect = (into: string[], prefix = '') => ({
  deliver: (p: { id: string }) => into.push(`${prefix}${p.id}`),
  close: () => {},
});

describe('LiveChannel', () => {
  it('hands a message to the listeners of its key only', async () => {
    const channel = inProcess();
    const a: string[] = [];
    const b: string[] = [];
    channel.subscribe('org-a', collect(a));
    channel.subscribe('org-b', collect(b));

    await channel.publish('org-a', { id: '1' });
    await channel.publish('org-c', { id: '2' });

    assert.deepEqual(a, ['1']);
    assert.deepEqual(b, []);
  });

  it('reaches every process through Redis, each with one subscriber', async () => {
    const redis = fakeRedis();
    const options = { redis, hasRedis: () => true };
    const backend1 = new LiveChannel<{ id: string }>('pq:test', options);
    const backend2 = new LiveChannel<{ id: string }>('pq:test', options);
    const orchestrator = new LiveChannel<{ id: string }>('pq:test', options);
    const got1: string[] = [];
    const got2: string[] = [];
    backend1.subscribe('org', collect(got1));
    backend1.subscribe('org', collect(got1, 'tab2:'));
    backend2.subscribe('org', collect(got2));

    await orchestrator.publish('org', { id: 'n1' });

    assert.deepEqual(got1, ['n1', 'tab2:n1']);
    assert.deepEqual(got2, ['n1']);
    // one connection per listening process, none for the one that publishes
    assert.equal(redis.subscribers.length, 2);
  });

  it('stops delivering once unsubscribed, and forgets the empty key', async () => {
    const channel = inProcess();
    const got: string[] = [];
    const stop = channel.subscribe('org', collect(got))!;
    assert.equal(channel.size(), 1);
    stop();
    stop();
    await channel.publish('org', { id: '1' });
    assert.deepEqual(got, []);
    assert.equal(channel.size(), 0);
  });

  it('never throws from publish, and a failing listener does not stop the others', async () => {
    const failing = {
      publish: async () => {
        throw new Error('down');
      },
      subscriber: fakeRedis().subscriber,
    };
    await new LiveChannel('test', { redis: failing, hasRedis: () => true }).publish(
      'org',
      {}
    );

    const channel = inProcess();
    const got: string[] = [];
    channel.subscribe('org', {
      deliver: () => {
        throw new Error('socket gone');
      },
      close: () => {},
    });
    channel.subscribe('org', collect(got));
    await channel.publish('org', { id: '1' });
    assert.deepEqual(got, ['1']);
  });

  it('ignores what is not one of its messages', async () => {
    const redis = fakeRedis();
    const channel = new LiveChannel<{ id: string }>('pq:test', {
      redis,
      hasRedis: () => true,
    });
    const got: unknown[] = [];
    channel.subscribe('org', { deliver: (p) => got.push(p), close: () => {} });
    await redis.publish('pq:test', 'not json');
    await redis.publish('pq:test', JSON.stringify({ payload: { id: 'no key' } }));
    await redis.publish('pq:other', JSON.stringify({ key: 'org', payload: {} }));
    assert.deepEqual(got, []);
  });

  it('holds at most maxPerOwner listeners for one owner, and frees a place when one stops', () => {
    const channel = new LiveChannel<{ id: string }>('test', {
      hasRedis: () => false,
      maxPerOwner: 2,
    });
    const first = channel.subscribe('org', collect([]), 'user-1');
    assert.ok(channel.subscribe('org', collect([]), 'user-1'));
    assert.equal(channel.subscribe('org', collect([]), 'user-1'), undefined);
    // another person, and a listener with no owner, are not counted with it
    assert.ok(channel.subscribe('org', collect([]), 'user-2'));
    assert.ok(channel.subscribe('org', collect([])));
    assert.equal(channel.size(), 4);

    first!();
    first!();
    assert.ok(channel.subscribe('org', collect([]), 'user-1'));
    assert.equal(channel.subscribe('org', collect([]), 'user-1'), undefined);
  });

  it('asks every listener to read again when Redis is back after a break', () => {
    const redis = fakeRedis();
    const channel = new LiveChannel<{ id: string }>('pq:test', {
      redis,
      hasRedis: () => true,
    });
    let resyncs = 0;
    channel.subscribe('a', { ...collect([]), resync: () => resyncs++ });
    channel.subscribe('b', { ...collect([]), resync: () => resyncs++ });
    const [connection] = redis.subscribers;

    connection.emit('ready');
    assert.equal(resyncs, 0, 'the first ready is the connection opening');
    connection.emit('error', new Error('ECONNRESET'));
    connection.emit('ready');
    assert.equal(resyncs, 2);
  });

  it('ends every listener on shutdown and lets go of Redis', async () => {
    const redis = fakeRedis();
    const channel = new LiveChannel<{ id: string }>('pq:test', {
      redis,
      hasRedis: () => true,
    });
    let closed = 0;
    channel.subscribe('a', { deliver: () => {}, close: () => closed++ });
    channel.subscribe('b', {
      deliver: () => {},
      close: () => {
        closed++;
        throw new Error('already gone');
      },
    });
    channel.subscribe('b', { deliver: () => {}, close: () => closed++ });

    channel.closeAll();

    assert.equal(closed, 3);
    assert.equal(channel.size(), 0);
    assert.deepEqual(redis.subscribers[0].channels, []);

    // one opened during the drain is ended at once, with no new connection
    let late = 0;
    channel.subscribe('c', { deliver: () => {}, close: () => late++ });
    assert.equal(late, 1);
    assert.equal(channel.size(), 0);
    assert.equal(redis.subscribers.length, 1);
  });
});
