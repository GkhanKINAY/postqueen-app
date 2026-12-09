import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const controller = readFileSync(
  fileURLToPath(new URL('./posts.controller.ts', import.meta.url)),
  'utf8'
);
const service = readFileSync(
  fileURLToPath(
    new URL(
      '../../../../../libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts',
      import.meta.url
    )
  ),
  'utf8'
);

describe('Create Post find-slot', () => {
  it("opens on the workspace's next free posting-time slot, as upstream does", () => {
    assert.match(
      controller,
      /@Get\('\/find-slot'\)\s*async findSlot\(@GetOrgFromRequest\(\) org: Organization\) \{\s*return \{ date: await this\._postsService\.findFreeDateTime\(org\.id\) \};/
    );
    assert.doesNotMatch(controller, /findSoonDateTime/);
    assert.doesNotMatch(service, /findSoonDateTime|soonWindow/);
  });

  it('keeps per-channel slots on the postingTimes grid', () => {
    assert.match(controller, /findFreeDateTime\(org\.id, id\)/);
  });
});

describe('changeDate does not publish drafts', () => {
  it('forces action update when the row is still a draft', () => {
    assert.match(
      service,
      /if \(getPostById\?\.state === 'DRAFT'\) \{\s*action = 'update';/s
    );
  });

  it('starts Temporal after a schedule, or to re-arm a queued post (change.date.spec.ts)', () => {
    assert.match(
      service,
      /action === 'schedule' \|\|\s*\(queued && newDate\?\.state === 'QUEUE' && !newDate\.deletedAt\)/
    );
    assert.match(service, /path: 'changeDate'/);
  });
});

describe('Stop repeating a published post', () => {
  const repository = readFileSync(
    fileURLToPath(
      new URL(
        '../../../../../libraries/nestjs-libraries/src/database/prisma/posts/posts.repository.ts',
        import.meta.url
      )
    ),
    'utf8'
  );
  const stopRepeat = service.slice(
    service.indexOf('async stopRepeat('),
    service.indexOf('async deletePostsByGroups(')
  );

  it('is a route of its own, scoped to the organization', () => {
    assert.match(controller, /@Delete\('\/:group\/repeat'\)/);
    assert.match(controller, /stopRepeat\(org\.id, group\)/);
  });

  it('only stops a published post, so a first publish is never cancelled', () => {
    assert.match(stopRepeat, /post\.state !== 'PUBLISHED'/);
  });

  it('clears the interval before it ends the runs still waiting', () => {
    const clear = stopRepeat.indexOf('this._postRepository.stopRepeat(');
    const end = stopRepeat.indexOf('this.terminatePostWorkflows(post.id)');
    assert.ok(clear > -1 && end > -1);
    assert.ok(clear < end);
  });

  it('clears every row of the group in this organization', () => {
    const block = repository.slice(
      repository.indexOf('stopRepeat(orgId: string, group: string)'),
      repository.indexOf('getPostsByGroup(orgId: string, group: string)')
    );
    assert.match(block, /updateMany\(/);
    assert.match(block, /organizationId: orgId/);
    assert.match(block, /intervalInDays: null/);
  });
});

describe('The older AI features and credits', () => {
  it('refuses the AI post generator before its stream starts', () => {
    const generator = controller.slice(
      controller.indexOf("@Post('/generator')"),
      controller.indexOf("@Delete('/:group')")
    );
    const check = generator.indexOf(
      'await this._agentGraphService.assertCredits(org.id, body);'
    );
    assert.ok(check > -1);
    assert.ok(check < generator.indexOf('res.setHeader('));
    assert.ok(check < generator.indexOf('res.write('));
  });

  it('charges separating a post to the organization asking', () => {
    assert.match(
      controller,
      /this\._postsService\.separatePosts\(org\.id, body\.content, body\.len\)/
    );
  });
});

describe('The dashboard routes read posts as they will be saved', () => {
  it('cleans the raw body before validating it, on /valid and on create', () => {
    const calls = controller.match(
      /validatePosts\(\s*org\.id,\s*this\._postsService\.withCleanContent\(rawBody\?\.posts\)\s*\)/g
    );
    assert.equal(calls?.length, 2);
  });

  it('prices the credits quote on cleaned content too', () => {
    assert.match(
      controller,
      /quotePublishCredits\(\s*org\.id,\s*body\.type,\s*this\._postsService\.withCleanContent\(body\.posts\)\s*\)/
    );
  });
});

describe('Search posts by keyword', () => {
  const route = controller.indexOf("@Get('/search')");

  it('is declared before /:id, which would take "search" for a post id', () => {
    const byId = controller.indexOf("@Get('/:id')");
    assert.ok(route > -1 && byId > -1);
    assert.ok(route < byId);
  });

  it('is rate limited and scoped to the organization', () => {
    assert.match(
      controller,
      /@UseGuards\(ThrottlerRealIpGuard\)\s*@Throttle\(\{ default: \{ limit: \d+, ttl: \d+ \} \}\)\s*@Get\('\/search'\)/
    );
    assert.match(
      controller.slice(route, controller.indexOf('}', route)),
      /searchPosts\(org\.id, query\)/
    );
  });
});
