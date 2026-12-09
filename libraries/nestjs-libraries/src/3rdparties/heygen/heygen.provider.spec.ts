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

type Call = {
  url: string;
  method: string;
  body?: any;
  key?: string;
  idempotencyKey?: string;
};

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
      idempotencyKey: (init.headers as Record<string, string>)?.[
        'Idempotency-Key'
      ],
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

  const form = (overrides: Record<string, string> = {}) => ({
    voice: 'Hello from the avatar.',
    avatar: 'twin-look',
    aspect_ratio: 'story',
    captions: 'no',
    selectedVoice: 'voice-1',
    type: 'avatar' as const,
    ...overrides,
  });

  it('starts the video on /v3/videos with Avatar III and the key, and answers at once', async () => {
    const calls = heygen({
      '/v3/avatars/looks/photo-look': () => [
        200,
        { data: { id: 'photo-look', supported_api_engines: ['avatar_iv', 'avatar_iii'] } },
      ],
      '/v3/videos': () => [200, { data: { video_id: 'vid-1', status: 'waiting' } }],
    });

    const job = await provider().sendData(
      'key',
      form({ avatar: 'photo-look', captions: 'yes', type: 'talking_photo' }),
      'retry-key-1'
    );

    assert.deepEqual(job, { jobId: 'vid-1:captioned' });
    assert.equal(calls[0].url, 'https://api.heygen.com/v3/avatars/looks/photo-look');
    const create = calls.find((call) => call.method === 'POST')!;
    assert.equal(create.url, 'https://api.heygen.com/v3/videos');
    assert.equal(create.idempotencyKey, 'retry-key-1');
    assert.deepEqual(create.body, {
      type: 'avatar',
      avatar_id: 'photo-look',
      engine: { type: 'avatar_iii' },
      script: 'Hello from the avatar.',
      voice_id: 'voice-1',
      voice_settings: { engine_settings: { engine_type: 'heygen_voice' } },
      aspect_ratio: '9:16',
      resolution: '720p',
      caption: { style: 'default' },
    });
    // nothing waits for the render
    assert.ok(!calls.some((call) => call.url.includes('/v3/videos/')));
  });

  it("keeps HeyGen's default engine for a look without Avatar III, and sends no malformed key", async () => {
    const calls = heygen({
      '/v3/avatars/looks/twin-look': () => [
        200,
        { data: { id: 'twin-look', supported_api_engines: ['avatar_v'] } },
      ],
      '/v3/videos': () => [200, { data: { video_id: 'vid-2' } }],
    });
    assert.deepEqual(
      await provider().sendData('key', form({ aspect_ratio: 'landscape' }), 'not a key!'),
      { jobId: 'vid-2' }
    );
    const create = calls.find((call) => call.method === 'POST')!;
    assert.equal(create.body.engine, undefined);
    assert.equal(create.body.caption, undefined);
    assert.equal(create.body.aspect_ratio, '16:9');
    assert.equal(create.idempotencyKey, undefined);
  });

  it("keeps HeyGen's default engine when the look cannot be read", async () => {
    const calls = heygen({
      '/v3/videos': () => [200, { data: { video_id: 'vid-3' } }],
    });
    await provider().sendData('key', form());
    assert.equal(calls.find((call) => call.method === 'POST')!.body.engine, undefined);
  });

  it("says HeyGen's reason when it refuses the video", async () => {
    heygen({
      '/v3/videos': () => [
        402,
        { error: { code: 'insufficient_credit', message: 'Not enough credits.' } },
      ],
    });
    await assert.rejects(provider().sendData('key', form()), /Not enough credits\./);
  });

  it('reads a job on /v3/videos/{id}: nothing while it renders, then the file asked for', async () => {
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
    });
    assert.deepEqual(await provider().checkData('key', 'vid-1:captioned'), {});
    assert.deepEqual(await provider().checkData('key', 'vid-1:captioned'), {
      url: 'https://cdn.test/captioned.mp4',
    });
    assert.equal(calls.at(-1)!.url, 'https://api.heygen.com/v3/videos/vid-1');
    assert.deepEqual(await provider().checkData('key', 'vid-1'), {
      url: 'https://cdn.test/plain.mp4',
    });
  });

  it("answers HeyGen's reason for a failed video, and nothing for a read that failed", async () => {
    heygen({
      '/v3/videos/vid-3': () => [
        200,
        { data: { status: 'failed', failure_message: 'Face not found.' } },
      ],
      '/v3/videos/vid-4': () => [500, {}],
    });
    assert.deepEqual(await provider().checkData('key', 'vid-3'), {
      error: 'Video generation failed: Face not found.',
    });
    assert.deepEqual(await provider().checkData('key', 'vid-4'), {});
  });

  it('fails a job that asking again cannot finish: unknown video, refused key, finished without a file', async () => {
    heygen({
      '/v3/videos/vid-5': () => [401, {}],
      '/v3/videos/vid-6': () => [200, { data: { status: 'completed' } }],
    });
    assert.match(String((await provider().checkData('key', 'vid-404')).error), /no longer has this video/);
    assert.match(String((await provider().checkData('key', 'vid-5')).error), /refused the API key/);
    assert.match(String((await provider().checkData('key', 'vid-6')).error), /sent no file/);
  });
});
