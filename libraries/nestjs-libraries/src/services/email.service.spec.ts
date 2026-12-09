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
 * and throws on the sends listed in `failing` (1 is the first send). The
 * alerts channel records what it is asked to post.
 */
const service = (t: TestContext, failing: number[] = []) => {
  t.mock.method(console, 'log', () => undefined);
  const alerts: { key: string; seconds: number; text: string }[] = [];
  const emails = new EmailService(
    {},
    {
      alertOnce: async (key: string, seconds: number, text: string) => {
        alerts.push({ key, seconds, text });
        return true;
      },
    }
  );
  const keys: string[] = [];
  emails.emailService = {
    name: 'stub',
    sendEmail: async (...args: any[]) => {
      keys.push(args[6]?.idempotencyKey);
      if (failing.includes(keys.length)) {
        throw new Error('socket hang up');
      }
      return { data: { id: `email-${keys.length}` }, error: null };
    },
  };
  return { emails, keys, alerts };
};

/** The provider refuses every send with `name`; a quota asks for the owner. */
const refusing = (t: TestContext, name: string) => {
  const built = service(t);
  built.emails.emailService.sendEmail = async () => ({
    data: null,
    error: { name, message: 'refused', statusCode: 429 },
  });
  built.emails.emailService.ownerAlert = (error: { name?: string }) =>
    error.name === 'daily_quota_exceeded' ? 'Quota used up.' : undefined;
  return built;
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

  it('tells the owner, once an hour, about a refusal only they can fix', async (t) => {
    const { emails, alerts } = refusing(t, 'daily_quota_exceeded');

    const result = await emails.deliverEmail('ada@example.com', 'Hello', '<p>Hi</p>');

    assert.deepEqual(result, { accepted: false, refused: true });
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].key, /^owner:email-stub:[0-9a-f]{16}$/);
    assert.equal(alerts[0].seconds, 3600);
    assert.equal(alerts[0].text, 'Quota used up.');
  });

  it('keeps any other refusal out of the alerts channel', async (t) => {
    const { emails, alerts } = refusing(t, 'validation_error');

    const result = await emails.deliverEmail('ada@example.com', 'Hello', '<p>Hi</p>');

    assert.deepEqual(result, { accepted: false, refused: true });
    assert.deepEqual(alerts, []);
  });
});
