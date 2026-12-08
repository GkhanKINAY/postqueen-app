import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  isReviewAskEnabled,
  reviewAskPlatform,
  reviewAskUrl,
} from './review.ask.enabled.ts';
import { ConfigurationChecker } from '../configuration/configuration.checker.ts';

const previous = process.env.REVIEW_ASK_URL;

describe('REVIEW_ASK_URL', () => {
  beforeEach(() => {
    delete process.env.REVIEW_ASK_URL;
  });
  afterEach(() => {
    if (previous === undefined) {
      delete process.env.REVIEW_ASK_URL;
    } else {
      process.env.REVIEW_ASK_URL = previous;
    }
  });

  it('is off unless set', () => {
    assert.equal(reviewAskUrl(), undefined);
    assert.equal(isReviewAskEnabled(), false);
    process.env.REVIEW_ASK_URL = '  ';
    assert.equal(isReviewAskEnabled(), false);
  });

  it('is on for an https address', () => {
    process.env.REVIEW_ASK_URL =
      ' https://www.trustpilot.com/review/example.com ';
    assert.equal(
      reviewAskUrl(),
      'https://www.trustpilot.com/review/example.com',
    );
    assert.equal(isReviewAskEnabled(), true);
  });

  it('is off for anything else', () => {
    for (const value of [
      'http://www.trustpilot.com/review/example.com',
      'javascript:alert(1)',
      'www.trustpilot.com/review/example.com',
      'https://user:pass@www.trustpilot.com/review/example.com',
      'https://',
    ]) {
      process.env.REVIEW_ASK_URL = value;
      assert.equal(isReviewAskEnabled(), false, value);
    }
  });

  it('names the review sites it knows by their host', () => {
    assert.equal(
      reviewAskPlatform('https://www.trustpilot.com/evaluate/x'),
      'Trustpilot',
    );
    assert.equal(
      reviewAskPlatform('https://uk.trustpilot.com/review/x'),
      'Trustpilot',
    );
    assert.equal(
      reviewAskPlatform('https://www.g2.com/products/x/reviews'),
      'G2',
    );
    assert.equal(
      reviewAskPlatform('https://www.capterra.co.uk/p/1/x'),
      'Capterra',
    );
    assert.equal(
      reviewAskPlatform('https://www.producthunt.com/products/x'),
      'Product Hunt',
    );
    assert.equal(reviewAskPlatform('https://reviews.example.org/x'), null);
  });

  it('is reported once by the configuration check when set but unusable', () => {
    const check = (env: Record<string, string>) => {
      const checker = new ConfigurationChecker();
      checker.cfg = env;
      checker.checkReviewAskUrl();
      return checker.getIssues();
    };
    assert.deepEqual(check({}), []);
    assert.deepEqual(check({ REVIEW_ASK_URL: 'https://www.g2.com/x' }), []);
    assert.deepEqual(check({ REVIEW_ASK_URL: 'http://www.g2.com/x' }), [
      'REVIEW_ASK_URL is not an https URL, so the review ask stays off.',
    ]);
  });
});
