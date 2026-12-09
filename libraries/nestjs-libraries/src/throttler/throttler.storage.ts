import { ThrottlerStorage } from '@nestjs/throttler';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';

/**
 * A throttler storage that can count several hits at once, for the MCP
 * tools' hourly allowances (McpAllowance). Both below keep one fixed window
 * per key.
 */
export interface TakeHitsThrottlerStorage extends ThrottlerStorage {
  takeHits(
    key: string,
    ttl: number,
    limit: number,
    hits: number,
    throttlerName: string
  ): Promise<TakenHits>;
}

/**
 * `takeHits`: `hits` counted at once in the same window and counter
 * `increment` keeps, only if all of them fit under `limit` and the counter is
 * not blocked; otherwise none, and the counter as it was. Never blocks it.
 * Times in seconds, as `increment` answers them.
 */
export type TakenHits = {
  taken: boolean;
  totalHits: number;
  timeToExpire: number;
  isBlocked: boolean;
};

// takeHits in one step, on the keys increment() uses: a block the REST API
// set is kept, and a counter with no expiry gets the window's.
const TAKE_HITS = `
  local blocked = redis.call('PTTL', KEYS[2])
  local total = tonumber(redis.call('GET', KEYS[1]) or '0')
  local expire = redis.call('PTTL', KEYS[1])
  if expire <= 0 then
    expire = tonumber(ARGV[1])
  end
  if blocked > 0 then
    return { 0, total, blocked, 1 }
  end
  if total + tonumber(ARGV[3]) > tonumber(ARGV[2]) then
    return { 0, total, expire, 0 }
  end
  total = redis.call('INCRBY', KEYS[1], ARGV[3])
  if redis.call('PTTL', KEYS[1]) <= 0 then
    redis.call('PEXPIRE', KEYS[1], ARGV[1])
  end
  return { 1, total, expire, 0 }
`;

export class RedisThrottlerStorage
  extends ThrottlerStorageRedisService
  implements TakeHitsThrottlerStorage
{
  async takeHits(
    key: string,
    ttl: number,
    limit: number,
    hits: number,
    throttlerName: string
  ): Promise<TakenHits> {
    const [taken, totalHits, timeToExpire, isBlocked] = (await this.redis.call(
      'eval',
      TAKE_HITS,
      2,
      `{${key}:${throttlerName}}:hits`,
      `{${key}:${throttlerName}}:blocked`,
      ttl,
      limit,
      hits
    )) as number[];
    return {
      taken: taken === 1,
      totalHits,
      timeToExpire: Math.ceil(timeToExpire / 1000),
      isBlocked: isBlocked === 1,
    };
  }

}

/**
 * The storage without REDIS_URL, counting per process.
 *
 * It replaces @nestjs/throttler's own in-memory store, which gives every hit
 * a timer that takes it off again an hour later and keeps those timers per
 * throttler name rather than per key, so several hits taken at once have no
 * window of their own there. This keeps the Redis script's fixed window
 * instead, so both storages count, block and take hits the same way.
 */
export class MemoryThrottlerStorage implements TakeHitsThrottlerStorage {
  private readonly _windows = new Map<
    string,
    { hits: number; endsAt: number; blockedUntil: number }
  >();

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string
  ) {
    const now = Date.now();
    const id = `${key}:${throttlerName}`;
    const current = this._windows.get(id);
    const window =
      current && current.endsAt > now
        ? current
        : {
            hits: 0,
            endsAt: now + ttl,
            blockedUntil: current?.blockedUntil || 0,
          };
    this._windows.set(id, window);

    window.hits += 1;
    if (window.blockedUntil <= now && window.hits > limit) {
      window.blockedUntil = now + blockDuration;
    }

    const isBlocked = window.blockedUntil > now;
    return {
      totalHits: window.hits,
      timeToExpire: Math.ceil((window.endsAt - now) / 1000),
      isBlocked,
      timeToBlockExpire: isBlocked
        ? Math.ceil((window.blockedUntil - now) / 1000)
        : 0,
    };
  }

  async takeHits(
    key: string,
    ttl: number,
    limit: number,
    hits: number,
    throttlerName: string
  ): Promise<TakenHits> {
    const now = Date.now();
    const id = `${key}:${throttlerName}`;
    const current = this._windows.get(id);
    const open = current && current.endsAt > now;
    const totalHits = open ? current.hits : 0;
    const endsAt = open ? current.endsAt : now + ttl;

    if (current && current.blockedUntil > now) {
      return {
        taken: false,
        totalHits,
        timeToExpire: Math.ceil((current.blockedUntil - now) / 1000),
        isBlocked: true,
      };
    }
    if (totalHits + hits > limit) {
      return {
        taken: false,
        totalHits,
        timeToExpire: Math.ceil((endsAt - now) / 1000),
        isBlocked: false,
      };
    }

    this._windows.set(id, {
      hits: totalHits + hits,
      endsAt,
      blockedUntil: current?.blockedUntil || 0,
    });
    return {
      taken: true,
      totalHits: totalHits + hits,
      timeToExpire: Math.ceil((endsAt - now) / 1000),
      isBlocked: false,
    };
  }
}
