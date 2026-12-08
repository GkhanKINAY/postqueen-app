import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { LemmyProvider } from './lemmy.provider.ts';
import { BadBody, PublishedWithError } from '../social.abstract.ts';
import { LemmySettingsDto } from '../../dtos/posts/providers-settings/lemmy.dto.ts';

describe('Lemmy cover image', () => {
  const provider = new LemmyProvider();
  const cover = (ext: string) =>
    provider.checkValidity([[{ path: `https://cdn.test/cover.${ext}` }]]);

  it('accepts .jpeg and .webp, which the jpef typo refused', async () => {
    for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp']) {
      assert.equal(await cover(ext), true, ext);
    }
  });

  it('still refuses a video as the cover', async () => {
    assert.equal(await cover('mp4'), 'Lemmy uses the first picture as the post thumbnail, so it must be a PNG, JPG, GIF or WEBP.');
  });
});

describe('Lemmy title', () => {
  const errorsFor = async (title: string) => {
    const errors = await validate(
      plainToInstance(LemmySettingsDto, {
        subreddit: [{ value: { subreddit: 'test', id: '1', title } }],
      }) as object,
      { skipMissingProperties: false }
    );
    const flatten = (list: any[]): any[] =>
      list.flatMap((e) => [e, ...flatten(e.children || [])]);
    return flatten(errors)
      .filter((e) => e.constraints)
      .map((e) => Object.keys(e.constraints));
  };

  it('takes 3 to 200 characters', async () => {
    assert.deepEqual(await errorsFor('abc'), []);
    assert.deepEqual(await errorsFor('a'.repeat(200)), []);
  });

  it('refuses 2 and 201, as Lemmy does', async () => {
    assert.deepEqual(await errorsFor('ab'), [['minLength']]);
    assert.deepEqual(await errorsFor('a'.repeat(201)), [['maxLength']]);
  });
});

describe('Lemmy post statistics', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const integration = (service = 'https://lemmy.test') => {
    process.env.JWT_SECRET ||= 'test-secret';
    return {
      customInstanceDetails: AuthService.fixedEncryption(
        JSON.stringify({ service, identifier: 'me', password: 'p' })
      ),
    } as any;
  };

  it('adds up the post in every community, with the stored jwt and no new login', async () => {
    const asked: { url: string; auth?: string; dispatcher: unknown }[] = [];
    globalThis.fetch = (async (url: string, init: any) => {
      asked.push({
        url: String(url),
        auth: init?.headers?.Authorization,
        dispatcher: init?.dispatcher,
      });
      if (String(url).endsWith('id=12')) {
        // removed from this community: the others still count
        return new Response(JSON.stringify({ error: 'couldnt_find_post' }), {
          status: 400,
        });
      }
      return new Response(
        JSON.stringify({
          post_view: {
            counts: { score: 5, upvotes: 6, downvotes: 1, comments: 2 },
          },
        })
      );
    }) as typeof fetch;

    const series = await new LemmyProvider().postAnalytics!(
      'me',
      'jwt',
      '11, 12,13,not-an-id',
      7,
      integration()
    );

    assert.deepEqual(
      asked.map((a) => a.url),
      [
        'https://lemmy.test/api/v3/post?id=11',
        'https://lemmy.test/api/v3/post?id=12',
        'https://lemmy.test/api/v3/post?id=13',
      ]
    );
    assert.ok(asked.every((a) => a.auth === 'Bearer jwt' && a.dispatcher));
    assert.ok(!asked.some((a) => a.url.includes('login')));
    assert.deepEqual(
      series.map((s) => [s.label, s.data[0].total]),
      [
        ['Score', '10'],
        ['Upvotes', '12'],
        ['Downvotes', '2'],
        ['Comments', '4'],
      ]
    );
  });

  it('answers nothing without the instance or when no community has the post', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), { status: 200 })) as typeof fetch;
    assert.deepEqual(await new LemmyProvider().postAnalytics!('me', 'jwt', '11', 7), []);
    assert.deepEqual(
      await new LemmyProvider().postAnalytics!('me', 'jwt', '11', 7, integration()),
      []
    );
  });
});

describe('Lemmy in several communities', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const integration = () => {
    process.env.JWT_SECRET ||= 'test-secret';
    return {
      customInstanceDetails: AuthService.fixedEncryption(
        JSON.stringify({ service: 'https://lemmy.test', identifier: 'me', password: 'p' })
      ),
    } as any;
  };
  const post = (communities: number[]) =>
    [
      {
        id: 'p1',
        message: 'Hello',
        media: [],
        settings: {
          subreddit: communities.map((id) => ({
            value: { id: String(id), title: 'A title', subreddit: `c${id}` },
          })),
        },
      },
    ] as any;
  // Logs in, posts to community 1, and refuses community 2.
  const lemmy = () => {
    const posted: number[] = [];
    globalThis.fetch = (async (url: string, init: any) => {
      if (String(url).endsWith('/user/login')) {
        return new Response(JSON.stringify({ jwt: 'jwt' }));
      }
      const { community_id } = JSON.parse(init.body);
      if (community_id === 2) {
        return new Response(JSON.stringify({ error: 'community_ban' }), { status: 400 });
      }
      posted.push(community_id);
      return new Response(JSON.stringify({ post_view: { post: { id: 100 + community_id } } }));
    }) as typeof fetch;
    return posted;
  };

  it('fails for good once a community has the post, keeping its link', async () => {
    const posted = lemmy();
    await assert.rejects(
      new LemmyProvider().post('me', '', post([1, 2, 3]), integration()),
      (err: unknown) => {
        assert.ok(err instanceof PublishedWithError);
        assert.equal(err.nonRetryable, true);
        assert.equal(err.releaseId, '101');
        assert.equal(err.releaseURL, 'https://lemmy.test/post/101');
        assert.match(err.message, /1 of 3 communities/);
        return true;
      }
    );
    // community 3 is never tried, and community 1 never gets it twice
    assert.deepEqual(posted, [1]);
  });

  it('leaves a refusal of the first community to the usual handling', async () => {
    lemmy();
    await assert.rejects(
      new LemmyProvider().post('me', '', post([2, 1]), integration()),
      (err: unknown) => err instanceof BadBody
    );
  });
});
