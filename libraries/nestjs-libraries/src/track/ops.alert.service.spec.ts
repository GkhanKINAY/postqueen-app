import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { OpsAlertService } from './ops.alert.service.ts';
import { ioRedis } from '../redis/redis.service.ts';

describe('OpsAlertService', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.SLACK_ALERT_WEBHOOK_URL;
  });

  it('does nothing without a webhook', async () => {
    globalThis.fetch = (async () => {
      throw new Error('should not be called');
    }) as any;
    assert.equal(await new OpsAlertService().alert('x'), false);
  });

  it('posts in the shape the host alerts use', async () => {
    process.env.SLACK_ALERT_WEBHOOK_URL = 'https://hooks.slack.invalid/x';
    let sent: any;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return new Response('ok');
    }) as any;
    assert.equal(await new OpsAlertService().alert('TikTok: 150'), true);
    assert.deepEqual(sent, { text: ':warning: [PostQueen] TikTok: 150' });
  });

  it('reads what Slack answered instead of trusting the request', async () => {
    process.env.SLACK_ALERT_WEBHOOK_URL = 'https://hooks.slack.invalid/x';
    globalThis.fetch = (async () =>
      new Response('channel_not_found', { status: 404 })) as any;
    assert.equal(await new OpsAlertService().alert('x'), false);
  });

  it('never throws when Slack cannot be reached', async () => {
    process.env.SLACK_ALERT_WEBHOOK_URL = 'https://hooks.slack.invalid/x';
    globalThis.fetch = (async () => {
      throw new Error('ECONNRESET');
    }) as any;
    assert.equal(await new OpsAlertService().alert('x'), false);
  });
});

describe('OpsAlertService.alertOnce', () => {
  const realFetch = globalThis.fetch;
  const realSet = ioRedis.set;
  afterEach(() => {
    globalThis.fetch = realFetch;
    (ioRedis as any).set = realSet;
    delete process.env.SLACK_ALERT_WEBHOOK_URL;
  });

  it('sends a warning once while its key is held, across instances', async () => {
    process.env.SLACK_ALERT_WEBHOOK_URL = 'https://hooks.slack.invalid/x';
    const held = new Map<string, unknown[]>();
    (ioRedis as any).set = async (key: string, _value: string, ...args: unknown[]) => {
      if (args.includes('NX') && held.has(key)) {
        return null;
      }
      held.set(key, args);
      return 'OK';
    };
    let sent = 0;
    globalThis.fetch = (async () => {
      sent++;
      return new Response('ok');
    }) as any;

    assert.equal(await new OpsAlertService().alertOnce('x-balance', 3600, 'X: empty'), true);
    assert.equal(await new OpsAlertService().alertOnce('x-balance', 3600, 'X: empty'), false);
    assert.equal(sent, 1);
    assert.deepEqual(held.get('ops-alert:x-balance'), ['EX', 3600, 'NX']);
  });

  it('sends it anyway when Redis cannot answer, and claims nothing without a webhook', async () => {
    (ioRedis as any).set = async () => {
      throw new Error('Redis is down');
    };
    assert.equal(await new OpsAlertService().alertOnce('k', 60, 'x'), false);

    process.env.SLACK_ALERT_WEBHOOK_URL = 'https://hooks.slack.invalid/x';
    globalThis.fetch = (async () => new Response('ok')) as any;
    assert.equal(await new OpsAlertService().alertOnce('k', 60, 'x'), true);
  });

  it('warns once an hour about an AI vendor refusing our own account, and about nothing else', async () => {
    const { AiVendorError } = await import('../openai/generation.error.ts');
    const service = new OpsAlertService();
    const alerts: unknown[][] = [];
    service.alertOnce = async (...args: [string, number, string]) => {
      alerts.push(args);
      return true;
    };
    service.alertAiVendorOutage(new AiVendorError('fal', 401, 'fal 401: bad key'));
    service.alertAiVendorOutage(new Error('fal 422: prompt refused'));
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0][0], 'ai-vendor:fal:401');
    assert.equal(alerts[0][1], 3600);
    assert.match(String(alerts[0][2]), /^fal refused PostQueen's own account/);
  });
});
