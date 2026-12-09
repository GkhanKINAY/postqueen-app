import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ResendProvider } from './resend.provider.ts';

/**
 * The request the Resend SDK puts on the wire, read from a stubbed fetch: no
 * key, no network. The body is what POST /emails documents
 * (https://resend.com/docs/api-reference/emails/send-email), so a field the
 * SDK drops on the way shows up here as missing.
 */

type Sent = { url: string; headers: Headers; body: any };

const realFetch = globalThis.fetch;
let sent: Sent[] = [];

/** Answers every request with `reply()`; a thrown error is a dropped connection. */
const answer = (reply: () => [number, unknown]) => {
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    sent.push({
      url: String(url),
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body)),
    });
    const [status, body] = reply();
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
};

const accepted = (): [number, unknown] => [200, { id: 'email-1' }];

afterEach(() => {
  globalThis.fetch = realFetch;
  sent = [];
});

const provider = new ResendProvider();

describe('Resend email provider', () => {
  it('sends the HTML and text parts, the headers, Reply-To and the idempotency key', async () => {
    answer(accepted);

    const sends = await provider.sendEmail(
      'person@example.com',
      'Your weekly summary',
      '<p>Hello</p>',
      'PostQueen',
      'notifications@example.com',
      'support@example.com',
      {
        text: 'Hello',
        headers: {
          'List-Unsubscribe': '<https://api.example.com/public/emails/unsubscribe?token=t>',
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
        idempotencyKey: 'notice-1',
      }
    );

    assert.deepEqual(sends.data, { id: 'email-1' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, 'https://api.resend.com/emails');
    assert.equal(sent[0].headers.get('Idempotency-Key'), 'notice-1');
    // undefined fields vanish in JSON, as they do on the wire.
    assert.deepEqual(sent[0].body, {
      from: 'PostQueen <notifications@example.com>',
      to: 'person@example.com',
      subject: 'Your weekly summary',
      html: '<p>Hello</p>',
      text: 'Hello',
      headers: {
        'List-Unsubscribe': '<https://api.example.com/public/emails/unsubscribe?token=t>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
      reply_to: 'support@example.com',
    });
  });

  it('leaves out Reply-To, the text part, headers and the key it was not given', async () => {
    answer(accepted);

    await provider.sendEmail(
      'person@example.com',
      'Sign in',
      '<p>Code</p>',
      'PostQueen',
      'hello@example.com'
    );

    assert.equal(sent[0].headers.get('Idempotency-Key'), null);
    assert.deepEqual(sent[0].body, {
      from: 'PostQueen <hello@example.com>',
      to: 'person@example.com',
      subject: 'Sign in',
      html: '<p>Code</p>',
    });
  });

  it('answers a refusal with an error, so it is not sent again', async (t) => {
    const logged = t.mock.method(console, 'error', () => undefined);
    answer(() => [
      422,
      { name: 'validation_error', message: 'Invalid `to` field.', statusCode: 422 },
    ]);

    const sends = await provider.sendEmail('a@example.com', 's', 'h', 'n', 'f@example.com');

    assert.equal(sends.data, null);
    assert.deepEqual(sends.error, {
      name: 'validation_error',
      message: 'Invalid `to` field.',
      statusCode: 422,
    });
    assert.equal(logged.mock.callCount(), 1);
  });

  it('gives up on a used-up quota, although Resend answers it with a 429', async (t) => {
    t.mock.method(console, 'error', () => undefined);
    for (const name of ['daily_quota_exceeded', 'monthly_quota_exceeded']) {
      answer(() => [429, { name, message: 'You have exceeded your quota.', statusCode: 429 }]);

      const sends = await provider.sendEmail('a@example.com', 's', 'h', 'n', 'f@example.com');

      assert.equal(sends.error?.name, name);
      assert.match(provider.ownerAlert(sends.error!)!, /sending quota is used up/);
    }
  });

  it('tells the owner about a quota only', () => {
    assert.equal(provider.ownerAlert({ name: 'rate_limit_exceeded' }), undefined);
    assert.equal(provider.ownerAlert({ name: 'validation_error' }), undefined);
  });

  it('throws on what a retry can fix, so the caller tries again', async (t) => {
    const cases: [string, () => [number, unknown]][] = [
      ['rate limit', () => [429, { name: 'rate_limit_exceeded', message: 'slow down', statusCode: 429 }]],
      ['Resend fault', () => [500, { name: 'internal_server_error', message: 'oops', statusCode: 500 }]],
      // The first send with this key is still in progress; the next attempt
      // answers with its result.
      [
        'same key still in progress',
        () => [
          409,
          {
            name: 'concurrent_idempotent_requests',
            message: 'Same idempotency key used while original request is still in progress.',
            statusCode: 409,
          },
        ],
      ],
      [
        'no response',
        () => {
          throw new Error('socket hang up');
        },
      ],
    ];
    for (const [name, reply] of cases) {
      await t.test(name, async () => {
        answer(reply);
        await assert.rejects(
          provider.sendEmail('a@example.com', 's', 'h', 'n', 'f@example.com', undefined, {
            idempotencyKey: 'k-1',
          })
        );
      });
    }
  });
});
