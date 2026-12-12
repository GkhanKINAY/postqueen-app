import 'reflect-metadata';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// As in oauth.controller.spec.ts: the controller's imports reach `file-type`
// and `mime`, which tsx would resolve to their declarations. On a Node
// without registerHooks the specs that load the controller are skipped.
const entries: Record<string, string> = {
  'file-type': '../../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../../node_modules/mime/dist/src/index.js',
};
const canLoad = typeof nodeModule.registerHooks === 'function';
if (canLoad) {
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

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const libraries = '../../../../../../libraries/nestjs-libraries/src/';
const controller = read('./public.integrations.controller.ts');
const media = read(`${libraries}database/prisma/media/media.service.ts`);
const posts = read(`${libraries}database/prisma/posts/posts.service.ts`);
const postsRepository = read(
  `${libraries}database/prisma/posts/posts.repository.ts`
);
const editor = read(
  '../../../../../frontend/src/components/new-launch/editor.tsx'
);
const integrations = read(
  `${libraries}database/prisma/integrations/integration.service.ts`
);
const repository = read(
  `${libraries}database/prisma/integrations/integration.repository.ts`
);
const scheduleTool = read(`${libraries}chat/tools/integration.schedule.post.ts`);
const triggerTool = read(`${libraries}chat/tools/integration.trigger.tool.ts`);
const clipping = read(`${libraries}database/prisma/clipping/clipping.service.ts`);
const middleware = read('../../../services/auth/auth.middleware.ts');
const appIntegrations = read('../../../api/routes/integrations.controller.ts');
const permissions = read(
  '../../../services/auth/permissions/permissions.service.ts'
);
const connect = read('../../../api/routes/no.auth.integrations.controller.ts');
const videoActivity = read(
  '../../../../../orchestrator/src/activities/video.activity.ts'
);

describe('the trial lock reads one derived flag', () => {
  it('derives it for video wherever the organization came from', () => {
    // The public API, MCP and the orchestrator's activity hand in the stored
    // row; the app hands in the middleware's derived one.
    assert.match(
      media,
      /const isTrialLocked = \([\s\S]*?\) => !video\.trial && isTrialFeatureLocksEnabled\(\) && effectiveIsTrailing\(org\);/
    );
    // The job's own id rides along, to key the credits it spends.
    assert.match(
      videoActivity,
      /this\._mediaService\.generateVideo\(\s*org,\s*body,\s*Context\.current\(\)\.info\.workflowExecution\.workflowId\s*\)/
    );
  });

  it('uses the same function in the middleware, the connect flow and clipping', () => {
    for (const source of [middleware, connect, clipping, integrations]) {
      assert.match(
        source,
        /import \{[^}]*\beffectiveIsTrailing\b[^}]*\} from '@gitroom\/nestjs-libraries\/database\/prisma\/subscriptions\/pricing';/
      );
    }
    assert.doesNotMatch(middleware, /const effectiveIsTrailing =/);
    assert.match(connect, /effectiveIsTrailing\(org\) &&/);
    assert.match(
      integrations,
      /!provider\.trialLocked \|\|\s*!isTrialFeatureLocksEnabled\(\) \|\|\s*!effectiveIsTrailing\(org\) \|\|\s*refresh/
    );
    // and the connect flow reads the trial with its subscription
    assert.match(connect, /getOrgByIdWithSubscription\(\s*organization\s*\)/);
  });
});

describe('an unknown video generator', () => {
  it('answers 404 with its identifier, not a 500', () => {
    assert.match(controller, /this\._mediaService\.videoFunction\(/);
    const videoFunction = media.slice(media.indexOf('async videoFunction('));
    assert.match(
      videoFunction,
      /throw new HttpException\(`Video generator \$\{identifier\} not found`, 404\);/
    );
    assert.doesNotMatch(media, /throw new Error\(`Video (type|with identifier)/);
  });
});

describe("type 'update' only changes a post that exists", () => {
  const createPost = posts.slice(
    posts.indexOf('  async createPost('),
    posts.indexOf('  async updatePostSettings(')
  );

  it('refuses a first entry that names no live main post, before writing', () => {
    const check = createPost.search(
      /body\.type === 'update'\s*\? await this\.guardUpdateTargets\(orgId, body\)/
    );
    assert.ok(check > -1);
    assert.ok(check < createPost.indexOf('createOrUpdatePost('));
    const guard = posts.slice(
      posts.indexOf('  private async guardUpdateTargets('),
      posts.indexOf('  async createPost(')
    );
    assert.match(
      guard,
      /const id = post\.value\?\.\[0\]\?\.id;[\s\S]*?this\._postRepository\.getPostById\(id, orgId\)/
    );
    assert.match(
      guard,
      /if \(!existing \|\| existing\.deletedAt \|\| existing\.parentPostId\) \{\s*throw new BadRequestException\(/
    );
  });

  it('still creates a comment added while editing', () => {
    // The composer gives a new thread item an id of its own making, which
    // matches no row. Only the first entry is checked, so the upsert still
    // creates it.
    assert.match(editor, /id: makeId\(10\),/);
    assert.match(
      postsRepository,
      /where: \{\s*id: value\.id \|\| uuidv4\(\),\s*\},\s*create:/
    );
  });
});

describe('a deleted channel', () => {
  it('is left out by the lookup posting and channel endpoints use', () => {
    assert.match(
      repository,
      /getIntegrationByIdNotDeleted\(org: string, id: string\) \{\s*return this\._integration\.model\.integration\.findFirst\(\{\s*where: \{\s*organizationId: org,\s*id,\s*deletedAt: null,/
    );
    assert.match(
      posts,
      /getIntegrationByIdNotDeleted\(\s*organization,\s*post\.integration\.id\s*\)/
    );
    assert.match(scheduleTool, /getIntegrationByIdNotDeleted\(/);
    assert.match(triggerTool, /getIntegrationByIdNotDeleted\(/);
    // delete, integration-settings and integration-trigger
    assert.equal(
      controller.match(/getIntegrationByIdNotDeleted\(org\.id, id\)/g)?.length,
      3
    );
    assert.doesNotMatch(controller, /getIntegrationById\(/);
  });

  it('is refused by validation, the app channel routes, clipping and the refresh skip', () => {
    const validate = posts.slice(posts.indexOf('  async validatePosts('));
    assert.match(
      validate,
      /getIntegrationByIdNotDeleted\(\s*orgId,\s*post\?\.integration\?\.id\s*\)/
    );
    // nickname, mentions and function; a missing channel still answers the
    // controller's own "Invalid integration"
    assert.doesNotMatch(appIntegrations, /getIntegrationById\(/);
    assert.equal(
      appIntegrations.match(/getIntegrationByIdNotDeleted\(/g)?.length,
      3
    );
    assert.match(
      integrations,
      /async saveProviderPage\(\s*org: string,\s*id: string,\s*data: any,[\s\S]*?\n  \) \{\s*const getIntegration =\s*await this\._integrationRepository\.getIntegrationByIdNotDeleted\(org, id\);/
    );
    assert.match(
      clipping,
      /!\(await this\._integrationService\.getIntegrationByIdNotDeleted\(\s*org\.id,\s*integration\s*\)\)/
    );
    // A removed channel named in ?refresh= is counted like a new one, by its
    // internal id or (the public API) by its row id.
    assert.match(
      permissions,
      /if \(refreshChannelId\) \{\s*const existingIntegration =\s*\(await this\._integrationService\.getIntegrationByInternalId\([^)]*\)\) \|\|\s*\(await this\._integrationService\.getIntegrationByIdNotDeleted\(/
    );
    // ...whose lookup skips a removed channel too.
    assert.match(
      repository,
      /getIntegrationByInternalId\(org: string, internalId: string\) \{\s*return this\._integration\.model\.integration\.findFirst\(\{\s*where: \{\s*organizationId: org,\s*internalId,\s*deletedAt: null,/
    );
  });

  it('keeps the plain lookup, and analytics telling a removed channel apart itself', () => {
    assert.match(
      repository,
      /getIntegrationById\(org: string, id: string\) \{\s*return this\._integration\.model\.integration\.findFirst\(\{\s*where: \{\s*organizationId: org,\s*id,\s*\},/
    );
    assert.match(
      integrations,
      /const getIntegration = await this\.getIntegrationById\(org\.id, integration\);[\s\S]*?if \(!getIntegration \|\| getIntegration\.deletedAt\) \{\s*throw new HttpException\('Channel not found', HttpStatus\.NOT_FOUND\);/
    );
  });
});

let PublicIntegrationsController: any;
let IntegrationService: any;
const ENV = ['STORAGE_PROVIDER', 'UPLOAD_DIRECTORY', 'STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'];
const savedEnv = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  // the controller builds its storage when constructed: the local one
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  if (!canLoad) {
    return;
  }
  ({ PublicIntegrationsController } = await import(
    './public.integrations.controller.ts'
  ));
  ({ IntegrationService } = await import(
    `${libraries}database/prisma/integrations/integration.service.ts`
  ));
});
after(() => {
  for (const key of ENV) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
});

// The channels a request can name, as getIntegrationByIdNotDeleted reads
// them, and the providers behind them
const rows: Record<string, Record<string, unknown>> = {
  ok: {},
  disabled: { disabled: true },
  reconnect: { refreshNeeded: true },
  unfinished: { inBetweenSteps: true },
  // channels of the providers the connect route is asked for
  tiktok1: { providerIdentifier: 'tiktok' },
  tiktokBusiness1: { providerIdentifier: 'tiktok-business' },
  locked1: { providerIdentifier: 'locked' },
};
const providers: Record<string, Record<string, unknown>> = {
  bluesky: { identifier: 'bluesky', name: 'Bluesky' },
  tiktok: { identifier: 'tiktok', name: 'TikTok' },
  'tiktok-business': { identifier: 'tiktok-business', name: 'TikTok Business' },
  locked: { identifier: 'locked', name: 'Locked', trialLocked: true },
};

const controllerWith = (created: any[], issued: string[] = []) => {
  const integrationManager = {
    getSocialIntegration: (name: string) => ({
      ...providers[name],
      generateAuthUrl: async () => {
        issued.push(name);
        return { codeVerifier: 'v', state: `state-${name}`, url: `https://${name}.example/auth` };
      },
    }),
    getAllowedSocialsIntegrations: () => Object.keys(providers),
    isHiddenProvider: (name: string) => name === 'tiktok',
    // as MIGRATE_PROVIDERS="tiktok:tiktok-business" has it
    getMigrationTarget: (name: string) =>
      name === 'tiktok' ? 'tiktok-business' : undefined,
  };
  // The service's own checks over these rows and providers
  const integrationService = {
    _integrationManager: integrationManager,
    getIntegrationByIdNotDeleted: async (_org: string, id: string) =>
      rows[id] && {
        id,
        name: `Channel ${id}`,
        providerIdentifier: 'bluesky',
        disabled: false,
        refreshNeeded: false,
        inBetweenSteps: false,
        internalId: 'login-1',
        rootInternalId: 'login-1',
        ...rows[id],
      },
    // a channel named by its account id, as the Channels page names it
    getIntegrationByInternalId: async (_org: string, internalId: string) =>
      internalId === 'account-tiktok'
        ? { id: 'tiktok1', internalId, providerIdentifier: 'tiktok' }
        : null,
    needsPageSelection: IntegrationService.prototype.needsPageSelection,
    assertConnectAllowed: IntegrationService.prototype.assertConnectAllowed,
  };
  const postsService = {
    // as the service does with `replaceDraft`: the DTO validates `schedule`
    mapTypeToPost: async (body: any) => ({ ...body, type: 'schedule' }),
    validatePosts: async (_org: string, posts: any[]) =>
      posts.map((post) => ({
        identifier: 'bluesky',
        name: 'Bluesky',
        valid: true,
        errors: true,
        emptyContent: false,
        tooLong: false,
        id: post.integration.id,
      })),
    createPost: async (_org: string, body: any) => {
      created.push(body);
      return [{ postId: 'post-1', integration: body.posts[0].integration.id }];
    },
  };
  return new PublicIntegrationsController(
    integrationService,
    postsService,
    {},
    {},
    {},
    integrationManager,
    {},
    {},
    {},
    {},
    {}
  );
};

const post = async (body: Record<string, unknown>, channel = 'ok') => {
  const created: any[] = [];
  try {
    await controllerWith(created).createPost(
      { id: 'org-1' },
      {
        shortLink: false,
        date: '2026-12-10T10:00:00',
        tags: [],
        posts: [
          {
            integration: { id: channel },
            value: [{ content: '<p>Hello</p>', image: [] }],
            settings: {},
          },
        ],
        ...body,
      }
    );
    return { types: created.map((c) => c.type) };
  } catch (err: any) {
    return { status: err.getStatus(), response: err.getResponse(), types: created.map((c) => c.type) };
  }
};

describe('POST /public/v1/posts without a type', { skip: !canLoad }, () => {
  // Missing, it reached the service as nothing, which the repository saved
  // in QUEUE and published, past every check a schedule gets
  it('schedules, as such a request always did, now as a schedule', async () => {
    assert.deepEqual(await post({}), { types: ['schedule'] });
  });

  it('keeps the type a caller sends', async () => {
    for (const type of ['draft', 'schedule', 'now']) {
      assert.deepEqual(await post({ type }), { types: [type] });
    }
  });

  it('still refuses a type it does not know', async () => {
    const { status, types } = await post({ type: 'later' });
    assert.equal(status, 400);
    assert.deepEqual(types, []);
  });
});

// As upstream: the post is saved, and at its time the workflow fails it with
// the notice that says how to fix the channel (owner, 2026-12-09)
describe('POST /public/v1/posts to a channel that cannot publish', { skip: !canLoad }, () => {
  it('saves a post going out to it, for the workflow to fail', async () => {
    for (const channel of ['disabled', 'reconnect', 'unfinished']) {
      for (const type of ['schedule', 'now']) {
        assert.deepEqual(
          await post({ type }, channel),
          { types: [type] },
          `${channel} ${type}`
        );
      }
    }
  });

  it('saves a draft or an update there too', async () => {
    for (const type of ['draft', 'update']) {
      assert.deepEqual(await post({ type }, 'disabled'), { types: [type] });
    }
  });
});

// The same channels as the MCP list in integration.list.tool.spec.ts: a
// caller of the public API is told what keeps one from publishing as well
describe('GET /public/v1/integrations', { skip: !canLoad }, () => {
  it('lists every channel, with what keeps one from publishing', async () => {
    const row = (
      id: string,
      provider: string,
      fields: Record<string, unknown>
    ) => ({
      id,
      name: id,
      providerIdentifier: provider,
      internalId: 'login-1',
      rootInternalId: 'login-1',
      inBetweenSteps: false,
      disabled: false,
      refreshNeeded: false,
      ...fields,
    });
    const pageProviders: Record<string, Record<string, unknown>> = {
      facebook: { pageRequiredToPost: true },
      youtube: {},
    };
    const controller = new PublicIntegrationsController(
      {
        getIntegrationsList: async () => [
          // a renewal wrote inBetweenSteps: false; its page was never picked
          row('fb-renewed', 'facebook', {}),
          row('fb-done', 'facebook', { internalId: 'page-1' }),
          row('yt-flagged', 'youtube', { inBetweenSteps: true }),
          row('yt-done', 'youtube', {}),
          row('yt-off', 'youtube', { disabled: true }),
          row('yt-reconnect', 'youtube', { refreshNeeded: true }),
        ],
        needsPageSelection: IntegrationService.prototype.needsPageSelection,
      },
      {},
      {},
      {},
      {},
      { getSocialIntegration: (name: string) => pageProviders[name] },
      {},
      {},
      {},
      {},
      {}
    );

    const list = await controller.listIntegration({ id: 'org-1' });

    assert.deepEqual(
      list.map((p: any) => [
        p.id,
        p.disabled,
        p.refreshNeeded,
        p.inBetweenSteps,
      ]),
      [
        ['fb-renewed', false, false, true],
        ['fb-done', false, false, false],
        ['yt-flagged', false, false, true],
        ['yt-done', false, false, false],
        ['yt-off', true, false, false],
        ['yt-reconnect', false, true, false],
      ]
    );
  });
});

// It answered the bare row, so an mp4 whose conversion failed read only as
// failed here and as ready to an agent (mediaStatusTool), though it posts.
// `status` stays what it was: n8n flows and callers' scripts branch on it.
describe('GET /public/v1/media/:id/status', { skip: !canLoad }, () => {
  it('keeps the row as it was, and adds the readiness MCP gives', async () => {
    const { MediaService } = await import(
      `${libraries}database/prisma/media/media.service.ts`
    );
    const mediaService = Object.create(MediaService.prototype);
    const row = {
      id: 'media-1',
      name: 'a.mp4',
      originalName: 'clip.mp4',
      path: 'https://cdn.example/a.mp4',
      thumbnail: null,
      alt: null,
      status: 'failed',
      processingError: 'ffmpeg exited',
    };
    mediaService._mediaRepository = { getMediaStatus: async () => row };
    const controller = new PublicIntegrationsController(
      {},
      {},
      {},
      mediaService,
      {},
      {},
      {},
      {},
      {},
      {},
      {}
    );

    const { ready, warning, ...rest } = await controller.mediaStatus(
      { id: 'org-1' },
      'media-1'
    );

    assert.deepEqual(rest, row);
    assert.equal(rest.status, 'failed');
    assert.equal(ready, true);
    assert.match(warning, /original file was kept/);
  });
});

// The route saved only the stored name, a random one: the CLI's and the SDK's
// uploads read "size unknown" in the library, and a search for the file's own
// name did not find it.
describe('POST /public/v1/upload', { skip: !canLoad }, () => {
  // A stand-in for the media table: create as Prisma does, and count and
  // findMany as PostgreSQL answers the operators the media list sends (ILIKE
  // for `mode: 'insensitive'`), as in media.list.spec.ts.
  const test = (value: any, cond: any): boolean => {
    if (cond === null || typeof cond !== 'object') return value === cond;
    const text = String(value ?? '').toLowerCase();
    return Object.entries(cond).every(([op, v]: [string, any]) =>
      op === 'mode'
        ? true
        : op === 'not'
        ? value !== v
        : op === 'contains'
        ? text.includes(String(v).toLowerCase())
        : op === 'id'
        ? value?.id === v
        : false
    );
  };
  const matches = (row: any, where: any): boolean =>
    Object.entries(where).every(([field, cond]: [string, any]) =>
      field === 'OR'
        ? cond.some((c: any) => matches(row, c))
        : field === 'AND'
        ? cond.every((c: any) => matches(row, c))
        : test(row[field], cond)
    );
  const table = (rows: any[]) => ({
    model: {
      media: {
        create: async ({ data, select }: any) => {
          const { organization, ...fields } = data;
          const row: Record<string, any> = {
            id: `media-${rows.length + 1}`,
            organizationId: organization.connect.id,
            organization: { id: organization.connect.id },
            originalName: null,
            fileSize: 0,
            deletedAt: null,
            status: 'ready',
            aiGenerated: false,
            createdAt: new Date(),
            ...fields,
          };
          rows.push(row);
          return Object.fromEntries(
            Object.keys(select).map((key) => [key, row[key]])
          );
        },
        count: async ({ where }: any) =>
          rows.filter((row) => matches(row, where)).length,
        findMany: async ({ where }: any) =>
          rows.filter((row) => matches(row, where)),
      },
    },
  });

  it('saves the file’s own name and size, and the library finds it by that name', async () => {
    const { MediaService } = await import(
      `${libraries}database/prisma/media/media.service.ts`
    );
    const { MediaRepository } = await import(
      `${libraries}database/prisma/media/media.repository.ts`
    );
    const { CustomFileValidationPipe } = await import(
      `${libraries}upload/custom.upload.validation.ts`
    );
    const { spooledFile } = await import(`${libraries}upload/uploaded.file.ts`);

    const rows: any[] = [
      {
        id: 'older',
        organizationId: 'org-1',
        organization: { id: 'org-1' },
        name: 'Qx81LmZp.png',
        originalName: 'logo.png',
        deletedAt: null,
        status: 'ready',
        createdAt: new Date(2026, 11, 1),
      },
    ];
    const mediaService = Object.create(MediaService.prototype);
    mediaService._mediaRepository = new MediaRepository(table(rows) as any);

    const spool = mkdtempSync(join(tmpdir(), 'public-upload-spool-'));
    const stored = mkdtempSync(join(tmpdir(), 'public-upload-stored-'));
    const env = {
      UPLOAD_DIRECTORY: process.env.UPLOAD_DIRECTORY,
      FRONTEND_URL: process.env.FRONTEND_URL,
    };
    // the controller builds its storage when constructed
    process.env.UPLOAD_DIRECTORY = stored;
    process.env.FRONTEND_URL = 'https://app.example.com';
    try {
      const controller = new PublicIntegrationsController(
        {},
        {},
        {},
        mediaService,
        {},
        {},
        {},
        {},
        {},
        {},
        {}
      );
      // a PNG, spooled the way the interceptor leaves a multipart file
      const bytes = Buffer.concat([
        Buffer.from(
          '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
          'hex'
        ),
        Buffer.alloc(100, 0x41),
      ]);
      writeFileSync(join(spool, 'upload'), bytes);
      const file = await new CustomFileValidationPipe().transform(
        spooledFile(join(spool, 'upload'), 'image/png', 'Launch photo.png')
      );

      const saved = await controller.uploadSimple({ id: 'org-1' }, file);

      // stored under a random name, as before
      const served = 'https://app.example.com/uploads/';
      assert.match(saved.name, /^[A-Za-z0-9]{32}\.png$/);
      assert.ok(saved.path.startsWith(served));
      assert.ok(saved.path.endsWith(`/${saved.name}`));
      assert.deepEqual(
        readFileSync(join(stored, saved.path.slice(served.length))),
        bytes
      );
      assert.equal(saved.originalName, 'Launch photo.png');
      const row = rows.find((r) => r.id === saved.id);
      assert.equal(row.originalName, 'Launch photo.png');
      assert.equal(row.fileSize, bytes.length);

      const { results } = await controller.getMedia(
        { id: 'org-1' },
        { page: 1, search: 'launch PHOTO' }
      );
      assert.deepEqual(
        results.map((r: any) => [r.id, r.originalName]),
        [[saved.id, 'Launch photo.png']]
      );
    } finally {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      rmSync(spool, { recursive: true, force: true });
      rmSync(stored, { recursive: true, force: true });
    }
  });
});

describe('GET /public/v1/social/:integration', { skip: !canLoad }, () => {
  const connect = async (
    integration: string,
    refresh?: string,
    org: Record<string, unknown> = { id: 'org-1' }
  ) => {
    const issued: string[] = [];
    try {
      const result = await controllerWith([], issued).getIntegrationUrl(
        integration,
        refresh,
        org
      );
      return { result, issued };
    } catch (err: any) {
      return { status: err.getStatus(), response: err.getResponse(), issued };
    }
  };

  it('does not offer a hidden provider for a new channel', async () => {
    const refused = {
      status: 400,
      response: { msg: 'Integration not allowed' },
      issued: [],
    };
    assert.deepEqual(await connect('tiktok'), refused);
    // a `refresh` that names no channel of the workspace is a new channel,
    // and so is one that names a channel of another provider
    assert.deepEqual(await connect('tiktok', 'made-up'), refused);
    assert.deepEqual(await connect('tiktok', 'ok'), refused);
    // a channel it already has can reconnect, named either way, also once
    // migrated (through the provider it migrates to)
    for (const refresh of ['tiktok1', 'account-tiktok', 'tiktokBusiness1']) {
      assert.deepEqual((await connect('tiktok', refresh)).issued, [
        'tiktok-business',
      ]);
    }
  });

  it('turns a provider locked during the trial away before the platform, with TRIAL_FEATURE_LOCKS on', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'spec';
    process.env.STRIPE_SECRET_KEY = 'spec';
    process.env.TRIAL_FEATURE_LOCKS = 'true';
    try {
      const trialing = { id: 'org-1', isTrailing: true, createdAt: new Date() };
      const { status, response, issued } = await connect('locked', undefined, trialing);
      assert.equal(status, 406);
      assert.match(response.msg, /unlocks when your free trial ends/);
      assert.deepEqual(issued, []);
      assert.equal((await connect('locked', 'made-up', trialing)).status, 406);
      assert.equal((await connect('locked', 'ok', trialing)).status, 406);
      // a reconnect, and a workspace past its trial, go through
      assert.deepEqual((await connect('locked', 'locked1', trialing)).issued, ['locked']);
      assert.deepEqual((await connect('locked')).issued, ['locked']);
    } finally {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      delete process.env.STRIPE_SECRET_KEY;
      delete process.env.TRIAL_FEATURE_LOCKS;
    }
  });

  // The default: the trial is the whole product, X included (owner, 2026-12-09).
  it('hands a trialing workspace the URL of that provider too, with TRIAL_FEATURE_LOCKS off', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'spec';
    process.env.STRIPE_SECRET_KEY = 'spec';
    delete process.env.TRIAL_FEATURE_LOCKS;
    try {
      const trialing = { id: 'org-1', isTrailing: true, createdAt: new Date() };
      const { status, issued } = await connect('locked', undefined, trialing);
      assert.notEqual(status, 406);
      assert.deepEqual(issued, ['locked']);
    } finally {
      delete process.env.STRIPE_PUBLISHABLE_KEY;
      delete process.env.STRIPE_SECRET_KEY;
    }
  });

  it('still hands out the URL of any other provider', async () => {
    const { result, issued } = await connect('bluesky');
    assert.deepEqual(result, { url: 'https://bluesky.example/auth' });
    assert.deepEqual(issued, ['bluesky']);
  });
});

// An MCP tool that counts in the counter of one of these routes names it,
// and the guard keys it by controller and handler name: a rename here would
// split them silently
describe('the public API counters the MCP tools share', { skip: !canLoad }, () => {
  it('name routes this controller has, in the buckets the guard counts them in', async () => {
    const { MCP_COUNTERS, ThrottlerBehindProxyGuard } = await import(
      `${libraries}throttler/throttler.provider.ts`
    );
    const { PATH_METADATA, METHOD_METADATA } = await import(
      '@nestjs/common/constants.js'
    );
    const { RequestMethod } = await import('@nestjs/common');
    const guard = new ThrottlerBehindProxyGuard({} as any, {} as any, {} as any);
    const prefix = Reflect.getMetadata(PATH_METADATA, PublicIntegrationsController);

    const shared = (Object.values(MCP_COUNTERS) as any[]).filter((c) => c.route);
    assert.deepEqual(
      shared.map((c) => c.route),
      ['PublicIntegrationsController-uploadsFromUrl']
    );
    for (const { route, name, bucket } of shared) {
      assert.equal(name, route);
      const [className, handler] = route.split('-');
      assert.equal(PublicIntegrationsController.name, className);
      const method = PublicIntegrationsController.prototype[handler];
      assert.equal(typeof method, 'function', route);
      assert.equal(Reflect.getMetadata(METHOD_METADATA, method), RequestMethod.POST);
      const path = `${prefix}${Reflect.getMetadata(PATH_METADATA, method)}`;
      assert.equal(
        await (guard as any).getTracker({ path, org: { id: 'org-1' } }),
        `org-1_${bucket}`,
        path
      );
    }
  });
});

// POST /public/v1/integration-trigger/:id renewed the channel on every
// refused call and asked again, without end: a Discord tool runs on
// PostQueen's bot token, which a renewal of the person's token never fixes.
describe('POST /public/v1/integration-trigger/:id refused for its token', { skip: !canLoad }, () => {
  const trigger = async (
    provider: string,
    refresh: () => Promise<unknown>,
    waits = true
  ) => {
    const { socialIntegrationList } = await import(
      `${libraries}integrations/integration.manager.ts`
    );
    const { RefreshToken } = await import(`${libraries}integrations/social.abstract.ts`);
    const target: any = socialIntegrationList.find((p: any) => p.identifier === provider);
    const real = target.channels;
    let calls = 0;
    let renewals = 0;
    target.channels = async () => {
      calls++;
      if (calls > 5) {
        throw new Error('asked again and again');
      }
      throw new RefreshToken(provider, '{}', '{}', 'refused');
    };
    try {
      const answer = await new PublicIntegrationsController(
        {
          getIntegrationByIdNotDeleted: async () => ({
            id: 'ch-1',
            providerIdentifier: provider,
            token: 'token',
            internalId: 'guild-1',
          }),
          waitsForReconnect: async () => waits,
        },
        {},
        {},
        {},
        {},
        { getAllTools: () => ({ [provider]: [{ methodName: 'channels' }] }) },
        {
          refresh: async () => {
            renewals++;
            return refresh();
          },
        },
        {},
        {},
        {},
        {}
      )
        .triggerIntegrationTool({ id: 'org-1' }, 'ch-1', { methodName: 'channels', data: {} })
        .then(
          () => undefined,
          (err: any) => ({ status: err.getStatus(), msg: err.getResponse()?.msg })
        );
      return { answer, calls, renewals };
    } finally {
      target.channels = real;
    }
  };

  it('renews once, asks once more, then says the network refused it again', async () => {
    const { answer, calls, renewals } = await trigger('discord', async () => ({
      accessToken: 'renewed',
    }));
    assert.equal(renewals, 1);
    assert.equal(calls, 2);
    assert.equal(answer?.status, 401);
    assert.match(answer!.msg, /refused the channel again after a refresh/);
  });

  it('answers 503, not a disconnect, when the network did not answer the renewal', async () => {
    const unanswered = await trigger('discord', async () => false, false);
    assert.equal(unanswered.answer?.status, 503);
    assert.doesNotMatch(unanswered.answer!.msg, /disconnected/);

    const refused = await trigger('discord', async () => false, true);
    assert.equal(refused.answer?.status, 401);
    assert.match(refused.answer!.msg, /disconnected/);
  });

  it('never renews a provider that cannot renew a token', async () => {
    const { socialIntegrationList } = await import(
      `${libraries}integrations/integration.manager.ts`
    );
    const discord: any = socialIntegrationList.find((p: any) => p.identifier === 'discord');
    discord.cannotRefreshToken = true;
    try {
      const { answer, renewals, calls } = await trigger('discord', async () => ({
        accessToken: 'renewed',
      }));
      assert.equal(renewals, 0);
      assert.equal(calls, 1);
      assert.equal(answer?.status, 401);
    } finally {
      delete discord.cannotRefreshToken;
    }
  });
});
