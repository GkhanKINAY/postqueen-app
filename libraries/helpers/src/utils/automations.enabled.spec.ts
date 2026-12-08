import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  automationsEnabled,
  automationWebhooksEnabled,
} from './automations.enabled.ts';

const KEYS = ['AUTOMATIONS_VERIFY_TOKEN', 'AUTOMATIONS_WEBHOOKS_ONLY'];

describe('Comment automations switch', () => {
  const previous = Object.fromEntries(
    KEYS.map((key) => [key, process.env[key]]),
  );

  beforeEach(() => {
    for (const key of KEYS) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of KEYS) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  });

  it('is off, webhooks included, without a verify token', () => {
    assert.equal(automationWebhooksEnabled(), false);
    assert.equal(automationsEnabled(), false);
    process.env.AUTOMATIONS_WEBHOOKS_ONLY = 'false';
    assert.equal(automationsEnabled(), false);
  });

  it('is on with a verify token and nothing else', () => {
    process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify';
    assert.equal(automationWebhooksEnabled(), true);
    assert.equal(automationsEnabled(), true);
    for (const off of ['', 'false', 'FALSE', ' 0 ']) {
      process.env.AUTOMATIONS_WEBHOOKS_ONLY = off;
      assert.equal(automationsEnabled(), true, JSON.stringify(off));
    }
  });

  // A typo must never make every connect ask for permissions Meta has not
  // approved yet: anything but empty, "false" or "0" means webhooks only.
  it('answers only the webhooks for any other webhooks-only value', () => {
    process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify';
    for (const on of ['true', '1', 'yes', 'ture', 'on']) {
      process.env.AUTOMATIONS_WEBHOOKS_ONLY = on;
      assert.equal(automationWebhooksEnabled(), true, on);
      assert.equal(automationsEnabled(), false, on);
    }
  });
});
