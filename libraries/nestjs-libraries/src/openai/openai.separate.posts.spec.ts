import 'reflect-metadata';
import assert from 'node:assert/strict';
import { before, beforeEach, describe, it } from 'node:test';
import { createHash } from 'crypto';

// The module's OpenAI client takes the global fetch when it is built, on
// import, so the fake is in place before the service is loaded.
let answers: string[][];
let sent: any[];

const completion = (posts: string[]) =>
  new Response(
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
            content: JSON.stringify({ posts }),
            refusal: null,
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );

let service: any;

before(async () => {
  globalThis.fetch = (async (_input: any, init?: any) => {
    sent.push(JSON.parse(init.body));
    return completion(answers.shift() || []);
  }) as typeof fetch;
  const { OpenaiService } = await import('./openai.service.ts');
  service = new OpenaiService();
});

beforeEach(() => {
  answers = [];
  sent = [];
});

describe('OpenaiService.separatePosts', () => {
  it('asks once more when the model answers an empty thread', async () => {
    answers = [[], ['First part.', 'Second part.']];
    const result = await service.separatePosts('A post to split', 280);
    assert.deepEqual(result.posts, ['First part.', 'Second part.']);
    assert.equal(sent.length, 2);
  });

  it('throws after a second empty answer, so the credits go back', async () => {
    answers = [[], []];
    await assert.rejects(
      service.separatePosts('A post to split', 280),
      /could not be split/
    );
    assert.equal(sent.length, 2);
  });

  it('asks once when the first answer has parts', async () => {
    answers = [['Only part.']];
    const result = await service.separatePosts('A post to split', 280);
    assert.deepEqual(result.posts, ['Only part.']);
    assert.equal(sent.length, 1);
  });

  it('sets a maximum and no minimum the parts cannot always meet', async () => {
    answers = [['Only part.']];
    await service.separatePosts('A post to split', 280);
    const system = sent[0].messages[0].content;
    assert.match(system, /maximum 280 characters/);
    assert.doesNotMatch(system, /minimum/);
    assert.equal(sent[0].reasoning_effort, 'low');
  });

  it('holds the shrinking of a long thread to ten calls, a few at a time', async () => {
    // Twenty parts too long, and no answer that shrinks one: without a
    // budget that was eighty calls under one price.
    answers = [Array.from({ length: 20 }, (_, i) => `${i} ${'x'.repeat(300)}`)];
    const result = await service.separatePosts('A post to split', 280);
    assert.equal(result.posts.length, 20);
    assert.equal(sent.length, 1 + 10);
  });

  it('says which organization asks, hashed', async () => {
    answers = [['Only part.']];
    await service.separatePosts('A post to split', 280, 'org-1');
    assert.equal(
      sent[0].safety_identifier,
      createHash('sha256').update('org-1').digest('hex')
    );
  });

  it('sends no identifier when no organization is given', async () => {
    answers = [['Only part.']];
    await service.separatePosts('A post to split', 280);
    assert.equal('safety_identifier' in sent[0], false);
  });
});
