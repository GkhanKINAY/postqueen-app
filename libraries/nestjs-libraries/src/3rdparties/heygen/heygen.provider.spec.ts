import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HeygenProvider } from './heygen.provider.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Call = { url: string; method: string; body?: any; key?: string };

// Answers each request by its path, and records what was asked.
const heygen = (routes: Record<string, (url: URL) => [number, unknown]>) => {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({
      url: String(input),
      method: init.method || 'GET',
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      key: (init.headers as Record<string, string>)?.['x-api-key'],
    });
    const route = Object.keys(routes).find((path) =>
      url.pathname.startsWith(path)
    );
    const [status, body] = route ? routes[route](url) : [404, {}];
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return calls;
};

const provider = () => new HeygenProvider(undefined as any);

describe('HeyGen v3', () => {
  it('has no v1 or v2 call left: both were retired on 2026-10-31', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./heygen.provider.ts', import.meta.url)),
      'utf8'
    );
    assert.doesNotMatch(source, /api\.heygen\.com\/v[12]\//);
    assert.doesNotMatch(source, /['`]\/v[12]\//);
  });

  it('checks a key on /v3/users/me', async () => {
    const calls = heygen({
      '/v3/users/me': () => [
        200,
        {
          data: {
            username: 'forcegames',
            email: 'team@example.com',
            first_name: 'Ada',
            last_name: 'Lovelace',
          },
        },
      ],
    });
    assert.deepEqual(await provider().checkConnection('key'), {
      name: 'Ada Lovelace',
      username: 'forcegames',
      id: 'forcegames',
    });
    assert.equal(calls[0].url, 'https://api.heygen.com/v3/users/me');
    assert.equal(calls[0].key, 'key');
  });

  it('refuses a key HeyGen does not accept', async () => {
    heygen({
      '/v3/users/me': () => [
        401,
        { error: { code: 'unauthorized', message: 'Invalid or expired API key.' } },
      ],
    });
    assert.equal(await provider().checkConnection('bad'), false);
  });

  it("lists the account's own ready voices first, then public ones, 20 in all", async () => {
    const calls = heygen({
      '/v3/models/audio/voices': (url) =>
        url.searchParams.get('type') === 'private'
          ? [
              200,
              {
                data: [
                  { voice_id: 'mine', name: 'My clone', status: 'ACTIVE', language: 'English' },
                  { voice_id: 'training', name: 'Not yet', status: 'PENDING' },
                ],
                has_more: false,
                next_token: null,
              },
            ]
          : [
              200,
              {
                data: Array.from({ length: 25 }, (_, i) => ({
                  voice_id: `public-${i}`,
                  name: `Public ${i}`,
                })),
              },
            ],
    });
    const voices = await provider().voices('key');
    assert.equal(voices.length, 20);
    // the picker shows each voice's language under its name
    assert.deepEqual(voices[0], { voice_id: 'mine', name: 'My clone', language: 'English' });
    assert.ok(!voices.some((voice: any) => voice.voice_id === 'training'));
    assert.deepEqual(
      calls.map((call) => new URL(call.url).searchParams.get('type')),
      ['private', 'public']
    );
  });

  it("pages through the account's own looks, in the shape the picker reads", async () => {
    const calls = heygen({
      '/v3/avatars/looks': (url) =>
        url.searchParams.get('token') === 'next'
          ? [
              200,
              {
                data: [
                  {
                    id: 'photo-look',
                    name: 'Photo',
                    avatar_type: 'photo_avatar',
                    preview_image_url: 'https://cdn.test/p.png',
                  },
                ],
                has_more: false,
                next_token: null,
              },
            ]
          : [
              200,
              {
                data: [
                  {
                    id: 'twin-look',
                    name: 'Twin',
                    avatar_type: 'digital_twin',
                    preview_image_url: 'https://cdn.test/t.png',
                  },
                ],
                has_more: true,
                next_token: 'next',
              },
            ],
    });
    assert.deepEqual(await provider().avatars('key'), [
      {
        avatar_id: 'twin-look',
        avatar_name: 'Twin',
        preview_image_url: 'https://cdn.test/t.png',
      },
      {
        avatar_id: 'photo-look',
        avatar_name: 'Photo',
        preview_image_url: 'https://cdn.test/p.png',
      },
    ]);
    assert.equal(calls.length, 2);
    assert.equal(new URL(calls[0].url).searchParams.get('ownership'), 'private');
  });

  it('makes the video on /v3/videos and waits for it on /v3/videos/{id}', async () => {
    let reads = 0;
    const calls = heygen({
      '/v3/videos/vid-1': () => [
        200,
        reads++ === 0
          ? { data: { id: 'vid-1', status: 'processing' } }
          : {
              data: {
                id: 'vid-1',
                status: 'completed',
                video_url: 'https://cdn.test/plain.mp4',
                captioned_video_url: 'https://cdn.test/captioned.mp4',
              },
            },
      ],
      '/v3/videos': () => [200, { data: { video_id: 'vid-1', status: 'waiting' } }],
    });

    const url = await provider().sendData('key', {
      voice: 'Hello from the avatar.',
      avatar: 'photo-look',
      aspect_ratio: 'story',
      captions: 'yes',
      selectedVoice: 'voice-1',
      type: 'talking_photo',
    });

    assert.equal(url, 'https://cdn.test/captioned.mp4');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'https://api.heygen.com/v3/videos');
    assert.deepEqual(calls[0].body, {
      type: 'avatar',
      avatar_id: 'photo-look',
      script: 'Hello from the avatar.',
      voice_id: 'voice-1',
      voice_settings: { engine_settings: { engine_type: 'heygen_voice' } },
      aspect_ratio: '9:16',
      resolution: '720p',
      caption: { style: 'default' },
    });
    assert.equal(calls.at(-1)!.url, 'https://api.heygen.com/v3/videos/vid-1');
  });

  it('asks for no captions and takes the plain file when none were wanted', async () => {
    const calls = heygen({
      '/v3/videos/vid-2': () => [
        200,
        {
          data: {
            status: 'completed',
            video_url: 'https://cdn.test/plain.mp4',
          },
        },
      ],
      '/v3/videos': () => [200, { data: { video_id: 'vid-2' } }],
    });
    const url = await provider().sendData('key', {
      voice: 'Hello from the avatar.',
      avatar: 'twin-look',
      aspect_ratio: 'landscape',
      captions: 'no',
      selectedVoice: 'voice-1',
      type: 'avatar',
    });
    assert.equal(url, 'https://cdn.test/plain.mp4');
    assert.equal(calls[0].body.caption, undefined);
    assert.equal(calls[0].body.aspect_ratio, '16:9');
  });

  it("says HeyGen's reason when it refuses the video or fails it", async () => {
    heygen({
      '/v3/videos': () => [
        402,
        { error: { code: 'insufficient_credit', message: 'Not enough credits.' } },
      ],
    });
    await assert.rejects(
      provider().sendData('key', {
        voice: 'Hello from the avatar.',
        avatar: 'twin-look',
        aspect_ratio: 'story',
        captions: 'no',
        selectedVoice: 'voice-1',
        type: 'avatar',
      }),
      /Not enough credits\./
    );

    heygen({
      '/v3/videos/vid-3': () => [
        200,
        { data: { status: 'failed', failure_message: 'Face not found.' } },
      ],
      '/v3/videos': () => [200, { data: { video_id: 'vid-3' } }],
    });
    await assert.rejects(
      provider().sendData('key', {
        voice: 'Hello from the avatar.',
        avatar: 'twin-look',
        aspect_ratio: 'story',
        captions: 'no',
        selectedVoice: 'voice-1',
        type: 'avatar',
      }),
      /Face not found\./
    );
  });
});
