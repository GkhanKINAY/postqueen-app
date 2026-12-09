import 'reflect-metadata';
import assert from 'node:assert/strict';
import { before, beforeEach, describe, it } from 'node:test';
import { createHash } from 'node:crypto';

// The OpenAI client takes the global fetch when it is built, on import, so
// the fake model is in place before the provider is loaded. It answers the
// challenge with `solved` (null: no problem found) and records what it was
// asked.
let solved: number | null;
let modelAsked: any[];
let MoltbookProvider: any;
let PublishedWithError: any;
before(async () => {
  globalThis.fetch = (async (_input: unknown, init: any) => {
    modelAsked.push(JSON.parse(init.body));
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 0,
        model: 'gpt-6.2-sol',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: JSON.stringify({ answer: solved }),
              refusal: null,
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;
  ({ MoltbookProvider } = await import('./moltbook.provider.ts'));
  ({ PublishedWithError } = await import('../social.abstract.ts'));
});

// Moltbook as the provider reaches it through axios: what it creates, and
// what /verify answers.
let sent: { url: string; body: any }[];
let verifyAnswer: { status: number; data: any };
const provider = (created: any) => {
  const instance = new MoltbookProvider();
  instance.getSsrfSafeAxios = () => ({
    post: async (url: string, body: any) => {
      sent.push({ url, body });
      if (url.endsWith('/verify')) {
        return verifyAnswer;
      }
      return { status: 200, data: created };
    },
  });
  return instance;
};
const challenge = {
  verification_code: 'code-1',
  challenge_text: 'A lObStEr HaS tW]eNtY cLaWs AnD lOsEs FiVe',
  expires_at: '2026-12-09T12:05:00.000Z',
};
const pending = {
  success: true,
  verification_required: true,
  post: {
    id: 'p-1',
    verification_status: 'pending',
    verification: challenge,
  },
};
const post = [{ id: 'db-1', message: 'Hello agents', settings: {} }];
const integration = { organizationId: 'org-1' } as any;

beforeEach(() => {
  solved = 15;
  modelAsked = [];
  sent = [];
  verifyAnswer = { status: 200, data: { success: true } };
});

describe('Moltbook verification', () => {
  it('publishes a trusted agent without a challenge or a model call', async () => {
    const [result] = await provider({
      success: true,
      post: { id: 'p-1' },
    }).post('me', 'key', post, integration);
    assert.equal(result.releaseURL, 'https://www.moltbook.com/post/p-1');
    assert.deepEqual(modelAsked, []);
    assert.deepEqual(
      sent.map((s) => s.url),
      ['https://www.moltbook.com/api/v1/posts']
    );
  });

  it('answers the challenge once, with two decimals, for the organization', async () => {
    const [result] = await provider(pending).post('me', 'key', post, integration);
    assert.equal(result.status, 'completed');
    assert.deepEqual(sent[1], {
      url: 'https://www.moltbook.com/api/v1/verify',
      body: { verification_code: 'code-1', answer: '15.00' },
    });
    assert.equal(modelAsked.length, 1);
    assert.match(modelAsked[0].messages[1].content, /lObStEr/);
    assert.equal(
      modelAsked[0].safety_identifier,
      createHash('sha256').update('org-1').digest('hex')
    );
  });

  it('never reports a post Moltbook keeps hidden as published, nor answers again', async () => {
    verifyAnswer = {
      status: 400,
      data: { success: false, error: 'Incorrect answer' },
    };
    await assert.rejects(
      provider(pending).post('me', 'key', post, integration),
      (err: unknown) => {
        assert.ok(err instanceof PublishedWithError);
        assert.equal((err as any).releaseURL, 'https://www.moltbook.com/post/p-1');
        assert.match((err as Error).message, /did not accept the answer/);
        assert.match((err as Error).message, /hidden/);
        return true;
      }
    );
    assert.equal(sent.filter((s) => s.url.endsWith('/verify')).length, 1);
  });

  it('sends no answer it does not have', async () => {
    solved = null;
    await assert.rejects(
      provider(pending).post('me', 'key', post, integration),
      (err: unknown) =>
        err instanceof PublishedWithError &&
        /could not work out the answer/.test((err as Error).message)
    );
    assert.equal(sent.filter((s) => s.url.endsWith('/verify')).length, 0);
  });

  it('answers a comment the same way', async () => {
    verifyAnswer = { status: 410, data: { success: false } };
    await assert.rejects(
      provider({
        success: true,
        comment: { id: 'c-1', verification: challenge },
      }).comment('me', 'p-1', undefined, 'key', post, integration),
      (err: unknown) =>
        err instanceof PublishedWithError &&
        (err as any).releaseId === 'c-1' &&
        /this comment back/.test((err as Error).message)
    );
  });
});
