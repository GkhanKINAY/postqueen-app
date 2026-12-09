import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { isTrialFeatureLocksEnabled } from './trial.feature.locks.ts';

describe('Trial feature locks switch', () => {
  const previous = process.env.TRIAL_FEATURE_LOCKS;
  afterEach(() => {
    if (previous === undefined) {
      delete process.env.TRIAL_FEATURE_LOCKS;
    } else {
      process.env.TRIAL_FEATURE_LOCKS = previous;
    }
  });

  // The trial is the whole product unless somebody asks for the locks.
  it('is off when unset or anything but true', () => {
    delete process.env.TRIAL_FEATURE_LOCKS;
    assert.equal(isTrialFeatureLocksEnabled(), false);
    for (const value of ['', 'false', '0', 'TRUE ', 'yes']) {
      process.env.TRIAL_FEATURE_LOCKS = value;
      assert.equal(isTrialFeatureLocksEnabled(), false, value);
    }
  });

  it('is on with true', () => {
    process.env.TRIAL_FEATURE_LOCKS = 'true';
    assert.equal(isTrialFeatureLocksEnabled(), true);
  });
});
