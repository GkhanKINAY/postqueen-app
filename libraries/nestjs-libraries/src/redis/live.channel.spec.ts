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

describe('LiveChannel', () => {
  it('hands a message to the listeners of its key only', async () => {
    const channel = new LiveChannel<{ id: string }>('test', fakeRedis(), () => false);
    const a: string[] = [];
    const b: string[] = [];
    channel.subscribe('org-a', (p) => a.push(p.id), () => {});
    channel.subscribe('org-b', (p) => b.push(p.id), () => {});

    await channel.publish('org-a', { id: '1' });
    await channel.publish('org-c', { id: '2' });

    assert.deepEqual(a, ['1']);
    assert.deepEqual(b, []);
  });

  it('reaches every process through Redis, each with one subscriber', async () => {
    const redis = fakeRedis();
    const backend1 = new LiveChannel<{ id: string }>('pq:test', redis, () => true);
    const backend2 = new LiveChannel<{ id: string }>('pq:test', redis, () => true);
    const orchestrator = new LiveChannel<{ id: string }>('pq:test', redis, () => true);
    const got1: string[] = [];
    const got2: string[] = [];
    backend1.subscribe('org', (p) => got1.push(p.id), () => {});
    backend1.subscribe('org', (p) => got1.push(`tab2:${p.id}`), () => {});
    backend2.subscribe('org', (p) => got2.push(p.id), () => {});

    await orchestrator.publish('org', { id: 'n1' });

    assert.deepEqual(got1, ['n1', 'tab2:n1']);
    assert.deepEqual(got2, ['n1']);
    // one connection per listening process, none for the one that publishes
    assert.equal(redis.subscribers.length, 2);
  });

  it('stops delivering once unsubscribed, and forgets the empty key', async () => {
    const channel = new LiveChannel<{ id: string }>('test', fakeRedis(), () => false);
    const got: string[] = [];
    const stop = channel.subscribe('org', (p) => got.push(p.id), () => {});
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
    await new LiveChannel('test', failing, () => true).publish('org', {});

    const channel = new LiveChannel<{ id: string }>('test', fakeRedis(), () => false);
    const got: string[] = [];
    channel.subscribe('org', () => {
      throw new Error('socket gone');
    }, () => {});
    channel.subscribe('org', (p) => got.push(p.id), () => {});
    await channel.publish('org', { id: '1' });
    assert.deepEqual(got, ['1']);
  });

  it('ignores what is not one of its messages', async () => {
    const redis = fakeRedis();
    const channel = new LiveChannel<{ id: string }>('pq:test', redis, () => true);
    const got: unknown[] = [];
    channel.subscribe('org', (p) => got.push(p), () => {});
    await redis.publish('pq:test', 'not json');
    await redis.publish('pq:test', JSON.stringify({ payload: { id: 'no key' } }));
    await redis.publish('pq:other', JSON.stringify({ key: 'org', payload: {} }));
    assert.deepEqual(got, []);
  });

  it('ends every listener on shutdown and lets go of Redis', async () => {
    const redis = fakeRedis();
    const channel = new LiveChannel<{ id: string }>('pq:test', redis, () => true);
    let closed = 0;
    channel.subscribe('a', () => {}, () => closed++);
    channel.subscribe('b', () => {}, () => {
      closed++;
      throw new Error('already gone');
    });
    channel.subscribe('b', () => {}, () => closed++);

    channel.closeAll();

    assert.equal(closed, 3);
    assert.equal(channel.size(), 0);
    assert.deepEqual(redis.subscribers[0].channels, []);

    // one opened during the drain is ended at once, with no new connection
    let late = 0;
    channel.subscribe('c', () => {}, () => late++);
    assert.equal(late, 1);
    assert.equal(channel.size(), 0);
    assert.equal(redis.subscribers.length, 1);
  });
});
