import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { RevenueCatProvider } from './revenuecat.provider.ts';

describe('the RevenueCat webhook', () => {
  const saved = process.env.REVENUECAT_WEBHOOK_SECRET;
  after(() => {
    if (saved === undefined) {
      delete process.env.REVENUECAT_WEBHOOK_SECRET;
    } else {
      process.env.REVENUECAT_WEBHOOK_SECRET = saved;
    }
  });

  const body = Buffer.from(JSON.stringify({ event: { type: 'TEST' } }));
  const status = (authorization: unknown) => {
    try {
      new RevenueCatProvider({} as any, {} as any).validateWebhook(body, {
        authorization: authorization as string,
      });
      return 200;
    } catch (err: any) {
      return err.getStatus();
    }
  };

  it('takes only the configured authorization, and only as a string', () => {
    process.env.REVENUECAT_WEBHOOK_SECRET = 'Bearer rc-secret';
    assert.equal(status('Bearer rc-secret'), 200);
    for (const wrong of [
      'Bearer rc-secreT',
      'Bearer rc-secre',
      '',
      undefined,
      ['Bearer rc-secret'],
    ]) {
      assert.equal(status(wrong), 401, String(wrong));
    }
  });

  it('takes nothing while no secret is configured', () => {
    delete process.env.REVENUECAT_WEBHOOK_SECRET;
    assert.equal(status(''), 401);
    assert.equal(status(undefined), 401);
  });
});
