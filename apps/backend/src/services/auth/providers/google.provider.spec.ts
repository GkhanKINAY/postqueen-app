import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { google } from 'googleapis';
import { GoogleProvider } from './google.provider.ts';

/**
 * Google's userinfo says whether Google verified the address
 * (`verified_email`), and the address "shouldn't" be what an account is
 * linked on otherwise. Only a verified one links a sign-in to an account by
 * its address.
 */

const realOauth2 = google.oauth2;
const answer = (data: Record<string, unknown>) => {
  (google as any).oauth2 = () => ({
    userinfo: { get: async () => ({ data }) },
  });
};
afterEach(() => {
  (google as any).oauth2 = realOauth2;
});

describe('GoogleProvider.getUser', () => {
  it('passes on whether Google verified the address', async () => {
    answer({ id: 'g-1', email: 'ada@example.com', verified_email: true });
    assert.deepEqual(await new GoogleProvider().getUser('token'), {
      id: 'g-1',
      email: 'ada@example.com',
      emailVerified: true,
    });

    for (const verified_email of [false, null, undefined]) {
      answer({ id: 'g-1', email: 'ada@example.com', verified_email });
      assert.equal(
        (await new GoogleProvider().getUser('token')).emailVerified,
        false,
        String(verified_email)
      );
    }
  });
});
