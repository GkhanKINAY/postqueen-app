import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { FacebookProvider } from './facebook.provider.ts';
import { InstagramProvider } from './instagram.provider.ts';
import { InstagramStandaloneProvider } from './instagram.standalone.provider.ts';
import { BadBody } from '../social.abstract.ts';

const KEYS = [
  'AUTOMATIONS_VERIFY_TOKEN',
  'AUTOMATIONS_WEBHOOKS_ONLY',
  'FACEBOOK_APP_SECRET',
  'INSTAGRAM_APP_SECRET',
];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const restore = () => {
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
};

const dialogScopes = async (
  provider: FacebookProvider | InstagramProvider | InstagramStandaloneProvider,
) => {
  const { url } = await provider.generateAuthUrl();
  return (new URL(url).searchParams.get('scope') || '').split(',');
};

// What each connect dialog asks for. Off (and in webhooks-only mode) it is
// exactly what it was before comment automations existed.
const FACEBOOK = [
  'pages_show_list',
  'business_management',
  'pages_manage_posts',
  'pages_manage_engagement',
  'pages_read_engagement',
  'pages_read_user_content',
  'read_insights',
];
const INSTAGRAM = [
  'instagram_basic',
  'pages_show_list',
  'pages_read_engagement',
  'business_management',
  'instagram_content_publish',
  'instagram_manage_comments',
  'instagram_manage_insights',
];
const INSTAGRAM_STANDALONE = [
  'instagram_business_basic',
  'instagram_business_content_publish',
  'instagram_business_manage_comments',
  'instagram_business_manage_insights',
];

describe('Comment automations: connect dialogs', () => {
  beforeEach(() => {
    delete process.env.AUTOMATIONS_VERIFY_TOKEN;
    delete process.env.AUTOMATIONS_WEBHOOKS_ONLY;
  });
  afterEach(restore);

  it('asks for the same permissions as before while automations are off', async () => {
    assert.deepEqual(await dialogScopes(new FacebookProvider()), FACEBOOK);
    assert.deepEqual(await dialogScopes(new InstagramProvider()), INSTAGRAM);
    assert.deepEqual(
      await dialogScopes(new InstagramStandaloneProvider()),
      INSTAGRAM_STANDALONE,
    );
  });

  it('asks for the same permissions in webhooks-only mode', async () => {
    process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify';
    process.env.AUTOMATIONS_WEBHOOKS_ONLY = 'true';
    assert.deepEqual(await dialogScopes(new FacebookProvider()), FACEBOOK);
    assert.deepEqual(await dialogScopes(new InstagramProvider()), INSTAGRAM);
    assert.deepEqual(
      await dialogScopes(new InstagramStandaloneProvider()),
      INSTAGRAM_STANDALONE,
    );
  });

  it('adds the messaging permissions only while automations are on', async () => {
    process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify';
    assert.deepEqual(await dialogScopes(new FacebookProvider()), [
      ...FACEBOOK,
      'pages_manage_metadata',
      'pages_messaging',
    ]);
    assert.deepEqual(await dialogScopes(new InstagramProvider()), [
      ...INSTAGRAM,
      'pages_manage_metadata',
      'instagram_manage_messages',
    ]);
    assert.deepEqual(await dialogScopes(new InstagramStandaloneProvider()), [
      ...INSTAGRAM_STANDALONE,
      'instagram_business_manage_messages',
    ]);
    // the declined-before permissions are still asked again
    for (const provider of [new FacebookProvider(), new InstagramProvider()]) {
      const { url } = await provider.generateAuthUrl();
      assert.equal(new URL(url).searchParams.get('auth_type'), 'rerequest');
    }
  });

  // The scope check at connect stays on the base list: a person who declines
  // the messaging permissions still connects the channel.
  it('never requires the optional permissions to connect', () => {
    assert.deepEqual(new FacebookProvider().scopes, FACEBOOK);
    assert.deepEqual(new InstagramProvider().scopes, INSTAGRAM);
    assert.deepEqual(
      new InstagramStandaloneProvider().scopes,
      INSTAGRAM_STANDALONE,
    );
  });
});

describe('Comment automations: Meta webhook verification', () => {
  beforeEach(() => {
    process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify-me';
    process.env.FACEBOOK_APP_SECRET = 'facebook-secret';
    process.env.INSTAGRAM_APP_SECRET = 'instagram-secret';
  });
  afterEach(restore);

  const handshake = (token: string) => ({
    method: 'GET',
    query: {
      'hub.mode': 'subscribe',
      'hub.verify_token': token,
      'hub.challenge': '1158201444',
    },
    headers: {},
  });

  const signed = (body: string, secret: string) => ({
    method: 'POST',
    query: {},
    headers: {
      'x-hub-signature-256':
        'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
    },
    rawBody: Buffer.from(body),
  });

  it('answers the subscription handshake with the verify token only', async () => {
    const provider = new FacebookProvider();
    assert.equal(
      await provider.automationVerification(handshake('verify-me')),
      '1158201444',
    );
    assert.equal(
      await provider.automationVerification(handshake('wrong')),
      false,
    );
    delete process.env.AUTOMATIONS_VERIFY_TOKEN;
    assert.equal(await provider.automationVerification(handshake('')), false);
  });

  // Webhooks-only mode exists so Meta's dashboard can verify the callback
  // before App Review: the handshake must work there.
  it('answers the handshake in webhooks-only mode', async () => {
    process.env.AUTOMATIONS_WEBHOOKS_ONLY = 'true';
    assert.equal(
      await new InstagramProvider().automationVerification(
        handshake('verify-me'),
      ),
      '1158201444',
    );
  });

  it('accepts a delivery signed with the app secret, over the raw bytes', async () => {
    const body = '{"object":"page","entry":[]}';
    const provider = new FacebookProvider();
    assert.equal(
      await provider.automationVerification(signed(body, 'facebook-secret')),
      true,
    );
    assert.equal(
      await provider.automationVerification(signed(body, 'another-secret')),
      false,
    );
    // the same JSON with other bytes is another body
    const tampered = signed(body, 'facebook-secret');
    tampered.rawBody = Buffer.from('{"object": "page","entry":[]}');
    assert.equal(await provider.automationVerification(tampered), false);
    assert.equal(
      await provider.automationVerification({
        method: 'POST',
        query: {},
        headers: {},
        rawBody: Buffer.from(body),
      }),
      false,
    );
  });

  it('checks an Instagram Login delivery with its own app secret', async () => {
    const body = '{"object":"instagram","entry":[]}';
    const provider = new InstagramStandaloneProvider();
    assert.equal(
      await provider.automationVerification(signed(body, 'instagram-secret')),
      true,
    );
    assert.equal(
      await provider.automationVerification(signed(body, 'facebook-secret')),
      false,
    );
  });
});

describe('Comment automations: Meta webhook events', () => {
  it('reads the new top level comments of a page, never its own', () => {
    const events = new FacebookProvider().automationEvents({
      object: 'page',
      entry: [
        {
          id: '111',
          changes: [
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                post_id: '111_222',
                comment_id: '222_333',
                from: { id: '444', name: 'Ada' },
                message: 'LINK please',
              },
            },
            // the page answering under the post
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                post_id: '111_222',
                comment_id: '222_334',
                from: { id: '111', name: 'Page' },
                message: 'Sent you a message!',
              },
            },
            // a reply to another comment
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                post_id: '111_222',
                parent_id: '222_333',
                comment_id: '222_335',
                from: { id: '555' },
                message: 'LINK',
              },
            },
            // an id that is not Meta's never reaches a Graph url
            {
              field: 'feed',
              value: {
                item: 'comment',
                verb: 'add',
                post_id: '111_222/../me',
                comment_id: '222_336',
                from: { id: '556' },
                message: 'LINK',
              },
            },
          ],
        },
      ],
    });

    assert.deepEqual(events, [
      {
        type: 'comment',
        accountId: '111',
        postIds: ['111_222', '222'],
        commentId: '222_333',
        senderId: '444',
        senderName: 'Ada',
        text: 'LINK please',
      },
    ]);
  });

  it('reads Instagram comments and a STOP sent as a message', () => {
    const events = new InstagramProvider().automationEvents({
      object: 'instagram',
      entry: [
        {
          id: '178',
          changes: [
            {
              field: 'comments',
              value: {
                id: '179',
                text: 'guide',
                from: { id: '180', username: 'ada' },
                media: { id: '181' },
              },
            },
          ],
          messaging: [
            {
              sender: { id: '182' },
              recipient: { id: '178' },
              message: { text: 'STOP' },
            },
          ],
        },
      ],
    });

    assert.equal(events.length, 2);
    assert.equal(events[0].type, 'comment');
    assert.equal(events[0].accountId, '178');
    assert.equal((events[0] as any).commentId, '179');
    assert.equal(events[0].senderId, '180');
    assert.deepEqual((events[0] as any).postIds, ['181']);
    assert.equal(events[1].type, 'message');
    assert.equal(events[1].text, 'STOP');
  });

  // A comment on an ad names the ad's own media and the post it was made
  // from, so a boosted post's automation answers its ad's comments too:
  // https://developers.facebook.com/documentation/instagram-platform/webhooks/examples
  it('reads a comment on a boosted post as one on the post it was made from', () => {
    const comment = (media: Record<string, unknown>) =>
      new InstagramProvider().automationEvents({
        object: 'instagram',
        entry: [
          {
            id: '178',
            changes: [
              {
                field: 'comments',
                value: {
                  id: '179',
                  text: 'guide',
                  from: { id: '180', username: 'ada' },
                  media,
                },
              },
            ],
          },
        ],
      }) as any[];

    assert.deepEqual(
      comment({
        id: '190',
        ad_id: '191',
        ad_title: 'Spring',
        original_media_id: '181',
      })[0].postIds,
      ['190', '181'],
    );
    // an id that is not Meta's never reaches a lookup
    assert.deepEqual(
      comment({ id: '190', original_media_id: '181/../me' })[0].postIds,
      ['190'],
    );
  });
});

describe('Comment automations: a reply or a message is never sent twice', () => {
  const graph = 'https://graph.facebook.com/v25.0';
  const unknown = JSON.stringify({
    error: { message: 'An unknown error occurred', code: 1 },
  });
  const sorry = JSON.stringify({
    error: { message: 'Sorry, something went wrong.', code: 1 },
  });

  // Both Instagram tiles answer through the same mapping
  it('fails an Instagram reply or private reply for good on an unknown error, which may have gone out', () => {
    for (const provider of [
      new InstagramProvider(),
      new InstagramStandaloneProvider(),
    ]) {
      for (const url of [
        `${graph}/179/replies?message=Thanks&access_token=t`,
        `${graph}/me/messages?access_token=t`,
      ]) {
        const handled = provider.handleErrors(unknown, 500, {
          url,
          method: 'POST',
        });
        assert.equal(handled?.type, 'bad-body', url);
        assert.match(handled!.value, /may have gone out anyway/);
      }
      // anything else is asked again, as before
      for (const request of [
        { url: `${graph}/178/media?access_token=t`, method: 'POST' },
        { url: `${graph}/179?fields=from&access_token=t`, method: 'GET' },
      ]) {
        assert.equal(
          provider.handleErrors(unknown, 500, request)?.type,
          'retry',
          request.url,
        );
      }
      assert.equal(provider.handleErrors(unknown, 500)?.type, 'retry');
    }
  });

  it("fails a Facebook private reply for good when Facebook's side failed", () => {
    const handled = new FacebookProvider().handleErrors(sorry, 500, {
      url: `${graph}/me/messages?access_token=t`,
      method: 'POST',
    });
    assert.equal(handled?.type, 'bad-body');
    assert.match(handled!.value, /the message may have gone out anyway/);
  });
});

describe('Comment automations: Instagram Login subscription', () => {
  // The standalone provider posts through a module-level InstagramProvider,
  // so the Graph calls are answered on the prototype.
  const answer = (handler: (url: string) => Promise<any>) => {
    const target = InstagramProvider.prototype as any;
    const own = Object.prototype.hasOwnProperty.call(target, 'fetch');
    const original = target.fetch;
    target.fetch = handler;
    return () => {
      if (own) {
        target.fetch = original;
      } else {
        delete target.fetch;
      }
    };
  };
  const channel = { id: 'channel', token: 'token', internalId: '178' } as any;

  // Without instagram_business_manage_messages Instagram refuses the
  // messages field: the comments are subscribed on their own then.
  it('falls back to the comments when Instagram refuses the messages', async () => {
    const fields: string[] = [];
    const done = answer(async (url: string) => {
      fields.push(new URL(url).searchParams.get('subscribed_fields') || '');
      if (fields.length === 1) {
        throw new BadBody('subscribe automations', '{}', '{}', 'refused');
      }
      return { json: async () => ({ success: true }) };
    });
    try {
      await new InstagramStandaloneProvider().subscribeToAutomations(channel);
    } finally {
      done();
    }
    assert.deepEqual(fields, ['comments,messages', 'comments']);
  });

  it('does not hide any other failure behind the fallback', async () => {
    const done = answer(async () => {
      throw new BadBody('another call', '{}', '{}', 'refused');
    });
    try {
      await assert.rejects(
        new InstagramStandaloneProvider().subscribeToAutomations(channel),
      );
    } finally {
      done();
    }
  });
});
