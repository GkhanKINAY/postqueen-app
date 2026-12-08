import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DiscordProvider } from './discord.provider.ts';
import { DiscordDto } from '../../dtos/posts/providers-settings/discord.dto.ts';

// Discord's answers: the server's channels (text, voice, announcement) for
// the channel list, and `answer` for anything else.
const discordFetch = (
  provider: DiscordProvider,
  answer: () => unknown = () => ({ id: 'root-message' })
) => {
  const requested: string[] = [];
  (provider as any).fetch = async (url: string) => {
    requested.push(url);
    return {
      json: async () =>
        /\/guilds\/guild\/channels$/.test(url)
          ? [
              { id: 111, name: 'general', type: 0 },
              { id: 222, name: 'voice', type: 2 },
              { id: 333, name: 'news', type: 5 },
            ]
          : answer(),
    };
  };
  return requested;
};

const bits = (value: bigint) =>
  Array.from({ length: 50 }, (_, i) => BigInt(i)).filter(
    (i) => value & (1n << i)
  );

describe('Discord install permissions', () => {
  it('ask for View Channel, Embed Links, Attach Files and Change Nickname on top of the old set', async () => {
    const { url } = await new DiscordProvider().generateAuthUrl();
    const permissions = BigInt(new URL(url).searchParams.get('permissions')!);
    assert.deepEqual(bits(permissions), [
      10n,
      11n,
      14n,
      15n,
      26n,
      35n,
      36n,
      38n,
    ]);
    // Everything the old integer asked for is still asked for.
    assert.equal(permissions & 377957124096n, 377957124096n);
  });

  it('keep the same OAuth scopes, which is what connecting checks', async () => {
    const { url } = await new DiscordProvider().generateAuthUrl();
    assert.equal(new URL(url).searchParams.get('scope'), 'bot identify guilds');
  });
});

describe('Discord channel picker', () => {
  it('lists text and announcement channels, not forums', async () => {
    const provider = new DiscordProvider();
    (provider as any).fetch = async () => ({
      json: async () => [
        { id: 1, name: 'general', type: 0 },
        { id: 2, name: 'voice', type: 2 },
        { id: 3, name: 'news', type: 5 },
        { id: 4, name: 'forum', type: 15 },
      ],
    });
    assert.deepEqual(await provider.channels('token', {}, 'guild'), [
      { id: '1', name: 'general' },
      { id: '3', name: 'news' },
    ]);
  });
});

describe('Discord follow-ups', () => {
  const run = async (lastCommentId?: string) => {
    const provider = new DiscordProvider();
    const sentTo: string[] = [];
    const requested = discordFetch(provider);
    (provider as any).sendMessageWithMedia = async (channel: string) => {
      sentTo.push(channel);
      return { id: 'reply' };
    };
    await provider.comment(
      'guild',
      'root-message',
      lastCommentId,
      'token',
      [{ id: 'c', message: 'hi', settings: { channel: '111' } }] as any,
      {} as any
    );
    const threadsCreated = requested.filter((url) => /\/threads$/.test(url));
    return { threadsCreated, sentTo };
  };

  it('start a thread on the post with the first one', async () => {
    const { threadsCreated, sentTo } = await run(undefined);
    assert.equal(threadsCreated.length, 1);
    assert.match(threadsCreated[0], /channels\/111\/messages\/root-message\/threads$/);
    assert.deepEqual(sentTo, ['root-message']);
  });

  it('keep the second and later ones in that thread, whose id is the post id', async () => {
    const { threadsCreated, sentTo } = await run('previous-reply');
    assert.deepEqual(threadsCreated, []);
    assert.deepEqual(sentTo, ['root-message']);
  });
});

// The bot token is shared by every server, so the channel a post names is
// checked against the server its channel is connected to before anything is
// sent. This runs at publish time, whatever made the post.
describe('Discord publishing only to channels of the connected server', () => {
  const refused = async (run: () => Promise<unknown>) => {
    await assert.rejects(run, (err: any) => {
      assert.equal(err.type, 'bad_body');
      assert.match(err.message, /not a text or announcement channel of the connected Discord server/);
      return true;
    });
  };

  for (const channel of ['999', '222', '111/../../guilds/guild/roles', '']) {
    it(`refuses a post to ${JSON.stringify(channel)} and sends nothing`, async () => {
      const provider = new DiscordProvider();
      const requested = discordFetch(provider);
      const sentTo: string[] = [];
      (provider as any).sendMessageWithMedia = async (to: string) => {
        sentTo.push(to);
        return { id: 'm' };
      };
      await refused(() =>
        provider.post('guild', 'token', [
          { id: 'p', message: 'hi', settings: { channel } },
        ] as any)
      );
      assert.deepEqual(sentTo, []);
      assert.deepEqual(requested, ['https://discord.com/api/v10/guilds/guild/channels']);
    });
  }

  it('refuses a comment to a channel of another server and opens no thread', async () => {
    const provider = new DiscordProvider();
    const requested = discordFetch(provider);
    (provider as any).sendMessageWithMedia = async () => ({ id: 'm' });
    await refused(() =>
      provider.comment(
        'guild',
        'root-message',
        undefined,
        'token',
        [{ id: 'c', message: 'hi', settings: { channel: '999' } }] as any,
        {} as any
      )
    );
    assert.deepEqual(requested, ['https://discord.com/api/v10/guilds/guild/channels']);
  });

  it('publishes nothing when Discord does not list the channels', async () => {
    const realFetch = globalThis.fetch;
    try {
      for (const [status, answer, reason] of [
        // the bot was removed from the server
        [403, { message: 'Missing Access', code: 50001 }, /cannot see this channel/],
        [401, { message: '401: Unauthorized', code: 0 }, /PostQueen bot token/],
      ] as const) {
        const requested: string[] = [];
        globalThis.fetch = (async (url: string) => {
          requested.push(url);
          return new Response(JSON.stringify(answer), { status });
        }) as typeof fetch;
        const provider = new DiscordProvider();
        const sentTo: string[] = [];
        (provider as any).sendMessageWithMedia = async (to: string) => {
          sentTo.push(to);
          return { id: 'm' };
        };
        await assert.rejects(
          provider.post('guild', 'token', [
            { id: 'p', message: 'hi', settings: { channel: '111' } },
          ] as any),
          (err: any) => err.type === 'bad_body' && reason.test(err.message)
        );
        assert.deepEqual(sentTo, []);
        assert.deepEqual(requested, ['https://discord.com/api/v10/guilds/guild/channels']);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('publishes to a text or announcement channel of the server', async () => {
    for (const channel of ['111', '333']) {
      const provider = new DiscordProvider();
      discordFetch(provider);
      const sentTo: string[] = [];
      (provider as any).sendMessageWithMedia = async (to: string) => {
        sentTo.push(to);
        return { id: 'm' };
      };
      const [result] = await provider.post('guild', 'token', [
        { id: 'p', message: 'hi', settings: { channel } },
      ] as any);
      assert.deepEqual(sentTo, [channel]);
      assert.equal(result.releaseURL, `https://discord.com/channels/guild/${channel}/m`);
    }
  });

  it('takes only a numeric channel id in the post settings', async () => {
    // The composer shows the first message, as @hookform/resolvers reads it.
    const first = async (channel: unknown) => {
      const [error] = await validate(plainToInstance(DiscordDto, { channel }));
      return error ? Object.values(error.constraints || {})[0] : undefined;
    };
    assert.equal(await first('1234567890123456789'), undefined);
    for (const channel of ['general', '111/messages', '111?x=1', '1'.repeat(21)]) {
      assert.equal(
        await first(channel),
        'Choose a channel from the list. Through the API, use the numeric channel id from the channels list, not the channel name.',
        channel
      );
    }
    // an empty channel still says it is empty first; class-validator runs
    // @IsDefined before the rest, so a missing one says so wherever it sits
    assert.match(String(await first('')), /longer than or equal to 1 characters/);
    assert.match(String(await first(undefined)), /should not be null or undefined/);
  });
});

describe('Discord member search', () => {
  it('sends the typed query as one query value', async () => {
    const provider = new DiscordProvider();
    const requested = discordFetch(provider, () => []);
    await provider.mention('token', { query: 'ana&limit=1000' }, 'guild', {} as any);
    assert.ok(
      requested.includes(
        'https://discord.com/api/v10/guilds/guild/members/search?query=ana%26limit%3D1000'
      ),
      requested.join('\n')
    );
  });
});

describe('Discord refusing the bot token', () => {
  it('is a post error, not a reconnect', () => {
    const answer = new DiscordProvider().handleErrors(
      JSON.stringify({ message: '401: Unauthorized', code: 0 })
    );
    assert.equal(answer?.type, 'bad-body');
    assert.match(String(answer?.value), /PostQueen bot token/);
  });
});

describe('Discord API version', () => {
  it('calls v10 with the User-Agent Discord asks bots for, on every request', async () => {
    const provider = new DiscordProvider();
    const seen: { url: string; agent?: string }[] = [];
    (provider as any).fetch = async (url: string, init: RequestInit = {}) => {
      seen.push({ url, agent: (init.headers as Record<string, string>)?.['User-Agent'] });
      return { json: async () => [{ id: 111, name: 'general', type: 0 }] };
    };
    process.env.NEXT_PUBLIC_APP_VERSION = '3.6.190';
    try {
      await provider.channels('', {}, 'guild');
    } finally {
      delete process.env.NEXT_PUBLIC_APP_VERSION;
    }
    assert.deepEqual(seen, [
      {
        url: 'https://discord.com/api/v10/guilds/guild/channels',
        agent: 'DiscordBot (https://postqueen.ai, 3.6.190)',
      },
    ]);

    const source = readFileSync(
      fileURLToPath(new URL('./discord.provider.ts', import.meta.url)),
      'utf8'
    );
    assert.doesNotMatch(source, /discord\.com\/api\/(?!v10)/);
    assert.equal(
      source.match(/headers: \{/g)?.length,
      source.match(/'User-Agent': discordUserAgent\(\)/g)?.length
    );
  });
});

describe('Discord attachments', () => {
  it("send each picture's alt text as its description, cut at 1,024 characters", async () => {
    const provider = new DiscordProvider();
    (provider as any).mediaSize = async () => 3;
    (provider as any).mediaStream = async () => Buffer.from('abc');
    const forms: string[] = [];
    (provider as any).getSsrfSafeAxios = () => ({
      post: async (url: string, form: { getBuffer: () => Buffer }) => {
        forms.push(form.getBuffer().toString());
        return { data: { id: 'm' } };
      },
    });

    await (provider as any).sendMessageWithMedia('111', 'hi', [
      { type: 'image', path: 'https://cdn.test/a.png', alt: 'A cat' },
      { type: 'image', path: 'https://cdn.test/b.png' },
      { type: 'image', path: 'https://cdn.test/c.png', alt: 'x'.repeat(1500) },
    ]);

    const payload = JSON.parse(
      /name="payload_json"\r\n\r\n(.*)\r\n/.exec(forms[0])![1]
    );
    assert.deepEqual(payload.attachments, [
      { id: 0, description: 'A cat', filename: 'a.png' },
      { id: 1, filename: 'b.png' },
      { id: 2, description: 'x'.repeat(1024), filename: 'c.png' },
    ]);
  });
});
