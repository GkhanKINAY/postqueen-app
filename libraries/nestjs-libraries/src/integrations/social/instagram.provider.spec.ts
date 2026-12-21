import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { InstagramProvider } from './instagram.provider.ts';
import { InstagramStandaloneProvider } from './instagram.standalone.provider.ts';
import { InstagramDto } from '../../dtos/posts/providers-settings/instagram.dto.ts';
import { BadBody, RefreshToken } from '../social.abstract.ts';

const images = (count: number, ext = 'jpg') =>
  Array.from({ length: count }, (_, i) => ({ path: `https://cdn.test/${i}.${ext}` }));

// Feed photos are measured with sharp, which reads the file over the
// network. Both tiles measure through InstagramProvider, and these tests are
// about counts and captions, so every photo measures square; the ratio rule
// has its own tests in meta.errors.spec.ts.
(InstagramProvider.prototype as any).getImageDimensions = async () => ({
  width: 1080,
  height: 1080,
});
// A story video's size is read with a HEAD; every file here is small unless
// a test says otherwise.
let videoBytes = 1024;
(InstagramProvider.prototype as any).mediaSize = async () => videoBytes;

const tiles = [
  ['Facebook login', new InstagramProvider()],
  ['standalone', new InstagramStandaloneProvider()],
] as const;

describe('Instagram limits, on both tiles', () => {
  for (const [name, provider] of tiles) {
    it(`${name}: converts images to JPEG before publishing`, () => {
      assert.equal(provider.convertToJPEG, true);
    });

    it(`${name}: refuses more than 20 carousel items`, async () => {
      assert.equal(
        await provider.checkValidity([images(20)], { post_type: 'post' }, []),
        true
      );
      assert.equal(
        await provider.checkValidity([images(21)], { post_type: 'post' }, []),
        'Instagram carousels can have up to 20 photos or videos'
      );
    });

    it(`${name}: publishes a story item by item, so neither cap applies`, async () => {
      const hashtags = Array.from({ length: 31 }, (_, i) => `#tag${i}`).join(' ');
      assert.equal(
        await provider.checkValidity([images(11)], { post_type: 'story' }, [], [hashtags]),
        true
      );
      assert.match(
        String(
          await provider.checkValidity([images(1, 'bmp')], { post_type: 'story' }, [])
        ),
        /BMP files cannot be converted/
      );
    });

    it(`${name}: refuses a BMP, which the conversion cannot read`, async () => {
      assert.match(
        String(
          await provider.checkValidity([images(1, 'bmp')], { post_type: 'post' }, [])
        ),
        /BMP files cannot be converted/
      );
      assert.equal(
        await provider.checkValidity([images(2, 'webp')], { post_type: 'post' }, []),
        true
      );
    });

    it(`${name}: allows 30 hashtags and 20 mentions, not one more`, async () => {
      const tags = (n: number) =>
        Array.from({ length: n }, (_, i) => `#tag${i}`).join(' ');
      const mentions = (n: number) =>
        Array.from({ length: n }, (_, i) => `@user.${i}`).join(' ');
      const check = (caption: string) =>
        provider.checkValidity([images(1)], { post_type: 'post' }, [], [caption]);

      assert.equal(await check(`${tags(30)} ${mentions(20)}`), true);
      assert.equal(
        await check(tags(31)),
        'Instagram allows up to 30 hashtags in a caption'
      );
      assert.equal(
        await check(mentions(21)),
        'Instagram allows up to 20 @mentions in a caption'
      );
    });

    it(`${name}: does not count e-mails, URL fragments inside words or entities`, async () => {
      const caption = Array.from(
        { length: 25 },
        (_, i) => `me${i}@example.com a&#${i}b`
      ).join(' ');
      assert.equal(
        await provider.checkValidity([images(1)], { post_type: 'post' }, [], [caption]),
        true
      );
    });

    it(`${name}: takes alt text up to 1000 characters`, async () => {
      const withAlt = (alt: string) => [{ ...images(1)[0], alt }];
      assert.equal(
        await provider.checkValidity([withAlt('a'.repeat(1000))], { post_type: 'post' }, []),
        true
      );
      assert.equal(
        await provider.checkValidity([withAlt('a'.repeat(1001))], { post_type: 'post' }, []),
        'Instagram alt text can be up to 1000 characters'
      );
    });

    it(`${name}: still works when no text is passed`, async () => {
      assert.equal(
        await provider.checkValidity([images(1)], { post_type: 'post' }, []),
        true
      );
    });
  }
});

describe('Instagram post analytics, media by media', () => {
  // Graph's answers, keyed by media id, as postsAnalytics asks for them.
  const graph = (answers: Record<string, [number, object]>) => {
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      const id = String(url).split('/insights')[0].split('/').pop()!;
      const [status, body] = answers[id];
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    return () => {
      globalThis.fetch = original;
    };
  };
  const views = { data: [{ name: 'views', values: [{ value: 42 }] }] };
  const expiredStory = {
    error: {
      message:
        "Unsupported get request. Object with ID 'story1' does not exist, cannot be loaded due to missing permissions, or does not support this operation.",
      type: 'GraphMethodException',
      code: 100,
      error_subcode: 33,
    },
  };
  const tooFewViewers = {
    error: {
      message: '(#10) Not enough viewers for the media to show insights',
      type: 'OAuthException',
      code: 10,
    },
  };

  for (const [name, provider] of tiles) {
    it(`${name}: skips a story Instagram already deleted, without flagging the channel`, async () => {
      const restore = graph({ story1: [400, expiredStory], post1: [200, views] });
      try {
        const rows = await provider.postsAnalytics!('ig', 'token', ['story1', 'post1']);
        assert.deepEqual(rows.map((r) => [r.platformPostId, r.impressions]), [['post1', 42]]);
      } finally {
        restore();
      }
    });

    it(`${name}: skips media with too few viewers for insights`, async () => {
      const restore = graph({ quiet1: [400, tooFewViewers], post1: [200, views] });
      try {
        const rows = await provider.postsAnalytics!('ig', 'token', ['quiet1', 'post1']);
        assert.deepEqual(rows.map((r) => r.platformPostId), ['post1']);
      } finally {
        restore();
      }
    });

    it(`${name}: still asks for a reconnect when the token itself is revoked`, async () => {
      const restore = graph({
        post1: [400, { error: { message: 'REVOKED_ACCESS_TOKEN', code: 190 } }],
      });
      try {
        await assert.rejects(
          provider.postsAnalytics!('ig', 'token', ['post1']),
          (err: Error) => err instanceof RefreshToken
        );
      } finally {
        restore();
      }
    });
  }
});

// The account panel: new followers per day are asked on their own, so a
// refusal (an account under 100 followers, a retired name) never takes reach
// and the rest of the panel down with it.
describe('Instagram account statistics', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const answer = (refuseFollowers: boolean) => {
    globalThis.fetch = (async (url: string) => {
      const metric = new URL(String(url)).searchParams.get('metric');
      if (metric === 'follower_count') {
        return refuseFollowers
          ? new Response(
              JSON.stringify({ error: { message: '(#100) metric[0] must be one of the following values', code: 100 } }),
              { status: 400 }
            )
          : new Response(
              JSON.stringify({
                data: [{ name: 'follower_count', values: [{ value: 3, end_time: '2026-12-08T08:00:00+0000' }] }],
              })
            );
      }
      if (metric === 'reach') {
        return new Response(
          JSON.stringify({
            data: [{ name: 'reach', values: [{ value: 40, end_time: '2026-12-08T08:00:00+0000' }] }],
          })
        );
      }
      return new Response(JSON.stringify({ data: [] }));
    }) as typeof fetch;
  };

  for (const [name, provider] of tiles) {
    it(`${name}: shows new followers beside reach`, async () => {
      answer(false);
      const labels = (await provider.analytics('ig', 'token', 7)).map((a) => a.label);
      assert.deepEqual(labels.slice(0, 2), ['New Followers', 'Average Daily Reach']);
    });

    it(`${name}: keeps reach when new followers are refused`, async () => {
      answer(true);
      const labels = (await provider.analytics('ig', 'token', 7)).map((a) => a.label);
      assert.deepEqual(labels, ['Average Daily Reach']);
    });
  }
});

describe('Instagram story metrics', () => {
  // Graph's answer per media id and metric list, with every request counted.
  // The media type lookup answers `mediaType`, or fails without one.
  const graph = (
    answer: (id: string, metrics: string, breakdown: string | null) => [number, object],
    mediaType?: string
  ) => {
    const original = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const [path, query] = String(url).split('/insights?');
      if (query === undefined) {
        const id = path.split('?')[0].split('/').pop()!;
        asked.push(`${id}:media_product_type`);
        return mediaType
          ? new Response(JSON.stringify({ media_product_type: mediaType, id }))
          : new Response(JSON.stringify({ error: { message: 'down', code: 2 } }), {
              status: 500,
            });
      }
      const id = path.split('/').pop()!;
      const params = new URLSearchParams(query);
      const metrics = params.get('metric')!;
      const breakdown = params.get('breakdown');
      asked.push(`${id}:${metrics}${breakdown ? `/${breakdown}` : ''}`);
      const [status, body] = answer(id, metrics, breakdown);
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    return {
      asked,
      restore: () => {
        globalThis.fetch = original;
      },
    };
  };
  const notForStories = {
    error: {
      message:
        '(#100) The Media Insights API does not support the saved, likes, comments metric for this media product type.',
      type: 'OAuthException',
      code: 100,
    },
  };
  const storyData = {
    data: [
      { name: 'views', values: [{ value: 8 }] },
      { name: 'reach', values: [{ value: 6 }] },
      { name: 'shares', values: [{ value: 0 }] },
      { name: 'replies', values: [{ value: 0 }] },
      { name: 'total_interactions', values: [{ value: 4 }] },
    ],
  };
  const postData = {
    data: [
      { name: 'views', values: [{ value: 125 }] },
      { name: 'likes', values: [{ value: 5 }] },
      { name: 'comments', values: [{ value: 1 }] },
    ],
  };

  for (const [name, provider] of tiles) {
    it(`${name}: asks a story for its own metrics once it refuses the post ones`, async () => {
      const g = graph((id, metrics) =>
        metrics.includes('saved') ? [400, notForStories] : [200, storyData]
      );
      try {
        const [row] = await provider.postsAnalytics!('ig', 'token', ['story1']);
        assert.equal(g.asked.length, 2);
        assert.equal(g.asked[1], 'story1:views,reach,shares,replies,total_interactions');
        assert.deepEqual(
          [row.impressions, row.reactions, row.comments, row.shares],
          [8, null, 0, 0]
        );
      } finally {
        g.restore();
      }
    });

    it(`${name}: still asks a post or reel once, with the post metrics`, async () => {
      const g = graph(() => [200, postData]);
      try {
        const [row] = await provider.postsAnalytics!('ig', 'token', ['reel1']);
        assert.deepEqual(g.asked, ['reel1:views,reach,saved,likes,comments,shares']);
        assert.deepEqual([row.impressions, row.reactions, row.comments], [125, 5, 1]);
      } finally {
        g.restore();
      }
    });

    it(`${name}: shows a story's own metrics in the Statistics modal too`, async () => {
      // the type lookup failed: the refused post metrics still find the story
      const g = graph((id, metrics) =>
        metrics.includes('saved')
          ? [400, notForStories]
          : metrics.startsWith('views')
            ? [200, storyData]
            : [200, { data: [] }]
      );
      try {
        const series = await provider.postAnalytics!('ig', 'token', 'story1', 7);
        assert.deepEqual(g.asked, [
          'story1:media_product_type',
          'story1:views,reach,saved,likes,comments,shares',
          'story1:views,reach,shares,replies,total_interactions',
          'story1:follows,profile_visits,navigation',
          'story1:navigation/story_navigation_action_type',
        ]);
        assert.deepEqual(
          series.map((s) => s.label),
          ['Views', 'Reach', 'Shares', 'Replies', 'Interactions']
        );
      } finally {
        g.restore();
      }
    });

    it(`${name}: asks a story it knows for its own metrics straight away, with how viewers moved on`, async () => {
      const g = graph((id, metrics, breakdown) => {
        if (metrics.startsWith('views')) return [200, storyData];
        if (breakdown) {
          return [
            200,
            {
              data: [
                {
                  name: 'navigation',
                  total_value: {
                    value: 9,
                    breakdowns: [
                      {
                        dimension_keys: ['story_navigation_action_type'],
                        results: [
                          { dimension_values: ['tap_forward'], value: 5 },
                          { dimension_values: ['tap_exit'], value: 3 },
                          { dimension_values: ['swipe_forward'], value: 1 },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          ];
        }
        return [
          200,
          {
            data: [
              { name: 'follows', total_value: { value: 2 } },
              { name: 'profile_visits', total_value: { value: 7 } },
              { name: 'navigation', total_value: { value: 9 } },
            ],
          },
        ];
      }, 'STORY');
      try {
        const series = await provider.postAnalytics!('ig', 'token', 'story1', 7);
        assert.deepEqual(g.asked, [
          'story1:media_product_type',
          'story1:views,reach,shares,replies,total_interactions',
          'story1:follows,profile_visits,navigation',
          'story1:navigation/story_navigation_action_type',
        ]);
        assert.deepEqual(
          series.map((s) => [s.label, s.data[0].total]),
          [
            ['Views', '8'],
            ['Reach', '6'],
            ['Shares', '0'],
            ['Replies', '0'],
            ['Interactions', '4'],
            ['Follows', '2'],
            ['Profile Visits', '7'],
            ['Story Navigation', '9'],
          ]
        );
        const navigation = series.find((s) => s.label === 'Story Navigation')!;
        assert.deepEqual(navigation.breakdowns, [
          {
            label: 'Action',
            values: [
              { label: 'Tap forward', total: '5' },
              { label: 'Tap back', total: '0' },
              { label: 'Exit', total: '3' },
              { label: 'Swipe forward', total: '1' },
            ],
          },
        ]);
      } finally {
        g.restore();
      }
    });

    it(`${name}: gives a reel its watch time in seconds and its skip rate as a rate`, async () => {
      const g = graph((id, metrics) =>
        metrics.includes('saved')
          ? [200, postData]
          : [
              200,
              {
                data: [
                  { name: 'reposts', total_value: { value: 3 } },
                  { name: 'ig_reels_avg_watch_time', total_value: { value: 12400 } },
                  { name: 'ig_reels_video_view_total_time', total_value: { value: 600000 } },
                  { name: 'reels_skip_rate', total_value: { value: 41.5 } },
                ],
              },
            ],
        'REELS'
      );
      try {
        const series = await provider.postAnalytics!('ig', 'token', 'reel1', 7);
        // a reel has no split, so nothing is asked by action
        assert.deepEqual(g.asked, [
          'reel1:media_product_type',
          'reel1:views,reach,saved,likes,comments,shares',
          'reel1:reposts,total_interactions,ig_reels_avg_watch_time,ig_reels_video_view_total_time,reels_skip_rate',
        ]);
        const byLabel = Object.fromEntries(series.map((s) => [s.label, s]));
        assert.equal(byLabel['Reposts'].data[0].total, '3');
        assert.equal(byLabel['Average Watch Time'].data[0].total, '12');
        assert.equal(byLabel['Average Watch Time'].average, true);
        assert.equal(byLabel['Average Watch Time'].unit, 'seconds');
        assert.equal(byLabel['Minutes Watched'].data[0].total, '10');
        assert.equal(byLabel['Minutes Watched'].average, undefined);
        assert.equal(byLabel['Skip Rate'].data[0].total, '41.5');
        assert.equal(byLabel['Skip Rate'].unit, 'percent');
        assert.ok(series.every((s) => !('ratio' in s)));
      } finally {
        g.restore();
      }
    });

    it(`${name}: asks a reel for its watch time alone when the newer metrics are refused`, async () => {
      const g = graph(
        (id, metrics) =>
          metrics.includes('saved')
            ? [200, postData]
            : metrics.includes('reels_skip_rate')
              ? [400, { error: { message: '(#100) metric[4] must be one of...', code: 100 } }]
              : [
                  200,
                  {
                    data: [
                      { name: 'ig_reels_avg_watch_time', total_value: { value: 8600 } },
                      { name: 'ig_reels_video_view_total_time', total_value: { value: 120000 } },
                    ],
                  },
                ],
        'REELS'
      );
      try {
        const series = await provider.postAnalytics!('ig', 'token', 'reel1', 7);
        assert.deepEqual(g.asked, [
          'reel1:media_product_type',
          'reel1:views,reach,saved,likes,comments,shares',
          'reel1:reposts,total_interactions,ig_reels_avg_watch_time,ig_reels_video_view_total_time,reels_skip_rate',
          'reel1:ig_reels_avg_watch_time,ig_reels_video_view_total_time',
        ]);
        assert.deepEqual(
          series.map((s) => [s.label, s.data[0].total]),
          [
            ['Views', '125'],
            ['Likes', '5'],
            ['Comments', '1'],
            ['Average Watch Time', '9'],
            ['Minutes Watched', '2'],
          ]
        );
      } finally {
        g.restore();
      }
    });

    it(`${name}: asks the watch time once only, refused again or not`, async () => {
      const g = graph(
        (id, metrics) =>
          metrics.includes('saved')
            ? [200, postData]
            : [400, { error: { message: '(#100) metric[0] must be one of...', code: 100 } }],
        'REELS'
      );
      try {
        const series = await provider.postAnalytics!('ig', 'token', 'reel1', 7);
        assert.equal(g.asked.length, 4);
        assert.deepEqual(
          series.map((s) => s.label),
          ['Views', 'Likes', 'Comments']
        );
      } finally {
        g.restore();
      }
    });

    it(`${name}: never asks again for a reel when the refusal is not about a metric`, async () => {
      for (const error of [
        { message: 'Error validating access token', code: 190 },
        { message: 'Application request limit reached', code: 4 },
        { message: 'Object with ID does not exist', code: 100, error_subcode: 33 },
      ]) {
        const g = graph(
          (id, metrics) =>
            metrics.includes('saved') ? [200, postData] : [400, { error }],
          'REELS'
        );
        try {
          await provider.postAnalytics!('ig', 'token', 'reel1', 7);
          assert.equal(g.asked.length, 3, error.message);
        } finally {
          g.restore();
        }
      }
    });

    it(`${name}: keeps a post's metrics when the newer ones are refused`, async () => {
      const g = graph(
        (id, metrics) =>
          metrics.includes('saved')
            ? [200, postData]
            : [400, { error: { message: '(#100) metric[0] must be one of...', code: 100 } }],
        'FEED'
      );
      try {
        const series = await provider.postAnalytics!('ig', 'token', 'post1', 7);
        assert.deepEqual(
          g.asked,
          [
            'post1:media_product_type',
            'post1:views,reach,saved,likes,comments,shares',
            'post1:reposts,total_interactions,follows,profile_visits',
            'post1:profile_activity/action_type',
          ]
        );
        assert.deepEqual(
          series.map((s) => s.label),
          ['Views', 'Likes', 'Comments']
        );
      } finally {
        g.restore();
      }
    });

    it(`${name}: does not ask again for a story too few accounts have seen`, async () => {
      const g = graph(() => [
        400,
        { error: { message: '(#10) Not enough viewers for the media to show insights', code: 10 } },
      ]);
      try {
        assert.deepEqual(await provider.postsAnalytics!('ig', 'token', ['story1']), []);
        assert.equal(g.asked.length, 1);
      } finally {
        g.restore();
      }
    });
  }
});

describe('Instagram post metrics availability', () => {
  const hoursAgo = (h: number) => new Date(Date.now() - h * 60 * 60 * 1000);

  for (const [name, provider] of tiles) {
    it(`${name}: asks for a story only while Instagram still has it`, () => {
      const story = { post_type: 'story' };
      assert.equal(provider.postMetricsAvailable({ settings: story, publishDate: hoursAgo(23) }), true);
      assert.equal(provider.postMetricsAvailable({ settings: story, publishDate: hoursAgo(25) }), false);
    });

    it(`${name}: keeps asking for posts and reels at any age`, () => {
      for (const post_type of ['post', 'reel']) {
        assert.equal(
          provider.postMetricsAvailable({ settings: { post_type }, publishDate: hoursAgo(24 * 60) }),
          true
        );
      }
      assert.equal(provider.postMetricsAvailable({ settings: {}, publishDate: hoursAgo(24 * 60) }), true);
    });
  }
});

describe('InstagramDto collaborators', () => {
  const errors = (collaborators: string[]) =>
    validate(
      plainToInstance(InstagramDto, {
        post_type: 'post',
        collaborators: collaborators.map((label) => ({ label })),
      }) as object,
      { skipMissingProperties: false }
    );

  it('accepts up to 3', async () => {
    assert.equal((await errors(['a', 'b', 'c'])).length, 0);
  });

  it('refuses a fourth, for API and MCP callers too', async () => {
    const [error] = await errors(['a', 'b', 'c', 'd']);
    assert.equal(error.property, 'collaborators');
    assert.deepEqual(Object.values(error.constraints || {}), [
      'Instagram allows up to 3 collaborators',
    ]);
  });
});

// Instagram sometimes refuses media_publish as "blocked" (2207051) and
// publishes the container all the same.
describe('Instagram media_publish refused as blocked', () => {
  let feedReads: number;
  // `containerStatus` is what the container says, read by read when a list
  // (the last one stays)
  const publish = async (containerStatus: string | string[], pending: any) => {
    const provider = new InstagramProvider();
    feedReads = 0;
    const statuses = [containerStatus].flat();
    let statusReads = 0;
    (provider as any).fetch = async (url: string) => {
      if (url.includes('/media_publish')) {
        // What fetch throws for Instagram's answer, through the real mapping,
        // so rewording it cannot quietly switch the recovery off.
        const body = JSON.stringify({
          error: { code: 4, error_subcode: 2207051, message: 'Action is blocked' },
        });
        throw new BadBody('instagram', body, '{}', provider.handleErrors(body)!.value);
      }
      if (url.includes('/media?fields=id')) {
        feedReads++;
      }
      const body = url.includes('fields=status_code')
        ? { status_code: statuses[Math.min(statusReads++, statuses.length - 1)] }
        : url.includes('/media?fields=id')
          ? { data: [{ id: 'media-1' }] }
          : { permalink: 'https://www.instagram.com/p/abc/' };
      return new Response(JSON.stringify(body));
    };
    return provider.finalizePost(
      'token',
      { type: 'graph.facebook.com', containers: ['container-1'], ...pending },
      { internalId: 'ig-1', profile: 'creator' } as any
    );
  };
  const feedPost = { postType: 'single', story: false };

  it('reports the post Instagram published anyway', async () => {
    for (const pending of [feedPost, { postType: 'carousel', carouselId: 'c-1' }]) {
      assert.deepEqual(await publish('PUBLISHED', pending), {
        status: 'completed',
        postId: 'media-1',
        releaseURL: 'https://www.instagram.com/p/abc/',
      });
    }
  });

  it('fails as before when the container was not published', async () => {
    await assert.rejects(publish('FINISHED', feedPost), {
      message: 'Instagram blocked your request',
    });
  });

  // The feed does not list stories: its newest item would be another post.
  // The container says it is live, so the post is reported with the
  // profile's link, as checkPostStatus reports a published container.
  it('does not look in the feed for a story, or a post with no story flag, and still reports it', async () => {
    for (const pending of [
      { postType: 'single', story: true },
      { postType: 'single' },
    ]) {
      assert.deepEqual(await publish('PUBLISHED', pending), {
        status: 'completed',
        postId: 'container-1',
        releaseURL: 'https://www.instagram.com/creator',
      });
      assert.equal(feedReads, 0);
    }
  });

  // unpublished when the run checks it, published once Instagram refused it
  it('reports a story Instagram published anyway', async () => {
    assert.deepEqual(
      await publish(['FINISHED', 'PUBLISHED'], {
        postType: 'stories',
        containers: ['container-1'],
      }).catch((e: Error) => e.message),
      {
        status: 'completed',
        postId: 'container-1',
        releaseURL: 'https://www.instagram.com/creator',
      }
    );
  });
});

// Instagram refuses media_publish with 2207085 ("Fatal", "Generic Internal
// Error") for a container that already FINISHED, which says nothing about
// the file. Every call goes through the providers' own fetch and mapping.
describe('Instagram media_publish refused with 2207085', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const fatal = {
    error: {
      message: 'Fatal',
      code: -1,
      type: 'OAuthException',
      error_subcode: 2207085,
      is_transient: false,
      error_user_msg: 'An internal server error occurred. Please try again later.',
      error_user_title: 'Generic Internal Error',
    },
  };
  const unlinked =
    'Instagram refused to publish the post, and this Instagram account is no longer connected to its Facebook Page. Check in Meta Business Suite that the Instagram account is linked to its Page. Then reconnect the channel and allow all permissions.';
  const internal =
    'Instagram accepted the post but refused to publish it, reporting an internal error. Please try again later.';
  const integration = { internalId: 'ig-1', profile: 'creator' } as any;

  // `page` is what the Page answers about its Instagram account, or what its
  // read throws.
  const publish = async (
    page: [number, object] | Error,
    pending: Record<string, unknown> = { postType: 'single', story: false },
    provider: InstagramProvider | InstagramStandaloneProvider = new InstagramProvider(),
    type = 'graph.facebook.com'
  ) => {
    const publishes: string[] = [];
    const pageReads: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      if (href.includes('/media_publish')) {
        publishes.push(href);
        return new Response(JSON.stringify(fatal), { status: 400 });
      }
      if (href.includes('/me?fields=instagram_business_account')) {
        pageReads.push(href);
        if (page instanceof Error) {
          throw page;
        }
        return new Response(JSON.stringify(page[1]), { status: page[0] });
      }
      return new Response(JSON.stringify({ status_code: 'FINISHED' }));
    }) as typeof fetch;
    const err = await provider
      .finalizePost(
        'page___user',
        { type, containers: ['container-1'], ...pending } as any,
        integration
      )
      .then(
        () => undefined,
        (e: Error) => e
      );
    return { err, publishes, pageReads };
  };

  it('asks no Page when the publish goes through', async () => {
    const pageReads: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      if (href.includes('/me?fields=instagram_business_account')) {
        pageReads.push(href);
      }
      return new Response(
        JSON.stringify(
          href.includes('/media_publish')
            ? { id: 'media-1' }
            : { permalink: 'https://www.instagram.com/p/abc/' }
        )
      );
    }) as typeof fetch;
    assert.deepEqual(
      await new InstagramProvider().finalizePost(
        'page___user',
        { type: 'graph.facebook.com', postType: 'single', story: false, containers: ['container-1'] } as any,
        integration
      ),
      { status: 'completed', postId: 'media-1', releaseURL: 'https://www.instagram.com/p/abc/' }
    );
    assert.deepEqual(pageReads, []);
  });

  it('says the account lost its Facebook Page when the Page no longer has it', async () => {
    for (const answer of [
      { id: 'page-1' },
      { id: 'page-1', instagram_business_account: { id: 'ig-other' } },
    ]) {
      const { err, publishes, pageReads } = await publish([200, answer]);
      assert.ok(err instanceof BadBody);
      assert.equal(err.message, unlinked);
      assert.equal(publishes.length, 1);
      // asked once, as the Page
      assert.equal(pageReads.length, 1);
      assert.equal(new URL(pageReads[0]).searchParams.get('access_token'), 'page');
    }
  });

  it('says so for a story and a carousel too', async () => {
    for (const pending of [
      { postType: 'stories', containers: ['story-1', 'story-2'] },
      { postType: 'carousel', carouselId: 'carousel-1' },
    ]) {
      const { err, publishes } = await publish([200, { id: 'page-1' }], pending);
      assert.equal(err?.message, unlinked);
      assert.equal(publishes.length, 1);
    }
  });

  it('says Instagram refused it with an internal error when the Page still has the account', async () => {
    const { err, publishes, pageReads } = await publish([
      200,
      { id: 'page-1', instagram_business_account: { id: 'ig-1' } },
    ]);
    assert.ok(err instanceof BadBody);
    assert.equal(err.message, internal);
    assert.doesNotMatch(err.message, /format|duration|resolution/);
    assert.equal(publishes.length, 1);
    assert.equal(pageReads.length, 1);
  });

  it('gives the internal error answer when the Page cannot be asked', async () => {
    for (const page of [
      new Error('fetch failed'),
      [400, { error: { message: 'Error validating access token', code: 190 } }] as [number, object],
      [500, { error: { message: 'An unknown error occurred', code: 1 } }] as [number, object],
      [200, {}] as [number, object],
    ]) {
      const { err, publishes, pageReads } = await publish(page);
      assert.ok(err instanceof BadBody);
      assert.equal(err.message, internal);
      // the read is not resent, and neither is the publish
      assert.equal(pageReads.length, 1);
      assert.equal(publishes.length, 1);
    }
  });

  it('does not ask a Page on the standalone tile, which has none', async () => {
    const { err, publishes, pageReads } = await publish(
      [200, { id: 'page-1' }],
      undefined,
      new InstagramStandaloneProvider(),
      'graph.instagram.com'
    );
    assert.ok(err instanceof BadBody);
    assert.equal(err.message, internal);
    assert.equal(pageReads.length, 0);
    assert.equal(publishes.length, 1);
  });

  // The container's status names no cause, so the file is not blamed.
  for (const [name, provider] of tiles) {
    it(`${name}: keeps a processing answer for 2207085 in a container's status`, async () => {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            status_code: 'ERROR',
            status: 'Error: Media upload has failed with error code 2207085',
          })
        )) as typeof fetch;
      await assert.rejects(
        provider.checkPostStatus(
          'page___user',
          { type: 'graph.facebook.com', postType: 'single', containers: ['c-1'] } as any,
          integration
        ),
        (err: Error) =>
          err instanceof BadBody &&
          err.message === 'Instagram could not process the video. Please try again later.'
      );
    });
  }
});

// Instagram answers media_publish with a passing server error (2207001,
// 2207082) and may still publish. fetch used to send the same container up
// to three times more, so the post could go out twice: the container is read
// instead. Every call goes through the provider's own fetch and mapping.
describe('Instagram media_publish refused with a passing server error', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const integration = { internalId: 'ig-1', profile: 'creator' } as any;
  const refusal = (subcode: number) => ({
    error: { message: 'An unexpected error has occurred.', code: -2, type: 'OAuthException', error_subcode: subcode, is_transient: true },
  });

  // `statuses` is what the container says, read by read (the last one
  // stays); `publishAnswers` what each media_publish gets.
  const publish = async (
    t: any,
    statuses: string[],
    publishAnswers: Array<[number, object]>,
    pending: Record<string, unknown> = { postType: 'single', story: false }
  ) => {
    const publishes: string[] = [];
    const reads: string[] = [];
    const waits: number[] = [];
    t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number) => {
      waits.push(ms);
      fn();
      return 0;
    });
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      if (href.includes('/media_publish')) {
        const [status, body] = publishAnswers[publishes.length] || publishAnswers.at(-1)!;
        publishes.push(href);
        return new Response(JSON.stringify(body), { status });
      }
      if (href.includes('fields=status_code')) {
        const status_code = statuses[Math.min(reads.length, statuses.length - 1)];
        reads.push(status_code);
        return new Response(JSON.stringify({ status_code }));
      }
      if (href.includes('/media?fields=id')) {
        return new Response(JSON.stringify({ data: [{ id: 'media-live' }] }));
      }
      return new Response(JSON.stringify({ permalink: 'https://www.instagram.com/p/live/' }));
    }) as typeof fetch;
    const result = await new InstagramProvider()
      .finalizePost(
        'page___user',
        { type: 'graph.facebook.com', containers: ['container-1'], ...pending } as any,
        integration
      )
      .then(
        (answer) => answer,
        (e: Error) => e
      );
    return { result, publishes, reads, waits };
  };

  for (const subcode of [2207001, 2207082]) {
    it(`${subcode}: reports the post Instagram published anyway, without sending it again`, async (t) => {
      const { result, publishes } = await publish(t, ['PUBLISHED'], [[400, refusal(subcode)]]);
      assert.deepEqual(result, {
        status: 'completed',
        postId: 'media-live',
        releaseURL: 'https://www.instagram.com/p/live/',
      });
      assert.equal(publishes.length, 1);
    });

    it(`${subcode}: publishes once more after a pause when the container is still unpublished`, async (t) => {
      const { result, publishes, reads, waits } = await publish(
        t,
        ['FINISHED', 'FINISHED'],
        [[400, refusal(subcode)], [200, { id: 'media-2' }]]
      );
      assert.deepEqual(result, {
        status: 'completed',
        postId: 'media-2',
        releaseURL: 'https://www.instagram.com/p/live/',
      });
      assert.equal(publishes.length, 2);
      // read before and after the pause, then published once more
      assert.deepEqual(reads, ['FINISHED', 'FINISHED']);
      assert.ok(waits.includes(5000));
    });

    it(`${subcode}: never sends it a third time, and fails with Instagram's reason`, async (t) => {
      const { result, publishes } = await publish(
        t,
        ['FINISHED'],
        [[400, refusal(subcode)]]
      );
      assert.ok(result instanceof BadBody);
      assert.equal(
        (result as BadBody).message,
        new InstagramProvider().handleErrors(JSON.stringify(refusal(subcode)), 400)!.value
      );
      assert.equal(publishes.length, 2);
    });

    it(`${subcode}: does not send it again when the container went live during the pause`, async (t) => {
      const { result, publishes } = await publish(
        t,
        ['FINISHED', 'PUBLISHED'],
        [[400, refusal(subcode)]]
      );
      assert.equal((result as any).status, 'completed');
      assert.equal(publishes.length, 1);
    });
  }

  // one test each: publish mocks setTimeout once per test
  for (const status of ['ERROR', 'IN_PROGRESS']) {
    it(`fails as before, publishing nothing again, when the container is ${status}`, async (t) => {
      const { result, publishes } = await publish(t, [status], [[400, refusal(2207001)]]);
      assert.ok(result instanceof BadBody);
      assert.equal(publishes.length, 1);
    });
  }

  // Graph's generic code 1 on media_publish is read the same way
  it('reads the container after an unknown error too, and publishes once more only while it is unpublished', async (t) => {
    const unknown = { error: { message: 'An unknown error occurred', code: 1, type: 'OAuthException' } };
    const { result, publishes } = await publish(
      t,
      ['FINISHED', 'FINISHED'],
      [[500, unknown], [200, { id: 'media-2' }]]
    );
    assert.equal((result as any).postId, 'media-2');
    assert.equal(publishes.length, 2);
  });

  it('reports a post Instagram published after an unknown error, without sending it again', async (t) => {
    const unknown = { error: { message: 'An unknown error occurred', code: 1, type: 'OAuthException' } };
    const { result, publishes } = await publish(t, ['PUBLISHED'], [[500, unknown]]);
    assert.equal((result as any).postId, 'media-live');
    assert.equal(publishes.length, 1);
  });

  // 2207085 is not a passing error: a FINISHED container is not published
  // again, but one Instagram published is reported.
  it('reports a container published after a 2207085 refusal, and never sends one again', async (t) => {
    const fatal = { error: { message: 'Fatal', code: -1, type: 'OAuthException', error_subcode: 2207085 } };
    const live = await publish(t, ['PUBLISHED'], [[400, fatal]]);
    assert.equal((live.result as any).postId, 'media-live');
    assert.equal(live.publishes.length, 1);
  });

  // 2207032 ("please try to re-create media") on media_publish: fetch sent
  // the same container three times more. It is read instead, as upstream
  // does (fa8c47c88): published is reported, anything else fails, and it is
  // never published once more.
  it('reports a container published after a 2207032 refusal, without sending it again', async (t) => {
    const { result, publishes } = await publish(t, ['PUBLISHED'], [[400, refusal(2207032)]]);
    assert.deepEqual(result, {
      status: 'completed',
      postId: 'media-live',
      releaseURL: 'https://www.instagram.com/p/live/',
    });
    assert.equal(publishes.length, 1);
  });

  it('fails a 2207032 refusal whose container is unpublished, sending it once only', async (t) => {
    const { result, publishes, reads } = await publish(t, ['FINISHED'], [[400, refusal(2207032)]]);
    assert.ok(result instanceof BadBody);
    assert.equal((result as BadBody).message, 'Failed to create media, please try again');
    assert.equal(publishes.length, 1);
    assert.deepEqual(reads, ['FINISHED']);
  });

  // The other codes that create a container again (2207003, 2207052,
  // 2207008) get the same read on media_publish, and are never published
  // once more
  for (const subcode of [2207003, 2207052, 2207008]) {
    it(`${subcode}: reports a container published after the refusal, sending it once only`, async (t) => {
      const { result, publishes, reads } = await publish(t, ['PUBLISHED'], [[400, refusal(subcode)]]);
      assert.deepEqual(result, {
        status: 'completed',
        postId: 'media-live',
        releaseURL: 'https://www.instagram.com/p/live/',
      });
      assert.equal(publishes.length, 1);
      assert.deepEqual(reads, ['PUBLISHED']);
    });

    it(`${subcode}: fails with its own text when the container is unpublished, sending it once only`, async (t) => {
      const { result, publishes, reads } = await publish(t, ['FINISHED'], [[400, refusal(subcode)]]);
      assert.ok(result instanceof BadBody);
      assert.equal(
        (result as BadBody).message,
        new InstagramProvider().handleErrors(JSON.stringify(refusal(subcode)), 400)!.value
      );
      assert.equal(publishes.length, 1);
      assert.deepEqual(reads, ['FINISHED']);
    });
  }

  // Not finished yet: that container cannot have been published, so
  // media_publish is sent again after the wait, without reading it first
  it('2207027: sends media_publish again after the wait', async (t) => {
    const notFinished = {
      error: { message: 'Media ID is not available', code: 9007, type: 'OAuthException', error_subcode: 2207027 },
    };
    const { result, publishes, reads, waits } = await publish(
      t,
      ['FINISHED'],
      [[400, notFinished], [200, { id: 'media-2' }]]
    );
    assert.deepEqual(result, {
      status: 'completed',
      postId: 'media-2',
      releaseURL: 'https://www.instagram.com/p/live/',
    });
    assert.equal(publishes.length, 2);
    assert.deepEqual(reads, []);
    assert.ok(waits.includes(5000));
  });

  // Still not finished after fetch's resends: the container is read once and
  // the post fails, with nothing published again
  it('2207027: fails once the resends run out, publishing nothing more', async (t) => {
    const notFinished = {
      error: { message: 'Media ID is not available', code: 9007, type: 'OAuthException', error_subcode: 2207027 },
    };
    const { result, publishes, reads } = await publish(t, ['FINISHED'], [[400, notFinished]]);
    assert.ok(result instanceof BadBody);
    assert.equal(
      (result as BadBody).message,
      'Instagram is still processing the media. Please try again in a minute.'
    );
    assert.equal(publishes.length, 4);
    assert.deepEqual(reads, ['FINISHED']);
  });

  it('reports a story published after a 2207032 refusal with the profile link', async (t) => {
    const { result, publishes } = await publish(
      t,
      ['FINISHED', 'PUBLISHED'],
      [[400, refusal(2207032)]],
      { postType: 'stories' }
    );
    assert.deepEqual(result, {
      status: 'completed',
      postId: 'container-1',
      releaseURL: 'https://www.instagram.com/creator',
    });
    assert.equal(publishes.length, 1);
  });
});

// Instagram fails creating a container with 2207032 now and then and asks
// for it again. Nothing is published yet, so fetch sends the same request
// again, 5 seconds apart, up to three times more (upstream fa8c47c88 makes
// three attempts in a loop of its own).
describe('Instagram container creation refused with 2207032', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const create = async (t: any, refusals: number) => {
    const creates: string[] = [];
    const waits: number[] = [];
    t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number) => {
      waits.push(ms);
      fn();
      return 0;
    });
    globalThis.fetch = (async (url: string) => {
      creates.push(String(url));
      return creates.length <= refusals
        ? new Response(
            JSON.stringify({
              error: {
                message: 'Create media fail, please try to re-create media',
                code: -1,
                type: 'OAuthException',
                error_subcode: 2207032,
              },
            }),
            { status: 400 }
          )
        : new Response(JSON.stringify({ id: 'container-ok' }));
    }) as typeof fetch;
    const result = await new InstagramProvider()
      .postPending(
        'ig-1',
        'page___user',
        [{ id: 'p', message: 'hello', settings: { post_type: 'post' }, media: images(1) }] as any,
        { internalId: 'ig-1', profile: 'creator' } as any
      )
      .then(
        (answer) => answer,
        (e: Error) => e
      );
    return { result, creates, waits };
  };

  it('creates the container again and goes on with the one that was made', async (t) => {
    const { result, creates, waits } = await create(t, 2);
    assert.deepEqual((result as any)[0].pendingData.containers, ['container-ok']);
    assert.equal(creates.length, 3);
    assert.ok(creates.every((url) => url.includes('/ig-1/media?')));
    assert.deepEqual(waits.filter((ms) => ms === 5000).length, 2);
  });

  it('fails with the mapped reason once four attempts were refused', async (t) => {
    const { result, creates } = await create(t, 4);
    assert.ok(result instanceof BadBody);
    assert.equal((result as BadBody).message, 'Failed to create media, please try again');
    assert.equal(creates.length, 4);
  });
});

// The account list goes to the browser for the picker, even when Graph lists
// the Facebook pages behind it with their page tokens.
describe('Instagram account picker', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('lists the accounts without a page token', async () => {
    globalThis.fetch = (async (url: string) =>
      new Response(
        JSON.stringify(
          String(url).includes('/me/accounts')
            ? {
                data: [
                  {
                    id: '1001',
                    name: 'Brand',
                    access_token: 'page-token',
                    instagram_business_account: { id: 'ig-1' },
                  },
                ],
              }
            : String(url).includes('/ig-1?')
            ? { name: 'Brand IG', profile_picture_url: 'https://ig.test/p.png' }
            : { data: [] }
        )
      )) as typeof fetch;

    const accounts = await new InstagramProvider().pages('user-token');

    assert.deepEqual(accounts, [
      {
        pageId: '1001',
        id: 'ig-1',
        name: 'Brand IG',
        username: undefined,
        picture: { data: { url: 'https://ig.test/p.png' } },
        disabledReason: undefined,
      },
    ]);
  });

  it('marks an account whose page was not granted, without a token', async () => {
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      return new Response(
        JSON.stringify(
          href.includes('/me/businesses')
            ? { data: [{ id: 'biz' }] }
            : href.includes('/owned_pages')
            ? {
                data: [
                  {
                    id: '2002',
                    name: 'Shop',
                    instagram_business_account: { id: 'ig-2' },
                  },
                ],
              }
            : href.includes('/ig-2?')
            ? { name: 'Shop IG', profile_picture_url: 'https://ig.test/s.png' }
            : { data: [] }
        )
      );
    }) as typeof fetch;

    const accounts = await new InstagramProvider().pages('user-token');

    assert.deepEqual(
      accounts.map((a: any) => [a.id, a.disabledReason]),
      [['ig-2', 'not_granted']]
    );
  });

  it('refuses to save an account whose page has no token', async () => {
    globalThis.fetch = (async (url: string) =>
      new Response(
        JSON.stringify(
          String(url).includes('/2002?')
            ? { name: 'Shop' }
            : { id: 'ig-2', name: 'Shop IG', username: 'shop' }
        )
      )) as typeof fetch;

    await assert.rejects(
      new InstagramProvider().fetchPageInformation('user-token', {
        pageId: '2002',
        id: 'ig-2',
      }),
      /no permission to manage this page/
    );
  });

  it('labels every account, even one with no profile name or whose Page was not granted', async () => {
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      if (href.includes('/me/accounts')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: '3003',
                name: 'Shop Page',
                access_token: 'page-token',
                instagram_business_account: { id: 'ig-3' },
              },
              {
                id: '4004',
                name: 'Studio Page',
                instagram_business_account: { id: 'ig-4' },
              },
            ],
          })
        );
      }
      if (href.includes('/ig-3?')) {
        // no profile name: Meta leaves the field out
        return new Response(
          JSON.stringify({ id: 'ig-3', username: 'shop.handle' })
        );
      }
      if (href.includes('/ig-4?')) {
        return new Response(
          JSON.stringify({
            error: { message: 'Unsupported get request.', code: 100 },
          }),
          { status: 400 }
        );
      }
      return new Response(JSON.stringify({ data: [] }));
    }) as typeof fetch;

    const accounts = await new InstagramProvider().pages('user-token');

    assert.deepEqual(
      accounts.map((a: any) => [a.id, a.name, a.username, a.disabledReason]),
      [
        ['ig-3', 'Shop Page', 'shop.handle', undefined],
        ['ig-4', 'Studio Page', undefined, 'not_granted'],
      ]
    );
  });

  it('saves an account with no profile name under its Page, as listed', async () => {
    globalThis.fetch = (async (url: string) =>
      new Response(
        JSON.stringify(
          String(url).includes('/3003?')
            ? { name: 'Shop Page', access_token: 'page-token' }
            : { id: 'ig-3', username: 'shop.handle' }
        )
      )) as typeof fetch;

    const information = await new InstagramProvider().fetchPageInformation(
      'user-token',
      { pageId: '3003', id: 'ig-3' }
    );

    assert.equal(information.name, 'Shop Page');
    assert.equal(information.username, 'shop.handle');
  });
});

describe('Instagram (Facebook login) token renewal', () => {
  // The flag skips the refreshes the code starts on its own; it must stay
  // true only while there is really nothing to renew with.
  it('says it cannot renew a token, as its refreshToken answers none', async () => {
    const provider = new InstagramProvider();

    assert.equal(provider.cannotRefreshToken, true);
    assert.equal((await provider.refreshToken('refresh')).accessToken, '');
    // The standalone tile renews its token with Instagram's own endpoint.
    assert.equal(
      (new InstagramStandaloneProvider() as { cannotRefreshToken?: boolean })
        .cannotRefreshToken,
      undefined
    );
  });

  // The stored expiry is the user token's, about 60 days; the Page token the
  // channel publishes with does not expire. The standalone tile's Instagram
  // token does, and is renewed before then.
  it('never expires on its stored date, the standalone tile still does', () => {
    assert.equal(new InstagramProvider().tokenNeverExpires, true);
    assert.equal(
      (new InstagramStandaloneProvider() as { tokenNeverExpires?: boolean })
        .tokenNeverExpires,
      undefined
    );
  });
});

// The Facebook-login tile stores `page___user`. The user token expires after
// about 60 days; the Page token it publishes with does not. Every read a post
// makes goes to the Page token first, and to the user token only when the
// Page token is refused, so a channel whose user token expired keeps posting
// and nothing reads worse than with the user token alone.
describe('Instagram (Facebook login) token choice', () => {
  const expired = JSON.stringify({
    error: { message: 'Error validating access token: Session has expired', code: 190 },
  });
  const refused = (body = expired) =>
    new RefreshToken('instagram', body, '{}', 'refused');

  const run = (
    refuse: (token: string, url: string) => boolean,
    answer: (url: string) => object
  ) => {
    const provider = new InstagramProvider();
    const calls: Array<{ token: string; path: string }> = [];
    (provider as any).fetch = async (url: string) => {
      const parsed = new URL(url);
      const token = parsed.searchParams.get('access_token') || '';
      calls.push({ token, path: parsed.pathname });
      if (refuse(token, url)) {
        throw refused();
      }
      return new Response(JSON.stringify(answer(url)));
    };
    return { provider, calls };
  };
  const graph = (url: string) =>
    url.includes('fields=status_code')
      ? { status_code: 'PUBLISHED' }
      : url.includes('/media_publish')
      ? { id: 'media-1' }
      : url.includes('/media?fields=id')
      ? { data: [{ id: 'media-1' }] }
      : { permalink: 'https://www.instagram.com/p/abc/' };
  const integration = { internalId: 'ig-1', profile: 'creator' } as any;
  const single = { type: 'graph.facebook.com', postType: 'single', containers: ['c-1'] };

  it('reads and publishes with the Page token alone when it answers', async () => {
    const { provider, calls } = run(() => false, graph);

    assert.equal(
      (await provider.checkPostStatus('page___user', single as any, integration)).status,
      'completed'
    );
    assert.deepEqual(
      await provider.finalizePost(
        'page___user',
        { ...single, story: false } as any,
        integration
      ),
      {
        status: 'completed',
        postId: 'media-1',
        releaseURL: 'https://www.instagram.com/p/abc/',
      }
    );
    assert.ok(calls.length >= 3);
    assert.deepEqual(
      calls.filter((c) => c.token !== 'page'),
      []
    );
  });

  it('keeps publishing once the user token has expired', async () => {
    const { provider, calls } = run((token) => token === 'user', graph);

    const result = await provider.finalizePost(
      'page___user',
      { ...single, story: false } as any,
      integration
    );
    assert.equal(result.status, 'completed');
    assert.equal(calls.some((c) => c.token === 'user'), false);
  });

  it('asks again with the user token only when the Page token is refused', async () => {
    const { provider, calls } = run((token, url) => token === 'page' && url.includes('fields=status_code'), graph);

    assert.equal(
      (await provider.checkPostStatus('page___user', single as any, integration)).status,
      'completed'
    );
    assert.deepEqual(
      calls.map((c) => c.token),
      ['page', 'user']
    );
  });

  it('gives the Page token\'s answer when the user token has expired too', async () => {
    // A rate limit on the Page token must not become a reconnect request
    // because the user token behind it expired.
    const provider = new InstagramProvider();
    (provider as any).fetch = async (url: string) => {
      if (new URL(url).searchParams.get('access_token') === 'user') {
        throw refused();
      }
      throw new BadBody('instagram', '{"error":{"code":4}}', '{}', 'Meta is limiting requests');
    };

    await assert.rejects(
      provider.checkPostStatus('page___user', single as any, integration),
      (err: Error) => err instanceof BadBody && !(err instanceof RefreshToken)
    );
  });

  it('fails as it did with the user token when both are refused', async () => {
    const { provider } = run(() => true, graph);

    await assert.rejects(
      provider.checkPostStatus('page___user', single as any, integration),
      (err: Error) => err instanceof RefreshToken
    );
  });

  it('makes one read with a token that has no user half', async () => {
    for (const token of ['page', 'ig-login-token']) {
      const { provider, calls } = run(() => true, graph);
      await assert.rejects(
        provider.checkPostStatus(token, single as any, integration),
        (err: Error) => err instanceof RefreshToken
      );
      assert.deepEqual(calls.map((c) => c.token), [token]);
    }
  });

  it('reads a comment permalink with the Page token first', async () => {
    const { provider, calls } = run(
      (token) => token === 'user',
      (url) => (url.includes('/comments') ? { id: 'comment-1' } : graph(url))
    );

    const [comment] = await provider.comment(
      'ig-1',
      'media-1',
      undefined,
      'page___user',
      [{ id: 'p', message: 'first comment', settings: {}, media: [] }] as any,
      integration
    );
    assert.equal(comment.releaseURL, 'https://www.instagram.com/p/abc/');
    assert.equal(calls.some((c) => c.token === 'user'), false);
  });

  it('searches audio with the user token, and says so softly once it expired', async () => {
    const audio = {
      audio: [{ audio_id: 'a-1', title: 'Song', display_artist: 'Band' }],
    };
    const live = run(() => false, () => audio);
    const [track] = (await live.provider.audioSearch(
      'page___user',
      { q: 'song' },
      'ig-1'
    )) as any[];
    assert.equal(track.id, 'a-1');
    assert.deepEqual(live.calls.map((c) => c.token), ['user']);

    // A RefreshToken here would flag the channel through the function call.
    const lapsed = run((token) => token === 'user', () => audio);
    const answer = await lapsed.provider.audioSearch(
      'page___user',
      { q: 'song' },
      'ig-1'
    );
    assert.equal((answer as any).unavailable, true);
    assert.match((answer as any).message, /Posts still publish/);
  });

  // https://developers.facebook.com/docs/instagram-platform/content-publishing/audio-api/
  it('searches audio only on the ig_audio edge Meta documents', async () => {
    const { provider, calls } = run(() => false, () => ({ audio: [] }));
    await provider.audioSearch('page___user', { q: 'song' }, 'ig-1');
    assert.equal(calls.length, 1);
    assert.match(calls[0].path, /^\/v[\d.]+\/ig_audio$/);
    // The old music() was dead code that asked /music/search, an edge Meta
    // does not document.
    assert.equal((provider as any).music, undefined);
  });
});

// The container calls a post makes, with every Graph call answered here.
// Meta documents `is_ai_generated` on a media container for both logins,
// never on carousel children; a story carries it as upstream sends it:
// https://developers.facebook.com/documentation/instagram-platform/content-publishing
describe('Instagram Made with AI', () => {
  const containers = async (
    settings: Record<string, unknown>,
    media: { path: string }[],
    host = 'graph.facebook.com'
  ) => {
    const provider = new InstagramProvider();
    const urls: string[] = [];
    (provider as any).fetch = async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ id: `c-${urls.length}` }));
    };
    const [response] = await provider.postPending(
      'ig-1',
      'token',
      [
        {
          id: 'p',
          message: 'hello',
          settings: { post_type: 'post', ...settings },
          media,
        },
      ] as any,
      { internalId: 'ig-1', profile: 'creator' } as any,
      host
    );
    return { provider, urls, response };
  };

  it('leaves a post without the setting exactly as before', async () => {
    for (const media of [images(1), images(3)]) {
      const { urls, response } = await containers({}, media);
      for (const url of urls) {
        assert.doesNotMatch(url, /is_ai_generated/);
      }
      assert.equal('madeWithAi' in (response.pendingData || {}), false);
    }
  });

  it('labels a single post and a reel, with either login', async () => {
    for (const host of ['graph.facebook.com', 'graph.instagram.com']) {
      const single = await containers({ made_with_ai: true }, images(1), host);
      assert.equal(new URL(single.urls[0]).origin, `https://${host}`);
      assert.match(single.urls[0], /is_ai_generated=true/);
      const reel = await containers(
        { made_with_ai: true, post_type: 'reel' },
        images(1, 'mp4'),
        host
      );
      assert.match(reel.urls[0], /media_type=REELS/);
      assert.match(reel.urls[0], /is_ai_generated=true/);
    }
  });

  it('labels each story, one or several, with either login', async () => {
    for (const host of ['graph.facebook.com', 'graph.instagram.com']) {
      for (const media of [images(1), images(2), images(1, 'mp4')]) {
        const { urls } = await containers(
          { made_with_ai: true, post_type: 'story' },
          media,
          host
        );
        assert.equal(urls.length, media.length);
        for (const url of urls) {
          assert.match(url, /media_type=STORIES/);
          assert.match(url, /is_ai_generated=true/);
        }
      }
    }
  });

  it('leaves a story without the setting unlabeled', async () => {
    const { urls } = await containers({ post_type: 'story' }, images(2));
    for (const url of urls) {
      assert.doesNotMatch(url, /is_ai_generated/);
    }
  });

  it('labels a carousel on its container, never on the items', async () => {
    const { provider, urls, response } = await containers(
      { made_with_ai: true },
      images(3)
    );
    for (const url of urls) {
      assert.doesNotMatch(url, /is_ai_generated/);
    }
    assert.equal(response.pendingData?.madeWithAi, true);

    let container = '';
    (provider as any).fetch = async (url: string) => {
      container = url;
      return new Response(JSON.stringify({ id: 'carousel' }));
    };
    await provider.finalizePost('token', response.pendingData as any, {
      internalId: 'ig-1',
    } as any);
    assert.match(container, /media_type=CAROUSEL/);
    assert.match(container, /is_ai_generated=true/);
  });
});

// Story videos: 60 seconds and 100 MB at most, refused by Instagram only
// when it publishes.
describe('Instagram story videos, on both tiles', () => {
  const video = [{ path: 'https://cdn.test/clip.mp4' }];
  afterEach(() => {
    videoBytes = 1024;
  });

  for (const [name, provider] of tiles) {
    it(`${name}: refuses a story video over 60 seconds, as the composer measured it`, async () => {
      assert.equal(
        await provider.checkValidity([video], {
          post_type: 'story',
          pq_story_video_seconds: { 'https://cdn.test/clip.mp4': 61 },
        }, []),
        'Story video 1 is 61 seconds long. Instagram stories take videos of up to 60 seconds. Trim it, or post it as a reel.'
      );
    });

    it(`${name}: refuses a story video over 100 MB`, async () => {
      videoBytes = 100 * 1024 ** 2 + 1;
      assert.equal(
        await provider.checkValidity([[...images(1), ...video]], { post_type: 'story' }, []),
        'Story video 2 is larger than 100 MB, the most Instagram takes for a story. Use a smaller file, or post it as a reel.'
      );
    });

    it(`${name}: takes a story video that fits, one whose size cannot be read, and a large reel`, async () => {
      assert.equal(await provider.checkValidity([video], { post_type: 'story' }, []), true);
      videoBytes = 0;
      assert.equal(await provider.checkValidity([video], { post_type: 'story' }, []), true);
      videoBytes = 200 * 1024 ** 2;
      assert.equal(
        await provider.checkValidity([video], {
          post_type: 'reel',
          pq_story_video_seconds: { 'https://cdn.test/clip.mp4': 90 },
        }, []),
        true
      );
    });
  }
});

describe('Instagram Trial Reels', () => {
  const video = [{ path: 'https://cdn.test/clip.mp4' }];

  for (const [name, provider] of tiles) {
    it(`${name}: refuses a Trial Reel posted as a Story`, async () => {
      assert.equal(
        await provider.checkValidity([video], { post_type: 'story', is_trial_reel: true }, []),
        'Trial Reels cannot be posted as Stories'
      );
      assert.equal(
        await provider.checkValidity([video], { post_type: 'reel', is_trial_reel: true }, []),
        true
      );
    });
  }

  // A single video sent as a post goes out as a Reel, so a Trial Reel is a
  // post with one video, as the composer offers it now.
  it('takes a Trial Reel sent as a post with one video', async () => {
    for (const [, provider] of tiles) {
      assert.equal(
        await provider.checkValidity([video], { post_type: 'post', is_trial_reel: true }, []),
        true
      );
    }
  });

  // The composer offers Post / Reel and Story, as upstream does, and never
  // picks the type on its own; a post saved as a Reel opens as a post.
  it('offers Post / Reel and Story in the composer, and opens a saved Reel as a post', () => {
    const component = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../../apps/frontend/src/components/new-launch/providers/instagram/instagram.collaborators.tsx',
          import.meta.url
        )
      ),
      'utf8'
    );
    assert.doesNotMatch(component, /value: 'reel'/);
    assert.doesNotMatch(component, /setValue\('post_type', 'reel'/);
    assert.match(
      component,
      /if \(postCurrentType === 'reel'\) \{\s*setValue\('post_type', 'post', \{ shouldDirty: false \}\);/
    );
  });
});

describe('Instagram post saved as a Reel', () => {
  // Saved by the composer before it offered Post / Reel and Story only: it
  // still validates and publishes as a post with one video does.
  it('still validates, and publishes as a post does', async () => {
    const [error] = await validate(
      plainToInstance(InstagramDto, { post_type: 'reel' }) as object
    );
    assert.equal(error, undefined);

    const created = async (post_type: string) => {
      const provider = new InstagramProvider();
      const urls: string[] = [];
      (provider as any).fetch = async (url: string) => {
        urls.push(url);
        return new Response(JSON.stringify({ id: 'c-1' }));
      };
      await provider.postPending(
        'ig-1',
        'token',
        [
          {
            id: 'p',
            message: 'hello',
            settings: { post_type },
            media: images(1, 'mp4'),
          },
        ] as any,
        { internalId: 'ig-1', profile: 'creator' } as any
      );
      return urls;
    };
    const [reel] = await created('reel');
    const [post] = await created('post');
    assert.match(reel, /media_type=REELS/);
    assert.equal(reel, post);
  });
});

describe('Instagram and Threads writes resent after a 500', () => {
  it('resends creating a container, never publishing it', async () => {
    const { ThreadsProvider } = await import('./threads.provider.ts');
    const instagram = new InstagramProvider() as any;
    assert.equal(instagram.resendsServerError('https://graph.facebook.com/v25.0/1/media?image_url=x', 'POST'), true);
    assert.equal(instagram.resendsServerError('https://graph.facebook.com/v25.0/1/media_publish?creation_id=2', 'POST'), false);
    const threads = new ThreadsProvider() as any;
    assert.equal(threads.resendsServerError('https://graph.threads.net/v1.0/1/threads?media_type=TEXT', 'POST'), true);
    assert.equal(threads.resendsServerError('https://graph.threads.net/v1.0/me/threads', 'POST'), true);
    assert.equal(threads.resendsServerError('https://graph.threads.net/v1.0/1/threads_publish?creation_id=2', 'POST'), false);
  });
});

// The permissions of a channel connected before they were saved: read for
// the page token of a Facebook Login channel; Instagram Login has no such
// read (upstream 3349231e4)
describe('Instagram granted permissions', () => {
  const realFetch = globalThis.fetch;
  const env = {
    id: process.env.FACEBOOK_APP_ID,
    secret: process.env.FACEBOOK_APP_SECRET,
  };
  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env.FACEBOOK_APP_ID = env.id;
    process.env.FACEBOOK_APP_SECRET = env.secret;
    if (env.id === undefined) delete process.env.FACEBOOK_APP_ID;
    if (env.secret === undefined) delete process.env.FACEBOOK_APP_SECRET;
  });

  it('asks Meta about the page token only', async () => {
    process.env.FACEBOOK_APP_ID = '123';
    process.env.FACEBOOK_APP_SECRET = 'secret';
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      return {
        json: async () => ({
          data: { is_valid: true, app_id: '123', scopes: ['instagram_manage_comments'] },
        }),
      };
    }) as typeof fetch;
    assert.deepEqual(
      await new InstagramProvider().grantedScopes({
        token: 'page___user',
      } as any),
      ['instagram_manage_comments']
    );
    assert.match(urls[0], /input_token=page&/);
    assert.equal(
      (new InstagramStandaloneProvider() as any).grantedScopes,
      undefined
    );
  });
});

// The guarded second publish reads Graph's fields, not the answer's text: a
// 2207051 refusal that mentions another code is not a passing error.
describe('Instagram media_publish second attempt', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('is never made for a 2207051 refusal whose text names 2207001 or an unknown error', async (t) => {
    t.mock.method(globalThis, 'setTimeout', (fn: () => void) => {
      fn();
      return 0;
    });
    const publishes: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      if (href.includes('/media_publish')) {
        publishes.push(href);
        return new Response(
          JSON.stringify({
            error: {
              message: 'Action is blocked (was 2207001). An unknown error occurred earlier.',
              code: 4,
              error_subcode: 2207051,
            },
          }),
          { status: 400 }
        );
      }
      return new Response(JSON.stringify({ status_code: 'FINISHED' }));
    }) as typeof fetch;
    await assert.rejects(
      new InstagramProvider().finalizePost(
        'page___user',
        { type: 'graph.facebook.com', postType: 'single', story: false, containers: ['c-1'] } as any,
        { internalId: 'ig-1', profile: 'creator' } as any
      ),
      BadBody
    );
    assert.equal(publishes.length, 1);
  });
});
