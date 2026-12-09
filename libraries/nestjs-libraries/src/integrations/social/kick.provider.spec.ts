import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { KickProvider } from './kick.provider.ts';

// The chat message as Kick receives it, for a post and for a reply.
const sent = async (message: string) => {
  const provider = new KickProvider();
  const contents: string[] = [];
  (provider as any).fetch = async (url: string, init: any) => {
    contents.push(JSON.parse(init.body).content);
    return new Response(
      JSON.stringify({ data: { is_sent: true, message_id: 'm1' } })
    );
  };
  const post = [{ id: 'p1', message, settings: {}, media: [] }] as any;
  const integration = { profile: 'queen' } as any;
  await provider.post('42', 'token', post, integration);
  await provider.comment('42', 'm0', undefined, 'token', post, integration);
  return contents;
};

const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('Kick chat length', () => {
  it('sends a message within 500 characters as it is', async () => {
    const text = 'a'.repeat(400) + '🎉'.repeat(100);
    assert.deepEqual(await sent(text), [text, text]);
  });

  it('cuts after 500 characters, never inside an emoji', async () => {
    for (const content of await sent('a'.repeat(499) + '🎉' + 'b')) {
      assert.equal(content, 'a'.repeat(499) + '🎉');
      assert.doesNotMatch(content, loneSurrogate);
    }
    for (const content of await sent('🎉'.repeat(600))) {
      assert.equal(content, '🎉'.repeat(500));
    }
  });
});
