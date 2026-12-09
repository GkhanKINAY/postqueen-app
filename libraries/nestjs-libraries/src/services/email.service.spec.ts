import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, describe, it, type TestContext } from 'node:test';

let EmailService: any;
before(async () => {
  ({ EmailService } = await import('./email.service.ts'));
});

const ENV = { EMAIL_FROM_ADDRESS: 'hello@example.com', EMAIL_FROM_NAME: 'PostQueen' };
let previous: Record<string, string | undefined>;

beforeEach(() => {
  previous = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, ENV);
});

afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

/**
 * An EmailService whose provider records the idempotency key of every send,
 * and throws on the sends listed in `failing` (1 is the first send).
 */
const service = (t: TestContext, failing: number[] = []) => {
  t.mock.method(console, 'log', () => undefined);
  const emails = new EmailService({});
  const keys: string[] = [];
  emails.emailService = {
    sendEmail: async (...args: any[]) => {
      keys.push(args[6]?.idempotencyKey);
      if (failing.includes(keys.length)) {
        throw new Error('socket hang up');
      }
      return { data: { id: `email-${keys.length}` }, error: null };
    },
  };
  return { emails, keys };
};

describe('EmailService.deliverEmail', () => {
  it('sends a retry under the first attempt’s idempotency key', async (t) => {
    const { emails, keys } = service(t, [1]);
    // The 700 ms pause between attempts, on a mocked clock.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let result: unknown;
    const done = emails
      .deliverEmail('ada@example.com', 'Hello', '<p>Hi</p>')
      .then((answer: unknown) => (result = answer));
    while (result === undefined) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(700);
    }
    await done;

    assert.deepEqual(result, { accepted: true });
    assert.equal(keys.length, 2);
    assert.ok(keys[0]);
    assert.equal(keys[1], keys[0]);
  });

  it('gives two emails two keys', async (t) => {
    const { emails, keys } = service(t);

    await emails.deliverEmail('ada@example.com', 'Hello', '<p>Hi</p>');
    await emails.deliverEmail('ada@example.com', 'Hello', '<p>Hi</p>');

    assert.equal(keys.length, 2);
    assert.notEqual(keys[0], keys[1]);
  });

  it('keeps the key its caller gives it', async (t) => {
    const { emails, keys } = service(t);

    await emails.deliverEmail('ada@example.com', 'Hello', '<p>Hi</p>', undefined, {
      idempotencyKey: 'notice-1',
    });

    assert.deepEqual(keys, ['notice-1']);
  });
});
