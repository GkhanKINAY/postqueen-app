import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { TwitterApi } from 'twitter-api-v2';
import { X_ANALYTICS_MAX_PAGES, XProvider } from './x.provider.ts';

// TwitterApi refuses to build a client without consumer keys.
process.env.X_API_KEY = process.env.X_API_KEY || 'x-spec-key';
process.env.X_API_SECRET = process.env.X_API_SECRET || 'x-spec-secret';

const provider = new XProvider();
const media = (...exts: string[]) =>
  exts.map((ext, i) => ({ path: `https://cdn.test/${i}.${ext}` }));
const post = { post_type: 'post' };

describe('X media per post', () => {
  it('takes up to 4 pictures, or a lone GIF or video, or nothing', async () => {
    assert.equal(await provider.checkValidity([media()], post, []), true);
    assert.equal(
      await provider.checkValidity([media('jpg', 'png', 'webp', 'jpeg')], post, []),
      true
    );
    assert.equal(await provider.checkValidity([media('gif')], post, []), true);
    assert.equal(await provider.checkValidity([media('mp4')], post, []), true);
  });

  it('refuses a fifth picture', async () => {
    assert.equal(
      await provider.checkValidity([media('jpg', 'jpg', 'jpg', 'jpg', 'jpg')], post, []),
      'X allows up to 4 pictures per post'
    );
  });

  it('refuses a GIF or a video next to anything else', async () => {
    for (const mix of [
      media('mp4', 'jpg'),
      media('gif', 'png'),
      media('mp4', 'mp4'),
      media('gif', 'gif'),
    ]) {
      assert.equal(
        await provider.checkValidity([mix], post, []),
        'X allows one video or one GIF per post, without other media'
      );
    }
  });

  it('holds every thread reply to the same rule', async () => {
    assert.equal(
      await provider.checkValidity([media('jpg'), media('mp4', 'jpg')], post, []),
      'X allows one video or one GIF per post, without other media'
    );
    assert.equal(
      await provider.checkValidity([media('mp4'), media('jpg', 'jpg')], post, []),
      true
    );
  });

  it('leaves articles to their own rules', async () => {
    const article = { post_type: 'article', article_status: 'published' };
    assert.equal(
      await provider.checkValidity([media('jpg', 'jpg', 'jpg', 'jpg', 'jpg')], article, []),
      true
    );
    assert.equal(
      await provider.checkValidity([media('mp4')], article, []),
      'X articles only support images'
    );
  });
});

describe('X Premium-only settings follow the subscription kept at connect', () => {
  // The "Verified" entry as `authenticate` stores it. A channel connected
  // before the subscription was kept has no `subscriptionType` at all.
  const connected = (longPosts: boolean, subscriptionType?: string) => [
    {
      title: 'Verified',
      description: 'Is this a verified user? (Premium)',
      type: 'checkbox',
      value: longPosts,
      ...(subscriptionType ? { subscriptionType } : {}),
    },
  ];
  const article = { post_type: 'article', article_status: 'published' };
  const replies = (who_can_reply_post: string) => ({
    post_type: 'post',
    who_can_reply_post,
  });

  it('refuses each Premium-only option when X said None', async () => {
    const none = connected(true, 'None');
    assert.equal(
      await provider.checkValidity([media()], article, none),
      'X articles need an X Premium subscription, reconnect the channel if this account has Premium now'
    );
    for (const who of ['subscribers', 'verified']) {
      assert.equal(
        await provider.checkValidity([media()], replies(who), none),
        'X only lets Premium accounts limit replies to subscribers or verified accounts, reconnect the channel if this account has Premium now'
      );
    }
    // The "Long posts" switch is on, and still cannot unlock 25,000.
    assert.equal(provider.maxLength(none, post), 280);
  });

  it('keeps the options every account has when X said None', async () => {
    const none = connected(false, 'None');
    for (const who of ['everyone', 'following', 'mentionedUsers']) {
      assert.equal(
        await provider.checkValidity([media()], replies(who), none),
        true
      );
    }
  });

  it('allows all three on a paid tier', async () => {
    for (const tier of ['Basic', 'Premium', 'PremiumPlus']) {
      const paid = connected(true, tier);
      assert.equal(
        await provider.checkValidity([media()], article, paid),
        true
      );
      for (const who of ['subscribers', 'verified']) {
        assert.equal(
          await provider.checkValidity([media()], replies(who), paid),
          true
        );
      }
      assert.equal(provider.maxLength(paid, post), 25000);
    }
  });

  it('leaves an unknown subscription to the rules it had before', async () => {
    // Connected before the answer was kept, a value this code has not seen,
    // or no stored settings at all.
    for (const unknown of [
      connected(true),
      connected(true, 'SomethingNew'),
      [],
      undefined,
    ]) {
      assert.equal(
        await provider.checkValidity([media()], article, unknown as any),
        true
      );
      for (const who of ['subscribers', 'verified']) {
        assert.equal(
          await provider.checkValidity([media()], replies(who), unknown as any),
          true
        );
      }
    }
    assert.equal(provider.maxLength(connected(true), post), 25000);
    assert.equal(provider.maxLength(connected(false), post), 280);
    assert.equal(provider.maxLength(true), 25000);
    assert.equal(provider.maxLength(false), 280);
  });
});

describe('X keeps the subscription when a channel connects', () => {
  const connect = async (
    t: TestContext,
    me: { verified: boolean; subscription_type?: string }
  ) => {
    const asked: string[] = [];
    t.mock.method(TwitterApi.prototype, 'login', async () => ({
      accessToken: 'token',
      accessSecret: 'secret',
      client: {
        v2: {
          me: async (params: { 'user.fields': string[] }) => {
            asked.push(...params['user.fields']);
            return { data: { id: '1', name: 'Name', username: 'name', ...me } };
          },
        },
      },
    }));
    const auth = await provider.authenticate({
      code: 'code',
      codeVerifier: 'oauth:secret',
    });
    return { asked, verified: auth.additionalSettings[0] };
  };

  it('asks for subscription_type in the call it already makes', async (t) => {
    const { asked } = await connect(t, {
      verified: true,
      subscription_type: 'Premium',
    });
    assert.ok(asked.includes('subscription_type'));
  });

  it('keeps what X said on the Verified entry', async (t) => {
    const { verified } = await connect(t, {
      verified: true,
      subscription_type: 'Premium',
    });
    assert.equal(verified.value, true);
    assert.equal(verified.subscriptionType, 'Premium');
  });

  it('starts a verified account with no subscription on 280', async (t) => {
    const { verified } = await connect(t, {
      verified: true,
      subscription_type: 'None',
    });
    assert.equal(verified.value, false);
    assert.equal(verified.subscriptionType, 'None');
    assert.equal(provider.maxLength([verified], post), 280);
  });

  it('keeps "X did not say" apart from "X said None"', async (t) => {
    const { verified } = await connect(t, { verified: true });
    assert.equal(verified.value, true);
    assert.equal(verified.subscriptionType, undefined);
    assert.equal(provider.maxLength([verified], post), 25000);
  });
});

describe('What X bills, from the credits balance, on the list sold before v2', () => {
  const publish = (message: string, index = 0, settings: any = post) =>
    provider.creditCost({ type: 'publish', message, settings, index }, 'legacy');

  it('prices a post by whether its text carries a link', () => {
    assert.equal(publish('<p>Launch day</p>'), 40);
    assert.equal(publish('<p>Launch day https://example.com/launch</p>'), 500);
    // X links a bare domain the same way
    assert.equal(publish('<p>Read more on example.com</p>'), 500);
    assert.equal(publish('<p>write to hello@example.com</p>'), 40);
    // every item of a thread on its own
    assert.equal(publish('<p>and a reply</p>', 1), 40);
  });

  it('prices a link this instance strips as a plain post', (t) => {
    t.mock.method(provider, 'stripLinks', () => true);
    assert.equal(publish('<p>Launch day https://example.com/launch</p>'), 40);
  });

  it('prices an article by its body', () => {
    const article = { post_type: 'article' };
    assert.equal(publish('<h1>Notes</h1><p>plain</p>', 0, article), 40);
    assert.equal(
      publish('<p>see <a href="https://example.com">this</a></p>', 0, article),
      500
    );
  });

  it('charges the two methods the app calls that read a user, and nothing else', () => {
    for (const name of ['mention', 'subscriptionInfo']) {
      assert.equal(provider.creditCost({ type: 'function', name }, 'legacy'), 25);
    }
    assert.equal(
      provider.creditCost({ type: 'function', name: 'other' }, 'legacy'),
      undefined
    );
  });

  it('prices a plug by its look at the post and what it does when it fires', () => {
    assert.equal(
      provider.creditCost({ type: 'plug-check', plug: 'autoRepostPost' }, 'legacy'),
      13
    );
    for (const plug of ['autoRepostPost', 'repostPostUsers']) {
      assert.equal(
        provider.creditCost({ type: 'plug-trigger', plug, fields: {} }, 'legacy'),
        40
      );
    }
    const reply = (text: string) =>
      provider.creditCost(
        {
          type: 'plug-trigger',
          plug: 'autoPlugPost',
          fields: { post: text },
        },
        'legacy'
      );
    assert.equal(reply('<p>Thanks for the likes</p>'), 40);
    assert.equal(reply('<p>Get it at https://example.com</p>'), 500);
  });
});

describe('What X bills, from the credits balance, on v2', () => {
  const cost = (op: any) => provider.creditCost(op, 'v2');

  it('prices a post at 1 credit, 10 with a link, and a repost at 1', () => {
    assert.equal(
      cost({ type: 'publish', message: '<p>Launch day</p>', settings: post, index: 0 }),
      100
    );
    assert.equal(
      cost({
        type: 'publish',
        message: '<p>Launch day https://example.com/launch</p>',
        settings: post,
        index: 0,
      }),
      1000
    );
    assert.equal(
      cost({ type: 'plug-trigger', plug: 'autoRepostPost', fields: {} }),
      100
    );
    assert.equal(cost({ type: 'plug-check', plug: 'autoRepostPost' }), 25);
    assert.equal(cost({ type: 'function', name: 'mention' }), 50);
  });

  it('prices a manual analytics refresh by the posts read and the overview, free before v2', () => {
    assert.equal(cost({ type: 'post-metrics', posts: 12 }), 300);
    assert.equal(cost({ type: 'account-metrics' }), 50);
    assert.equal(
      provider.creditCost({ type: 'post-metrics', posts: 12 }, 'legacy'),
      0
    );
    assert.equal(provider.creditCost({ type: 'account-metrics' }, 'legacy'), 0);
  });
});

describe('X plugs read the like count from the post', () => {
  const client = (likes: number, calls: string[]) => ({
    singleTweet: async (id: string, params: any) => {
      calls.push(`read ${id} ${params['tweet.fields']}`);
      return { data: { id, public_metrics: { like_count: likes } } };
    },
    tweetLikedBy: async () => {
      calls.push('likers');
      return { meta: { result_count: 0 } };
    },
    retweet: async (user: string, id: string) => {
      calls.push(`repost ${id} as ${user}`);
    },
    me: async () => {
      calls.push('me');
      return { data: { id: 'someone-else' } };
    },
  });
  const integration = { token: 'a:b', internalId: '42' } as any;

  it('reposts once the post has the likes, with one post read', async (t) => {
    const calls: string[] = [];
    t.mock.getter(TwitterApi.prototype, 'v2', () => client(250, calls));
    // It waits two seconds before reposting.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let result: boolean | undefined;
    const done = provider
      .autoRepostPost(integration, '7', { likesAmount: '200' })
      .then((value) => (result = value));
    while (result === undefined) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(2000);
    }
    await done;
    assert.equal(result, true);
    assert.deepEqual(calls, ['read 7 public_metrics', 'repost 7 as 42']);
  });

  it('waits while the post has fewer', async (t) => {
    const calls: string[] = [];
    t.mock.getter(TwitterApi.prototype, 'v2', () => client(3, calls));
    assert.equal(
      await provider.autoRepostPost(integration, '7', { likesAmount: '200' }),
      false
    );
    assert.deepEqual(calls, ['read 7 public_metrics']);
  });

  it('reposts from a re-poster channel by its own id, without asking X who it is', async (t) => {
    const calls: string[] = [];
    t.mock.getter(TwitterApi.prototype, 'v2', () => client(0, calls));
    assert.equal(
      await provider.repostPostUsers(integration, integration, '7', {}),
      true
    );
    assert.deepEqual(calls, ['repost 7 as 42']);
  });

  it('answers false for a repost X refuses, so its charge goes back', async (t) => {
    t.mock.getter(TwitterApi.prototype, 'v2', () => ({
      retweet: async () => {
        throw new Error('You have already retweeted this Tweet.');
      },
    }));
    assert.equal(
      await provider.repostPostUsers(integration, integration, '7', {}),
      false
    );
  });
});

describe('X auto plug text', () => {
  const integration = { token: 'a:b', internalId: '42' } as any;
  // The reply the plug posts for this text, with the post past its likes.
  const reply = async (t: TestContext, post: string) => {
    const tweets: any[] = [];
    t.mock.method(provider, 'stripLinks', () => false);
    t.mock.getter(TwitterApi.prototype, 'v2', () => ({
      singleTweet: async (id: string) => ({
        data: { id, public_metrics: { like_count: 250 } },
      }),
      tweet: async (body: any) => {
        tweets.push(body);
        return { data: { id: 'reply-1' } };
      },
    }));
    // It waits two seconds before replying.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let result: boolean | undefined;
    let failure: unknown;
    const done = provider
      .autoPlugPost(integration, '7', { likesAmount: '200', post })
      .then(
        (value) => (result = value),
        (err) => {
          failure = err;
          result = false;
        }
      );
    while (result === undefined) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(2000);
    }
    await done;
    if (failure) {
      throw failure;
    }
    assert.equal(result, true);
    assert.equal(tweets.length, 1);
    assert.deepEqual(tweets[0].reply, { in_reply_to_tweet_id: '7' });
    return tweets[0].text;
  };

  // What the plug form (a plain textarea) saves goes out as written.
  for (const text of ['Tom & Jerry', 'Use code <SAVE10>', 'Thanks <3']) {
    it(`posts "${text}" as written`, async (t) => {
      assert.equal(await reply(t, text), text);
    });
  }

  it('converts a plug saved as HTML the way a post is', async (t) => {
    assert.equal(
      await reply(t, '<p>Tom &amp; <strong>Jerry</strong></p>'),
      'Tom & 𝗝𝗲𝗿𝗿𝘆'
    );
  });

  it('prices the text it posts', (t) => {
    t.mock.method(provider, 'stripLinks', () => false);
    const price = (post: string) =>
      provider.creditCost(
        { type: 'plug-trigger', plug: 'autoPlugPost', fields: { post } },
        'legacy'
      );
    assert.equal(price('Tom & Jerry'), 40);
    assert.equal(price('Get it at https://example.com'), 500);
  });
});

describe('X channel analytics read each post once', () => {
  // A timeline of pages, each the number of posts it holds, with every post
  // X returns counted: X bills each one.
  const timeline = (pages: number[], calls: string[]) => {
    const read = { posts: 0 };
    let next = 0;
    return {
      read,
      client: {
        userTimeline: async (_: string, params: any) => {
          const page = next++;
          calls.push(`timeline ${params.pagination_token || 'first'} ${params['tweet.fields']}`);
          const data = Array.from({ length: pages[page] || 0 }, (_, i) => ({
            id: `${page}-${i}`,
            text: '',
            public_metrics: {
              impression_count: 10,
              like_count: 1,
              retweet_count: 0,
              reply_count: 0,
              quote_count: 0,
              bookmark_count: 0,
            },
          }));
          read.posts += data.length;
          return {
            data: { data },
            meta: page + 1 < pages.length ? { next_token: `t${page + 1}` } : {},
          };
        },
        tweets: async (ids: string[]) => {
          calls.push(`lookup ${ids.length}`);
          read.posts += ids.length;
          return {
            data: ids.map((id) => ({
              id,
              public_metrics: { impression_count: 10, like_count: 1 },
            })),
          };
        },
      },
    };
  };

  const totals = (series: any[]) =>
    Object.fromEntries(series.map((s) => [s.label, s.data[s.data.length - 1].total]));

  it('takes the metrics from the timeline, with no lookup by ids', async (t) => {
    const calls: string[] = [];
    const x = timeline([100, 20], calls);
    t.mock.getter(TwitterApi.prototype, 'v2', () => x.client);

    const series = await provider.analytics!('42', 'a:b', 7);

    assert.deepEqual(calls, [
      'timeline first public_metrics',
      'timeline t1 public_metrics',
    ]);
    // 120 posts, each billed once (the lookup billed them a second time)
    assert.equal(x.read.posts, 120);
    assert.equal(totals(series).Impressions, '1200');
    assert.equal(totals(series).Likes, '120');
    assert.ok(series.every((s: any) => s.notDaily === true));
  });

  it('pages past a short page while X says more follow', async (t) => {
    const calls: string[] = [];
    // replies and reposts are filtered out of a page, so 37 is not the end
    const x = timeline([37, 100, 5], calls);
    t.mock.getter(TwitterApi.prototype, 'v2', () => x.client);

    await provider.analytics!('42', 'a:b', 7);

    assert.equal(calls.length, 3);
    assert.equal(x.read.posts, 142);
  });

  it(`stops after ${X_ANALYTICS_MAX_PAGES} pages`, async (t) => {
    const calls: string[] = [];
    const x = timeline(Array.from({ length: 40 }, () => 100), calls);
    t.mock.getter(TwitterApi.prototype, 'v2', () => x.client);

    const series = await provider.analytics!('42', 'a:b', 7);

    assert.equal(calls.length, X_ANALYTICS_MAX_PAGES);
    assert.equal(x.read.posts, X_ANALYTICS_MAX_PAGES * 100);
    assert.equal(totals(series).Impressions, String(X_ANALYTICS_MAX_PAGES * 1000));
  });

  it('stays out of the previous-period comparison, which would be a second billed read', () => {
    assert.equal(provider.analyticsManualOnly, true);
    assert.equal(provider.analyticsLookbackDays, 7);
    assert.ok(!(provider as any).analyticsPreviousPeriod);
  });
});

// The html editor keeps text encoded; a tweet is plain text.
describe('X tweet text from the html editor', () => {
  const tweet = (message: string) =>
    (new XProvider() as any).toTweetText(message);

  it('decodes the text of a post with paragraphs', () => {
    assert.equal(
      tweet('<p>Tom &amp; Jerry &lt;3</p><p>a &lt; b</p>'),
      'Tom & Jerry <3\na < b',
    );
  });

  it('decodes text whose tags were all stripped, once', () => {
    assert.equal(
      tweet('Tom &amp; Jerry &lt;script&gt;'),
      'Tom & Jerry <script>',
    );
    assert.equal(tweet('&amp;lt;'), '&lt;');
  });

  it('turns a non-breaking space into a space, once', () => {
    // How the sanitizer stores a non-breaking space in plain API text with a
    // "<" in it; it used to go out as the six characters "&nbsp;".
    assert.equal(tweet('a&nbsp;b &lt;3'), 'a b <3');
    assert.equal(tweet('&amp;nbsp;'), '&nbsp;');
  });

  it('keeps plain text as it is', () => {
    assert.equal(tweet('a < b > c'), 'a < b > c');
  });
});

// Shift+Enter in the editor writes a <br> inside the paragraph, which the
// html path keeps for X.
describe('X soft line breaks', () => {
  const tweet = (message: string) =>
    (new XProvider() as any).toTweetText(message);
  const article = (html: string) =>
    (new XProvider() as any).articleContentState(html, []);

  it('are newlines in a tweet', () => {
    assert.equal(
      tweet('<p dir="auto">one<br>two &amp; three</p><p dir="auto">four</p>'),
      'one\ntwo & three\nfour',
    );
    assert.equal(tweet('one<br>two &amp; three'), 'one\ntwo & three');
  });

  it('are newlines inside an article block, not joined words', () => {
    const { blocks } = article(
      '<p dir="auto">one<br>two</p><ul><li><p dir="auto">a<br>b</p></li></ul>',
    );
    assert.deepEqual(
      blocks.map((b: any) => [b.type, b.text]),
      [
        ['unstyled', 'one\ntwo'],
        ['unordered-list-item', 'a\nb'],
      ],
    );
  });

  it('keep the bold and the link that span them', () => {
    const { blocks, entities } = article(
      '<p><strong>ab<br>cd</strong> <a href="https://e.example/">x<br>y</a></p>',
    );
    assert.equal(blocks[0].text, 'ab\ncd x\ny');
    assert.deepEqual(blocks[0].inline_style_ranges, [
      { offset: 0, length: 5, style: 'bold' },
    ]);
    assert.deepEqual(blocks[0].entity_ranges, [
      { offset: 6, length: 3, key: 0 },
    ]);
    assert.equal(entities[0].value.data.url, 'https://e.example/');
  });

  it('make no block of their own', () => {
    const { blocks } = article('<p>one</p><p><br></p><p>two</p>');
    assert.deepEqual(
      blocks.map((b: any) => b.text),
      ['one', 'two'],
    );
  });
});
