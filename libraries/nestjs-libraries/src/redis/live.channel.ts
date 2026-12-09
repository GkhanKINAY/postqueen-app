import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';

type LiveListener<T> = {
  deliver: (payload: T) => void;
  close: () => void;
};

/** The two Redis calls a channel makes: one to send, one connection to listen on. */
export type LiveChannelRedis = {
  publish: (channel: string, message: string) => Promise<unknown>;
  subscriber: () => Pick<Redis, 'on' | 'subscribe' | 'disconnect'>;
};

const sharedRedis: LiveChannelRedis = {
  publish: (channel, message) => ioRedis.publish(channel, message),
  // A connection in subscriber mode runs nothing else, so it is its own.
  // ioredis subscribes it again by itself after a reconnect.
  subscriber: () => ioRedis.duplicate(),
};

/**
 * Something one process wants every other process to hear right away, handed
 * to whoever in each process listens under the same key (an organization).
 *
 * The orchestrator creates most notifications and the backend holds the
 * browsers' streams, so a message goes through one Redis channel that every
 * backend process subscribes to once, and each process passes it on to its
 * own listeners for that key. Redis pub/sub keeps nothing: a process that is
 * not listening when a message is sent never gets it, which is fine for what
 * is only a nudge (the list itself is read from the database).
 *
 * Without REDIS_URL `ioRedis` is the in-memory stand-in, which has no pub/sub,
 * so a message reaches the listeners of the process that sent it and no other.
 */
export class LiveChannel<T> {
  private readonly listeners = new Map<string, Set<LiveListener<T>>>();
  private subscriber?: ReturnType<LiveChannelRedis['subscriber']>;
  private loggedError = false;
  private closed = false;

  constructor(
    private readonly name: string,
    private readonly redis: LiveChannelRedis = sharedRedis,
    private readonly hasRedis = () => !!process.env.REDIS_URL
  ) {}

  /** Never throws: a failed send must not fail what created the message. */
  async publish(key: string, payload: T) {
    const message = JSON.stringify({ key, payload });
    if (!this.hasRedis()) {
      this.dispatch(message);
      return;
    }
    try {
      await this.redis.publish(this.name, message);
    } catch (err) {
      Logger.warn(
        `Could not publish on ${this.name}: ${(err as Error)?.message || err}`,
        'LiveChannel'
      );
    }
  }

  /**
   * `close` is called when the process shuts down (`closeAll`). The returned
   * function stops the delivery; call it when the listener goes away.
   */
  subscribe(
    key: string,
    deliver: (payload: T) => void,
    close: () => void
  ): () => void {
    // Shutting down: a stream opened during the drain ends at once rather than
    // open a new Redis connection and hold the server's close.
    if (this.closed) {
      close();
      return () => {};
    }
    this.listen();
    const listener: LiveListener<T> = { deliver, close };
    const forKey = this.listeners.get(key) || new Set<LiveListener<T>>();
    forKey.add(listener);
    this.listeners.set(key, forKey);
    return () => {
      forKey.delete(listener);
      if (!forKey.size && this.listeners.get(key) === forKey) {
        this.listeners.delete(key);
      }
    };
  }

  /** How many listeners this process holds, for every key together. */
  size() {
    let total = 0;
    for (const forKey of this.listeners.values()) {
      total += forKey.size;
    }
    return total;
  }

  /**
   * Ends every listener, on shutdown. An open stream would otherwise hold the
   * server's close for its whole grace period; ended, the browser reconnects
   * to whichever process is up.
   */
  closeAll() {
    this.closed = true;
    const all = [...this.listeners.values()].flatMap((forKey) => [...forKey]);
    this.listeners.clear();
    for (const listener of all) {
      try {
        listener.close();
      } catch (err) {
        // one stream that cannot be ended must not keep the others open
      }
    }
    this.subscriber?.disconnect();
    this.subscriber = undefined;
  }

  // Once per process, on the first listener: the orchestrator only ever
  // publishes and never opens a second connection.
  private listen() {
    if (this.subscriber || !this.hasRedis()) {
      return;
    }
    const subscriber = this.redis.subscriber();
    this.subscriber = subscriber;
    subscriber.on('message', (channel: string, message: string) => {
      if (channel === this.name) {
        this.dispatch(message);
      }
    });
    subscriber.on('error', (err: Error) => {
      if (this.loggedError) {
        return;
      }
      this.loggedError = true;
      Logger.warn(
        `Listening on ${this.name} failed, live updates wait for the reconnect: ${err?.message}`,
        'LiveChannel'
      );
    });
    subscriber.on('ready', () => {
      this.loggedError = false;
    });
    subscriber.subscribe(this.name).catch((err: Error) => {
      Logger.warn(
        `Could not subscribe to ${this.name}: ${err?.message}`,
        'LiveChannel'
      );
    });
  }

  private dispatch(message: string) {
    let parsed: { key?: unknown; payload?: T };
    try {
      parsed = JSON.parse(message);
    } catch (err) {
      return;
    }
    if (typeof parsed?.key !== 'string') {
      return;
    }
    const forKey = this.listeners.get(parsed.key);
    if (!forKey) {
      return;
    }
    for (const listener of [...forKey]) {
      try {
        listener.deliver(parsed.payload as T);
      } catch (err) {
        // a stream that broke mid-write is dropped by its own close handler
      }
    }
  }
}
