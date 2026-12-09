import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { VkProvider } from './vk.provider.ts';
import { BadBody, RefreshToken } from '../social.abstract.ts';

/**
 * VK answers HTTP 200 with { error } instead of { response } when it refuses
 * a call, and a video goes to video.save's upload_url as `video_file`, not as
 * the `photo` the wall photo server takes.
 */

const answers = (...bodies: unknown[]) => {
  const provider = new VkProvider();
  const urls: string[] = [];
  const uploads: { url: string; form: any }[] = [];
  (provider as any).fetch = async (url: string) => {
    urls.push(url);
    const body = bodies.shift();
    return { json: async () => body };
  };
  (provider as any).getSsrfSafeAxios = () => ({
    get: async () => ({ data: Readable.from(['file']) }),
    post: async (url: string, form: any) => {
      uploads.push({ url, form });
      return { data: {} };
    },
  });
  return { provider, urls, uploads };
};

// The multipart body as sent, to read the part names from.
const read = (form: any) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    form.on('data', (chunk: any) => chunks.push(Buffer.from(chunk)));
    form.on('end', () => resolve(Buffer.concat(chunks).toString()));
    form.on('error', reject);
    form.resume();
  });

const post = (media: { path: string }[] = []) => [
  { id: 'p1', message: 'Hello', settings: {}, media } as any,
];

describe('VK video upload', () => {
  it('sends the file as video_file to the upload_url of video.save', async () => {
    const { provider, urls, uploads } = answers(
      { response: { upload_url: 'https://upload.vk.test/v', video_id: 7 } },
      { response: { post_id: 42 } }
    );

    const [result] = await provider.post(
      '1',
      'token',
      post([{ path: 'https://cdn.test/clip.mp4' }])
    );

    assert.match(urls[0], /method\/video\.save\?/);
    assert.equal(uploads[0].url, 'https://upload.vk.test/v');
    const body = await read(uploads[0].form);
    assert.match(body, /name="video_file"; filename="clip\.mp4"/);
    assert.doesNotMatch(body, /name="photo"/);
    assert.equal(result.postId, '42');
  });
});

describe('VK media upload order', () => {
  it('uploads one file at a time, as a user token gets 3 requests a second', async () => {
    const { provider, urls, uploads } = answers(
      { response: { upload_url: 'https://upload.vk.test/1', video_id: 1 } },
      { response: { upload_url: 'https://upload.vk.test/2', video_id: 2 } },
      { response: { post_id: 42 } }
    );
    const order: string[] = [];
    const fetch = (provider as any).fetch;
    (provider as any).fetch = async (url: string) => {
      order.push('call');
      return fetch(url);
    };
    const axios = (provider as any).getSsrfSafeAxios();
    (provider as any).getSsrfSafeAxios = () => ({
      get: axios.get,
      post: async (url: string, form: any) => {
        order.push('upload');
        return axios.post(url, form);
      },
    });

    await provider.post(
      '1',
      'token',
      post([
        { path: 'https://cdn.test/a.mp4' },
        { path: 'https://cdn.test/b.mp4' },
      ])
    );

    assert.deepEqual(order, ['call', 'upload', 'call', 'upload', 'call']);
    assert.deepEqual(
      uploads.map((u) => u.url),
      ['https://upload.vk.test/1', 'https://upload.vk.test/2']
    );
    assert.match(urls[2], /method\/wall\.post\?/);
  });
});

describe('VK connect', () => {
  const connect = (scope?: string) => {
    const { provider, urls } = answers(
      {
        access_token: 'tok',
        refresh_token: 'ref',
        expires_in: 3600,
        ...(scope === undefined ? {} : { scope }),
      },
      { user: { user_id: 5, first_name: 'Ada', last_name: 'L', avatar: '' } }
    );
    return {
      urls,
      result: provider.authenticate({ code: 'code&&&&device', codeVerifier: 'v' }),
    };
  };

  it('refuses an account VK did not grant the posting rights for', async () => {
    const { result, urls } = connect('vkid.personal_info email wall status docs');
    assert.match(String(await result), /wall, photos and video access/);
    // the user is not read for a channel that is not connected
    assert.equal(urls.length, 1);
  });

  it('connects an account with wall, photos and video', async () => {
    const { result } = connect('vkid.personal_info email wall status docs photos video');
    const auth = await result;
    assert.equal(typeof auth, 'object');
    assert.equal((auth as any).id, 5);
  });

  it('does not refuse an answer that lists no rights', async () => {
    const auth = await connect().result;
    assert.equal(typeof auth, 'object');
  });
});

describe('VK in-body errors', () => {
  it('fail the upload with VK’s reason instead of a TypeError', async () => {
    const { provider, uploads } = answers({
      error: {
        error_code: 15,
        error_msg: 'Access denied: no access to call this method',
      },
    });

    await assert.rejects(
      provider.post(
        '1',
        'token',
        post([{ path: 'https://cdn.test/clip.mp4' }])
      ),
      /Access denied: no access to call this method/
    );
    assert.equal(uploads.length, 0);
  });

  it('explain an access refusal as the rights VK grants only on request', async () => {
    const { provider } = answers({
      error: { error_code: 15, error_msg: 'Access denied' },
    });

    await assert.rejects(provider.post('1', 'token', post()), (err) => {
      assert.ok(err instanceof BadBody);
      assert.match(err.message, /VK refused access \(Access denied\)/);
      assert.match(err.message, /wall, photos and video access/);
      return true;
    });
  });

  it('fail a refused wall post instead of marking it published', async () => {
    const { provider } = answers({
      error: { error_code: 214, error_msg: 'Access to adding post denied' },
    });

    await assert.rejects(
      provider.post('1', 'token', post()),
      /Access to adding post denied/
    );
  });

  it('retries a per second limit itself, and fails flood control at once', async () => {
    // error 6 means VK did not run the call: vkCall sends it again, and only a
    // limit that outlasts those retries fails the post, as BadBody
    const tooFast = {
      error: { error_code: 6, error_msg: 'Too many requests per second' },
    };
    const limited = answers(tooFast, tooFast, tooFast);
    await assert.rejects(
      limited.provider.post('1', 'token', post()),
      (err) => err instanceof BadBody && /limiting how fast/.test(err.message)
    );
    assert.equal(limited.urls.length, 3);
    await assert.rejects(
      answers({
        error: { error_code: 9, error_msg: 'Flood control' },
      }).provider.post('1', 'token', post()),
      (err) => err instanceof BadBody && /limiting how often/.test(err.message)
    );
  });
});

describe('VK post statistics', () => {
  it("reads the wall post on the user's own wall", async () => {
    const { provider, urls } = answers({
      response: {
        items: [
          {
            views: { count: 120 },
            likes: { count: 9 },
            reposts: { count: 2 },
            comments: { count: 3 },
          },
        ],
      },
    });
    const series = await provider.postAnalytics!('555', 'tok', '42', 7);

    assert.equal(urls.length, 1);
    assert.match(urls[0], /\/method\/wall\.getById\?/);
    assert.match(urls[0], /posts=555_42/);
    assert.deepEqual(
      series.map((s) => [s.label, s.data[0].total]),
      [
        ['Views', '120'],
        ['Likes', '9'],
        ['Reposts', '2'],
        ['Comments', '3'],
      ]
    );
  });

  it('asks for a refresh when VK refuses the token, and nothing else', async () => {
    const refused = answers({
      error: { error_code: 5, error_msg: 'User authorization failed' },
    });
    await assert.rejects(
      refused.provider.postAnalytics!('555', 'tok', '42', 7),
      (err: Error) => err instanceof RefreshToken
    );

    const deleted = answers({ response: { items: [] } });
    assert.deepEqual(await deleted.provider.postAnalytics!('555', 'tok', '42', 7), []);

    const limited = answers({ error: { error_code: 6, error_msg: 'Too many' } });
    assert.deepEqual(await limited.provider.postAnalytics!('555', 'tok', '42', 7), []);
  });
});

describe('VK media count', () => {
  const media = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ path: `https://cdn.test/${i}.jpg` }));

  it('takes up to 10 photos and videos in a post, as wall.post does', async () => {
    assert.equal(await new VkProvider().checkValidity([media(10)], {}, []), true);
    assert.equal(
      await new VkProvider().checkValidity([media(11)], {}, []),
      'VK posts can have up to 10 photos and videos.'
    );
  });

  it('names one API version on every call', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./vk.provider.ts', import.meta.url)),
      'utf8'
    );
    assert.doesNotMatch(source, /v=5\.\d+/);
    assert.equal(source.match(/const VK_API_VERSION = '/g)?.length, 1);
  });
});
