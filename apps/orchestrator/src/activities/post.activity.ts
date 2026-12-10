import { HttpException, Injectable } from '@nestjs/common';
import {
  Activity,
  ActivityMethod,
  TemporalService,
} from 'nestjs-temporal-core';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import {
  NotificationService,
  NotificationType,
} from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { Integration, Post, State } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import {
  publishedText,
  stripHtmlValidation,
} from '@gitroom/helpers/utils/strip.html.validation';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { AuthTokenDetails } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { timer } from '@gitroom/helpers/utils/timer';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { WebhooksService } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { Context } from '@temporalio/activity';
import { TypedSearchAttributes } from '@temporalio/common';
import { WorkflowNotFoundError } from '@temporalio/client';
import {
  organizationId,
  postId as postIdSearchParam,
} from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import {
  setHeartbeatDetails,
  withHeartbeat,
} from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import {
  BadBody,
  Disconnect,
  OWN_FAILURE_MESSAGES,
  PublishedWithError,
  RefreshToken,
  SIGN_IN_NOT_ANSWERED,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import {
  extractPostErrorMessage,
  INTERNAL_FAILURE_RETRYING,
  isUnconfirmedPostError,
  UNCONFIRMED_POST_ERRORS,
} from '@gitroom/helpers/utils/post.error.message';
import { publishNoticeReleaseUrl } from '@gitroom/helpers/utils/post.publish.notice';
import {
  EmailContent,
  EmailLink,
  EmailRow,
} from '@gitroom/nestjs-libraries/emails/email.content';
import { capitalize } from 'lodash';

/** What happened to a post, as post.workflow v1.0.12 and up reports it. */
export type PublishingNotice =
  | 'published'
  | 'processing'
  | 'no_comments'
  | 'reconnect'
  | 'disabled'
  | 'unfinished'
  | 'unconfirmed'
  | 'unconfirmed_comment'
  | 'bad_body'
  | 'bad_body_comment';

/**
 * Notices about the channel rather than the post: every post due on it says
 * the same thing. A channel turned off with three posts a day still scheduled
 * sent three emails a day until it was turned back on, so each goes out once
 * a day per channel; the calendar still marks every post that failed.
 *
 * They are emailed at once, not with the hourly summary: they are the
 * channel status emails a person can turn off (sendInfoEmails), which the
 * frozen digest workflow cannot read.
 */
const CHANNEL_NOTICES: PublishingNotice[] = ['reconnect', 'disabled', 'unfinished'];
const CHANNEL_NOTICE_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * Written to `Post.error` when a scheduled post could not run because the org
 * has no active subscription. Deliberately not 'No Post': that string is a
 * silence sentinel, and it is what the frozen workflow writes for this case.
 * Rendered into the calendar tooltip, so it reads as a sentence fragment.
 */
const LAPSED_SUBSCRIPTION = 'Subscription required';
// What the publish run throws (as BadBody) when the plan lapsed before it
// reached the network; changeState turns it into the lapsed case above.
const LAPSED_PUBLISH =
  'Your PostQueen subscription is not active. Renew it in Billing, then schedule the post again.';

// Failures that never reached the network: the credits set aside to publish
// the item and the rest of its thread go back (all of the post's, when the
// run failed before reading its thread). A refusal by the network
// (bad_body) is the other case. An outcome nobody knows (a timeout, an
// interrupted run, a token that failed while checking a post the network
// had accepted) keeps them.
const NEVER_PUBLISHED = [
  'Refresh channel needed',
  'Channel disabled',
  'Channel setup not finished',
  'No Post',
  LAPSED_SUBSCRIPTION,
  'This channel cannot post comments',
];

// Shown in place of a bug's or a broken HTTP call's own text ("Cannot read
// properties of undefined", or "fetch failed" when the network could not be
// reached), which tells the user nothing and is not the network's answer.
// Neutral on whose side it was, since an outage reads the same. The Errors
// row keeps the raw text. Temporal turns an unclassified error into an
// ApplicationFailure typed by its class name.
const INTERNAL_FAILURE =
  'Something went wrong while sending this post, so it was not published. Try again in a few minutes, and contact support if it keeps happening.';
// The same, while the run is still publishing again (see
// ENDS_WITHOUT_ITS_OWN_NOTICE), is INTERNAL_FAILURE_RETRYING: the post shows
// as failed on the calendar meanwhile, and "try again" would have its owner
// post it a second time while the next attempt may already be putting it
// live. PostsService reads it too, to keep such a post where it is while
// Temporal cannot say whether the run is still going.
const RAW_ERRORS = [
  'TypeError',
  'SyntaxError',
  'ReferenceError',
  'RangeError',
  'AxiosError',
];

// These run after the network accepted the post, so a token that fails in
// them leaves the outcome unknown rather than unpublished.
const AFTER_ACCEPTED = ['checkPostStatus', 'finalizePost'];

// Post workflows v1.0.8 and up publish again after a failure that is neither
// a refusal (bad_body) nor a lost token (refresh_token), writing ERROR on the
// way, and once every attempt has failed they end with markUnconfirmed and its
// own notice. An ERROR such a run writes for any other cause is not the end
// of the post: it may still go out on the next attempt. These are the runs
// that do not: the versions before v1.0.8, and a call made outside a
// workflow. The list is closed, so every later version waits as v1.0.8 does.
const ENDS_WITHOUT_ITS_OWN_NOTICE = [
  '',
  'postWorkflowV101',
  'postWorkflowV102',
  'postWorkflowV103',
  'postWorkflowV104',
  'postWorkflowV105',
  'postWorkflowV106',
  'postWorkflowV107',
];

// Drops fields the workflow and downstream activities never read — biggest wins are `error` (grows per retry) and `childrenPost` (Prisma side-loads it on every recursive row).
function slimPost(post: any) {
  if (!post) return post;
  const {
    error,
    childrenPost,
    tags,
    description,
    title,
    submittedForOrderId,
    submittedForOrganizationId,
    submittedForOrder,
    submittedForOrganization,
    lastMessageId,
    parentPostId,
    approvedSubmitForOrder,
    deletedAt,
    createdAt,
    updatedAt,
    payoutProblems,
    comments,
    errors,
    ...rest
  } = post;
  return rest;
}

// A genuinely missed occurrence (dead workflow) is only recovered by the
// missing-posts sweep, which runs every hour - so anything later than the
// sweep period plus retry margin is a stale anchor, not a missed publish.
const REANCHOR_GRACE_MS = 2 * 60 * 60 * 1000;

// A repeat post keeps its original anchor publishDate forever (updatePost only
// flips the state, the calendar expands occurrences virtually). If the workflow
// gets that raw past date, any (re)start - an accidental edit resetting the
// state to QUEUE, or a missing-posts sweep poke - sleeps 0 and publishes
// instantly, machine-gunning the channel. Roll the returned date forward to the
// next occurrence on the anchor grid instead, so fresh starts wait for the next
// real occurrence. Only for the initial QUEUE run: repeat chain children
// (postNow) run against a PUBLISHED post and must keep publishing immediately.
// Occurrences missed within the grace window still catch up and post.
function reanchorInterval(post: any) {
  if (!post?.intervalInDays || post.state !== State.QUEUE) {
    return post;
  }

  const interval = post.intervalInDays * 24 * 60 * 60 * 1000;
  const late = Date.now() - new Date(post.publishDate).getTime();
  if (late <= REANCHOR_GRACE_MS) {
    return post;
  }

  const next =
    new Date(post.publishDate).getTime() +
    Math.ceil(late / interval) * interval;

  return { ...post, publishDate: new Date(next) };
}

@Injectable()
@Activity()
export class PostActivity {
  constructor(
    private _postService: PostsService,
    private _notificationService: NotificationService,
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _webhookService: WebhooksService,
    private _temporalService: TemporalService,
    private _subscriptionService: SubscriptionService
  ) {}

  @ActivityMethod()
  async getIntegrationById(orgId: string, id: string) {
    return this._integrationService.getIntegrationById(orgId, id);
  }

  @ActivityMethod()
  async searchForMissingThreeHoursPosts() {
    const list = await this._postService.searchForMissingThreeHoursPosts();
    for (const post of list) {
      // the list can be long, the post may have been published since it was loaded
      const current = await this._postService.getPostState(post.id);
      if (current?.state !== 'QUEUE') {
        continue;
      }

      // v1012, matching posts.service.ts. The recovery sweep starting an older
      // version would have quietly reintroduced the duplicate-publish loop on
      // exactly the posts that had already gone wrong once.
      await this._temporalService.client
        .getRawClient()
        .workflow.signalWithStart('postWorkflowV1012', {
          workflowId: `post_${post.id}`,
          taskQueue: 'main',
          signal: 'poke',
          workflowIdConflictPolicy: 'USE_EXISTING',
          signalArgs: [],
          args: [
            {
              taskQueue: post.integration.providerIdentifier
                .split('-')[0]
                .toLowerCase(),
              postId: post.id,
              organizationId: post.organizationId,
            },
          ],
          typedSearchAttributes: new TypedSearchAttributes([
            {
              key: postIdSearchParam,
              value: post.id,
            },
            {
              key: organizationId,
              value: post.organizationId,
            },
          ]),
        });
    }
  }

  // Taken by post workflow v1.0.9 and up before it acts on a post: only the run
  // that holds the claim publishes it or changes its state. `claimant` is
  // "<workflowId>/<runId>". Retrying is safe, the holder gets it again.
  @ActivityMethod()
  async claimPost(
    postId: string,
    claimant: string,
    postNow = false
  ): Promise<'claimed' | 'gone' | 'not-queued' | 'busy' | 'orphaned'> {
    if (await this._postService.claimPost(postId, claimant, postNow)) {
      return 'claimed';
    }

    const post = await this._postService.getPublishClaim(postId);
    if (!post || post.deletedAt) {
      return 'gone';
    }

    // Published, failed or drafted in the meantime: nothing to publish.
    if (!postNow && post.state !== 'QUEUE') {
      return 'not-queued';
    }

    if (!post.publishClaim) {
      // Neither condition that makes the write miss holds any more, so it
      // lost a race with another write. The activity's own retry settles it.
      throw new Error(`Could not claim post ${postId}`);
    }

    // Held by another run. Still going: leave the post to it. Gone — the
    // usual way is an edit terminating it mid-publish — means nobody knows
    // whether it reached the platform, which the workflow reports instead of
    // publishing a second time.
    const [workflowId, runId] = post.publishClaim.split('/');
    try {
      const { status } = await this._temporalService.client
        .getRawClient()
        .workflow.getHandle(workflowId, runId)
        .describe();
      return status.name === 'RUNNING' ? 'busy' : 'orphaned';
    } catch (err) {
      // Past the namespace's retention, so long finished.
      if (err instanceof WorkflowNotFoundError) {
        return 'orphaned';
      }
      throw err;
    }
  }

  @ActivityMethod()
  async updatePost(id: string, postId: string, releaseURL: string) {
    await this._postService.updatePost(id, postId, releaseURL);
    // The credits set aside for it are used; never throws.
    await this._postService.settlePublish(id, postId);
  }

  @ActivityMethod()
  async getPost(orgId: string, postId: string) {
    if (isBillingEnabled()) {
      const subscription = await this._subscriptionService.getSubscription(
        orgId
      );
      if (!subscription) {
        return false;
      }
    }
    const post = await this._postService.getPostById(postId, orgId);
    // `getPostById` returns null when the row is gone outright, or when it no
    // longer belongs to this organization. That is the same answer as a soft
    // delete for this activity's purposes — there is nothing to publish — but
    // reading `deletedAt` off it threw instead, and a throwing activity is one
    // Temporal retries forever rather than a workflow that finishes.
    if (!post || post.deletedAt) {
      return false;
    }

    return this.withPageSelection(reanchorInterval(post));
  }

  // A channel that never picked its page, as the Channels page decides it (a
  // renewal can turn the flag off on one): handed to the workflow as in
  // between steps, so its pre-flight check fails the post with the
  // "unfinished" notice before anything is sent or charged
  private withPageSelection<T extends { integration?: any }>(post: T): T {
    const integration = post?.integration;
    if (
      !integration ||
      integration.inBetweenSteps ||
      !this._integrationService.needsPageSelection(
        integration,
        this._integrationManager.getSocialIntegration(
          integration.providerIdentifier
        )
      )
    ) {
      return post;
    }
    return { ...post, integration: { ...integration, inBetweenSteps: true } };
  }

  @ActivityMethod()
  async getPostsList(orgId: string, postId: string) {
    if (isBillingEnabled()) {
      const subscription = await this._subscriptionService.getSubscription(
        orgId
      );
      if (!subscription) {
        return [];
      }
    }

    const getPosts = await this._postService.getPostsRecursively(
      postId,
      true,
      orgId
    );
    if (!getPosts || getPosts.length === 0 || getPosts[0].parentPostId) {
      return [];
    }

    // only the root drives the pre-publish sleep and the repeat schedule,
    // the rest are comments
    const [root, ...comments] = getPosts.map(slimPost);
    return [this.withPageSelection(reanchorInterval(root)), ...comments];
  }

  @ActivityMethod()
  async isCommentable(integration: Integration) {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    // A provider removed from the code is undefined here. Its channels are
    // removed at boot with their posts, which ends their workflows; one that
    // got here before that must still not throw.
    return !!getIntegration?.comment;
  }

  @ActivityMethod()
  async postComment(
    postId: string,
    lastPostId: string | undefined,
    integration: Integration,
    posts: Post[]
  ) {
    // the whole body runs under the workflow's heartbeatTimeout (media
    // conversion and the platform call can both take minutes), so it
    // heartbeats end to end - under older workflow versions that set no
    // heartbeatTimeout this is a no-op
    return withHeartbeat(() =>
      this.handleDisconnect(integration, async () => {
        const getIntegration = this._integrationManager.getSocialIntegration(
          integration.providerIdentifier
        );

        await this.payForPublish(integration, posts);

        const newPosts = await this._postService.updateTags(
          integration.organizationId,
          posts
        );

        return getIntegration.comment(
          integration.internalId,
          postId,
          lastPostId,
          integration.token,
          await Promise.all(
            (newPosts || []).map(async (p) => ({
              id: p.id,
              message: publishedText(
                getIntegration.editor,
                p.content,
                getIntegration.mentionFormat
              ),
              settings: JSON.parse(p.settings || '{}'),
              media: await this._postService.updateMedia(
                p.id,
                JSON.parse(p.image || '[]'),
                getIntegration?.convertToJPEG || false
              ),
            }))
          ),
          integration
        );
      })
    );
  }

  @ActivityMethod()
  async postSocial(integration: Integration, posts: Post[]) {
    return this.postSocialInternal(integration, posts, false);
  }

  // Used by postWorkflowV107 and up: providers that implement `postPending`
  // return a `pending` response the workflow resolves via checkPostStatus /
  // finalizePost. Older workflow versions keep calling `postSocial` and get
  // the old blocking behaviour.
  @ActivityMethod()
  async postSocialPending(integration: Integration, posts: Post[]) {
    return this.postSocialInternal(integration, posts, true);
  }

  // For the providers with refreshRepeat: a token the platform rejects on the
  // finalize call means nothing was published, so the token is refreshed and
  // the call runs once more here, inside the activity. The workflows - frozen
  // once on main - refresh the token as well, but then go back to
  // checkPostStatus first, where a provider that arms and confirms its create
  // finds its own confirmed attempt and stops with a "may have already
  // published" warning for a post that was never created. When the token
  // cannot be refreshed the error goes to the workflow like before, unless
  // the network did not answer the renewal (below).
  private async refreshAndRepeat<T>(
    integration: Integration,
    func: (integration: Integration) => Promise<T>
  ): Promise<T> {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      return await func(integration);
    } catch (err) {
      if (!(err instanceof RefreshToken) || !getIntegration.refreshRepeat) {
        throw err;
      }

      setHeartbeatDetails(`${integration.providerIdentifier}: refresh token`);
      // false when the renewal was refused or not answered, undefined when it
      // threw
      const refresh = await this._refreshIntegrationService
        .refresh(integration, err.message || '')
        .catch(() => undefined);
      if (!refresh || !refresh.accessToken) {
        // Not answered (RefreshUnavailable): the channel was not flagged, and
        // the refusal proves the call created nothing. The post fails here
        // with our own line, through the workflow's refusal branch (one
        // ordinary notice, credits back). Handed over as a refresh_token, the
        // workflow would renew again, then either end it as unconfirmed with
        // a "reconnect" line or, when that renewal worked, go back to
        // checkPostStatus, which finds the confirmed attempt and says "may
        // have already published".
        if (
          refresh === false &&
          !(await this._integrationService
            .waitsForReconnect(integration.organizationId, integration.id)
            .catch(() => true))
        ) {
          throw new BadBody(
            integration.providerIdentifier,
            JSON.stringify({}),
            Buffer.from('{}'),
            SIGN_IN_NOT_ANSWERED
          );
        }
        throw err;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return func({
        ...integration,
        token: refresh.accessToken,
        refreshToken: refresh.refreshToken || integration.refreshToken,
      });
    }
  }

  // A Disconnect error means the platform will keep rejecting this channel no
  // matter how many token refreshes (e.g. TikTok's daily active user cap):
  // mark the channel as needing a re-connect and notify the user, then rethrow
  // as BadBody so every workflow version - frozen once on main - treats it as
  // a terminal error without needing a new workflow. A refusal the provider
  // says only PostQueen can fix (ownerAlert) is also told to the alerts
  // channel.
  private async handleDisconnect<T>(
    integration: Integration,
    func: () => Promise<T>
  ): Promise<T> {
    try {
      return await func();
    } catch (err) {
      if (err instanceof Disconnect) {
        try {
          await this._integrationService.disconnectChannel(
            integration.organizationId,
            integration,
            err.message
          );
        } catch (e) {
          /**empty**/
        }

        throw new BadBody(
          integration.providerIdentifier,
          JSON.stringify({}),
          Buffer.from('{}'),
          err.message
        );
      }

      // The post is live but a follow-up mutation failed: keep its platform
      // id / URL on the post, then fail it as BadBody like any other error.
      if (err instanceof PublishedWithError) {
        try {
          await this._postService.updateResolvedRelease(
            err.postDbId,
            integration.organizationId,
            err.releaseId,
            err.releaseURL
          );
        } catch (e) {
          /**empty**/
        }

        throw new BadBody(
          integration.providerIdentifier,
          JSON.stringify({}),
          Buffer.from('{}'),
          err.message
        );
      }

      // A refusal only PostQueen can fix (its own balance with the network
      // ran out) tells the alerts channel, at most once an hour.
      if (err instanceof BadBody) {
        await this._integrationService.alertOwner(
          integration.providerIdentifier,
          String((err as any)?.details?.[0]?.json ?? '')
        );
      }

      throw err;
    }
  }

  // What the network bills for an item, from the credits set aside when it
  // was scheduled. A balance that cannot pay fails it the way a refused post
  // fails: marked failed, with a notice that says why.
  private async payForPublish(integration: Integration, posts: Post[]) {
    setHeartbeatDetails('credits');
    try {
      for (const post of posts) {
        await this._postService.payForPublish(
          integration.providerIdentifier,
          post
        );
      }
    } catch (err) {
      if (err instanceof HttpException && err.getStatus() === 402) {
        throw new BadBody(
          integration.providerIdentifier,
          JSON.stringify({}),
          Buffer.from('{}'),
          `${err.message} Add credits in Billing, then schedule it again.`
        );
      }
      throw err;
    }
  }

  private async postSocialInternal(
    integration: Integration,
    posts: Post[],
    allowPending: boolean
  ) {
    // the whole body runs under the workflow's heartbeatTimeout (media
    // conversion and the platform call can both take minutes), so it
    // heartbeats end to end - under older workflow versions that set no
    // heartbeatTimeout this is a no-op
    return withHeartbeat(() =>
      this.handleDisconnect(integration, () =>
        this.postSocialBody(integration, posts, allowPending)
      )
    );
  }

  private async postSocialBody(
    integration: Integration,
    posts: Post[],
    allowPending: boolean
  ) {
    // Stage markers: whatever ran last is what a timed-out activity reports.
    // Providers that go through this.fetch overwrite these with the exact URL;
    // the ones on their own HTTP client (x, youtube, bluesky) are still
    // narrowed down to the step they hung on.
    setHeartbeatDetails('subscription lookup');
    // `isBillingEnabled()` rather than upstream's bare STRIPE_SECRET_KEY: a
    // secret key with no publishable key is a half-configured install, and
    // treating it as "billing on" made the worker refuse every scheduled post.
    if (isBillingEnabled()) {
      const subscription = await this._subscriptionService.getSubscription(
        integration.organizationId
      );

      // BadBody, not a plain Error: the workflow republishes an unknown error
      // up to five times, and a lapsed plan fails the same way each time.
      if (!subscription) {
        throw new BadBody(
          integration.providerIdentifier,
          JSON.stringify({ organizationId: integration.organizationId }),
          Buffer.from('{}'),
          LAPSED_PUBLISH
        );
      }
    }

    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    // The channel still holds the account id of the login step: no page was
    // selected, so the platform would reject the post. Thrown as BadBody so
    // every workflow version - frozen once on main - fails the post with this
    // message without needing a new workflow. A finished channel can hold the
    // page id in both fields, so a provider that knows its page ids is asked.
    // Checked before payForPublish, so such a post is never charged.
    if (
      getIntegration?.pageRequiredToPost &&
      !!integration.rootInternalId &&
      integration.internalId === integration.rootInternalId &&
      !getIntegration.isPageId?.(integration.internalId)
    ) {
      throw new BadBody(
        integration.providerIdentifier,
        JSON.stringify({}),
        Buffer.from('{}'),
        'The connection of this channel was not finished. Please finish connecting it and select the page or account to post to, then try again.'
      );
    }

    await this.payForPublish(integration, posts);

    // Against the network's daily cap on PostQueen's app, if it has one
    await this._integrationService.countDailyPublish(
      integration.providerIdentifier
    );

    setHeartbeatDetails('update tags');
    const newPosts = await this._postService.updateTags(
      integration.organizationId,
      posts
    );

    setHeartbeatDetails('resolve media');
    const mappedPosts = await Promise.all(
      (newPosts || []).map(async (p) => ({
        id: p.id,
        message: publishedText(
          getIntegration.editor,
          p.content,
          getIntegration.mentionFormat,
          !!getIntegration.inlineImages?.(JSON.parse(p.settings || '{}'))
        ),
        settings: JSON.parse(p.settings || '{}'),
        media: await this._postService.updateMedia(
          p.id,
          JSON.parse(p.image || '[]'),
          getIntegration?.convertToJPEG || false
        ),
      }))
    );

    setHeartbeatDetails(`${integration.providerIdentifier}: publish`);
    const postNow =
      allowPending && getIntegration.postPending
        ? await getIntegration.postPending(
            integration.internalId,
            integration.token,
            mappedPosts,
            integration
          )
        : await getIntegration.post(
            integration.internalId,
            integration.token,
            mappedPosts,
            integration
          );

    // Everything past this point runs *after* the post is live on the
    // customer's timeline, so nothing here may fail the activity. Temporal
    // retries a failed activity, and a retry of this one publishes the post a
    // second time. A streak counter is not worth a duplicate post, so its
    // failure is swallowed deliberately.
    setHeartbeatDetails(`${integration.providerIdentifier}: published, streak`);
    try {
      await this._temporalService.client
        .getRawClient()
        .workflow.start('streakWorkflowV3', {
          args: [{ organizationId: integration.organizationId }],
          workflowId: `streak_${integration.organizationId}`,
          taskQueue: 'main',
          workflowIdConflictPolicy: 'TERMINATE_EXISTING',
          typedSearchAttributes: new TypedSearchAttributes([
            {
              key: organizationId,
              value: integration.organizationId,
            },
          ]),
        });
    } catch (err) {
      console.error(
        `[postSocial] post ${newPosts?.[0]?.id} published, but the streak workflow could not start`,
        err
      );
    }

    return postNow;
  }

  @ActivityMethod()
  async checkPostStatus(integration: Integration, pendingData: any) {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    return this.handleDisconnect(integration, () =>
      getIntegration.checkPostStatus(integration.token, pendingData, integration)
    );
  }

  @ActivityMethod()
  async finalizePost(integration: Integration, pendingData: any) {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    return withHeartbeat(() =>
      this.handleDisconnect(integration, () =>
        this.refreshAndRepeat(integration, (current) =>
          getIntegration.finalizePost(current.token, pendingData, current)
        )
      )
    );
  }

  @ActivityMethod()
  async inAppNotification(
    orgId: string,
    subject: string,
    message: string,
    sendEmail = false,
    digest = false,
    type: NotificationType = 'success'
  ) {
    // The frozen workflows only say "published on Tiktok at <url>". The url
    // finds the post, so the email can name the network properly and show
    // which post it was.
    const url =
      type === 'success' ? publishNoticeReleaseUrl(message) : undefined;
    const published = url
      ? await this._postService
          .getPublishedByReleaseUrl(orgId, url)
          .catch(() => null)
      : null;

    // Frozen workflows always fire a digested success notice after
    // updatePost. Quiet posts opt out of that one; failures still speak.
    if (
      digest &&
      url &&
      message.startsWith('Your post has been published') &&
      this._postService.shouldSkipPublishNotice(published)
    ) {
      return;
    }

    const network = this.networkName(
      published?.integration?.providerIdentifier,
    );
    const row: EmailRow | undefined = published?.integration
      ? {
          platform: published.integration.providerIdentifier,
          meta: `${network} · ${published.integration.name}`,
          title: this.excerpt(published.content) || 'Your post',
          link: { label: 'View', url: url! },
        }
      : undefined;

    // Every notice a post workflow sends is about publishing, so all of them
    // wait for the hourly summary (the frozen workflows pass digest only for
    // successes). One email an hour is what keeps these out of spam folders.
    await this._notificationService.inAppNotification(
      orgId,
      row ? `Your post is live on ${network}` : subject,
      message,
      sendEmail,
      true,
      type,
      url,
      row
        ? this.publishedEmail(network, published!.integration!.name, row, url!)
        : undefined,
      row,
    );
  }

  private publishedEmail(
    network: string,
    account: string,
    row: EmailRow,
    url: string
  ): EmailContent {
    return {
      stream: 'notifications',
      category: 'Published',
      preheader: row.title,
      tone: 'ok',
      icon: 'check',
      title: 'Your post is',
      accent: 'live.',
      lead: `PostQueen published it to ${account} on ${network}.`,
      blocks: [
        {
          type: 'rows',
          rows: [
            { ...row, link: undefined, chip: { label: 'Published', tone: 'ok' } },
          ],
        },
        {
          type: 'button',
          link: { label: `View on ${network}`, url },
          secondary: { label: 'Open calendar', url: '/launches' },
        },
        {
          type: 'note',
          text: 'Publishing updates come as one email an hour at most. This hour had just this one.',
        },
      ],
      footer: 'success',
    };
  }

  /**
   * Every notice post.workflow v1.0.12 and up sends. The workflow says what
   * happened to which post; the wording lives here, so it can change without a
   * new workflow version. The in-app text keeps the provider identifier the
   * notifications panel reads its icon from, and the email names the network
   * and shows the post. All of it waits for the hourly summary.
   */
  @ActivityMethod()
  async publishingNotice(
    orgId: string,
    postId: string,
    notice: PublishingNotice,
    detail = ''
  ) {
    const [post] = await this._postService
      .getPostsRecursively(postId, true)
      .catch(() => []);
    const id = post?.integration?.providerIdentifier || '';
    const provider = capitalize(id);
    const account = post?.integration?.name || 'your channel';
    const network = this.networkName(id || undefined);
    const channelLink = post?.integration
      ? `/channels?${new URLSearchParams({
          channel: id,
          focus: post.integration.id,
        }).toString()}`
      : '/channels';
    const postRow = (chip?: EmailRow['chip']): EmailRow => ({
      platform: id || undefined,
      meta: `${network} · ${account}`,
      title: this.excerpt(post?.content) || 'Your post',
      chip,
    });
    const channelRow = (label: string): EmailRow => ({
      platform: id || undefined,
      meta: network,
      title: account,
      chip: { label, tone: 'warn' },
    });
    const summary = (text: string | undefined, link: EmailLink): EmailRow => ({
      ...postRow(),
      text,
      link,
    });
    const channelNotice = (
      subject: string,
      message: string,
      title: string,
      lead: string,
      chip: string,
      next: string,
      button: string,
      icon: 'plug' | 'power'
    ) => ({
      subject,
      message,
      type: 'info' as const,
      sendEmail: true,
      link: channelLink,
      email: {
        stream: 'notifications',
        category: 'Channel alert',
        preheader: `${lead} ${next}`,
        tone: 'warn',
        icon,
        title,
        lead,
        blocks: [
          { type: 'rows', rows: [channelRow(chip)] },
          { type: 'text', text: next },
          { type: 'button', link: { label: button, url: channelLink } },
        ],
        footer: 'channel',
      } satisfies EmailContent,
    });

    let n: {
      subject: string;
      message: string;
      type: NotificationType;
      sendEmail: boolean;
      link?: string;
      email?: EmailContent;
      row?: EmailRow;
    };
    switch (notice) {
      case 'published':
        // Quiet posts (pq_notify off) opt out of this one; failures still speak.
        if (this._postService.shouldSkipPublishNotice(post)) {
          return;
        }
        n = {
          subject: `Your post is live on ${network}`,
          message: `Your post has been published on ${provider} at ${detail}`,
          type: 'success',
          sendEmail: true,
          link: detail,
          email: this.publishedEmail(network, account, postRow(), detail),
          row: summary(undefined, { label: 'View', url: detail }),
        };
        break;
      case 'processing':
        // The network has not been sent the post yet, and may still refuse
        // it: saying it was accepted would be followed by a failure notice.
        if (
          this._integrationManager.getSocialIntegration(id)
            ?.pendingBeforeCreate
        ) {
          return;
        }
        // Nothing parses this text, unlike the published one, so it can use
        // the network's own name. TikTok's guidelines want the creator told it
        // can take a few minutes to show on their profile.
        n = {
          subject: `Publishing your post on ${network}`,
          message: `${network} accepted your post and is still processing it. It can take a few minutes to appear on your profile; it will be confirmed here once it is live.`,
          type: 'info',
          sendEmail: false,
        };
        break;
      case 'no_comments': {
        const parts = Number(detail) || 1;
        n = {
          subject: `${provider} cannot post comments`,
          message: `${provider} has no way to add ${
            parts === 1 ? 'a comment' : 'comments'
          } to a post, so ${
            parts === 1
              ? 'the extra part of this post was'
              : `the ${parts} extra parts of this post were`
          } not published. The first part is unaffected.`,
          type: 'info',
          sendEmail: false,
        };
        break;
      }
      case 'reconnect':
        n = channelNotice(
          `Reconnect ${network} to publish your post`,
          `We couldn't post to ${id} for ${account} because you need to reconnect it. Reconnect it, then try again.`,
          `Reconnect ${network} to publish`,
          `Your post to ${account} on ${network} didn’t go out, because PostQueen lost access to the channel.`,
          'Needs reconnect',
          'Reconnect it, then schedule the post again from your calendar.',
          `Reconnect ${network}`,
          'plug'
        );
        break;
      case 'disabled':
        n = channelNotice(
          `Turn ${network} back on to publish`,
          `We couldn't post to ${id} for ${account} because it's disabled. Please enable it and try again.`,
          `${network} is turned off`,
          `Your post to ${account} on ${network} didn’t go out, because the channel is turned off in PostQueen.`,
          'Off',
          'Turn it on from Channels, then schedule the post again.',
          'Open channels',
          'power'
        );
        break;
      case 'unfinished':
        n = channelNotice(
          `Finish connecting ${network} to publish`,
          `We couldn't post to ${id} for ${account} because connecting it was never finished. Open the channel to finish connecting it, then try again.`,
          `Finish connecting ${network}`,
          `Your post to ${account} on ${network} didn’t go out, because connecting the channel was never finished.`,
          'Setup unfinished',
          'Open the channel, pick the page or account to post to, then schedule the post again.',
          'Finish connecting',
          'plug'
        );
        break;
      case 'unconfirmed':
      case 'unconfirmed_comment': {
        // markUnconfirmed stores whatever ended the run, Temporal's own text
        // among them. The row says it was never confirmed instead, which is
        // what keeps it from being queued or drafted into a second publish
        // (isUnconfirmedPostError); the Errors row keeps the raw text.
        if (post?.state === 'ERROR' && !isUnconfirmedPostError(post.error)) {
          await this._postService.changeState(
            postId,
            'ERROR',
            UNCONFIRMED_POST_ERRORS[0]
          );
        }
        const what = notice === 'unconfirmed' ? 'post' : 'comment';
        n = {
          subject: `Check ${network} before you post again`,
          message: `Your ${what} was sent to ${provider}, but we couldn't confirm it was published. Please check your ${account} account before posting again to avoid duplicates.`,
          type: 'fail',
          sendEmail: true,
          link: '/launches',
          email: {
            stream: 'notifications',
            category: 'Check your account',
            preheader: `We sent your ${what}, but ${network} never confirmed it went live.`,
            tone: 'warn',
            icon: 'help',
            title: `We couldn’t confirm your ${what} on ${network}`,
            lead: `We sent your ${what} to ${network}, but ${network} never told us it went live. It may be there already.`,
            blocks: [
              {
                type: 'rows',
                rows: [postRow({ label: 'Not confirmed', tone: 'warn' })],
              },
              {
                type: 'callout',
                text: `Look at ${account} on ${network} before you post it again, so it doesn’t go out twice.`,
              },
              {
                type: 'button',
                link: { label: 'Open the post', url: '/launches' },
              },
            ],
            footer: 'failure',
          },
          row: summary(
            `Not confirmed. Check ${network} before you post it again.`,
            { label: 'Open', url: '/launches' }
          ),
        };
        break;
      }
      case 'bad_body':
      case 'bad_body_comment': {
        // a lapsed plan already got its own notice from changeState
        if (detail === LAPSED_PUBLISH) {
          return;
        }
        const comment = notice === 'bad_body_comment';
        // the publish went through, a later step on it did not
        const live = !comment && !!post?.releaseURL;
        // PostQueen's own line (a media read that failed, a request that never
        // got an answer), not something the network said
        const ours = OWN_FAILURE_MESSAGES.includes(detail);
        // The network failed on its side after taking it, and it was not sent
        // again (NOT_SENT_AGAIN in the reason): it may be out anyway, so the
        // person is asked to look before posting it again, as for a post
        // that was never confirmed.
        if (!live && isUnconfirmedPostError(detail)) {
          const title = comment
            ? `Check the comment on ${network} before you add it again`
            : `Check ${network} before you post again`;
          n = {
            subject: title,
            message: `An error occurred while posting${
              comment ? ' comments ' : ' '
            }on ${id}: ${detail}`,
            type: 'fail',
            sendEmail: true,
            link: '/launches',
            email: {
              stream: 'notifications',
              category: 'Check your account',
              preheader: detail,
              tone: 'warn',
              icon: 'help',
              title,
              lead: comment
                ? `Your post is live on ${network}. ${network} had a problem on its side while a comment in its thread was being sent, and the comment may be there anyway.`
                : `We sent your post from ${account} to ${network}, and ${network} had a problem on its side before it answered. The post may be live anyway.`,
              blocks: [
                { type: 'reason', label: 'What happened', text: detail },
                {
                  type: 'rows',
                  rows: [postRow({ label: 'May be live', tone: 'warn' })],
                },
                {
                  type: 'callout',
                  text: comment
                    ? `Look at the post on ${network} before you add the comment again. If it is there, do not add it again.`
                    : `Look at ${account} on ${network} before you post it again. If it is there, do not post it again.`,
                },
                {
                  type: 'button',
                  link: { label: 'Open the post', url: '/launches' },
                },
              ],
              footer: 'failure',
            },
            row: summary(detail, { label: 'Open', url: '/launches' }),
          };
          break;
        }
        const title = comment
          ? ours
            ? `A comment on your post to ${network} didn’t go out`
            : `${network} didn’t accept a comment on your post`
          : live
          ? `Your post is live on ${network}, with a problem`
          : ours
          ? `Your post to ${network} didn’t go out`
          : `${network} didn’t accept your post`;
        n = {
          subject: title,
          message: `An error occurred while posting${
            comment ? ' comments ' : ' '
          }on ${id}${detail ? `: ${detail}` : ''}`,
          type: 'fail',
          sendEmail: true,
          link: '/launches',
          email: {
            stream: 'notifications',
            category: 'Not published',
            preheader: detail
              ? ours
                ? detail
                : `${network} said: ${detail}`
              : title,
            tone: 'danger',
            icon: 'x-circle',
            title,
            lead: comment
              ? ours
                ? `Your post is live on ${network}, but we could not send a comment in its thread, so that comment was not published.`
                : `Your post is live on ${network}, but ${network} returned an error for a comment in its thread, so that comment was not published.`
              : live
              ? ours
                ? `Your post from ${account} is live on ${network}, but a step after it was published did not finish. Do not post it again.`
                : `Your post from ${account} is live on ${network}, but ${network} returned an error for a step after it was published. Do not post it again.`
              : ours
              ? `We could not send your post from ${account} to ${network}, so it was not published.`
              : `We sent your post from ${account} to ${network}, and ${network} returned an error, so it was not published.`,
            blocks: [
              ...(detail
                ? [
                    {
                      type: 'reason' as const,
                      label: ours ? 'What happened' : `What ${network} said`,
                      text: detail,
                    },
                  ]
                : []),
              {
                type: 'rows',
                rows: [
                  postRow(
                    live
                      ? { label: 'Live', tone: 'warn' }
                      : { label: 'Failed', tone: 'danger' }
                  ),
                ],
              },
              {
                type: 'button',
                link: { label: 'Open the post', url: '/launches' },
              },
            ],
            footer: 'failure',
          },
          row: summary(detail || 'Not published.', {
            label: 'Open',
            url: '/launches',
          }),
        };
        break;
      }
    }

    const aboutChannel = CHANNEL_NOTICES.includes(notice);
    // Emailed at once (see CHANNEL_NOTICES) only with the channel known: a
    // notice whose post could not be read waits for the hourly summary, as
    // every notice did, rather than one email per post.
    const sendNow = aboutChannel && !!post?.integration;
    const written = () =>
      this._notificationService.hasNotificationSince(
        orgId,
        n.message,
        channelLink,
        new Date(Date.now() - CHANNEL_NOTICE_EVERY_MS)
      );

    // Two posts due on the same channel at the same moment would both find no
    // notice below and send two emails. The first to hold the channel for two
    // minutes sends it; the notice row stays the lasting once-a-day limit.
    if (
      sendNow &&
      !(await this._notificationService.claimChannelNotice(
        orgId,
        post.integration.id,
        notice
      ))
    ) {
      return;
    }

    // Only with the channel known: without it the link is plain /channels and
    // the account "your channel", the same for every channel of the org.
    if (post?.integration && aboutChannel && (await written())) {
      return;
    }

    // The row of a notice sent at once is written before its email, and a
    // retry would find it above and skip the notice, so once the row is there
    // a send that fails is only logged: the workflow still has to mark the
    // post. Without the row, the channel is let go and the run tries again as
    // before.
    try {
      await this._notificationService.inAppNotification(
        orgId,
        n.subject,
        n.message,
        n.sendEmail,
        !sendNow,
        n.type,
        n.link,
        n.email,
        n.row
      );
    } catch (err) {
      if (!sendNow || !(await written().catch(() => false))) {
        if (sendNow) {
          await this._notificationService.releaseChannelNotice(
            orgId,
            post.integration!.id,
            notice
          );
        }
        throw err;
      }
      console.error(
        `[publishingNotice] could not send the ${notice} notice of ${postId}`,
        err
      );
    }
  }

  @ActivityMethod()
  async globalPlugs(integration: Integration) {
    return this._postService.checkPlugs(
      integration.organizationId,
      integration.providerIdentifier,
      integration.id
    );
  }

  @ActivityMethod()
  async changeState(id: string, state: State, err?: any, body?: any) {
    // Read BEFORE the write: the post already being in ERROR is how we know
    // this is a repeat. The generic-error branch in post.workflow v1.0.5 does
    // not break out of its 5-iteration retry loop, and this activity itself
    // retries 3 times, so one failed post could otherwise send 15 notifications
    // and 15 emails. The workflow file is frozen, so it is deduped here.
    const [before] =
      state !== 'ERROR'
        ? []
        : await this._postService
            .getPostsRecursively(id, true)
            .catch(() => [] as any[]);

    // `getPost` and `getPostsList` return falsy both for a post that is gone
    // and for an org whose subscription has lapsed, and the frozen workflow
    // turns either into 'No Post' — which is on the silence list below. So a
    // paying customer who let their plan expire lost every scheduled post
    // without a word, and the hourly sweep never picked them up again because
    // it only collects `QUEUE`. Ask the subscription rather than inferring it
    // from the row: this only runs on the 'No Post' path, and guessing wrong
    // either way is a lost post or a false alarm.
    let reason = extractPostErrorMessage(err);
    const lapsed =
      state === 'ERROR' &&
      (reason === LAPSED_PUBLISH ||
        (reason === 'No Post' &&
          !!before?.organizationId &&
          isBillingEnabled() &&
          !(await this._subscriptionService
            .getSubscription(before.organizationId)
            .catch(() => null))));

    // A token that could not be refreshed before the network took the post:
    // nothing was published, so the credits go back, and the reconnect notice
    // the refresh already sent is not followed by a second email. Without a
    // text of its own it was stored as "Activity task failed", so it reads the
    // way the workflow's pre-flight check writes it.
    const cause = err?.cause;
    const refreshFailed =
      state === 'ERROR' &&
      cause?.type === 'refresh_token' &&
      !AFTER_ACCEPTED.includes(err?.activityType);
    const refreshWithoutText =
      refreshFailed && !(cause.message || cause.failure?.message);
    // A refresh that failed for good flagged the channel (or set it between
    // steps) and told its person. One the network did not answer
    // (RefreshUnavailable) changed nothing and told no one: this post's own
    // notice goes out, and it does not ask for a reconnect.
    const refreshUnanswered =
      refreshFailed &&
      !!before?.integration &&
      !before.integration.refreshNeeded &&
      !before.integration.inBetweenSteps &&
      !before.integration.deletedAt;

    // Live on the network but failed a later step (YouTube refused the
    // thumbnail): the publish activity kept its link, and it keeps its credits.
    const live = state === 'ERROR' && !!before?.releaseURL;

    const internal = state === 'ERROR' && RAW_ERRORS.includes(cause?.type);
    // Whether the run that wrote this publishes again after such a failure.
    const runRetries = !ENDS_WITHOUT_ITS_OWN_NOTICE.includes(
      this.callerWorkflowType()
    );

    if (lapsed) {
      reason = LAPSED_SUBSCRIPTION;
    } else if (refreshUnanswered) {
      reason = SIGN_IN_NOT_ANSWERED;
    } else if (refreshWithoutText) {
      reason = 'Refresh channel needed';
    } else if (internal) {
      reason = runRetries ? INTERNAL_FAILURE_RETRYING : INTERNAL_FAILURE;
    }

    // The post stays ERROR rather than going back to QUEUE on purpose. A post
    // scheduled three weeks ago should not fire the moment someone resubscribes
    // — it is stale, and publishing it unasked is worse than losing it. ERROR
    // with an honest reason leaves it visible on the calendar to reschedule.
    await this._postService.changeState(
      id,
      state,
      lapsed ? reason : err,
      body,
      reason
    );

    if (
      state === 'ERROR' &&
      !live &&
      (NEVER_PUBLISHED.includes(reason) ||
        err?.cause?.type === 'bad_body' ||
        refreshFailed)
    ) {
      await this._postService
        .releasePublish(id, Array.isArray(body) ? body : undefined)
        .catch((e) =>
          console.error(`[changeState] could not release credits of ${id}`, e)
        );
    }

    if (state !== 'ERROR' || before?.state === 'ERROR') {
      return;
    }

    // The workflow notifies for the two pre-flight cases and for bad_body, and
    // stays silent for everything else — provider 500s, media failures, a
    // lapsed subscription. Those are the common ones, and the post just died
    // without a word. Cover them here so no failure is silent, while skipping
    // the reasons that already spoke.
    const alreadyReported =
      reason === 'Refresh channel needed' ||
      reason === 'Channel disabled' ||
      // v1.0.9 and up: the first is its own pre-flight case, the second goes out
      // through the "couldn't confirm, check your account" notice.
      reason === 'Channel setup not finished' ||
      reason === 'A previous publish attempt was interrupted' ||
      // Internal sentinels, not failures the user can act on. 'Already posted'
      // is worse than noise: the workflow writes it when it re-runs over a post
      // that already PUBLISHED, so it announces a failure that never happened.
      reason === 'No Post' ||
      reason === 'Already posted' ||
      // post workflow v1.0.11 and up writes this on the parts a channel
      // without a `comment` implementation can never publish, and sends one
      // notice for the whole set. Left to speak for itself it would send one
      // per dropped part, all saying the same thing.
      reason === 'This channel cannot post comments' ||
      (err?.cause?.type === 'bad_body' && !lapsed) ||
      (refreshFailed && !refreshUnanswered);
    // Said too early: the run publishes again, and speaks for itself when it
    // gives up. A lapsed plan is final and keeps its billing notice.
    const stillTrying =
      !lapsed &&
      !['bad_body', 'refresh_token'].includes(cause?.type) &&
      runRetries;
    if (alreadyReported || stillTrying) {
      return;
    }

    try {
      const post = before?.organizationId
        ? before
        : (await this._postService.getPostsRecursively(id, true))[0];
      if (!post?.organizationId) {
        return;
      }
      const channel = post.integration?.name || 'your channel';
      const network = this.networkName(post.integration?.providerIdentifier);
      const row: EmailRow = {
        platform: post.integration?.providerIdentifier,
        meta: `${network} · ${channel}`,
        title: this.excerpt(post.content) || 'Your post',
        chip: lapsed
          ? { label: 'Not published', tone: 'warn' }
          : { label: 'Failed', tone: 'danger' },
      };
      await this._notificationService.inAppNotification(
        post.organizationId,
        lapsed
          ? `Your post to ${network} was not published`
          : `We couldn't publish your post to ${network}`,
        lapsed
          ? // Not a failure of ours and not something retrying fixes, so it
            // says what happened and what to do, and is classed like the
            // reconnect-your-channel notice rather than a publish failure.
            `Your post to ${channel} was not published because your subscription is no longer active. Renew it from Billing, then reschedule the post from your calendar.`
          : // Most reasons end their own sentence; one that does not gets
            // the full stop, so the line never reads "..".
            `We couldn't publish your post to ${channel}${
              reason ? `: ${reason}` : ''
            }${
              /[.!?]$/.test(reason || '') ? '' : '.'
            } Open the post on your calendar to see the details.`,
        true,
        true,
        lapsed ? 'info' : 'fail',
        lapsed ? '/billing' : '/launches',
        lapsed
          ? {
              stream: 'notifications',
              category: 'Not published',
              preheader:
                'Your subscription is no longer active. Renew it to publish again.',
              tone: 'warn',
              icon: 'card',
              title: 'Your post wasn’t published',
              lead: `Your post to ${channel} on ${network} didn’t go out, because your PostQueen subscription is no longer active.`,
              blocks: [
                { type: 'rows', rows: [row] },
                {
                  type: 'text',
                  text: 'Renew your plan from Billing, then reschedule the post from your calendar.',
                },
                {
                  type: 'button',
                  link: { label: 'Renew my plan', url: '/billing' },
                },
              ],
              footer: 'billing',
            }
          : {
              stream: 'notifications',
              category: 'Not published',
              // our own failure is not something the network said
              preheader:
                internal || refreshUnanswered
                ? reason
                : reason
                ? `${network} said: ${reason}`
                : `Your post to ${network} didn’t go out.`,
              tone: 'danger',
              icon: 'x-circle',
              title: 'Your post didn’t go out',
              lead: `We tried to publish this post to ${channel} on ${network}, and it failed.`,
              blocks: [
                ...(reason
                  ? [{ type: 'reason' as const, label: 'Reason', text: reason }]
                  : []),
                { type: 'rows', rows: [row] },
                {
                  type: 'button',
                  link: { label: 'Open the post', url: '/launches' },
                },
                {
                  type: 'note',
                  text: 'Fix it in your calendar, then schedule the post again.',
                },
              ],
              footer: 'failure',
            },
        {
          ...row,
          text: lapsed
            ? 'Not published: the subscription is no longer active.'
            : reason || undefined,
          chip: undefined,
          link: { label: 'Open', url: lapsed ? '/billing' : '/launches' },
        },
      );
    } catch (e) {
      // Never let the notification take down the state change itself.
    }
  }

  // The workflow that ran this activity, or '' outside one.
  protected callerWorkflowType(): string {
    try {
      return Context.current().info.workflowType || '';
    } catch {
      return '';
    }
  }

  private networkName(providerIdentifier?: string) {
    return providerIdentifier
      ? this._integrationManager.getSocialIntegrationName(providerIdentifier)
      : 'your channel';
  }

  /** The post's first words, for an email that has to say which post. */
  private excerpt(content?: string | null) {
    const text = stripHtmlValidation(
      'none',
      (content || '').replace(/<\/p>|<br\s*\/?>/gi, ' $&'),
    )
      .replace(/\s+/g, ' ')
      .trim();
    return text.length > 140 ? `${text.slice(0, 139).trimEnd()}…` : text;
  }

  @ActivityMethod()
  async internalPlugs(integration: Integration, settings: any) {
    return this._postService.checkInternalPlug(
      integration,
      integration.organizationId,
      integration.id,
      settings
    );
  }

  @ActivityMethod()
  async sendWebhooks(postId: string, orgId: string, integrationId: string) {
    // Webhooks are best-effort and run after the post already published, so a
    // failure here must not fail the workflow — upstream 1e4c8dd5.
    try {
      const webhooks = (await this._webhookService.getWebhooks(orgId)).filter(
        (f) => {
          return (
            f.integrations.length === 0 ||
            f.integrations.some((i) => i.integration.id === integrationId)
          );
        }
      );

      if (webhooks.length === 0) {
        return;
      }

      // Three arguments, not upstream's one: the payload is scoped to the
      // organization and integration that the delivery belongs to.
      const post = await this._postService.getPostByForWebhookId(
        postId,
        orgId,
        integrationId
      );
      await Promise.all(
        webhooks.map(async (webhook) => {
          try {
            // The DTO resolves DNS at save time only; a host that answers
            // public then and private now would otherwise be reached here.
            // Same dispatcher the rest of the outbound fetches use. The
            // timeout is just as important — an endpoint that hangs used to
            // hold this activity open in front of plugs and repeat-post
            // scheduling.
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 10000);
            try {
              await fetch(webhook.url, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify(post),
                signal: ac.signal,
                // Redirects are followed (the default). undici hands a manual
                // 3xx straight back instead of the spec's opaque redirect, and
                // nothing here inspects the response — so `manual` silently
                // stopped delivering to every endpoint that normalises its URL
                // (apex→www, trailing slash). The dispatcher re-checks DNS on
                // each hop, so following is still SSRF-safe.
                // @ts-ignore — undici option, not in lib.dom fetch types
                dispatcher: getSsrfSafeDispatcher(),
              });
            } finally {
              clearTimeout(timer);
            }
          } catch (e) {
            /**empty**/
          }
        })
      );
    } catch (err) {
      /**empty**/
    }
  }
  @ActivityMethod()
  async processPlug(data: {
    plugId: string;
    postId: string;
    delay: number;
    totalRuns: number;
    currentRun: number;
  }) {
    return this._integrationService.processPlugs(data);
  }

  @ActivityMethod()
  async processInternalPlug(data: {
    post: string;
    originalIntegration: string;
    integration: string;
    plugName: string;
    orgId: string;
    delay: number;
    information: any;
  }) {
    await this._integrationService.processInternalPlug(data);
  }

  @ActivityMethod()
  async refreshToken(
    integration: Integration
  ): Promise<false | AuthTokenDetails> {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      const refresh = await this._refreshIntegrationService.refresh(
        integration
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      await this._refreshIntegrationService.setBetweenSteps(
        integration,
        (err as Error)?.message || ''
      );
      return false;
    }
  }

  @ActivityMethod()
  async refreshTokenWithCause(
    integration: Integration,
    cause: string
  ): Promise<false | AuthTokenDetails> {
    const getIntegration = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    try {
      const refresh = await this._refreshIntegrationService.refresh(
        integration,
        cause
      );
      if (!refresh) {
        return false;
      }

      if (getIntegration.refreshWait) {
        await timer(10000);
      }

      return refresh;
    } catch (err) {
      await this._refreshIntegrationService.setBetweenSteps(
        integration,
        cause || (err as Error)?.message || ''
      );
      return false;
    }
  }
}
