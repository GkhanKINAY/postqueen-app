import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { AxiosError } from 'axios';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { WordpressProvider } from './wordpress.provider.ts';
import { WordpressDto } from '../../dtos/posts/providers-settings/wordpress.dto.ts';
import { DribbbleProvider } from './dribbble.provider.ts';
import { DevToProvider } from './dev.to.provider.ts';
import { HashnodeProvider } from './hashnode.provider.ts';
import { ListmonkProvider } from './listmonk.provider.ts';
import { BadBody, RefreshToken } from '../social.abstract.ts';
import { getSsrfSafeAxios } from '../../dtos/webhooks/ssrf.safe.dispatcher.ts';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

// What a WordPress site with WP_DEBUG_DISPLAY on prints before the JSON.
const PHP_NOTICE =
  '<br />\n<b>Notice</b>:  Undefined index: cover in <b>/var/www/wp-content/plugins/seo/seo.php</b> on line <b>12</b><br />\n';

const wordpressToken = Buffer.from(
  JSON.stringify({ domain: 'https://blog.test', username: 'ada', password: 'pw' })
).toString('base64');

// The site's /wp-json/wp/v2/types answer, which publishing reads first.
const TYPES = JSON.stringify({
  post: { name: 'Posts', slug: 'post', rest_base: 'posts' },
  page: { name: 'Pages', slug: 'page', rest_base: 'pages' },
  attachment: { name: 'Media', slug: 'attachment', rest_base: 'media' },
  wp_block: { name: 'Patterns', slug: 'wp_block', rest_base: 'blocks' },
  nav_menu_item: { name: 'Menu Items', slug: 'nav_menu_item', rest_base: 'menu-items' },
  book: { name: 'Books', slug: 'book', rest_base: 'books' },
});

const wordpressPost = (settings: Record<string, any> = {}) =>
  [
    {
      id: 'post',
      message: '<p>Hello</p>',
      settings: { title: 'Hello world', type: 'posts', ...settings },
      media: [],
    },
  ] as any;

// Answers each this.fetch call in turn and records what was asked. The cover
// image is read through readOrFetch, which answers with a few bytes.
class ScriptedWordpress extends WordpressProvider {
  calls: Array<{ url: string; init: RequestInit }> = [];
  reads: string[] = [];

  // `cover: null` reads the cover for real, through SocialAbstract.
  constructor(
    private readonly answers: Array<Response | string>,
    private readonly cover: (() => Promise<Buffer>) | null = async () =>
      Buffer.from('png')
  ) {
    super();
  }

  override async fetch(url: string, init: RequestInit = {}) {
    this.calls.push({ url, init });
    const answer = this.answers.shift()!;
    return typeof answer === 'string'
      ? new Response(answer, { status: 201 })
      : answer;
  }

  protected override async readOrFetch(path: string) {
    this.reads.push(path);
    return this.cover ? this.cover() : super.readOrFetch(path);
  }
}

describe('WordPress reads its answer tolerantly', () => {
  it('returns the post when a PHP notice is printed before the JSON', async () => {
    const provider = new ScriptedWordpress([
      TYPES,
      `${PHP_NOTICE}{"id":42,"link":"https://blog.test/hello-world/"}`,
    ]);
    const [result] = await provider.post('id', wordpressToken, wordpressPost(), {} as any);
    assert.equal(result.postId, '42');
    assert.equal(result.releaseURL, 'https://blog.test/hello-world/');
    assert.equal(result.status, 'completed');
  });

  it('also reads output printed after the JSON', async () => {
    const provider = new ScriptedWordpress([
      TYPES,
      '{"id":7,"link":"https://blog.test/?p=7"}\n<!-- cached by a plugin -->',
    ]);
    const [result] = await provider.post('id', wordpressToken, wordpressPost(), {} as any);
    assert.equal(result.postId, '7');
  });

  it('fails as BadBody, never a plain error, when the answer has no post id', async () => {
    for (const answer of ['<html>Maintenance</html>', '{"id":', '']) {
      const provider = new ScriptedWordpress([TYPES, answer]);
      await assert.rejects(
        provider.post('id', wordpressToken, wordpressPost(), {} as any),
        (err: any) => {
          assert.ok(err instanceof BadBody, answer);
          assert.equal(
            err.message,
            'WordPress may have published the post, but its answer could not be read. Check your site before posting again.'
          );
          return true;
        }
      );
    }
  });

  it('reads the cover upload answer the same way and sends its id', async () => {
    const provider = new ScriptedWordpress([
      TYPES,
      `${PHP_NOTICE}{"id":901}`,
      '{"id":42,"link":"https://blog.test/hello-world/"}',
    ]);
    await provider.post(
      'id',
      wordpressToken,
      wordpressPost({ main_image: { id: 'm', path: 'https://cdn.test/cover.png' } }),
      {} as any
    );
    const [, media, post] = provider.calls;
    assert.equal(media.url, 'https://blog.test/wp-json/wp/v2/media');
    assert.equal((media.init.headers as any)['Content-Type'], 'image/png');
    assert.equal(JSON.parse(String(post.init.body)).featured_media, 901);
  });

  it("sets the cover's alt text on the uploaded file, and posts even when the site refuses it", async () => {
    // this.fetch throws for a refusal, as it does for a 403
    class RefusingAlt extends ScriptedWordpress {
      override async fetch(url: string, init: RequestInit = {}) {
        if (url.endsWith('/media/901')) {
          this.calls.push({ url, init });
          throw new BadBody('wordpress', '{}', '{}', 'Sorry, you are not allowed to edit this post.');
        }
        return super.fetch(url, init);
      }
    }
    for (const provider of [
      new ScriptedWordpress([TYPES, '{"id":901}', json({ id: 901 }), '{"id":42}']),
      new RefusingAlt([TYPES, '{"id":901}', '{"id":42}']),
    ]) {
      const [result] = await provider.post(
        'id',
        wordpressToken,
        wordpressPost({
          main_image: { id: 'm', path: 'https://cdn.test/cover.png', alt: 'A red door' },
        }),
        {} as any
      );
      const [, , alt, post] = provider.calls;
      assert.equal(alt.url, 'https://blog.test/wp-json/wp/v2/media/901');
      assert.equal(alt.init.method, 'POST');
      assert.deepEqual(JSON.parse(String(alt.init.body)), { alt_text: 'A red door' });
      assert.equal(JSON.parse(String(post.init.body)).featured_media, 901);
      assert.equal(result.postId, '42');
    }
  });

  it('does not create the post when the cover upload answer cannot be read', async () => {
    const provider = new ScriptedWordpress([TYPES, '<html>Error</html>']);
    await assert.rejects(
      provider.post(
        'id',
        wordpressToken,
        wordpressPost({ main_image: { id: 'm', path: 'https://cdn.test/cover.png' } }),
        {} as any
      ),
      (err: any) => err instanceof BadBody && /cover image/.test(err.message)
    );
    assert.equal(provider.calls.length, 2);
  });

  it('reads the cover with readOrFetch, so a media host 401 is not a WordPress reconnect', async () => {
    // The media host answers 401, as readOrFetch's axios reports it.
    const http = getSsrfSafeAxios();
    const adapter = http.defaults.adapter;
    http.defaults.adapter = async (config) => {
      throw new AxiosError(
        'Request failed with status code 401',
        AxiosError.ERR_BAD_REQUEST,
        config,
        null,
        { status: 401, statusText: 'Unauthorized', data: {}, headers: {}, config } as any
      );
    };
    try {
      const provider = new ScriptedWordpress([TYPES], null);
      await assert.rejects(
        provider.post(
          'id',
          wordpressToken,
          wordpressPost({ main_image: { id: 'm', path: 'https://cdn.test/cover.png' } }),
          {} as any
        ),
        (err: any) =>
          err instanceof BadBody &&
          /could not read the media for this post/.test(err.message)
      );
      assert.deepEqual(provider.reads, ['https://cdn.test/cover.png']);
      assert.deepEqual(
        provider.calls.map((call) => call.url),
        ['https://blog.test/wp-json/wp/v2/types']
      );
    } finally {
      http.defaults.adapter = adapter;
    }
  });
});

// The post type is put into the address the post is created at. It is
// checked against the site's own types at publish time, whatever made the
// post, and the post settings take only a type name.
describe('WordPress publishing only to the site\'s own post types', () => {
  const refused = (message: RegExp) => (err: any) => {
    assert.ok(err instanceof BadBody);
    assert.match(err.message, message);
    return true;
  };

  for (const type of ['users', 'blocks', 'media', 'menu-items', 'posts/1', '../users', 'posts?context=edit', '', undefined]) {
    it(`refuses the type ${JSON.stringify(type)} and creates nothing`, async () => {
      const provider = new ScriptedWordpress([TYPES, '{"id":1}']);
      await assert.rejects(
        provider.post('id', wordpressToken, wordpressPost({ type }), {} as any),
        refused(/^The selected post type is not available on the connected WordPress site\./)
      );
      assert.deepEqual(
        provider.calls.map((call) => call.url),
        ['https://blog.test/wp-json/wp/v2/types']
      );
    });
  }

  it('checks the type before it uploads the cover', async () => {
    const provider = new ScriptedWordpress([TYPES]);
    await assert.rejects(
      provider.post(
        'id',
        wordpressToken,
        wordpressPost({ type: 'users', main_image: { id: 'm', path: 'https://cdn.test/cover.png' } }),
        {} as any
      ),
      refused(/post type is not available/)
    );
    assert.deepEqual(provider.reads, []);
  });

  it('publishes to a type of the site, its own ones too, read past a PHP notice', async () => {
    for (const type of ['posts', 'pages', 'books']) {
      const provider = new ScriptedWordpress([
        `${PHP_NOTICE}${TYPES}`,
        '{"id":5,"link":"https://blog.test/?p=5"}',
      ]);
      const [result] = await provider.post('id', wordpressToken, wordpressPost({ type }), {} as any);
      assert.equal(result.postId, '5');
      const [types, post] = provider.calls;
      assert.equal(types.url, 'https://blog.test/wp-json/wp/v2/types');
      assert.equal((types.init.headers as any).Authorization, 'Basic YWRhOnB3');
      assert.equal(post.url, `https://blog.test/wp-json/wp/v2/${type}`);
    }
  });

  it('refuses when the site does not list its types', async () => {
    for (const answer of ['<html>Maintenance</html>', '[]', '']) {
      const provider = new ScriptedWordpress([answer, '{"id":1}']);
      await assert.rejects(
        provider.post('id', wordpressToken, wordpressPost(), {} as any),
        refused(/^WordPress did not list its post types/)
      );
      assert.equal(provider.calls.length, 1);
    }
  });

  it('lists only object entries of an object answer in the picker', async () => {
    for (const [answer, expected] of [
      [TYPES, ['posts', 'pages', 'books']],
      [JSON.stringify({ post: { name: 'Posts', rest_base: 'posts' }, junk: 'x', other: null }), ['posts']],
      ['[{"rest_base":"posts"}]', []],
      ['"posts"', []],
      ['null', []],
    ] as const) {
      globalThis.fetch = (async () => new Response(answer)) as typeof fetch;
      const types = await new WordpressProvider().postTypes(wordpressToken);
      assert.deepEqual(
        types.map((type) => type.id),
        expected,
        answer
      );
    }
  });

  it('takes only a type name in the post settings', async () => {
    const errors = async (type: unknown) =>
      (
        await validate(
          plainToInstance(WordpressDto, { title: 'Hello', type }),
          { skipMissingProperties: false }
        )
      ).filter((error) => error.property === 'type').length;
    assert.equal(await errors('posts'), 0);
    assert.equal(await errors('my_books-2'), 0);
    for (const type of ['posts/1', '../users', 'posts?x=1', 'a b', '']) {
      assert.ok((await errors(type)) > 0, type);
    }
  });
});

describe('WordPress refusals', () => {
  const provider = new WordpressProvider();

  it('says the login was not seen on a 401 rest_cannot_* answer', () => {
    const body = JSON.stringify({
      code: 'rest_cannot_create',
      message: 'Sorry, you are not allowed to create posts as this user.',
      data: { status: 401 },
    });
    assert.deepEqual(provider.handleErrors(body, 401), {
      type: 'bad-body',
      value:
        'WordPress did not see the login. A security plugin or server setting may be removing the Authorization header.',
    });
  });

  it("passes WordPress's own reason on, with the role hint, for posts and media", () => {
    assert.deepEqual(
      provider.handleErrors(
        JSON.stringify({
          code: 'rest_cannot_publish',
          message: 'Sorry, you are not allowed to publish posts in this post type.',
        }),
        403
      ),
      {
        type: 'bad-body',
        value:
          'WordPress refused: Sorry, you are not allowed to publish posts in this post type. Check that the connected user has the Author or Editor role.',
      }
    );
    assert.equal(
      provider.handleErrors(
        `${PHP_NOTICE}{"code":"rest_cannot_create","message":"Sorry, you are not allowed to upload files"}`,
        403
      )?.value,
      'WordPress refused: Sorry, you are not allowed to upload files. Check that the connected user has the Author or Editor role.'
    );
    assert.equal(
      provider.handleErrors('{"code":"rest_cannot_create"}', 403)?.value,
      'WordPress refused the post. Check that the connected user has the Author or Editor role.'
    );
  });

  it('leaves other answers to the shared rules', () => {
    assert.equal(
      provider.handleErrors('{"code":"rest_invalid_param","message":"Invalid parameter(s): tags"}', 400),
      undefined
    );
    assert.equal(provider.handleErrors('{"code":"incorrect_password"}', 401), undefined);
    assert.equal(provider.handleErrors('<html>rest_cannot_create</html>', 403), undefined);
  });

  it('fails a 401 rest_cannot_create publish as BadBody, not as a reconnect', async () => {
    const requested: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      requested.push(`${init?.method || 'GET'} ${url}`);
      return /\/types$/.test(url)
        ? new Response(TYPES)
        : json(
            {
              code: 'rest_cannot_create',
              message: 'Sorry, you are not allowed to create posts as this user.',
              data: { status: 401 },
            },
            401
          );
    }) as typeof fetch;
    await assert.rejects(
      new WordpressProvider().post('id', wordpressToken, wordpressPost(), {} as any),
      (err: any) =>
        err instanceof BadBody && /did not see the login/.test(err.message)
    );
    assert.deepEqual(requested, [
      'GET https://blog.test/wp-json/wp/v2/types',
      'POST https://blog.test/wp-json/wp/v2/posts',
    ]);
  });

  it('publishes nothing when the post types read is refused', async () => {
    for (const [answer, refused] of [
      // the password was revoked: a reconnect, as on any other request
      [{ code: 'incorrect_password', message: 'The password is wrong.' }, RefreshToken],
      [{ code: 'rest_cannot_view', message: 'Sorry, you cannot view this.' }, BadBody],
    ] as const) {
      const requested: string[] = [];
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        requested.push(`${init?.method || 'GET'} ${url}`);
        return json(answer, 401);
      }) as typeof fetch;
      await assert.rejects(
        new WordpressProvider().post('id', wordpressToken, wordpressPost(), {} as any),
        (err: any) => err instanceof refused
      );
      assert.deepEqual(requested, ['GET https://blog.test/wp-json/wp/v2/types']);
    }
  });
});

// Records the Dribbble POST and answers it with `answer` (or throws it).
const dribbble = (answer: () => Promise<any>) => {
  const provider = new DribbbleProvider();
  (provider as any).mediaStream = async () => Readable.from(['x']);
  (provider as any).mediaSize = async () => 1;
  (provider as any).getSsrfSafeAxios = () => ({ post: answer });
  return provider;
};

const shot = [
  {
    id: 'post',
    message: 'Description',
    settings: { title: 'Shot' },
    media: [{ type: 'image', path: 'https://cdn.test/shot.png' }],
  },
] as any;

const refusal = (status: number, data: unknown) => async () => {
  throw Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, data },
  });
};

describe('Dribbble errors', () => {
  const provider = new DribbbleProvider();

  it('asks for a reconnect on a 401', () => {
    assert.deepEqual(provider.handleErrors('{"message":"Bad credentials."}', 401), {
      type: 'refresh-token',
      value: 'Reconnect Dribbble in Channels, then schedule the post again.',
    });
  });

  it('gives the reasons of a 422 instead of "Validation failed."', () => {
    const body = JSON.stringify({
      message: 'Validation failed.',
      errors: [
        { attribute: 'image', message: 'Image must be exactly 400x300 or 800x600.' },
        { attribute: 'title', message: "Title can't be blank." },
      ],
    });
    assert.deepEqual(provider.handleErrors(body, 422), {
      type: 'bad-body',
      value: "Image must be exactly 400x300 or 800x600. Title can't be blank.",
    });
    assert.equal(
      provider.handleErrors('{"message":"Validation failed."}', 422)?.value,
      'Validation failed.'
    );
  });

  it("uses Dribbble's message, or the status, for other refusals", () => {
    assert.equal(
      provider.handleErrors('{"message":"You must be a member to upload."}', 403)?.value,
      'You must be a member to upload.'
    );
    assert.equal(
      provider.handleErrors('<html>Forbidden</html>', 403)?.value,
      'Dribbble rejected the shot with status 403.'
    );
  });

  it('leaves 429 and 5xx to the shared retry', () => {
    assert.equal(provider.handleErrors('{"message":"API rate limit exceeded."}', 429), undefined);
    assert.equal(provider.handleErrors('{}', 500), undefined);
    assert.equal(provider.handleErrors('{}', 503), undefined);
  });

  it('fails a publish with the 422 reasons, through runStreamedUpload', async () => {
    const post = dribbble(
      refusal(422, {
        message: 'Validation failed.',
        errors: [{ attribute: 'image', message: 'Image is too large.' }],
      })
    );
    await assert.rejects(
      post.post('id', 'token', shot),
      (err: any) => err instanceof BadBody && err.message === 'Image is too large.'
    );
  });

  it('turns a 401 on publish into a reconnect', async () => {
    await assert.rejects(
      dribbble(refusal(401, { message: 'Bad credentials.' })).post('id', 'token', shot),
      (err: any) => err instanceof RefreshToken
    );
  });

  it('never reads a media host refusal as a Dribbble reconnect', async () => {
    globalThis.fetch = (async () => new Response('', { status: 401 })) as typeof fetch;
    const provider = new DribbbleProvider();
    (provider as any).getSsrfSafeAxios = () => ({
      post: async () => assert.fail('Dribbble was called'),
    });
    await assert.rejects(
      provider.post('id', 'token', shot),
      (err: any) => err instanceof BadBody && !(err instanceof RefreshToken)
    );
  });

  it('reads the shot id from Location, and does not throw without one', async () => {
    const [published] = await dribbble(async () => ({
      headers: { location: 'https://api.dribbble.com/v2/shots/123' },
    })).post('id', 'token', shot);
    assert.equal(published.postId, '123');
    assert.equal(published.releaseURL, 'https://dribbble.com/shots/123');

    const [missing] = await dribbble(async () => ({ headers: {} })).post(
      'id',
      'token',
      shot
    );
    assert.equal(missing.postId, '');
  });
});

class MeasuredDribbble extends DribbbleProvider {
  constructor(
    private readonly size: { width: number; height: number },
    private readonly bytes: () => Promise<number> = async () => 1024
  ) {
    super();
  }

  protected override async getImageDimensions() {
    return this.size;
  }

  protected override async mediaSize() {
    return this.bytes();
  }
}

const one = (path: string) => [[{ path }]];

describe('Dribbble media rules', () => {
  const fits = new MeasuredDribbble({ width: 800, height: 600 });

  it('takes one GIF, JPG or PNG of 400 x 300 or 800 x 600', async () => {
    for (const ext of ['gif', 'jpg', 'jpeg', 'png', 'PNG']) {
      assert.equal(await fits.checkValidity(one(`https://cdn.test/a.${ext}`)), true, ext);
    }
    assert.equal(
      await new MeasuredDribbble({ width: 400, height: 300 }).checkValidity(
        one('https://cdn.test/a.png')
      ),
      true
    );
  });

  it('needs exactly one image', async () => {
    for (const items of [[[]], [[{ path: 'https://cdn.test/a.png' }, { path: 'https://cdn.test/b.png' }]]]) {
      assert.equal(
        await fits.checkValidity(items),
        'Dribbble needs exactly one image for a shot.'
      );
    }
  });

  it('refuses videos by their extension, not by "mp4" anywhere in the path', async () => {
    for (const ext of ['mp4', 'mov', 'webm']) {
      assert.equal(
        await fits.checkValidity(one(`https://cdn.test/a.${ext}?x=1`)),
        'Dribbble does not accept videos. Attach one GIF, JPG or PNG image.',
        ext
      );
    }
    assert.equal(await fits.checkValidity(one('https://cdn.test/mp4/mp4-cover.png')), true);
  });

  it('refuses other picture formats', async () => {
    assert.equal(
      await fits.checkValidity(one('https://cdn.test/a.webp')),
      'Dribbble does not accept this file type. Attach one GIF, JPG or PNG image.'
    );
  });

  it('refuses images over 8 MB, and leaves an unknown size to Dribbble', async () => {
    assert.equal(
      await new MeasuredDribbble({ width: 800, height: 600 }, async () => 8 * 1024 * 1024 + 1).checkValidity(
        one('https://cdn.test/a.png')
      ),
      'Dribbble accepts images up to 8 MB.'
    );
    assert.equal(
      await new MeasuredDribbble({ width: 800, height: 600 }, async () => 8 * 1024 * 1024).checkValidity(
        one('https://cdn.test/a.png')
      ),
      true
    );
    assert.equal(
      await new MeasuredDribbble({ width: 800, height: 600 }, async () => {
        throw new Error('HEAD failed');
      }).checkValidity(one('https://cdn.test/a.png')),
      true
    );
  });

  it('names the size it measured', async () => {
    assert.equal(
      await new MeasuredDribbble({ width: 1024, height: 768 }).checkValidity(
        one('https://cdn.test/a.png')
      ),
      'Dribbble needs an image of exactly 400 x 300 or 800 x 600 pixels. This one is 1024 x 768.'
    );
  });
});

describe('Dev.to canonical URL', () => {
  it('says what to change', () => {
    assert.deepEqual(
      new DevToProvider().handleErrors(
        '{"error":"Canonical url has already been taken","status":422}'
      ),
      {
        type: 'bad-body',
        value:
          'Dev.to already has an article with this canonical URL. Change or remove it in the post settings, then try again.',
      }
    );
  });
});

// Their pictures go in the cover image or the text: attached media was left
// out of a post still counted as published.
describe('blogs and newsletters refuse attached media before scheduling', () => {
  const picture = [{ path: 'https://uploads.postqueen.ai/a.png' }];
  for (const [name, make] of [
    ['DEV', () => new DevToProvider()],
    ['Hashnode', () => new HashnodeProvider()],
    ['ListMonk', () => new ListmonkProvider()],
  ] as const) {
    it(name, async () => {
      const provider = make();
      assert.equal(await provider.checkValidity([[]], {}, []), true);
      const refusal = await provider.checkValidity([picture], {}, []);
      assert.match(String(refusal), new RegExp(name));
    });
  }
});

describe('WordPress site address and lists', () => {
  const slashToken = Buffer.from(
    JSON.stringify({ domain: 'https://blog.test/ ', username: 'ada', password: 'pw' })
  ).toString('base64');

  it('never builds //wp-json from an address stored with a trailing slash', async () => {
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      asked.push(String(url));
      return new Response('[]');
    }) as typeof fetch;
    await new WordpressProvider().categoriesList(slashToken);
    assert.deepEqual(asked, ['https://blog.test/wp-json/wp/v2/categories?per_page=100']);

    const provider = new ScriptedWordpress([TYPES, '{"id":1,"link":"https://blog.test/?p=1"}']);
    await provider.post('id', slashToken, wordpressPost(), {} as any);
    assert.ok(provider.calls.every((call) => !call.url.includes('//wp-json')));
  });

  it('reads categories and tags when a PHP notice is printed around them', async () => {
    globalThis.fetch = (async () =>
      new Response(`${PHP_NOTICE}[{"id":3,"name":"News"},{"id":4,"name":"Tips"}]`)) as typeof fetch;
    assert.deepEqual(await new WordpressProvider().categoriesList(wordpressToken), [
      { id: 3, name: 'News' },
      { id: 4, name: 'Tips' },
    ]);
    assert.deepEqual(await new WordpressProvider().tagsList(wordpressToken), [
      { id: 3, name: 'News' },
      { id: 4, name: 'Tips' },
    ]);
  });

  it('offers a Contributor draft and review only, and everyone else every status', async () => {
    const asked: string[] = [];
    const me = (capabilities: unknown) => {
      globalThis.fetch = (async (url: string) => {
        asked.push(String(url));
        return json({ id: 1, capabilities });
      }) as typeof fetch;
    };
    me({ edit_posts: true, read: true });
    assert.deepEqual(await new WordpressProvider().publishStatuses(wordpressToken), [
      'draft',
      'pending',
    ]);
    assert.equal(asked[0], 'https://blog.test/wp-json/wp/v2/users/me?context=edit');

    me({ edit_posts: true, publish_posts: true });
    assert.deepEqual(await new WordpressProvider().publishStatuses(wordpressToken), [
      'publish',
      'draft',
      'pending',
      'private',
    ]);

    // unknown, as on a site that hides capabilities: every status, as before
    me(undefined);
    assert.equal((await new WordpressProvider().publishStatuses(wordpressToken)).length, 4);
  });
});
