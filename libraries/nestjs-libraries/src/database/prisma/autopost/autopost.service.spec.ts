import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { insufficientCredits } from '../credits/credits.repository.ts';
import { AI_FIXED_CREDIT_COSTS_PROPOSAL } from '../subscriptions/pricing.ts';
import { XDto } from '../../../dtos/posts/providers-settings/x.dto.ts';
import { FacebookDto } from '../../../dtos/posts/providers-settings/facebook.dto.ts';

// tsconfig maps file-type and mime to their type declarations for tsc, and
// tsx follows that mapping at run time, so the storage would load a .d.ts.
// Point them at the packages' own entries instead, as
// agent.graph.service.spec.ts and integration.pages.spec.ts do.
// registerHooks arrived in Node 22.15; on an older 22 the spec is skipped
// rather than failed.
const entries: Record<string, string> = {
  'file-type': '../../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../../node_modules/mime/dist/src/index.js',
};
const canLoadService = typeof nodeModule.registerHooks === 'function';
if (canLoadService) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      entries[specifier]
        ? {
            url: new URL(entries[specifier], import.meta.url).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

let AutopostService: any;
let MAX_FETCH_BYTES: number;
let IntegrationService: any;
before(async () => {
  // The service builds its storage when it is made; nothing is stored here.
  process.env.UPLOAD_DIRECTORY ||= tmpdir();
  if (canLoadService) {
    ({ AutopostService, MAX_FETCH_BYTES } = await import('./autopost.service.ts'));
    ({ IntegrationService } = await import(
      '../integrations/integration.service.ts'
    ));
  }
});

const rule = {
  id: 'rule-1',
  organizationId: 'org-1',
  title: 'Blog',
  url: 'https://example.com/feed',
  lastUrl: null,
  active: true,
  generateContent: true,
  addPicture: true,
  autoPublish: true,
  onSlot: false,
  content: null,
  integrations: '[]',
  updatedAt: new Date('2026-09-01T00:00:00Z'),
};

const channel = {
  id: 'ch-1',
  name: 'X',
  organizationId: 'org-1',
  providerIdentifier: 'x',
  disabled: false,
  refreshNeeded: false,
  inBetweenSteps: false,
};

// A channel whose provider posts only to a picked page. A renewal wrote
// inBetweenSteps: false over it, yet it still holds the login's id.
const renewedUnpicked = {
  id: 'ch-2',
  name: 'Facebook',
  organizationId: 'org-1',
  providerIdentifier: 'facebook',
  internalId: 'login-1',
  rootInternalId: 'login-1',
  disabled: false,
  refreshNeeded: false,
  inBetweenSteps: false,
};

// The settings DTOs are the real ones: X's refuses a post that says nothing
// about who can reply, and Facebook's declares no defaults.
const providers: Record<string, Record<string, unknown>> = {
  x: { dto: XDto },
  facebook: { pageRequiredToPost: true, dto: FacebookDto },
};

let balance: number;
let spends: { key: string; amount: number }[];
let posts: string[];
let validated: number;
let notifications: string[];
let refunds: string[];
let failPublish: boolean;
let publishShort: boolean;
let channels: Record<string, unknown>[];
let sentTo: string[][];
let sentPictures: number[][];
let sentSettings: Record<string, unknown>[];
// A network that publishes text only: its checkValidity refuses media.
let refusesMedia: boolean;
let library: unknown[][];
let failLibrary: boolean;
let sentImages: unknown[];

// Every collaborator faked. The AI calls themselves never run: the fake
// credits service stands in for the work it would have paid for.
const service = (autopost = rule) =>
  new AutopostService(
    {
      getAutopost: async () => autopost,
      updateUrl: async () => undefined,
    },
    {},
    {
      getIntegrationsList: async () => channels,
      needsPageSelection: IntegrationService.prototype.needsPageSelection,
    },
    {
      validatePosts: async (_org: string, list: any[]) => {
        validated += 1;
        const withMedia = list.some((p) =>
          p.value.some((v: any) => v.image?.length)
        );
        // The settings held to the provider's DTO, as validatePosts does.
        const dto = providers[list[0]?.settings?.__type]?.dto as any;
        const valid =
          !dto ||
          !(
            await validate(
              plainToInstance(dto, list[0].settings, {
                enableImplicitConversion: false,
              }) as object,
              { skipMissingProperties: false }
            )
          ).length;
        return [
          {
            id: list[0]?.integration?.id || 'ch-1',
            valid,
            errors:
              refusesMedia && withMedia
                ? 'Kick chat messages are text only. Remove the media to post to Kick.'
                : true,
          },
        ];
      },
      // X forbids the same text on two accounts: every X channel after the
      // first with a text repeats it.
      repeatedTextChannels: (list: any[]) => {
        const seen = new Set<string>();
        return new Map(
          list.flatMap((p) => {
            const text = `${p.identifier}:${p.value[0].content}`;
            const repeats = p.identifier === 'x' && seen.has(text);
            seen.add(text);
            return repeats ? [[p.id, 'X does not allow the same text on more than one account.']] : [];
          })
        );
      },
      findFreeDateTime: async () => '2026-10-01T10:00:00',
      createPost: async (_org: string, body: any) => {
        if (failPublish) {
          throw new Error('X is down');
        }
        // What an X post sets aside when it is scheduled, refused before
        // anything is saved.
        if (publishShort && body.type !== 'draft') {
          throw insufficientCredits(500, 20);
        }
        posts.push(body.type);
        sentTo.push(body.posts.map((p: any) => p.integration.id));
        sentPictures.push(
          body.posts.map((p: any) => p.value[0].image?.length ?? 0)
        );
        sentSettings.push(...body.posts.map((p: any) => p.settings));
        sentImages.push(...body.posts.flatMap((p: any) => p.value[0].image));
        return [];
      },
    },
    {
      inAppNotification: async (_org: string, title: string) => {
        notifications.push(title);
      },
    },
    {
      // The list subscriptions sold before v2 keep.
      async creditPricing() {
        return 'legacy';
      },
      async assertAvailable(_org: string, amount: number) {
        if (amount > balance) {
          throw insufficientCredits(amount, balance);
        }
      },
      async withCredits(_org: string, spend: { key: string; amount: number }) {
        if (spend.amount > balance) {
          throw insufficientCredits(spend.amount, balance);
        }
        spends.push({ key: spend.key, amount: spend.amount });
        balance -= spend.amount;
        // The picture's work answers where it stored the image and how
        // many bytes the model made.
        return spend.key.endsWith(':text')
          ? 'Written by AI'
          : { image: 'https://img/1.png', fileSize: 2048 };
      },
      // Hands back the open charge under the key, the way the ledger does.
      async refund(_org: string, key: string) {
        refunds.push(key);
        const open = spends.findIndex((spend) => spend.key === key);
        if (open === -1) {
          return false;
        }
        balance += spends[open].amount;
        spends.splice(open, 1);
        return true;
      },
    },
    {},
    { getSocialIntegration: (name: string) => providers[name] },
    {
      async saveGeneratedFile(...args: unknown[]) {
        if (failLibrary) {
          throw new Error('database down');
        }
        library.push(args);
        return { id: 'media-1', path: args[2], aiGenerated: true };
      },
    }
  );

const run = async (autopost = rule) => {
  const autoposts = service(autopost);
  autoposts.loadXML = async () => ({
    success: true,
    url: 'https://example.com/post-1',
    description: 'The feed item',
  });
  await autoposts.startAutopost(autopost.id);
};

beforeEach(() => {
  balance = 1000;
  spends = [];
  posts = [];
  validated = 0;
  notifications = [];
  refunds = [];
  failPublish = false;
  publishShort = false;
  channels = [channel];
  sentTo = [];
  sentPictures = [];
  sentSettings = [];
  refusesMedia = false;
  library = [];
  failLibrary = false;
  sentImages = [];
});

describe('Autopost and credits', { skip: !canLoadService }, () => {
  it('pays for its AI text and picture under keys of the feed item, and publishes', async () => {
    await run();
    const first = [...spends];
    assert.deepEqual(
      first.map((s) => s.amount),
      [
        AI_FIXED_CREDIT_COSTS_PROPOSAL.legacy.autopostText,
        AI_FIXED_CREDIT_COSTS_PROPOSAL.legacy.autopostPicture,
      ]
    );
    assert.match(first[0].key, /^autopost:rule-1:[0-9a-f]{24}:text$/);
    assert.match(first[1].key, /^autopost:rule-1:[0-9a-f]{24}:picture$/);
    // the same item run again (a retried activity) names the same charges
    await run();
    assert.deepEqual(spends, first);
    assert.deepEqual(posts, ['now', 'now']);
    assert.deepEqual(notifications, []);
  });

  it('charges an item that comes back after another as a new claim', async () => {
    // A, then B, then A again: claiming B moved the rule's updatedAt, so the
    // second A is not mistaken for a retry of the first.
    await run();
    await run({ ...rule, updatedAt: new Date('2026-09-02T00:00:00Z') });
    assert.equal(spends.length, 4);
    assert.notEqual(spends[2].key, spends[0].key);
    assert.notEqual(spends[3].key, spends[1].key);
  });

  it('gives back the AI an item paid for when it cannot be scheduled', async () => {
    failPublish = true;
    await assert.rejects(run(), /X is down/);
    assert.deepEqual(refunds.slice(2), [
      `${refunds[0]}`,
      `${refunds[1]}`,
    ]);
    assert.deepEqual(spends, []);
    assert.equal(balance, 1000);
    assert.deepEqual(notifications, ['Autopost could not schedule an item']);
  });

  it("saves a draft with the feed's own text when the balance cannot pay for the AI", async () => {
    balance = 100;
    await run();
    assert.deepEqual(spends, []);
    assert.deepEqual(posts, ['draft']);
    assert.equal(validated, 0);
    assert.deepEqual(notifications, [
      'Autopost saved a draft: not enough credits',
    ]);
  });

  it('publishes the text alone to a channel that takes no picture', async () => {
    refusesMedia = true;
    await run();
    assert.deepEqual(posts, ['now']);
    assert.deepEqual(sentPictures, [[0]]);
    assert.equal(validated, 2);
  });

  it('keeps the picture for a channel that takes it, asking once', async () => {
    await run();
    assert.deepEqual(posts, ['now']);
    assert.deepEqual(sentPictures, [[1]]);
    assert.equal(validated, 1);
  });

  it('publishes without a picture when the balance runs short on the way', async () => {
    // Enough up front for the text only: the picture is refused when it is
    // charged, as another spend got there first. The text is written and paid
    // for, so the post goes out, as it does when a picture fails otherwise.
    const autoposts = service();
    autoposts.creditsShort = async () => false;
    autoposts.loadXML = async () => ({
      success: true,
      url: 'https://example.com/post-2',
      description: 'The feed item',
    });
    balance = AI_FIXED_CREDIT_COSTS_PROPOSAL.legacy.autopostText;
    await autoposts.startAutopost('rule-1');
    assert.deepEqual(
      spends.map((s) => s.key.split(':').pop()),
      ['text']
    );
    assert.deepEqual(posts, ['now']);
    assert.deepEqual(notifications, []);
  });

  it('judges a retried item by the balance before it, and has it paid for once', async () => {
    // An attempt that paid for its text and picture, then died before it
    // claimed the item, leaves too little for the retry to pay again. The
    // retry hands that back first, so it is not taken for a short balance.
    const price =
      AI_FIXED_CREDIT_COSTS_PROPOSAL.legacy.autopostText +
      AI_FIXED_CREDIT_COSTS_PROPOSAL.legacy.autopostPicture;
    balance = price + 10;
    await run();
    assert.equal(balance, 10);
    await run();
    assert.equal(balance, 10);
    assert.deepEqual(posts, ['now', 'now']);
    assert.deepEqual(notifications, []);
  });

  it('saves a draft when the balance cannot cover publishing the post', async () => {
    publishShort = true;
    await run({
      ...rule,
      generateContent: false,
      addPicture: false,
      content: 'Fixed text',
    });
    assert.deepEqual(posts, ['draft']);
    assert.deepEqual(notifications, [
      'Autopost saved a draft: not enough credits to publish',
    ]);
  });

  // As the generator's pictures are: the post names a media row, and the
  // label logic (createPost) applies to it like to any generated media.
  it('saves its AI picture to the media library as made with AI, with its size, and posts it as before', async () => {
    await run();
    assert.deepEqual(library, [['org-1', '1.png', 'https://img/1.png', 2048]]);
    assert.deepEqual(
      sentImages.map((image: any) => image.path),
      ['https://img/1.png']
    );
    assert.deepEqual(posts, ['now']);
  });

  it('still posts the picture when the library row cannot be written', async () => {
    failLibrary = true;
    await run();
    assert.deepEqual(
      sentImages.map((image: any) => image.path),
      ['https://img/1.png']
    );
    assert.deepEqual(posts, ['now']);
  });

  it('asks nothing of the balance for a rule without AI', async () => {
    balance = 0;
    await run({
      ...rule,
      generateContent: false,
      addPicture: false,
      content: 'Fixed text',
    });
    assert.deepEqual(spends, []);
    assert.deepEqual(posts, ['now']);
    assert.deepEqual(notifications, []);
  });
});

describe('Autopost channels', { skip: !canLoadService }, () => {
  const withoutAi = {
    ...rule,
    generateContent: false,
    addPicture: false,
    content: 'Fixed text',
  };

  it('publishes to none of the channels the Channels page shows as unfinished', async () => {
    channels = [channel, renewedUnpicked];
    await run(withoutAi);
    assert.deepEqual(posts, ['now']);
    assert.deepEqual(sentTo, [['ch-1']]);
  });

  it('says it has no channel when its only one never picked its page', async () => {
    channels = [renewedUnpicked];
    await run(withoutAi);
    assert.deepEqual(posts, []);
    assert.deepEqual(notifications, ['Autopost has no channel to post to']);
  });

  // A draft on it is what the person wants waiting once they pick the page.
  it('still saves a draft for it when the rule only drafts', async () => {
    channels = [channel, renewedUnpicked];
    await run({ ...withoutAi, autoPublish: false });
    assert.deepEqual(posts, ['draft']);
    assert.deepEqual(sentTo, [['ch-1', 'ch-2']]);
  });

  // The composer's form starts every X post with "Who can reply" on
  // everyone, and X's DTO refuses a post without it: before Autopost sent
  // it, no X channel could pass and every one became a draft.
  it('sends the settings the composer starts a channel with, so X can publish', async () => {
    await run(withoutAi);
    assert.deepEqual(posts, ['now']);
    assert.deepEqual(sentSettings, [
      {
        who_can_reply_post: 'everyone',
        __type: 'x',
        title: '',
        tags: [],
        subreddit: [],
      },
    ]);
  });

  it('sends nothing more to a channel whose settings declare no defaults', async () => {
    channels = [renewedUnpicked];
    await run({ ...withoutAi, autoPublish: false });
    assert.deepEqual(sentSettings, [
      { __type: 'facebook', title: '', tags: [], subreddit: [] },
    ]);
  });

  // The same text goes to every channel, which X refuses on two accounts.
  it('publishes to the first X account and saves the others as drafts, saying why', async () => {
    channels = [channel, { ...channel, id: 'ch-3', name: 'X founder' }];
    await run(withoutAi);
    assert.deepEqual(posts, ['now', 'draft']);
    assert.deepEqual(sentTo, [['ch-1'], ['ch-3']]);
    assert.deepEqual(notifications, [
      'Autopost saved drafts instead of publishing',
    ]);
  });
});

describe('Autopost reads a feed', { skip: !canLoadService }, () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const answer = (response: () => Response) => {
    globalThis.fetch = (async () => response()) as typeof fetch;
  };

  // A body of 1 MB chunks that would run far past the cap, and what the
  // reader took of it
  const endless = () => {
    const seen = { pulls: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        seen.pulls += 1;
        if (seen.pulls > 64) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(1024 * 1024).fill(0x20));
      },
      cancel() {
        seen.cancelled = true;
      },
    });
    return { body, seen };
  };

  it('reads a feed as before', async () => {
    answer(
      () =>
        new Response(
          '<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title>' +
            '<item><title>Post</title><link>https://example.com/post</link>' +
            '<pubDate>Wed, 09 Dec 2026 10:00:00 GMT</pubDate>' +
            '<description>Hello there</description></item></channel></rss>',
          { headers: { 'content-type': 'application/rss+xml; charset=utf-8' } }
        )
    );
    const load = await service().loadXML('https://example.com/feed');
    assert.equal(load.success, true);
    assert.equal(load.url, 'https://example.com/post');
    assert.equal(load.description, 'Hello there');
  });

  it('stops reading a body past the cap', async () => {
    const { body, seen } = endless();
    answer(() => new Response(body));
    assert.deepEqual(await service().loadXML('https://example.com/feed'), {
      success: false,
    });
    assert.ok(seen.pulls <= MAX_FETCH_BYTES / (1024 * 1024) + 2, `${seen.pulls} pulls`);
    assert.equal(seen.cancelled, true);
  });

  it('does not read a body that says it is larger', async () => {
    const { body, seen } = endless();
    answer(
      () =>
        new Response(body, {
          headers: { 'content-length': String(MAX_FETCH_BYTES + 1) },
        })
    );
    assert.deepEqual(await service().loadXML('https://example.com/feed'), {
      success: false,
    });
    assert.ok(seen.pulls <= 1, `${seen.pulls} pulls`);
    assert.equal(seen.cancelled, true);
  });
});
