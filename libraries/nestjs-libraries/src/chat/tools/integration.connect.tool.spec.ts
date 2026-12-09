import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IntegrationConnectTool } from './integration.connect.tool.ts';

const providers: Record<string, Record<string, unknown>> = {
  facebook: { isBetweenSteps: true, multiAdd: true },
  linkedin: { isBetweenSteps: false },
  youtube: { isBetweenSteps: true },
};

const tool = (createConnectLink: (...args: any[]) => Promise<unknown>) =>
  new IntegrationConnectTool(
    { createConnectLink } as any,
    {
      getLinkableSocialsIntegrations: () => Object.keys(providers),
      getSocialIntegration: (name: string) => providers[name],
    } as any
  ).run() as any;

const context = () => {
  const values = new Map([['organization', JSON.stringify({ id: 'org-1' })]]);
  return {
    requestContext: {
      get: (key: string) => values.get(key),
      set: (key: string, value: string) => values.set(key, value),
    },
  };
};

describe('the MCP connect tool', () => {
  it('names the linkable platforms with a page picker, and how to pick several there', () => {
    const { description } = tool(async () => ({}));

    assert.match(description, /Some platforms \(facebook, youtube\) list/);
    // several only where the provider takes them (multiAdd)
    assert.match(description, /On facebook, set allowMultiple to true/);
    assert.match(description, /The other platforms add one per sign-in/);
    assert.doesNotMatch(description, /postiz/i);
  });

  it('makes a link that allows several pages only when asked', async () => {
    const calls: any[][] = [];
    const connect = tool(async (...args: any[]) => {
      calls.push(args);
      return { url: 'https://app.example.com/integrations/connect/x' };
    });

    await connect.execute(
      { platform: 'facebook', allowMultiple: true },
      context()
    );
    await connect.execute({ platform: 'facebook' }, context());

    assert.deepEqual(calls[0].slice(1), ['facebook', undefined, true]);
    assert.deepEqual(calls[1].slice(1), ['facebook', undefined, undefined]);
    assert.deepEqual(calls[0][0], { id: 'org-1' });
  });
});
