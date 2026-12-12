import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';

// As in integration.schedule.post.spec.ts: tsx follows tsconfig's mapping of
// `file-type` and `mime` to their declarations, so the code the providers
// import is pointed at the packages' own entries. On a Node without
// registerHooks the spec is skipped rather than failed.
const entries: Record<string, string> = {
  'file-type': '../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../node_modules/mime/dist/src/index.js',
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

let IntegrationValidationTool: any;
before(async () => {
  if (canLoad) {
    ({ IntegrationValidationTool } = await import(
      './integration.validation.tool.ts'
    ));
  }
});

const contextFor = (organizationId: string) => {
  const values = new Map([
    ['organization', JSON.stringify({ id: organizationId })],
  ]);
  return {
    requestContext: {
      get: (key: string) => values.get(key),
      set: (key: string, value: string) => values.set(key, value),
    },
  };
};

// The "Verified" entry X's authenticate keeps on the channel
const xChannel = (verified: Record<string, unknown>) => ({
  id: 'int-x',
  providerIdentifier: 'x',
  additionalSettings: JSON.stringify([{ title: 'Verified', ...verified }]),
});

// The limit integrationSchedulePostTool holds a post to comes from the
// channel's stored X Verified flag; integrationSchema answered with the
// agent's guess (isPremium) instead, so a draft written to its maxLength
// could be refused when it was scheduled.
describe('integrationSchema and the character limit', { skip: !canLoad }, () => {
  const schema = async (
    input: Record<string, unknown>,
    channel: Record<string, unknown> | null = null
  ) => {
    const asked: [string, string][] = [];
    const run = new IntegrationValidationTool(
      {
        getAllTools: () => ({ x: [] }),
        getAllRulesDescription: () => ({ x: 'X rules' }),
      } as any,
      {
        getIntegrationByIdNotDeleted: async (org: string, id: string) => {
          asked.push([org, id]);
          return channel;
        },
      } as any
    ).run() as any;
    const result = await run.execute(input, contextFor('org-1'));
    return { result, asked };
  };

  it('takes the limit of the channel it is given, whatever isPremium says', async () => {
    const premium = xChannel({ value: true, subscriptionType: 'Premium' });
    const none = xChannel({ value: false, subscriptionType: 'None' });

    const longer = await schema({ platform: 'x', integrationId: 'int-x' }, premium);
    assert.equal(longer.result.output.maxLength, 25000);
    assert.deepEqual(longer.asked, [['org-1', 'int-x']]);

    const guessed = await schema(
      { platform: 'x', integrationId: 'int-x', isPremium: true },
      none
    );
    assert.equal(guessed.result.output.maxLength, 280);
  });

  it('takes the network of the channel it is given', async () => {
    const { result } = await schema(
      { platform: 'linkedin', integrationId: 'int-x' },
      xChannel({ value: false, subscriptionType: 'None' })
    );
    assert.equal(result.output.rules, 'X rules');
    assert.equal(result.output.maxLength, 280);
  });

  // Calls written before integrationId existed still validate and answer as
  // they did
  it('keeps answering a call with a platform and isPremium only', async () => {
    for (const [isPremium, maxLength] of [
      [true, 25000],
      [false, 280],
    ] as const) {
      const { result, asked } = await schema({ platform: 'x', isPremium });
      assert.equal(result.output.maxLength, maxLength);
      assert.deepEqual(asked, []);
    }
  });

  it('says a channel it cannot find is not found', async () => {
    await assert.rejects(
      schema({ platform: 'x', integrationId: 'int-gone' }, null),
      /^Error: Integration not found, use integrationList to get a valid integration id$/
    );
  });
});
