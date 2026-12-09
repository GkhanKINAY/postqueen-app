import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { PostActivity } from './post.activity.ts';

/**
 * A channel that never picked its page can have `inBetweenSteps` off (a token
 * renewal writes it), while the Channels page still shows it unfinished. The
 * post list hands the workflow that channel as in between steps, so its
 * pre-flight check fails the post with the "unfinished" notice before
 * anything is sent or charged.
 */
describe('the posts a run publishes, on a channel without its page', () => {
  const KEYS = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'];
  const previous = Object.fromEntries(
    KEYS.map((key) => [key, process.env[key]])
  );
  // billing off: no subscription is asked for
  beforeEach(() => KEYS.forEach((key) => delete process.env[key]));
  afterEach(() => {
    for (const key of KEYS) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  });

  const activityFor = (integration: Record<string, unknown>) => {
    const asked: unknown[][] = [];
    const activity = Object.create(PostActivity.prototype);
    const root = {
      id: 'post-1',
      parentPostId: null,
      deletedAt: null,
      publishDate: new Date('2026-12-10T10:00:00Z'),
      intervalInDays: null,
      integration: {
        id: 'int-1',
        providerIdentifier: 'facebook',
        internalId: 'login-1',
        rootInternalId: 'login-1',
        inBetweenSteps: false,
        ...integration,
      },
    };
    Object.assign(activity, {
      _postService: {
        getPostsRecursively: async () => [root, { id: 'comment-1' }],
        getPostById: async () => root,
      },
      _integrationManager: {
        getSocialIntegration: (identifier: string) => ({
          identifier,
          pageRequiredToPost: true,
        }),
      },
      // the Channels page's own rule: still holding the login id
      _integrationService: {
        needsPageSelection: (channel: any, provider: any) => {
          asked.push([channel.id, provider.identifier]);
          return (
            channel.inBetweenSteps ||
            (provider.pageRequiredToPost &&
              channel.internalId === channel.rootInternalId)
          );
        },
      },
    });
    return { activity, asked };
  };

  it('hands it over as in between steps, to the list and to the first read', async () => {
    const { activity, asked } = activityFor({});
    const [root, comment] = await activity.getPostsList('org-1', 'post-1');
    assert.equal(root.integration.inBetweenSteps, true);
    assert.deepEqual(comment, { id: 'comment-1' });
    assert.deepEqual(asked, [['int-1', 'facebook']]);

    const first = await activity.getPost('org-1', 'post-1');
    assert.equal(first.integration.inBetweenSteps, true);
  });

  it('leaves a channel that picked its page as it is', async () => {
    const { activity } = activityFor({ internalId: 'page-1' });
    const [root] = await activity.getPostsList('org-1', 'post-1');
    assert.equal(root.integration.inBetweenSteps, false);
  });
});
