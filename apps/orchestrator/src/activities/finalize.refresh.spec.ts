import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PostActivity } from './post.activity.ts';
import {
  BadBody,
  RefreshToken,
  SIGN_IN_NOT_ANSWERED,
} from '../../../../libraries/nestjs-libraries/src/integrations/social.abstract.ts';

/**
 * A provider with refreshRepeat (LinkedIn) is refused on its one mutating
 * call when the token expired, so nothing was created: finalizePost refreshes
 * the token and repeats the call itself. Going back to the workflow instead
 * made checkPostStatus find the confirmed attempt and stop with "may have
 * already published" for a post that never existed.
 */
const integration = {
  id: 'i1',
  organizationId: 'org-1',
  providerIdentifier: 'linkedin',
  token: 'old',
  refreshToken: 'r1',
} as any;

const expired = () =>
  new RefreshToken('linkedin', '{}', '{}', 'The access token expired');

// `waits` answers whether a failed renewal left the channel waiting for its
// person (flagged, between steps or removed): a refused renewal does, one the
// network did not answer does not.
const activity = (
  provider: Record<string, unknown>,
  refresh: () => Promise<unknown>,
  calls: unknown[][],
  waits: () => Promise<boolean> = async () => true
) =>
  new (PostActivity as any)(
    {},
    {},
    { getSocialIntegration: () => provider },
    {
      alertOwner: async () => undefined,
      waitsForReconnect: async (org: string, id: string) => {
        calls.push(['waits', org, id]);
        return waits();
      },
    },
    {
      refresh: async (row: unknown, cause: string) => {
        calls.push(['refresh', (row as any).token, cause]);
        return refresh();
      },
    },
    {},
    {},
    {}
  );

describe('finalizePost after an expired token', () => {
  it('refreshes and repeats the call once, with the new token', async () => {
    const calls: unknown[][] = [];
    const provider = {
      refreshRepeat: true,
      finalizePost: async (token: string, _pending: unknown, row: any) => {
        calls.push(['finalize', token, row.refreshToken]);
        if (token === 'old') {
          throw expired();
        }
        return { status: 'completed', postId: 'urn:1' };
      },
    };
    const result = await activity(
      provider,
      async () => ({ accessToken: 'new', refreshToken: 'r2' }),
      calls
    ).finalizePost(integration, { attempting: true, confirmed: true });

    assert.deepEqual(result, { status: 'completed', postId: 'urn:1' });
    assert.deepEqual(calls, [
      ['finalize', 'old', 'r1'],
      ['refresh', 'old', 'The access token expired'],
      ['finalize', 'new', 'r2'],
    ]);
  });

  it('hands the refusal to the workflow when the token cannot be refreshed', async () => {
    const calls: unknown[][] = [];
    const provider = {
      refreshRepeat: true,
      finalizePost: async () => {
        throw expired();
      },
    };
    // refused: the refresh flagged the channel and asked for a reconnect
    await assert.rejects(
      activity(provider, async () => false, calls).finalizePost(integration, {}),
      RefreshToken
    );
    assert.deepEqual(calls, [
      ['refresh', 'old', 'The access token expired'],
      ['waits', 'org-1', 'i1'],
    ]);

    // a refresh that threw: the workflow's own refresh sets the channel
    // between steps, as before
    const thrown: unknown[][] = [];
    await assert.rejects(
      activity(
        provider,
        async () => {
          throw new Error('refresh failed');
        },
        thrown,
        async () => false
      ).finalizePost(integration, {}),
      RefreshToken
    );
    assert.deepEqual(thrown, [['refresh', 'old', 'The access token expired']]);

    // the channel could not be read: as before
    await assert.rejects(
      activity(provider, async () => false, [], async () => {
        throw new Error('database unavailable');
      }).finalizePost(integration, {}),
      RefreshToken
    );
  });

  // X's token endpoint did not answer (RefreshUnavailable): nothing flagged
  // the channel, and the refusal proves X created nothing. Handed to the
  // frozen workflow as a refresh_token, it renewed again and either ended the
  // post as unconfirmed with "reconnect your account", or, when that renewal
  // worked, went back to checkPostStatus, which found the confirmed attempt
  // and said "may have already published". As a refusal it takes the
  // workflow's bad-body branch, which renews nothing and checks nothing.
  it('fails with our own line when the network did not answer the renewal', async () => {
    const calls: unknown[][] = [];
    const provider = {
      refreshRepeat: true,
      finalizePost: async (token: string) => {
        calls.push(['finalize', token]);
        throw expired();
      },
    };
    // X answers again a moment later, as in the release check: that renewal
    // is not asked for
    let renewals = 0;
    const refresh = async () =>
      renewals++ ? { accessToken: 'new', refreshToken: 'r2' } : false;
    await assert.rejects(
      activity(provider, refresh, calls, async () => false).finalizePost(
        { ...integration, providerIdentifier: 'x' },
        { attempting: true, confirmed: true }
      ),
      (err: unknown) => {
        assert.ok(err instanceof BadBody);
        assert.equal((err as BadBody).type, 'bad_body');
        assert.equal((err as BadBody).message, SIGN_IN_NOT_ANSWERED);
        assert.equal((err as any).details[0].identifier, 'x');
        return true;
      }
    );
    // created once, renewed once, never repeated with the old token
    assert.deepEqual(calls, [
      ['finalize', 'old'],
      ['refresh', 'old', 'The access token expired'],
      ['waits', 'org-1', 'i1'],
    ]);
  });

  // Every post workflow that calls finalizePost (v1.0.7 to v1.0.12) is on
  // main and cannot change: what the fix above relies on is that each renews
  // only after a refresh_token failure, and ends a refusal at once.
  for (const version of ['7', '8', '9', '10', '11', '12']) {
    it(`is a failure post.workflow v1.0.${version} does not renew after`, () => {
      const workflow = readFileSync(
        fileURLToPath(
          new URL(
            `../workflows/post-workflows/post.workflow.v1.0.${version}.ts`,
            import.meta.url
          )
        ),
        'utf8'
      );
      const renewals = [...workflow.matchAll(/refreshTokenWithCause\(/g)];
      const renews = workflow.indexOf("if (cause?.type === 'refresh_token') {");
      const refusal = workflow.indexOf("if (cause?.type === 'bad_body') {");
      assert.equal(renewals.length, 1);
      assert.ok(renews > 0 && renewals[0].index! > renews);
      assert.ok(renewals[0].index! < refusal);
      assert.match(
        workflow.slice(refusal, refusal + 100),
        /return \{ type: 'bad-body'/
      );
    });
  }

  it('leaves every other provider and error to the workflow', async () => {
    const calls: unknown[][] = [];
    await assert.rejects(
      activity(
        {
          finalizePost: async () => {
            throw expired();
          },
        },
        async () => ({ accessToken: 'new' }),
        calls
      ).finalizePost(integration, {}),
      RefreshToken
    );
    await assert.rejects(
      activity(
        {
          refreshRepeat: true,
          finalizePost: async () => {
            throw new BadBody('linkedin', '{}', '{}', 'refused');
          },
        },
        async () => ({ accessToken: 'new' }),
        calls
      ).finalizePost(integration, {}),
      BadBody
    );
    assert.deepEqual(calls, []);
  });
});
