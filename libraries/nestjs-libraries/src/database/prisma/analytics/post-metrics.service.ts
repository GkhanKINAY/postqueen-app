import { Injectable, Logger } from '@nestjs/common';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { TemporalService } from 'nestjs-temporal-core';
import { State } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { PostMetricsRepository } from '@gitroom/nestjs-libraries/database/prisma/analytics/post-metrics.repository';
import {
  ANALYTICS_AGENT_NOTES,
  AnalyticsPostRow,
  analyticsPublishDateRange,
  mapSnapshotRow,
  matchesAnalyticsQuery,
  overlaySnapshotSeries,
  seriesFromSnapshots,
  postsWithMetrics,
  sortAnalyticsPosts,
  summarizeAnalyticsPosts,
  topAnalyticsPosts,
  toAgentPost,
} from '@gitroom/nestjs-libraries/database/prisma/analytics/post-metrics.query';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import {
  Disconnect,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { GetAnalyticsPostsDto } from '@gitroom/nestjs-libraries/dtos/analytics/get.analytics.posts.dto';
import { timer } from '@gitroom/helpers/utils/timer';
import { hasKnownPostMetric } from '@gitroom/nestjs-libraries/integrations/social/post-metrics.map';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { CreditsService } from '@gitroom/nestjs-libraries/database/prisma/credits/credits.service';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import {
  CreditPricing,
  toCredits,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';

dayjs.extend(utc);

const LOOKBACK_DAYS = 90;
const STALE_AFTER_MS = 60 * 60 * 1000;
// A manual-only channel synced or tried this recently is skipped by Refresh,
// so a pressed-again button never reads the same posts twice in a row.
const MANUAL_REFRESH_COOLDOWN_MS = 15 * 60 * 1000;
// Snapshots past a provider's analyticsRetentionDays are deleted in batches,
// a bounded number per hourly run so one run never outlasts its activity.
const PRUNE_BATCH = 500;
const PRUNE_BATCHES_PER_RUN = 20;

// The oldest of the channels' last syncs, so "updated" never claims they are
// fresher than they are. A channel with no snapshot at all (nothing published
// in its lookback) is left out, or it would read as never updated forever.
const oldestSync = (rows: Array<{ lastSyncedAt: Date | null }>) => {
  const times = rows
    .map((row) => row.lastSyncedAt?.getTime())
    .filter((time): time is number => time != null);
  return times.length ? new Date(Math.min(...times)) : null;
};

export { ANALYTICS_AGENT_NOTES, toAgentPost };
export type { AnalyticsPostRow };

@Injectable()
export class PostMetricsService {
  private readonly logger = new Logger(PostMetricsService.name);

  constructor(
    private _repository: PostMetricsRepository,
    private _integrationManager: IntegrationManager,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _temporalService: TemporalService,
    private _postsService: PostsService,
    private _integrationService: IntegrationService,
    private _creditsService: CreditsService,
  ) {}

  async listIntegrationsNeedingSync(
    organizationId?: string,
    freshAfter?: Date
  ) {
    // Without an organization this is the hourly run, which also applies the
    // platforms' storage limits: it drops the snapshots a platform does not
    // let us keep, reads due channel profiles again, erases what a network
    // gave PostQueen about channels removed or waiting for a reconnect too
    // long, clears removed channels' expired profiles, and checks the tokens
    // of the platforms that ask for an hourly check. None of them failing
    // ever stops the sync.
    if (!organizationId) {
      await this.quietly('prune expired post metric snapshots', () =>
        this.pruneExpiredSnapshots()
      );
      await this.quietly('refresh due channel profiles', () =>
        this._refreshIntegrationService.refreshDueProfiles()
      );
      await this.quietly('erase expired channel data', () =>
        this._integrationService.eraseExpiredChannelData()
      );
      await this.quietly('clear expired channel profiles', () =>
        this._integrationService.clearExpiredProfiles()
      );
      await this.quietly('validate channel sessions', () =>
        this._integrationService.validateChannelSessions()
      );
    }

    const targets = await this._repository.listIntegrationsNeedingSync(
      LOOKBACK_DAYS,
      organizationId,
      freshAfter
    );
    return targets
      .filter(
        (target) =>
          this.reportsPostMetrics(target.integration.providerIdentifier) &&
          !this.manualOnly(target.integration.providerIdentifier),
      )
      .map(({ integration: _, ...target }) => target);
  }

  private async quietly(what: string, run: () => Promise<unknown>) {
    try {
      await run();
    } catch (err) {
      this.logger.warn(`Could not ${what}: ${(err as Error).message}`);
    }
  }

  // Deletes the snapshots older than each provider's analyticsRetentionDays,
  // grouped by that value. A provider without it keeps its snapshots.
  async pruneExpiredSnapshots() {
    const byDays = new Map<number, string[]>();
    for (const identifier of this._integrationManager.getAllowedSocialsIntegrations()) {
      const days =
        this._integrationManager.getSocialIntegration(identifier)
          ?.analyticsRetentionDays;
      if (days) {
        byDays.set(days, [...(byDays.get(days) || []), identifier]);
      }
    }

    for (const [days, identifiers] of byDays) {
      const before = dayjs.utc().startOf('day').subtract(days, 'day').toDate();
      for (let batch = 0; batch < PRUNE_BATCHES_PER_RUN; batch++) {
        const { count } = await this._repository.deleteSnapshotsBefore(
          identifiers,
          before,
          PRUNE_BATCH
        );
        if (count < PRUNE_BATCH) {
          break;
        }
      }
    }
  }

  private async listManualRefreshIntegrations(
    organizationId: string,
    integrationId?: string,
  ) {
    const integrations = await this._repository.listIntegrations(
      organizationId,
      integrationId,
    );
    const manual = integrations.filter(
      (integration) =>
        this.reportsPostMetrics(integration.providerIdentifier) &&
        this.manualOnly(integration.providerIdentifier),
    );
    if (manual.length === 0) {
      return [];
    }
    const last = new Map(
      (
        await this._repository.lastSnapshotAt(manual.map((i) => i.id))
      ).map((row) => [row.integrationId, row._max.capturedAt]),
    );
    return manual.map((integration) => ({
      id: integration.id,
      providerIdentifier: integration.providerIdentifier,
      lastSyncedAt: last.get(integration.id) || null,
    }));
  }

  // The day a refresh's reads count against: the network bills a read of the
  // same post once a UTC day.
  private refreshDay() {
    return dayjs.utc().startOf('day');
  }

  /**
   * What a Refresh of these channels would cost now, in hundredths: each
   * channel outside its cooldown, by its network's price for the posts not
   * read yet today and for the channel's overview, which is read once a day.
   * An estimate: the charge is made from what the network returned.
   */
  private async refreshQuote(
    organizationId: string,
    integrations: Array<{
      id: string;
      providerIdentifier: string;
      lastSyncedAt: Date | null;
    }>,
    creditPricing: CreditPricing,
  ) {
    // Without billing nothing is charged, so nothing is quoted either.
    if (!isBillingEnabled()) {
      return 0;
    }
    const freshAfter = Date.now() - MANUAL_REFRESH_COOLDOWN_MS;
    const day = this.refreshDay();
    let quote = 0;
    for (const integration of integrations) {
      if (
        integration.lastSyncedAt &&
        integration.lastSyncedAt.getTime() > freshAfter
      ) {
        continue;
      }
      const provider = this._integrationManager.getSocialIntegration(
        integration.providerIdentifier,
      );
      // A list that prices these reads at nothing needs no counting.
      const postPrice =
        provider?.creditCost?.({ type: 'post-metrics', posts: 1 }, creditPricing) ||
        0;
      const accountPrice =
        provider?.creditCost?.({ type: 'account-metrics' }, creditPricing) || 0;
      if (!postPrice && !accountPrice) {
        continue;
      }
      const read = new Set(
        await this._repository.postIdsCapturedOn(integration.id, day.toDate()),
      );
      const posts = postsWithMetrics(
        await this._repository.listPublishedPostsForSync(
          integration.id,
          provider.analyticsLookbackDays || LOOKBACK_DAYS,
          provider.analyticsMaxPosts,
        ),
        provider.postMetricsAvailable?.bind(provider),
      ).filter((post) => !read.has(post.id)).length;
      quote +=
        (posts
          ? provider?.creditCost?.({ type: 'post-metrics', posts }, creditPricing) ||
            0
          : 0) +
        (accountPrice &&
        !(await this._creditsService.everReserved(
          organizationId,
          this.accountMetricsKey(integration.id, day),
        ))
          ? accountPrice
          : 0);
    }
    return quote;
  }

  private accountMetricsKey(integrationId: string, day: dayjs.Dayjs) {
    return `account-metrics:${integrationId}:${day.format('YYYY-MM-DD')}`;
  }

  async manualRefreshStatus(organizationId: string, integrationId?: string) {
    const integrations = await this.listManualRefreshIntegrations(
      organizationId,
      integrationId,
    );
    return {
      integrations: integrations.length,
      lastSyncedAt: oldestSync(integrations),
      // What pressing Refresh would take from the credits balance.
      credits: toCredits(
        await this.refreshQuote(
          organizationId,
          integrations,
          await this._creditsService.creditPricing(organizationId),
        ),
      ),
    };
  }

  /**
   * Reads the manual-only channels' numbers now. On a network that bills
   * its reads, the balance pays for them: refused with a 402 before anything
   * is read when it cannot cover the estimate, then charged for what the
   * network returned, and nothing for a read that failed.
   */
  async manualRefresh(organizationId: string, integrationId?: string) {
    const integrations = await this.listManualRefreshIntegrations(
      organizationId,
      integrationId,
    );
    const creditPricing =
      await this._creditsService.creditPricing(organizationId);
    const quote = await this.refreshQuote(
      organizationId,
      integrations,
      creditPricing,
    );
    if (quote > 0) {
      await this._creditsService.assertAvailable(organizationId, quote);
    }
    const day = this.refreshDay();
    const freshAfter = Date.now() - MANUAL_REFRESH_COOLDOWN_MS;
    let synced = 0;
    let refreshed = 0;
    let skipped = 0;
    let failed = 0;
    for (const integration of integrations) {
      // The snapshot time covers a read that wrote rows; the key covers a
      // read that wrote none (an error, no known metric) and two presses at
      // once, since only one of them can claim it.
      if (
        (integration.lastSyncedAt &&
          integration.lastSyncedAt.getTime() > freshAfter) ||
        (await ioRedis.set(
          `post-metrics-refresh:${integration.id}`,
          '1',
          'PX',
          MANUAL_REFRESH_COOLDOWN_MS,
          'NX',
        )) !== 'OK'
      ) {
        skipped += 1;
        continue;
      }
      const provider = this._integrationManager.getSocialIntegration(
        integration.providerIdentifier,
      );
      try {
        const result = await this.readIntegration(
          organizationId,
          integration.id,
        );
        synced += result.synced;
        // Done by now, so charged whatever the balance, and never failing
        // the refresh.
        await this.chargeRefresh(
          organizationId,
          `post-metrics:${integration.id}:${makeId(10)}`,
          result.read
            ? provider?.creditCost?.(
                { type: 'post-metrics', posts: result.read },
                creditPricing,
              ) || 0
            : 0,
          { integrationId: integration.id, posts: result.read },
        );
        // The channel overview too, which page views only read from storage.
        // A read that failed comes back empty and is not paid for.
        const overview = await this._integrationService.checkAnalytics(
          { id: organizationId },
          integration.id,
          '',
          false,
          true,
        );
        // Keyed by the day, so the overview is paid for once a day.
        await this.chargeRefresh(
          organizationId,
          this.accountMetricsKey(integration.id, day),
          overview.length
            ? provider?.creditCost?.({ type: 'account-metrics' }, creditPricing) ||
                0
            : 0,
          { integrationId: integration.id },
        );
        refreshed += 1;
      } catch (err) {
        failed += 1;
        this.logger.warn(
          `Manual post metrics refresh failed for ${integration.id}`,
          err as Error,
        );
      }
    }

    return {
      synced,
      refreshed,
      skipped,
      failed,
      ...(await this.manualRefreshStatus(organizationId, integrationId)),
    };
  }

  async enqueueOrgSync(organizationId: string) {
    const workflowId = `analytics-sync-org-v1-${organizationId}-${Math.floor(
      Date.now() / STALE_AFTER_MS,
    )}`;
    const client = this._temporalService.client.getRawClient();
    if (!client) {
      this.logger.error(
        `Could not enqueue analytics sync for organization ${organizationId}: Temporal client unavailable`,
      );
      return false;
    }
    try {
      await client.workflow.start('analyticsSyncOrgWorkflowV1', {
        workflowId,
        taskQueue: 'main',
        args: [{ organizationId }],
        workflowIdConflictPolicy: 'USE_EXISTING',
        workflowIdReusePolicy: 'REJECT_DUPLICATE',
      });
      return true;
    } catch (err) {
      if (
        (err as { name?: string })?.name ===
        'WorkflowExecutionAlreadyStartedError'
      ) {
        return false;
      }
      this.logger.error(
        `Could not enqueue analytics sync for organization ${organizationId}`,
        err as Error,
      );
      return false;
    }
  }

  async maybeEnqueueStaleSync(organizationId: string) {
    const targets = await this.listIntegrationsNeedingSync(
      organizationId,
      new Date(Date.now() - STALE_AFTER_MS)
    );
    if (targets.length === 0) {
      return { syncing: false };
    }

    const started = await this.enqueueOrgSync(organizationId);
    return { syncing: started, started };
  }

  private async chargeRefresh(
    organizationId: string,
    key: string,
    amount: number,
    meta: Record<string, string | number>,
  ) {
    if (!amount) {
      return;
    }
    await this._creditsService
      .spend(organizationId, {
        key,
        amount,
        action: 'analytics_refresh',
        meta,
        allowOverdraft: true,
      })
      .catch((err) =>
        this.logger.error(
          `Could not charge ${key} to ${organizationId}: ${err}`,
        ),
      );
  }

  async syncIntegration(organizationId: string, integrationId: string) {
    return {
      synced: (await this.readIntegration(organizationId, integrationId))
        .synced,
    };
  }

  /**
   * Reads a channel's post numbers and stores them. `read` is how many of
   * them the network returned that had not been read yet this UTC day: what
   * a network that bills each read once a day charges for.
   */
  private async readIntegration(
    organizationId: string,
    integrationId: string,
  ): Promise<{ synced: number; read: number }> {
    const integration = await this._repository.getIntegration(
      organizationId,
      integrationId,
    );
    if (
      !integration ||
      integration.disabled ||
      integration.refreshNeeded ||
      integration.inBetweenSteps
    ) {
      return { synced: 0, read: 0 };
    }

    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier,
    );
    if (!provider?.postsAnalytics) {
      return { synced: 0, read: 0 };
    }
    if (provider.analyticsDisabled?.()) {
      return { synced: 0, read: 0 };
    }

    let token = integration.token;
    if (this._refreshIntegrationService.isExpired(integration)) {
      const refreshed =
        await this._refreshIntegrationService.refresh(integration);
      if (!refreshed || !refreshed.accessToken) {
        return { synced: 0, read: 0 };
      }
      token = refreshed.accessToken;
      if (provider.refreshWait) {
        await timer(10000);
      }
    }

    const posts = postsWithMetrics(
      await this._repository.listPublishedPostsForSync(
        integrationId,
        provider.analyticsLookbackDays || LOOKBACK_DAYS,
        provider.analyticsMaxPosts,
      ),
      provider.postMetricsAvailable?.bind(provider),
    );
    if (posts.length === 0) {
      return { synced: 0, read: 0 };
    }

    // The same release resolution the Statistics modal runs, so a post whose
    // stored id is still an intermediate one (a TikTok publish id) gets its
    // final id persisted by the sync too, not only when someone opens it.
    // A post whose platform has no final id yet has no metrics either, so it
    // is left out instead of being asked about twice.
    const pending = new Set<string>();
    if (provider.resolveReleaseId) {
      for (const post of posts) {
        try {
          const resolved = await this._postsService.resolveRelease(
            organizationId,
            {
              id: post.id,
              releaseId: post.releaseId as string,
              releaseURL: post.releaseURL as string,
              settings: post.settings as string,
              integration: { ...integration, token },
            },
          );
          post.releaseId = resolved.releaseId;
          if (resolved.pending) {
            pending.add(post.id);
          }
        } catch (err) {
          // The stored id stays, and postsAnalytics below refreshes an
          // expired token on its own, so stop asking with this one
          if (err instanceof RefreshToken || err instanceof Disconnect) {
            break;
          }
          this.logger.warn(
            `resolveRelease failed for ${integration.providerIdentifier} ${post.id}`,
            err as Error,
          );
        }
      }
    }

    const byReleaseId = new Map(
      posts
        .filter((p) => p.releaseId && !pending.has(p.id))
        .map((p) => [p.releaseId as string, p]),
    );

    let rows;
    try {
      rows = await provider.postsAnalytics(integration.internalId, token, [
        ...byReleaseId.keys(),
      ]);
    } catch (err) {
      // Not for a provider with nothing to renew with (cannotRefreshToken):
      // its refresh could only flag the channel and email a reconnect
      // request, and one refused read says nothing about publishing. Its
      // posts flag it if the platform refuses the token for one of them.
      if (
        (err instanceof RefreshToken || err instanceof Disconnect) &&
        !provider.cannotRefreshToken
      ) {
        const refreshed =
          await this._refreshIntegrationService.refresh(integration);
        if (!refreshed || !refreshed.accessToken) {
          return { synced: 0, read: 0 };
        }
        // Refused again with the new token: give up on this read rather than
        // fail the activity, whose retries would hold the hourly loop.
        try {
          rows = await provider.postsAnalytics(
            integration.internalId,
            refreshed.accessToken,
            [...byReleaseId.keys()],
          );
        } catch (retryErr) {
          this.logger.warn(
            `postsAnalytics failed again after a refresh for ${integration.providerIdentifier} ${integrationId}: ${
              retryErr instanceof Error ? retryErr.message : String(retryErr)
            }`,
          );
          return { synced: 0, read: 0 };
        }
      } else {
        this.logger.warn(
          `postsAnalytics failed for ${integration.providerIdentifier} ${integrationId}`,
          err as Error,
        );
        return { synced: 0, read: 0 };
      }
    }

    const capturedDay = dayjs.utc().startOf('day').toDate();
    // Read before this read's snapshots are written: a post with one for
    // today was already asked for today.
    const readToday = new Set(
      await this._repository.postIdsCapturedOn(integrationId, capturedDay),
    );
    const returned = new Set<string>();
    let synced = 0;
    for (const metrics of rows || []) {
      const post = byReleaseId.get(metrics.platformPostId);
      if (post && !readToday.has(post.id)) {
        returned.add(post.id);
      }
      if (!hasKnownPostMetric(metrics)) {
        continue;
      }
      if (!post) {
        continue;
      }
      await this._repository.upsertSnapshot({
        organizationId: post.organizationId,
        postId: post.id,
        integrationId: post.integrationId,
        capturedDay,
        impressions: metrics.impressions,
        reactions: metrics.reactions,
        comments: metrics.comments,
        shares: metrics.shares,
        raw: metrics.raw,
      });
      synced += 1;
    }

    return { synced, read: returned.size };
  }

  private reportsPostMetrics(providerIdentifier: string) {
    const provider =
      this._integrationManager.getSocialIntegration(providerIdentifier);
    return !!provider?.postsAnalytics && !provider.analyticsDisabled?.();
  }

  private manualOnly(providerIdentifier: string) {
    return !!this._integrationManager.getSocialIntegration(providerIdentifier)
      ?.analyticsManualOnly;
  }

  private async loadMappedPosts(
    organizationId: string,
    query: GetAnalyticsPostsDto,
  ) {
    const days = query.date || 30;
    const { from, to } = analyticsPublishDateRange(days);
    const integrationIds = query.integrationIds
      ? query.integrationIds.split(',').filter(Boolean)
      : undefined;

    const { syncing } = await this.maybeEnqueueStaleSync(organizationId);

    const posts = await this._repository.listPublishedPostsForAnalytics({
      organizationId,
      from,
      to,
      integrationIds,
    });

    const mapped = posts
      .filter((post) =>
        this.reportsPostMetrics(post.integration.providerIdentifier),
      )
      .map(mapSnapshotRow)
      .filter((row) => matchesAnalyticsQuery(row, query.q, query.platform));

    return { syncing, date: days, mapped };
  }

  async listPosts(organizationId: string, query: GetAnalyticsPostsDto) {
    const { syncing, date, mapped } = await this.loadMappedPosts(
      organizationId,
      query,
    );

    const sorted = sortAnalyticsPosts(mapped, query.sort, query.dir);
    const topReactions = topAnalyticsPosts(mapped, 'reactions');
    const topComments = topAnalyticsPosts(mapped, 'comments');

    const page = query.page ?? 0;
    const limit = query.limit ?? 20;
    const start = page * limit;

    return {
      syncing,
      date,
      total: sorted.length,
      page,
      limit,
      notes: ANALYTICS_AGENT_NOTES,
      columns: {
        comments: mapped.some((row) => row.comments != null),
        reactions: mapped.some((row) => row.reactions != null),
        impressions: mapped.some((row) => row.impressions != null),
        engagement: mapped.some((row) => row.engagementRate != null),
      },
      posts: sorted.slice(start, start + limit),
      top: topReactions,
      topReactions,
      topComments,
    };
  }

  async summary(organizationId: string, query: GetAnalyticsPostsDto) {
    const { syncing, date, mapped } = await this.loadMappedPosts(
      organizationId,
      query,
    );

    return {
      syncing,
      date,
      notes: ANALYTICS_AGENT_NOTES,
      ...summarizeAnalyticsPosts(mapped),
    };
  }

  async getPost(organizationId: string, postId: string) {
    const post = await this._repository.getPostForAnalytics(
      organizationId,
      postId,
    );
    if (!post) {
      return { error: 'not_found' as const };
    }

    const { syncing } = await this.maybeEnqueueStaleSync(organizationId);

    // The state first: a post that has not gone out has no release id
    // either, and was told to be connected to its published copy.
    if (post.state !== State.PUBLISHED) {
      return {
        error: 'not_published' as const,
        syncing,
        notes: ANALYTICS_AGENT_NOTES,
        id: post.id,
        state: post.state,
        platform: post.integration.providerIdentifier,
        channelName: post.integration.name,
        publishDate: post.publishDate.toISOString(),
        content: post.content,
      };
    }

    if (!post.releaseId || post.releaseId === 'missing') {
      return {
        error: 'missing_release' as const,
        syncing,
        notes: ANALYTICS_AGENT_NOTES,
        id: post.id,
        state: post.state,
        platform: post.integration.providerIdentifier,
        channelName: post.integration.name,
        publishDate: post.publishDate.toISOString(),
        content: post.content,
      };
    }

    if (!this.reportsPostMetrics(post.integration.providerIdentifier)) {
      return {
        error: 'unsupported' as const,
        syncing,
        notes: ANALYTICS_AGENT_NOTES,
        id: post.id,
        platform: post.integration.providerIdentifier,
        channelName: post.integration.name,
      };
    }

    return {
      syncing,
      notes: ANALYTICS_AGENT_NOTES,
      post: mapSnapshotRow(post),
    };
  }

  snapshotsForPost(organizationId: string, postId: string, days: number) {
    const { from, to } = analyticsPublishDateRange(days);
    return this._repository.listSnapshotsForPost(
      organizationId,
      postId,
      from,
      to,
    );
  }

  async postStatisticsSeries(
    organizationId: string,
    postId: string,
    days: number,
    live: Array<{
      label: string;
      data: Array<{ total: string; date: string }>;
      percentageChange: number;
    }>,
  ) {
    const { from, to } = analyticsPublishDateRange(days);
    const snapshots = await this.snapshotsForPost(
      organizationId,
      postId,
      days,
    );
    return overlaySnapshotSeries(live, snapshots, {
      rangeStart: from,
      rangeEnd: to,
    });
  }

  /**
   * One post's statistics for the public API and the MCP agent: what the
   * platform answers now (PostsService.checkPostAnalytics), as upstream
   * answers them. A provider that bills every read (analyticsManualOnly, X)
   * is never asked there; its numbers are the snapshots the Refresh button in
   * Analytics stored (owner, 2026-10-10).
   */
  async postAnalytics(organizationId: string, postId: string, days: number) {
    const live = await this._postsService.checkPostAnalytics(
      organizationId,
      postId,
      days,
    );
    if (!Array.isArray(live) || live.length) {
      return live;
    }

    const post = await this._repository.getPostForAnalytics(
      organizationId,
      postId,
    );
    if (
      !post ||
      !this.reportsPostMetrics(post.integration.providerIdentifier) ||
      !this.manualOnly(post.integration.providerIdentifier)
    ) {
      return live;
    }

    return this.snapshotChart(
      organizationId,
      postId,
      this._integrationService.analyticsDays(undefined, days),
    );
  }

  async snapshotChart(organizationId: string, postId: string, days: number) {
    const { from, to } = analyticsPublishDateRange(days);
    const snapshots = await this.snapshotsForPost(
      organizationId,
      postId,
      days,
    );
    return seriesFromSnapshots(snapshots, { rangeStart: from, rangeEnd: to });
  }
}
