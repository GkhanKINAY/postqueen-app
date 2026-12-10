import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  checkoutConversion,
  isGoogleAdsId,
  normalizeGoogleEmail,
  sha256Hex,
} from './gtm.component.tsx';

const nodeSha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

describe("the email Google's enhanced conversions match", () => {
  it('is trimmed and lowercased', () => {
    assert.equal(
      normalizeGoogleEmail('  Jane.Doe@Example.COM '),
      'jane.doe@example.com',
    );
  });

  it('loses the dots before the @ of a gmail.com or googlemail.com address only', () => {
    assert.equal(
      normalizeGoogleEmail('Jane.Doe@gmail.com'),
      'janedoe@gmail.com',
    );
    assert.equal(
      normalizeGoogleEmail('j.a.n.e@GoogleMail.com'),
      'jane@googlemail.com',
    );
    assert.equal(
      normalizeGoogleEmail('jane.doe@gmail.com.example.org'),
      'jane.doe@gmail.com.example.org',
    );
    assert.equal(
      normalizeGoogleEmail('jane+ads@gmail.com'),
      'jane+ads@gmail.com',
    );
  });

  it('is nothing for what is not an address', () => {
    for (const value of ['', undefined, null, 'jane', '@gmail.com']) {
      assert.equal(normalizeGoogleEmail(value), '', String(value));
    }
  });

  it('is sent as its SHA-256 in lowercase hex', async () => {
    // Fixed vectors, so a change of the hashing shows even if both sides
    // moved: sha256("test@example.com") and sha256("janedoe@gmail.com").
    assert.equal(
      await sha256Hex('test@example.com'),
      '973dfe463ec85785f5f95af5ba3906eedb2d931c24e69824a89ea65dba4e813b',
    );
    for (const raw of ['Jane.Doe@gmail.com', ' ünïcode@exämple.de ']) {
      const normalized = normalizeGoogleEmail(raw);
      assert.equal(await sha256Hex(normalized), nodeSha256(normalized));
    }
    assert.equal(
      await sha256Hex(normalizeGoogleEmail('Jane.Doe@gmail.com')),
      nodeSha256('janedoe@gmail.com'),
    );
  });
});

describe('the Google Ads conversions', () => {
  it('need the Ads account id (AW-), not a container or GA4 id', () => {
    assert.equal(isGoogleAdsId('AW-123456789'), true);
    assert.equal(isGoogleAdsId(' AW-123456789 '), true);
    for (const id of [
      'GTM-ABC123',
      'G-ABC123',
      'AW-',
      'aw-123',
      '',
      undefined,
    ]) {
      assert.equal(isGoogleAdsId(id), false, String(id));
    }
  });

  it('follow what the payment returned with', () => {
    const at = (query: string) =>
      checkoutConversion(new URLSearchParams(query));
    assert.equal(at('onboarding=true&trialStart=true&check=abc'), 'trial');
    assert.equal(at('onboarding=true&trialStart=false&check=abc'), 'subscribe');
    assert.equal(at('credits=purchased'), 'purchase');
    assert.equal(at('trialStart=false'), undefined);
    assert.equal(at('onboarding=true'), undefined);
  });
});
