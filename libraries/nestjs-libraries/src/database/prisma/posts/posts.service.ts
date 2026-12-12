import { withPostChannelDisplayName } from '@gitroom/nestjs-libraries/database/prisma/integrations/channel.display.name';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { PostsRepository } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.repository';
import { CreatePostDto } from '@gitroom/nestjs-libraries/dtos/posts/create.post.dto';
import { MediaDto } from '@gitroom/nestjs-libraries/dtos/media/media.dto';
import dayjs from 'dayjs';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import {
  INTERNAL_FAILURE_RETRYING,
  isUnconfirmedPostError,
  stoppedPostReason,
  UNCONFIRMED_POST_ERRORS,
  unconfirmedPostError,
} from '@gitroom/helpers/utils/post.error.message';
import {
  Integration,
  Post,
  Media,
  From,
  CreationMethod,
  State,
} from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { GetPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.dto';
import { GetPostsListDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.list.dto';
import { SearchPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/search.posts.dto';
import { groupBy, pick, shuffle, uniqBy } from 'lodash';
import { v4 as uuidv4 } from 'uuid';
import { CreateGeneratedPostsDto } from '@gitroom/nestjs-libraries/dtos/generator/create.generated.posts.dto';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import utc from 'dayjs/plugin/utc';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { ShortLinkService } from '@gitroom/nestjs-libraries/short-linking/short.link.service';
import { CreateTagDto } from '@gitroom/nestjs-libraries/dtos/posts/create.tag.dto';
import {
  minifyPostsList,
  minifyPosts,
} from '@gitroom/helpers/utils/posts.list.minify';
import { postWantsPublishNotice } from '@gitroom/helpers/utils/post.publish.notice';
import { readOrFetch } from '@gitroom/nestjs-libraries/integrations/read.or.fetch';
import sharp from 'sharp';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { Readable } from 'stream';
import { resolve, sep } from 'path';
import { OpenaiService } from '@gitroom/nestjs-libraries/openai/openai.service';
dayjs.extend(utc);
import * as Sentry from '@sentry/nestjs';
import { TemporalService } from 'nestjs-temporal-core';
import { TypedSearchAttributes } from '@temporalio/common';
import {
  hasSearchAttribute,
  organizationId,
  postId as postIdSearchParam,
} from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import { AnalyticsData } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { timer } from '@gitroom/helpers/utils/timer';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import {
  Disconnect,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { stripLinks } from '@gitroom/helpers/utils/strip.links';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import {
  publishedText,
  startsWithBlockTag,
} from '@gitroom/helpers/utils/strip.html.validation';
import { countLength } from '@gitroom/helpers/utils/count.length';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import {
  AI_FIXED_CREDIT_COSTS_PROPOSAL,
  CreditPricing,
  PUBLISH_CREDITS_SINCE,
  pricing,
  toCredits,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { CreditsService } from '@gitroom/nestjs-libraries/database/prisma/credits/credits.service';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import {
  MAX_POST_CONTENT_LENGTH,
  postContentPlainText,
  sanitizePostContent,
} from '@gitroom/helpers/utils/sanitize.post.content';
import { CreatePublicCommentDto } from '@gitroom/nestjs-libraries/dtos/comments/add.comment.dto';
import { AutomationService } from '@gitroom/nestjs-libraries/database/prisma/automations/automation.service';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';

type PostWithConditionals = Post & {
  integration?: Integration;
  childrenPost: Post[];
};


// How long a platform may take to release a post's public link before the
// open-post icon stops saying "try again in a minute".
const RELEASE_PENDING_WINDOW_HOURS = 24;

// A preview tells its team about a new comment at most once in this many
// seconds: the first comment of a burst rings the bell, the preview shows
// the rest.
const PREVIEW_COMMENT_NOTICE_EVERY_S = 3600;

// The comment as the notification quotes it: one line, cut at a length the
// notifications panel shows whole.
const commentExcerpt = (content: string) => {
  const line = content.replace(/\s+/g, ' ').trim();
  return line.length > 140 ? `${line.slice(0, 139).trimEnd()}…` : line;
};

@Injectable()
export class PostsService {
  private storage = UploadFactory.createStorage();
  constructor(
    private _postRepository: PostsRepository,
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _mediaService: MediaService,
    private _shortLinkService: ShortLinkService,
    private _openaiService: OpenaiService,
    private _temporalService: TemporalService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _subscriptionService: SubscriptionService,
    private _organizationService: OrganizationService,
    private _creditsService: CreditsService,
    private _automationService: AutomationService,
    private _notificationService: NotificationService
  ) {}

  /**
   * The monthly posts allowance, the way `POST /posts` checks it through its
   * policy (`PermissionsService`, which lives in the backend app and cannot
   * be reached from here): posts counted from the subscription's monthly
   * anniversary, against the tier's `posts_per_month`. For the MCP schedule
   * tool, which creates rows without passing that controller.
   */
  async assertPostsQuota(orgId: string) {
    if (!isBillingEnabled()) {
      return;
    }
    const subscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(orgId);
    const tier = subscription?.subscriptionTier || 'FREE';
    const limit = pricing[tier].posts_per_month;
    const refuse = () => {
      throw new SubscriptionException({
        action: AuthorizationActions.Create,
        section: Sections.POSTS_PER_MONTH,
      });
    };
    // FREE has no posts at all; no need to count.
    if (limit <= 0) {
      refuse();
    }
    const createdAt =
      subscription?.createdAt ||
      (await this._organizationService.getOrgById(orgId))?.createdAt ||
      new Date();
    const monthsPast = Math.abs(dayjs(createdAt).diff(dayjs(), 'month'));
    const count = await this.countPostsFromDay(
      orgId,
      dayjs(createdAt).add(monthsPast, 'month').toDate()
    );
    if (count >= limit) {
      refuse();
    }
  }

  searchForMissingThreeHoursPosts() {
    return this._postRepository.searchForMissingThreeHoursPosts();
  }

  getPostState(id: string) {
    return this._postRepository.getPostState(id);
  }

  updatePost(id: string, postId: string, releaseURL: string) {
    return this._postRepository.updatePost(id, postId, releaseURL);
  }

  shouldSkipPublishNotice(post?: { settings: string | null } | null) {
    return !postWantsPublishNotice(post?.settings);
  }

  /** The post a publish notice is about, found by the link it went live at. */
  getPublishedByReleaseUrl(orgId: string, releaseURL: string) {
    return this._postRepository.getPublishedByReleaseUrl(orgId, releaseURL);
  }

  claimPost(id: string, claimant: string, anyState: boolean) {
    return this._postRepository.claimPost(id, claimant, anyState);
  }

  getPublishClaim(id: string) {
    return this._postRepository.getPublishClaim(id);
  }

  updateResolvedRelease(
    id: string,
    orgId: string,
    releaseId: string,
    releaseURL: string
  ) {
    return this._postRepository.updateResolvedRelease(
      id,
      orgId,
      releaseId,
      releaseURL
    );
  }

  async getMissingContent(
    orgId: string,
    postId: string,
    forceRefresh = false
  ): Promise<{ id: string; url: string }[]> {
    const post = await this._postRepository.getPostById(postId, orgId);
    // A deleted post, or one on a removed channel, is not read from the
    // platform at all: PostQueen has given up that access.
    if (
      !post ||
      post.deletedAt ||
      post.integration?.deletedAt ||
      post.releaseId !== 'missing'
    ) {
      return [];
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      post.integration.providerIdentifier
    );

    if (!integrationProvider.missing) {
      return [];
    }

    const getIntegration = post.integration!;

    if (
      this._refreshIntegrationService.isExpired(getIntegration) ||
      forceRefresh
    ) {
      const data = await this._refreshIntegrationService.refresh(
        getIntegration
      );
      if (!data) {
        return [];
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this._integrationService.disconnectChannel(orgId, getIntegration);
        return [];
      }
    }

    try {
      return await integrationProvider.missing(
        getIntegration.internalId,
        getIntegration.token
      );
    } catch (e) {
      console.log(e);
      // Once, and not for a provider with nothing to renew with: as in
      // checkPostAnalytics, a refused read never flags such a channel.
      if (
        e instanceof RefreshToken &&
        !forceRefresh &&
        !integrationProvider.cannotRefreshToken
      ) {
        return this.getMissingContent(orgId, postId, true);
      }
    }

    return [];
  }

  async getPostById(postId: string, orgId: string) {
    return this._postRepository.getPostById(postId, orgId);
  }

  async getPostTimeline(postId: string, orgId: string) {
    return this._postRepository.getPostTimeline(postId, orgId);
  }

  async updateReleaseId(orgId: string, postId: string, releaseId: string) {
    // The update matches only a post still waiting for its id, so a wrong id
    // or a post that already has one reached Prisma as a 500.
    const post = await this._postRepository.getPostById(postId, orgId);
    if (!post || post.deletedAt) {
      throw new NotFoundException('Post not found');
    }
    if (post.releaseId !== 'missing') {
      throw new BadRequestException('This post is not waiting for a release id');
    }

    // the URL is a bonus: connecting must not fail when it cannot be fetched
    let releaseURL: string | undefined;
    try {
      releaseURL = await this._integrationManager
        .getSocialIntegration(post.integration.providerIdentifier)
        .releaseUrl?.(
          post.integration.token,
          String(releaseId),
          post.integration
        );
    } catch (e) {
      console.log(e);
    }

    return this._postRepository.updateReleaseId(
      postId,
      orgId,
      releaseId,
      releaseURL
    );
  }

  async resolveRelease(
    orgId: string,
    post: {
      id: string;
      releaseId: string;
      releaseURL: string;
      settings: string;
      integration: Integration;
    }
  ) {
    const integrationProvider = this._integrationManager.getSocialIntegration(
      post.integration.providerIdentifier
    );

    const resolved = await integrationProvider.resolveReleaseId?.(
      post.integration.token,
      post.releaseId,
      post.integration,
      JSON.parse(post.settings || '{}'),
      post.releaseURL
    );
    if (
      !resolved ||
      !('postId' in resolved) ||
      resolved.postId === post.releaseId
    ) {
      return {
        releaseId: post.releaseId,
        releaseURL: post.releaseURL,
        pending: !!resolved && 'pending' in resolved,
        unavailable: !!resolved && 'unavailable' in resolved,
      };
    }

    await this._postRepository.updateResolvedRelease(
      post.id,
      orgId,
      resolved.postId,
      resolved.releaseURL
    );
    return {
      releaseId: resolved.postId,
      releaseURL: resolved.releaseURL,
      pending: false,
      unavailable: false,
    };
  }

  async getReleaseURL(
    orgId: string,
    postId: string,
    forceRefresh = false
  ): Promise<{
    releaseURL: string;
    pending?: boolean;
    unavailable?: boolean;
    reconnect?: boolean;
  }> {
    const post = await this._postRepository.getPostById(postId, orgId);
    if (!post || post.deletedAt || !post.releaseURL) {
      return { releaseURL: '' };
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      post.integration.providerIdentifier
    );

    if (!integrationProvider.resolveReleaseId) {
      return { releaseURL: post.releaseURL };
    }

    const getIntegration = post.integration!;

    // A channel that is gone or waiting for the user is never asked, and
    // never refreshed: each click would fail the refresh again and send
    // another reconnect email. The stored link still opens; reconnect is a
    // hint the icon shows alongside it.
    if (
      getIntegration.deletedAt ||
      getIntegration.disabled ||
      getIntegration.refreshNeeded ||
      getIntegration.inBetweenSteps
    ) {
      return { releaseURL: post.releaseURL, reconnect: true };
    }

    // only refreshed once the platform rejects the token, so a post that is
    // already resolved never reaches the platform or the channel
    if (forceRefresh) {
      const data = await this._refreshIntegrationService.refresh(
        getIntegration
      );
      if (!data) {
        return { releaseURL: post.releaseURL, reconnect: true };
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this._integrationService.disconnectChannel(orgId, getIntegration);
        return { releaseURL: post.releaseURL, reconnect: true };
      }
    }

    try {
      const { releaseURL, pending, unavailable } = await this.resolveRelease(
        orgId,
        post
      );
      // A link the platform has not released a day after publishing is not
      // coming (removed by moderation, deleted, not public): open what is
      // stored rather than asking to try again forever.
      if (
        pending &&
        dayjs().diff(dayjs(post.publishDate), 'hour') >=
          RELEASE_PENDING_WINDOW_HOURS
      ) {
        return { releaseURL };
      }
      return { releaseURL, pending, unavailable };
    } catch (e) {
      console.log(e);
      // As in checkPostAnalytics: no refresh for a provider with nothing to
      // renew with, which the reconnect hint below answers instead
      if (
        e instanceof RefreshToken &&
        !forceRefresh &&
        !integrationProvider.cannotRefreshToken
      ) {
        return this.getReleaseURL(orgId, postId, true);
      }
      // a token still refused after a refresh, or a channel the platform
      // disconnected, will not work by trying again in a minute
      if (e instanceof RefreshToken || e instanceof Disconnect) {
        return { releaseURL: post.releaseURL, reconnect: true };
      }
    }

    return { releaseURL: post.releaseURL, pending: true };
  }

  async checkPostAnalytics(
    orgId: string,
    postId: string,
    date: number,
    forceRefresh = false
  ): Promise<AnalyticsData[] | { missing: true }> {
    // A post's statistics offer the app's 7, 30 and 90 days on every
    // network, and are cached by that number
    date = this._integrationService.analyticsDays(undefined, date);
    const post = await this._postRepository.getPostById(postId, orgId);
    // As in getMissingContent: nothing is read for a deleted post or a
    // removed channel.
    if (
      !post ||
      !post.releaseId ||
      post.deletedAt ||
      post.integration?.deletedAt
    ) {
      return [];
    }

    if (post.releaseId === 'missing') {
      return { missing: true };
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      post.integration.providerIdentifier
    );

    // A provider that bills every read (analyticsManualOnly, X) is never
    // read here: its numbers are the snapshots its Refresh button in
    // Analytics stored (owner, 2026-10-10), which the callers fall back to
    // (PostMetricsService.postAnalytics).
    if (
      !integrationProvider.postAnalytics ||
      integrationProvider.analyticsManualOnly
    ) {
      return [];
    }

    const getIntegration = post.integration!;

    // What the platform answered within the hour, before any token refresh:
    // a cached answer needs neither. A retry after a refused token skips it.
    const getIntegrationData = forceRefresh
      ? null
      : await ioRedis.get(`integration:${orgId}:${post.id}:${date}`);
    const cached = getIntegrationData ? JSON.parse(getIntegrationData) : null;
    // Earlier versions cached an empty answer too, an outage's included:
    // that is no answer, so the platform is asked again
    if (Array.isArray(cached) && cached.length) {
      return this._integrationService.withPeriodTotals(cached);
    }

    // A provider that reads post statistics without the token never needs it
    // refreshed first; a retry after a refused token still refreshes
    if (
      (this._refreshIntegrationService.isExpired(getIntegration) &&
        !integrationProvider.noRefreshBeforeCall) ||
      forceRefresh
    ) {
      const data = await this._refreshIntegrationService.refresh(
        getIntegration
      );
      if (!data) {
        return [];
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this._integrationService.disconnectChannel(orgId, getIntegration);
        return [];
      }
    }

    try {
      const { releaseId, pending } = await this.resolveRelease(orgId, post);
      // the platform has no final id yet, so it has no metrics either
      if (pending) {
        return [];
      }

      const loadAnalytics = this._integrationService.withPeriodTotals(
        await integrationProvider.postAnalytics(
          getIntegration.internalId,
          getIntegration.token,
          releaseId,
          date,
          getIntegration
        )
      );
      // A provider answers [] for an outage too: kept, it would hide the
      // post's numbers for the hour, so only an answer with metrics is cached
      if (loadAnalytics.length) {
        await ioRedis.set(
          `integration:${orgId}:${post.id}:${date}`,
          JSON.stringify(loadAnalytics),
          'EX',
          !process.env.NODE_ENV || process.env.NODE_ENV === 'development'
            ? 1
            : 3600
        );
      }
      return loadAnalytics;
    } catch (e) {
      // Retry once with a refreshed token: a token the platform still rejects
      // after a refresh used to recurse here until the stack ran out. Not for
      // a provider with nothing to renew with (cannotRefreshToken): its
      // refresh could only flag the channel and email a reconnect request,
      // and one refused read says nothing about publishing.
      if (
        e instanceof RefreshToken &&
        !forceRefresh &&
        !integrationProvider.cannotRefreshToken
      ) {
        return this.checkPostAnalytics(orgId, postId, date, true);
      }
      console.log(e);
    }

    return [];
  }

  async getStatistics(orgId: string, id: string) {
    const getPost = await this.getPostsRecursively(id, true, orgId, true);
    const content = getPost.map((p) => p.content);
    const shortLinksTracking = await this._shortLinkService.getStatistics(
      content
    );

    return {
      clicks: shortLinksTracking,
    };
  }

  async mapTypeToPost(
    body: CreatePostDto,
    organization: string,
    replaceDraft: boolean = false
  ): Promise<CreatePostDto> {
    if (!body?.posts?.every((p) => p?.integration?.id)) {
      throw new BadRequestException('All posts must have an integration id');
    }

    const mappedValues = {
      ...body,
      type: replaceDraft ? 'schedule' : body?.type,
      posts: await Promise.all(
        body?.posts?.map(async (post) => {
          // A removed channel keeps its row, so the plain lookup would take
          // the post and answer 200 for a channel that cannot publish.
          const integration =
            await this._integrationService.getIntegrationByIdNotDeleted(
              organization,
              post.integration.id
            );

          if (!integration) {
            throw new BadRequestException(
              `Integration with id ${post.integration.id} not found`
            );
          }

          return {
            ...post,
            // After the spread, not before. Post.type carries no validator, so
            // with the spread last a caller could set a per-post type of
            // 'draft' and skip that entry's settings validation while the
            // top-level type stayed 'schedule'.
            type: replaceDraft ? 'schedule' : body?.type,
            settings: {
              ...(post.settings || ({} as any)),
              __type: integration.providerIdentifier,
            },
          };
        }) || []
      ),
    };

    const validationPipe = new ValidationPipe({
      skipMissingProperties: false,
      transform: true,
      transformOptions: {
        enableImplicitConversion: true,
      },
    });

    return await validationPipe.transform(mappedValues, {
      type: 'body',
      metatype: CreatePostDto,
    });
  }

  async getPostsRecursively(
    id: string,
    includeIntegration = false,
    orgId?: string,
    isFirst?: boolean,
    forBrowser = false
  ): Promise<PostWithConditionals[]> {
    const post = await this._postRepository.getPost(
      id,
      includeIntegration,
      orgId,
      isFirst,
      forBrowser
    );

    if (!post) {
      return [];
    }

    return [
      post!,
      ...(post?.childrenPost?.length
        ? await this.getPostsRecursively(
            post?.childrenPost?.[0]?.id,
            false,
            orgId,
            false
          )
        : []),
    ];
  }

  /**
   * The posts the `/p/:id` share page shows. Pictures inside the content are
   * published only by a channel that takes them there (an article, a
   * newsletter), and only in the first post, so for anything else the page
   * drops them: a post created through the API could otherwise carry a
   * tracking pixel to whoever opens the link.
   */
  async getPublicPreview(id: string) {
    const posts = await this.getPostsRecursively(id, true);
    const [first] = posts;
    let settings = {};
    try {
      settings = JSON.parse(first?.settings || '{}');
    } catch {
      settings = {};
    }
    const keepFirst =
      !!first?.integration &&
      !!this._integrationManager
        .getSocialIntegration(first.integration.providerIdentifier)
        ?.inlineImages?.(settings);

    // A video attached while it was being normalized names the original,
    // which is removed once the converted file is saved. The page shows the
    // file its row has now, with the check updateMedia makes, but only reads:
    // the post is left as it is, and takes no poster from the row. A lookup
    // that fails shows the stored list, as before.
    const images: any[][] = posts.map((p) => {
      try {
        const image = JSON.parse(p.image || '[]');
        return Array.isArray(image) ? image : [];
      } catch (err) {
        return [];
      }
    });
    const liveRows = await this._mediaService
      .getMediaByIds([
        ...new Set(
          images
            .flat()
            .map((media) => media?.id)
            .filter((id): id is string => typeof id === 'string' && !!id)
        ),
      ])
      .catch((): { id: string; path: string }[] => []);

    return posts.map((p, index) => {
      const image = images[index].map((media) => {
        const live = media?.id
          ? liveRows.find((row) => row.id === media.id)
          : undefined;
        return live && hasExtension(live.path, 'mp4') && live.path !== media.path
          ? { ...media, path: live.path }
          : media;
      });
      const shown = image.some((media, i) => media !== images[index][i])
        ? { ...p, image: JSON.stringify(image) }
        : p;
      return index === 0 && keepFirst
        ? shown
        : { ...shown, content: (p.content || '').replace(/<img\b[^>]*>/gi, '') };
    });
  }

  // A failed post's error, as the calendar, the composer, the public API and
  // the agent tools show it. The stored error stays on the row after a retry
  // succeeds, so only a post that is failed now carries one. The publish run
  // stores fixed strings for a post or comment it sent but could not
  // confirm, which read as the notice the person was sent about it, naming
  // the network and the channel.
  private readablePostError<
    P extends {
      state?: string;
      error?: string | null;
      parentPostId?: string | null;
      integration?: { providerIdentifier: string; name: string } | null;
    }
  >(post: P): P {
    if (post.state !== 'ERROR') {
      return { ...post, error: null };
    }

    if (!UNCONFIRMED_POST_ERRORS.includes(post.error || '')) {
      return post;
    }

    const network = post.integration
      ? this._integrationManager.getSocialIntegrationName(
          post.integration.providerIdentifier
        )
      : 'the network';
    return {
      ...post,
      error: unconfirmedPostError(
        post.parentPostId ? 'comment' : 'post',
        network,
        post.integration?.name || network
      ),
    };
  }

  async getPosts(orgId: string, query: GetPostsDto) {
    return (await this._postRepository.getPosts(orgId, query)).map((post) =>
      this.readablePostError(post)
    );
  }

  /**
   * The posts as the public API and the agent tools list them: as getPosts,
   * with a post stopped because its channel needs reconnecting, is turned off
   * or was never finished read as a sentence (stoppedPostReason). The
   * calendar reads getPosts and translates the stored reason itself.
   */
  async getPostsWithReasons(orgId: string, query: GetPostsDto) {
    return (await this.getPosts(orgId, query)).map((post) => {
      const reason = post.integration
        ? stoppedPostReason(
            post.error,
            this._integrationManager.getSocialIntegrationName(
              post.integration.providerIdentifier
            ),
            post.integration.name
          )
        : undefined;
      return reason ? { ...post, error: reason } : post;
    });
  }

  async getPostsMinified(orgId: string, query: GetPostsDto) {
    return minifyPosts({
      posts: await this.getPosts(orgId, query),
    });
  }

  countPostsByState(orgId: string, integrationId: string) {
    return this._postRepository.countPostsByState(orgId, integrationId);
  }

  async getPostsList(orgId: string, query: GetPostsListDto) {
    const list = await this._postRepository.getPostsList(orgId, query);
    return minifyPostsList({
      ...list,
      posts: list.posts.map((post) => this.readablePostError(post)),
    });
  }

  async searchPosts(orgId: string, query: SearchPostsDto) {
    const found = await this._postRepository.searchPosts(orgId, query);
    return {
      ...found,
      posts: found.posts.map((post) => this.readablePostError(post)),
    };
  }

  async updateMedia(id: string, imagesList: any[], convertToJPEG = false) {
    try {
      let imageUpdateNeeded = false;
      // A video attached while it was still being normalized was saved with
      // the path its row had then; the row is what is current. One query for
      // the whole list, and a row that is gone leaves the post's copy alone.
      const liveRows = await this._mediaService.getMediaByIds(
        (imagesList || []).map((p: any) => p?.id).filter(Boolean)
      );
      const getImageList = await Promise.all(
        (
          await Promise.all(
            (imagesList || []).map(async (p: any) => {
              if (!p.path && p.id) {
                imageUpdateNeeded = true;
                return this._mediaService.getMediaById(p.id);
              }

              // Only a video: an image's path can differ on purpose (the
              // JPEG a provider converted it to was written back here).
              const live = p.id ? liveRows.find((row) => row.id === p.id) : undefined;
              if (live && hasExtension(live.path, 'mp4') && live.path !== p.path) {
                imageUpdateNeeded = true;
                return {
                  ...p,
                  path: live.path,
                  ...(this.takesRowPoster(p, live)
                    ? { thumbnail: live.thumbnail }
                    : {}),
                };
              }

              return p;
            })
          )
        )
          .filter((m) => this.isAllowedMediaPath(m?.path))
          .map((m) => {
            return {
              ...m,
              url:
                m.path.indexOf('http') === -1
                  ? process.env.FRONTEND_URL +
                    '/' +
                    (process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY || 'uploads') +
                    m.path
                  : m.path,
              // Was hardcoded 'image', videos included. This is the value the
              // publish payload carries and providers branch on it: gmb sends
              // `mediaFormat: PHOTO` for anything that is not 'video', telegram
              // picks sendPhoto over sendVideo. So an uploaded mp4 went to
              // those networks as a still.
              //
              // Read off the path rather than the row: Media has a `type`
              // column, but nothing has ever written to it, so every row still
              // carries the "image" default whatever was uploaded. mp4 is the
              // only video the uploaders accept (ALLOWED_EXT_TO_MIME,
              // LOCAL_STORAGE_ALLOWED_MIME).
              type: hasExtension(m.path, 'mp4') ? 'video' : 'image',
              path:
                m.path.indexOf('http') === -1
                  ? process.env.UPLOAD_DIRECTORY + m.path
                  : m.path,
            };
          })
          .map(async (m) => {
            if (!convertToJPEG) {
              return m;
            }

            // Every image format the library takes besides JPEG, not only
            // PNG: a provider that asks for JPEG accepts none of them as they
            // are. Named formats only, so a path with no known extension is
            // never downloaded on a guess. (BMP is left out: sharp cannot
            // read it, and the providers that convert refuse it up front.)
            if (
              m.type === 'image' &&
              ['png', 'webp', 'gif', 'avif', 'tif'].some((ext) =>
                hasExtension(m.path, ext)
              )
            ) {
              // The stored path can name any host, so it goes through the same
              // guarded reader the providers use. A file that cannot be read
              // or decoded goes out as it is, and the rest of the list is
              // still converted instead of the whole list being dropped.
              const imageBuffer = await readOrFetch(m.url).catch(
                (): null => null
              );
              // Transparency is laid on white: JPEG has no alpha, and sharp
              // would otherwise fill it with black. rotate() applies the EXIF
              // orientation first, since the JPEG is written without it.
              const buffer = imageBuffer
                ? await sharp(Buffer.from(imageBuffer))
                    .rotate()
                    .flatten({ background: '#ffffff' })
                    .jpeg({ quality: 100 })
                    .toBuffer()
                    .catch((): null => null)
                : null;
              if (!buffer) {
                return m;
              }

              imageUpdateNeeded = true;
              const { path, originalname } = await this.storage.uploadFile({
                buffer,
                mimetype: 'image/jpeg',
                size: buffer.length,
                path: '',
                fieldname: '',
                destination: '',
                stream: new Readable(),
                filename: '',
                originalname: '',
                encoding: '',
              });

              return {
                ...m,
                name: originalname,
                url:
                  path.indexOf('http') === -1
                    ? process.env.FRONTEND_URL +
                      '/' +
                      (process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY || 'uploads') +
                      path
                    : path,
                type: 'image',
                path:
                  path.indexOf('http') === -1
                    ? process.env.UPLOAD_DIRECTORY + path
                    : path,
              };
            }

            return m;
          })
      );

      if (imageUpdateNeeded) {
        await this._postRepository.updateImages(
          id,
          JSON.stringify(getImageList)
        );
      }

      return getImageList;
    } catch (err: any) {
      return (imagesList || []).filter((m) => this.isAllowedMediaPath(m?.path));
    }
  }

  // A video pointed at the file its row has now (updateMedia, the
  // uploadedPath lookup in createPost) takes the row's poster only when it
  // has no cover of its own. A thumbnail or a frame (thumbnailTimestamp) the
  // caller or the composer chose is kept: a thumbnail beats the frame on
  // every network that takes both. Otherwise the poster still comes along,
  // since the row cannot tell its automatic poster from a cover picked in
  // the composer's media settings, which writes to the row as well.
  private takesRowPoster(
    media: { thumbnail?: string | null; thumbnailTimestamp?: number | null },
    row: { thumbnail?: string | null }
  ) {
    return (
      !!row.thumbnail && !media?.thumbnail && media?.thumbnailTimestamp == null
    );
  }

  // A media path that is not a remote URL is read straight from the worker's
  // disk once UPLOAD_DIRECTORY is put in front of it, so it has to resolve
  // inside that directory.
  private isAllowedMediaPath(path: unknown) {
    if (typeof path !== 'string' || /^https?:\/\//.test(path)) {
      return true;
    }

    // containing "http" anywhere skips the UPLOAD_DIRECTORY prefix, and the
    // providers would then read it relative to the working directory
    if (path.indexOf('http') > -1) {
      return false;
    }

    const base = resolve(String(process.env.UPLOAD_DIRECTORY));
    const filePath = resolve(process.env.UPLOAD_DIRECTORY + path);
    return filePath.startsWith(base + sep);
  }

  async getPostGroupDebugExport(orgId: string, group: string) {
    const loadAll = await this._postRepository.getPostsByGroup(orgId, group);
    const errors = await this._postRepository.getErrorsByPostIds(
      loadAll.map((p) => p.id)
    );
    const posts = this.arrangePostsByGroup(loadAll, undefined);
    if (!posts.length) {
      throw new NotFoundException('Post not found');
    }
    const rootPost = posts[0] as any;

    return {
      type: 'draft' as const,
      shortLink: false,
      date: rootPost.publishDate.toISOString(),
      tags:
        rootPost.tags?.map((t: any) => ({
          value: t.tag.id,
          label: t.tag.name,
        })) || [],
      posts: [
        {
          integration: { id: 'REPLACE_WITH_LOCAL_INTEGRATION_ID' },
          group: rootPost.group,
          settings: JSON.parse(rootPost.settings || '{}'),
          value: posts.map((post) => ({
            content: post.content,
            image: JSON.parse(post.image || '[]'),
            delay: post.delay || 0,
          })),
        },
      ],
      _debug: {
        providerIdentifier: rootPost.integration?.providerIdentifier,
        providerName: rootPost.integration?.name,
        state: rootPost.state,
        error: rootPost.error,
        errors: errors.map((e) => ({
          message: e.message,
          platform: e.platform,
          body: e.body,
          createdAt: e.createdAt,
        })),
        originalGroup: group,
        originalPublishDate: rootPost.publishDate,
        exportedAt: new Date().toISOString(),
      },
    };
  }

  async getPostsByGroup(orgId: string, group: string) {
    const loadAll = await this._postRepository.getPostsByGroup(orgId, group);
    const posts = this.arrangePostsByGroup(loadAll, undefined);
    if (!posts.length) {
      throw new NotFoundException('Post not found');
    }

    const batch = posts[0].batchId
      ? await this._postRepository.getPostsByBatch(
          orgId,
          posts[0].batchId,
          group
        )
      : [];

    // The other channels the post was saved with (upstream a194e3f4). The
    // editor holds one post per channel, and a channel that repeats
    // differently is a post of its own.
    const siblings = uniqBy(
      Object.values(groupBy(batch, (post) => post.group))
        .map((batchPosts) => this.arrangePostsByGroup(batchPosts, undefined))
        .filter(
          (batchPosts) =>
            batchPosts.length &&
            batchPosts[0].integrationId !== posts[0].integrationId &&
            batchPosts[0].intervalInDays === posts[0].intervalInDays
        ),
      (batchPosts) => batchPosts[0].integrationId
    );

    return {
      ...(await this.groupForEditor(posts)),
      siblings: await Promise.all(
        siblings.map((batchPosts) => this.groupForEditor(batchPosts))
      ),
    };
  }

  // A post as the editor and GET /posts/:id answer it. The batch id stays
  // out: the siblings above are what the editor needs from it.
  private async groupForEditor(
    posts: PostWithConditionals[],
    convertToJPEG = false
  ) {
    // Only the first post of the thread carries its channel.
    const channel = posts?.[0]
      ? withPostChannelDisplayName(posts[0]).integration
      : undefined;
    return {
      group: posts?.[0]?.group,
      posts: await Promise.all(
        (posts || []).map(async ({ batchId, ...post }) => ({
          ...withPostChannelDisplayName(post),
          // The reason as the calendar and the post lists show it.
          error: this.readablePostError({
            state: post.state,
            error: post.error,
            parentPostId: post.parentPostId,
            integration: channel,
          }).error,
          image: await this.updateMedia(
            post.id,
            JSON.parse(post.image || '[]'),
            convertToJPEG
          ),
        }))
      ),
      integrationPicture: posts[0]?.integration?.picture,
      integration: posts[0].integrationId,
      // the editor keeps the comment automation with the channel's settings,
      // it is taken out of them again when the post is saved
      settings: {
        ...JSON.parse(posts[0].settings || '{}'),
        ...(posts[0].automationId
          ? { automationId: posts[0].automationId }
          : {}),
      },
    };
  }

  arrangePostsByGroup(all: any, parent?: string): PostWithConditionals[] {
    const findAll = all
      .filter((p: any) =>
        !parent ? !p.parentPostId : p.parentPostId === parent
      )
      .map(({ integration, ...all }: any) => ({
        ...all,
        ...(!parent ? { integration } : {}),
      }));

    return [
      ...findAll,
      ...(findAll.length
        ? findAll.flatMap((p: any) => this.arrangePostsByGroup(all, p.id))
        : []),
    ];
  }

  async getPost(orgId: string, id: string, convertToJPEG = false) {
    // Answers GET /posts/:id, the public API and the agent: no credentials.
    const posts = await this.getPostsRecursively(id, true, orgId, true, true);
    // An unknown id, or a comment's id, used to reach `posts[0].integrationId`
    // below and answer with a TypeError as a 500.
    if (!posts.length) {
      throw new NotFoundException('Post not found');
    }

    return this.groupForEditor(posts, convertToJPEG);
  }

  async getOldPosts(orgId: string, date: string) {
    return this._postRepository.getOldPosts(orgId, date);
  }

  public async updateTags(orgId: string, post: Post[]): Promise<Post[]> {
    const plainText = JSON.stringify(post);
    const extract = Array.from(
      plainText.match(/\(post:[a-zA-Z0-9-_]+\)/g) || []
    );
    if (!extract.length) {
      return post;
    }

    const ids = (extract || []).map((e) =>
      e.replace('(post:', '').replace(')', '')
    );
    const urls = await this._postRepository.getPostUrls(orgId, ids);
    const replaceTags = (text: string, escape = (url: string) => url) =>
      ids.reduce((acc, value) => {
        const findUrl = urls?.find?.((u) => u.id === value)?.releaseURL || '';
        return acc.replace(new RegExp(`\\(post:${value}\\)`, 'g'), () =>
          escape(findUrl.split(',')[0])
        );
      }, text);

    // The release URL is whatever the platform answered, and some of those
    // platforms run on a server the user picks (Lemmy, ListMonk). So it only
    // goes where a tag is written, the content and the settings (escaped for
    // their JSON), and never into the media list, which was validated before
    // this runs.
    return post.map((p) => ({
      ...p,
      content: p.content && replaceTags(p.content),
      settings:
        p.settings &&
        replaceTags(p.settings, (url) => JSON.stringify(url).slice(1, -1)),
    }));
  }

  public async checkInternalPlug(
    integration: Integration,
    orgId: string,
    id: string,
    settings: any
  ) {
    const plugs = Object.entries(settings).filter(([key]) => {
      return key.indexOf('plug-') > -1;
    });

    if (plugs.length === 0) {
      return [];
    }

    const parsePlugs = plugs.reduce((all, [key, value]) => {
      const [_, name, identifier] = key.split('--');
      all[name] = all[name] || { name };
      all[name][identifier] = value;
      return all;
    }, {} as any);

    const list: {
      name: string;
      integrations: { id: string }[];
      delay: string;
      active: boolean;
    }[] = Object.values(parsePlugs);

    return (list || []).flatMap((trigger) => {
      return (trigger?.integrations || []).flatMap((int) => ({
        type: 'internal-plug',
        post: id,
        originalIntegration: integration.id,
        integration: int.id,
        plugName: trigger.name,
        orgId: orgId,
        delay: +trigger.delay,
        information: trigger,
      }));
    });
  }

  public async checkPlugs(
    orgId: string,
    providerName: string,
    integrationId: string
  ) {
    const loadAllPlugs = this._integrationManager.getAllPlugs();
    const getPlugs = await this._integrationService.getPlugs(
      orgId,
      integrationId
    );

    const currentPlug = loadAllPlugs.find((p) => p.identifier === providerName);

    return getPlugs
      .filter((plug) => {
        return currentPlug?.plugs?.some(
          (p: any) => p.methodName === plug.plugFunction
        );
      })
      .map((plug) => {
        const runPlug = currentPlug?.plugs?.find(
          (p: any) => p.methodName === plug.plugFunction
        )!;
        return {
          type: 'global',
          plugId: plug.id,
          delay: runPlug.runEveryMilliseconds,
          totalRuns: runPlug.totalRuns,
        };
      });
  }

  /**
   * Ends every run still going for a post: the one waiting for its publish
   * date, a repeat waiting for its next turn, and the plugs a finished run is
   * still processing (repeat runs are started with the same `postId`, so the
   * search finds them too). The empty catches are on purpose: failing to find
   * or end a run is normal, it may have just finished.
   */
  private async terminatePostWorkflows(postId: string) {
    try {
      const workflows = this._temporalService.client
        .getRawClient()
        ?.workflow.list({
          query: `postId="${postId}" AND ExecutionStatus="Running"`,
        });

      for await (const executionInfo of workflows) {
        // Full-text search: keep only this post's own runs.
        if (!hasSearchAttribute(executionInfo, postIdSearchParam, postId)) {
          continue;
        }
        try {
          const workflow = await this._temporalService.client.getWorkflowHandle(
            executionInfo.workflowId
          );
          if (
            workflow &&
            (await workflow.describe()).status.name !== 'TERMINATED'
          ) {
            await workflow.terminate();
          }
        } catch (err) {}
      }
    } catch (err) {}
  }

  async deletePost(orgId: string, group: string) {
    const post = await this._postRepository.deletePost(orgId, group);

    if (post?.id) {
      await this.terminatePostWorkflows(post.id);
      // What was set aside to publish it goes back.
      await this.syncAfterSave(orgId, post.id);

      return { id: post.id };
    }

    // a group that matches no post of this organization
    return { error: true };
  }

  /**
   * Stops a published post from repeating. What it already published stays,
   * on the platform and here.
   *
   * Clearing the interval alone is not enough. A run reads the interval before
   * it publishes, and the one that published last is already waiting to start
   * the next repeat, which publishes without looking at the interval again. So
   * the runs still going for the post are ended, as deletePost ends them. That
   * also drops any plug still waiting on the last repeat, the same as a delete.
   * No workflow changes: the next repeat is simply never started.
   */
  async stopRepeat(orgId: string, group: string) {
    const post = await this._postRepository.getRootPostByGroup(orgId, group);
    if (!post) {
      throw new NotFoundException('Post not found');
    }

    // Before it is published, the Repeat control in the editor clears it, and
    // ending the run here would cancel the first publish with it.
    if (post.state !== 'PUBLISHED') {
      throw new BadRequestException(
        'Only a published post can be stopped from repeating. Edit the post to change its repeat.'
      );
    }

    // Already stopped: nothing is waiting, and ending the runs would only
    // drop the plugs of a post that no longer repeats.
    if (!post.intervalInDays) {
      return { id: post.id };
    }

    await this._postRepository.stopRepeat(orgId, group);
    await this.terminatePostWorkflows(post.id);
    // The next run's reservation goes back.
    await this.syncAfterSave(orgId, post.id);

    return { id: post.id };
  }

  /**
   * Deleting a channel takes its posts with it. `getPostsForChannel` has no
   * state filter, so that list is every group the channel ever had, and each
   * deletePost above costs two queries plus a Temporal visibility search and a
   * terminate per running workflow. Firing all of them at once exhausted the
   * Prisma pool on busy channels while the HTTP request sat there, so they run
   * a few at a time. Rejections are returned, not thrown: the channel delete
   * must still happen.
   */
  async deletePostsByGroups(orgId: string, groups: string[]) {
    const results: PromiseSettledResult<any>[] = [];
    const chunkSize = 5;

    for (let i = 0; i < groups.length; i += chunkSize) {
      results.push(
        ...(await Promise.allSettled(
          groups
            .slice(i, i + chunkSize)
            .map((group) => this.deletePost(orgId, group))
        ))
      );
    }

    return results;
  }

  async countPostsFromDay(orgId: string, date: Date) {
    return this._postRepository.countPostsFromDay(orgId, date);
  }

  getPostByForWebhookId(id: string, orgId: string, integrationId: string) {
    return this._postRepository.getPostByForWebhookId(id, orgId, integrationId);
  }

  async startWorkflow(
    taskQueue: string,
    postId: string,
    orgId: string,
    state: State
  ) {
    await this.terminatePostWorkflows(postId);

    if (state === 'DRAFT') {
      return;
    }

    try {
      await this._temporalService.client
        .getRawClient()
        ?.workflow.start('postWorkflowV1012', {
          workflowId: `post_${postId}`,
          taskQueue: 'main',
          workflowIdConflictPolicy: 'TERMINATE_EXISTING',
          args: [
            {
              taskQueue: taskQueue,
              postId: postId,
              organizationId: orgId,
            },
          ],
          typedSearchAttributes: new TypedSearchAttributes([
            {
              key: postIdSearchParam,
              value: postId,
            },
            {
              key: organizationId,
              value: orgId,
            },
          ]),
        });
    } catch (err) {
      // Rethrown, not swallowed. This used to be `catch (err) {}`, which made
      // the failure unreportable *by construction*: `createPost` attaches a
      // `.catch` that reports to Sentry and logs, and that handler could never
      // run because this promise could never reject. An unreachable Temporal
      // therefore looked exactly like a successful schedule — HTTP 200, a row
      // in QUEUE, and nothing anywhere to say the post would never publish.
      //
      // The terminate sweep above (terminatePostWorkflows) keeps its empty
      // catches on purpose: failing to find or kill a previous execution is
      // normal, and the start below uses TERMINATE_EXISTING anyway.
      throw err;
    }
  }

  /**
   * "Add a thread finisher" (X, Threads, Bluesky) was a setting nothing ever
   * published. When a post is saved it becomes the thread's last part, and the
   * switch is stored off so the next edit shows it as a normal part instead of
   * adding it again. validatePosts runs on the same result, so the part is
   * checked like any other. Finishers saved while the composer used a rich
   * editor are HTML already; plain text becomes one paragraph per line. The
   * request's own parts are cleaned before they get here, by CreatePostDto or
   * withCleanContent; this one is built here, so it is cleaned here.
   */
  private withThreadFinisher(post: { value?: any[]; settings?: any }) {
    const settings = post.settings || {};
    const text = settings.active_thread_finisher
      ? String(settings.thread_finisher || '').trim()
      : '';
    if (!text) {
      return { value: post.value || [], settings };
    }

    // The rich editor always opened with a block tag; "<me>" in plain text
    // is not HTML.
    const html = startsWithBlockTag(text)
      ? text
      : text
          .split('\n')
          .map((line) =>
            line.trim()
              ? `<p>${line
                  .replace(/&/g, '&amp;')
                  .replace(/</g, '&lt;')
                  .replace(/>/g, '&gt;')}</p>`
              : '<p></p>'
          )
          .join('');

    return {
      value: [
        ...(post.value || []),
        {
          id: makeId(10),
          content: sanitizePostContent(html),
          image: [],
          delay: 0,
        },
      ],
      settings: { ...settings, active_thread_finisher: false },
    };
  }

  /**
   * The posts of a dashboard request with each part's content cleaned the way
   * CreatePostDto will store it. The dashboard validates the raw body (up to
   * 50 MB) before the DTO runs, so that a failure comes back per channel.
   * Cleaning first validates what will be saved, and it bounds the parse in
   * validatePosts: parse5 takes about 40 s on a megabyte of short empty tags,
   * which the sanitizer flattens. The MCP tool cleans the same way, and the
   * credits quote prices what this returns.
   */
  withCleanContent(posts: unknown): any[] {
    return (Array.isArray(posts) ? posts : []).map((post) => ({
      ...post,
      value: Array.isArray(post?.value)
        ? post.value.map((part: any) => {
            // Refused as the DTO refuses it, rather than cut short.
            if (
              typeof part?.content === 'string' &&
              part.content.length > MAX_POST_CONTENT_LENGTH
            ) {
              throw new BadRequestException('The post content is too long.');
            }
            return { ...part, content: sanitizePostContent(part?.content) };
          })
        : post?.value,
    }));
  }

  /**
   * Server-side validation that used to live on the client (`checkValidity` +
   * the manage modal loop). Runs the provider's settings DTO validation, the
   * provider `checkValidity` (media rules) and the empty-content / too-long
   * character checks. Returns one result per post so the frontend can show the
   * same toasts it did before — and so `/posts` can refuse to create invalid
   * posts.
   */
  async validatePosts(
    orgId: string,
    posts: Array<{
      integration: { id: string };
      value: Array<{
        content?: string;
        image?: Array<{ path: string; thumbnail?: string }>;
      }>;
      settings?: any;
    }>
  ) {
    const creditPricing = await this._creditsService.creditPricing(orgId);
    const results = await Promise.all(
      (posts || []).map(async (post) => {
        // The same lookup as mapTypeToPost: a removed channel is refused here
        // too, instead of validating a post that could never be saved.
        const integration =
          await this._integrationService.getIntegrationByIdNotDeleted(
            orgId,
            post?.integration?.id
          );

        // A channel of a network removed from the code has no provider to
        // check it against and can never publish, so it is refused the same way.
        const provider =
          integration &&
          this._integrationManager.getSocialIntegration(
            integration.providerIdentifier
          );

        if (!integration || !provider) {
          throw new BadRequestException(
            `Integration with id ${post?.integration?.id} not found`
          );
        }

        let additionalSettings: any[] = [];
        try {
          additionalSettings = JSON.parse(
            integration.additionalSettings || '[]'
          );
        } catch {
          additionalSettings = [];
        }

        const settings = post.settings || {};
        const value = this.withThreadFinisher(post).value;
        const media = value.map((p) => p.image || []);
        // One text per entry for the empty / too-long checks below: what
        // will be posted, so plain "Tom & Jerry" counts 11 characters, not
        // the 15 of its stored "Tom &amp; Jerry".
        const texts = value.map((p) => publishedText('normal', p.content || ''));
        // And, for the provider's own rules, each entry exactly as the
        // publish activity will hand it over as `message`.
        const messages = value.map((p) =>
          publishedText(
            provider.editor,
            p.content || '',
            provider.mentionFormat,
            !!provider.inlineImages?.(settings)
          )
        );

        // Settings DTO validation — mirrors the client `form.trigger()`.
        let valid = true;
        let settingsError = '';
        let settingsErrorKey = '';
        if (provider?.dto) {
          const instance = plainToInstance(provider.dto, settings, {
            enableImplicitConversion: false,
          });
          const validationErrors = await validate(instance as object, {
            skipMissingProperties: false,
          });
          settingsError = this.firstValidationError(validationErrors);
          settingsErrorKey = this.firstValidationErrorKey(validationErrors);
          valid = validationErrors.length === 0;
        }

        // Provider-specific media validation (the old client `checkValidity`).
        let errors: string | true = true;
        try {
          errors = await provider.checkValidity(
            media,
            settings,
            additionalSettings,
            messages
          );
        } catch (err: any) {
          errors = err?.message || 'Invalid media';
        }

        const maximumCharacters = provider.maxLength(additionalSettings, settings);

        const emptyContent = value.some((a, index) => {
          const strip = texts[index];
          const length = countLength(integration.providerIdentifier, strip);
          return length === 0 && (a.image || []).length === 0;
        });

        const tooLong = texts.some((strip) => {
          const counted = countLength(integration.providerIdentifier, strip);
          return counted > (maximumCharacters || 1000000);
        });

        // What publishing it costs from the credits balance, set aside when
        // it is scheduled.
        const credits = !isBillingEnabled()
          ? 0
          : toCredits(
          value.reduce(
            (sum, part, index) =>
              sum +
              this.publishCost(
                creditPricing,
                integration.providerIdentifier,
                settings,
                part.content || '',
                index
              ),
            0
          )
        );

        return {
          id: integration.id,
          identifier: integration.providerIdentifier,
          name: integration.name,
          credits,
          valid,
          settingsError,
          // The setting the first error is about, so a client that built the
          // settings itself (the Copilot card) can say which key to add.
          settingsErrorKey,
          errors,
          emptyContent,
          tooLong,
          maximumCharacters,
        };
      })
    );

    // Across the channels of the request: the same text on two accounts of
    // a network that forbids it is that channel's error, after its own, with
    // the way to fix it in Create Post, which shows it before saving.
    const repeated = this.repeatedTextChannels(
      results.map((result, index) => ({
        id: result.id,
        identifier: result.identifier,
        settings: posts[index]?.settings,
        value: posts[index]?.value,
      }))
    );
    return results.map((result) =>
      result.errors === true && repeated.has(result.id)
        ? {
            ...result,
            errors: `${repeated.get(result.id)} In Create Post, select this channel and choose "Write a separate version".`,
          }
        : result
    );
  }

  /**
   * The channels of one request that would publish the same text as another
   * channel of the same network, on a network whose rules forbid the same
   * text on more than one account (the provider's uniqueTextPerAccount), by
   * channel id, with the refusal to show. Every part of a thread counts, each
   * as the provider publishes it, so spacing alone does not make two texts
   * different; the first channel with a text keeps it. An empty part is not
   * compared: two posts with only the same picture are not the same text.
   * The thread finisher is added after this, so it is not compared either.
   */
  repeatedTextChannels(
    posts: Array<{
      id: string;
      identifier: string;
      settings?: any;
      value?: Array<{ content?: string }>;
    }>
  ) {
    const refused = new Map<string, string>();
    const firstWith = new Map<string, string>();
    for (const post of posts) {
      const provider = this._integrationManager.getSocialIntegration(
        post.identifier
      );
      if (!provider?.uniqueTextPerAccount) {
        continue;
      }
      const settings = post.settings || {};
      for (const [index, part] of (post.value || []).entries()) {
        // The settings say what kind of post the first part is (an article,
        // say); the parts after it go out as comments, and are compared as
        // they are published.
        const partSettings = index === 0 ? settings : {};
        const text = provider
          .uniqueTextPerAccount(
            publishedText(
              provider.editor,
              part?.content || '',
              provider.mentionFormat,
              !!provider.inlineImages?.(partSettings)
            ),
            partSettings
          )
          .replace(/\s+/g, ' ')
          .trim();
        if (!text) {
          continue;
        }
        const key = `${post.identifier}\n${text}`;
        const first = firstWith.get(key);
        if (!first) {
          firstWith.set(key, post.id);
        } else if (first !== post.id && !refused.has(post.id)) {
          refused.set(
            post.id,
            `${provider.name} does not allow the same text on more than one account. Give each ${provider.name} account its own text.`
          );
        }
      }
    }
    return refused;
  }

  /** Returns the first class-validator message (incl. nested children), or ''. */
  private firstValidationError(errors: any[]): string {
    for (const e of errors || []) {
      if (e?.constraints) {
        return Object.values(e.constraints as Record<string, string>)[0] || '';
      }
      const child = e?.children?.length
        ? this.firstValidationError(e.children)
        : '';
      if (child) {
        return child;
      }
    }
    return '';
  }

  private firstValidationErrorKey(errors: any[]): string {
    for (const e of errors || []) {
      if (e?.constraints) {
        return String(e.property || '');
      }
      const child = e?.children?.length
        ? this.firstValidationErrorKey(e.children)
        : '';
      if (child) {
        return `${e.property}.${child}`;
      }
    }
    return '';
  }

  // The repository saves every type but a draft or an update in QUEUE, and a
  // publishing workflow starts for it. Such a save is going out, whatever
  // its type is called, so it gets the checks a schedule gets: asking for
  // `schedule` or `now` by name let a type the DTO never saw skip them.
  private queuesPost(type: string | undefined) {
    return type !== 'draft' && type !== 'update';
  }

  // A schedule-type save targeting an already-PUBLISHED post republishes it to
  // the platform: require the explicit `republish` opt-in instead. The message
  // doubles as the confirmation dialog for API/MCP automation.
  private guardAgainstRepublish(
    post: { state: State; publishDate: Date; integration?: { providerIdentifier: string } } | null,
    source: 'createPost' | 'changeDate'
  ) {
    if (post?.state !== 'PUBLISHED') {
      return;
    }

    const howToUpdate =
      source === 'createPost' ? `use type 'update'` : `use action 'update'`;

    throw new BadRequestException(
      `This post was already published on ${dayjs
        .utc(post.publishDate)
        .format('YYYY-MM-DD HH:mm')} UTC. Saving it this way would publish it again to ${
        post.integration?.providerIdentifier || 'the channel'
      }. To edit without republishing, ${howToUpdate}. To intentionally publish again, pass republish: true.`
    );
  }

  // Whether a run of a post is still going: one that wrote ERROR and
  // publishes again (workflows v1.0.8 and up) is mid-send. Asked the way
  // terminatePostWorkflows finds the runs a save would end, so a repeat's
  // own run (`post_<id>_<rand>`) counts as well as `post_<id>`. Undefined
  // when Temporal could not be asked.
  private async isPublishRunning(postId: string) {
    try {
      const workflows = this._temporalService.client
        .getRawClient()
        ?.workflow.list({
          query: `postId="${postId}" AND ExecutionStatus="Running"`,
        });

      for await (const executionInfo of workflows) {
        // Full-text search: keep only this post's own runs.
        if (hasSearchAttribute(executionInfo, postIdSearchParam, postId)) {
          return true;
        }
      }
      return false;
    } catch (err) {
      return undefined;
    }
  }

  // A failed post that is still being sent: its run is publishing it again
  // after a failure of ours or of the network. Moving or queueing it would
  // end that run mid-send, and the next publish could post it twice. What
  // Temporal answers decides; the "we are trying again" text only while it
  // cannot be asked, since the text outlives a run that was ended from
  // outside or whose last write failed, and saving it as a draft is then
  // the way out.
  private async guardStillSending(post: {
    id: string;
    state: State;
    error?: string | null;
  }) {
    if (post.state !== 'ERROR') {
      return;
    }
    const running = await this.isPublishRunning(post.id);
    if (
      running ||
      (running === undefined && post.error === INTERNAL_FAILURE_RETRYING)
    ) {
      throw new BadRequestException(
        'This post is still being sent: PostQueen is trying again. Wait for it to finish before you change it.'
      );
    }
  }

  // A failed post that may be out already must not go out again unasked:
  // the network failed while taking it or it was never confirmed (its error
  // says so), or it went live with a problem and kept its link. A failed
  // post moved to drafts keeps both, so such a draft is refused alike. The
  // composer's banner says the same on the failed post itself.
  private guardMayBeLive(
    post: {
      state: State;
      error?: string | null;
      releaseURL?: string | null;
      integration?: { providerIdentifier: string; name: string } | null;
    } | null,
    // Only the public API (and the CLI on it) can pass `republish: true`
    publicApi = false
  ) {
    if (
      !post ||
      (post.state !== 'ERROR' && post.state !== 'DRAFT') ||
      !(post.releaseURL || isUnconfirmedPostError(post.error))
    ) {
      return;
    }

    const network = post.integration
      ? this._integrationManager.getSocialIntegrationName(
          post.integration.providerIdentifier
        )
      : 'the network';
    throw new BadRequestException(
      `This post may be live on ${network} already. Please check your ${
        post.integration?.name || network
      } account first, to avoid duplicates. If it is not there, duplicate the post and schedule the copy.${
        publicApi ? ' To intentionally publish it again, pass republish: true.' : ''
      }`
    );
  }

  // An update changes a post that exists, named by the first entry of its
  // thread. The rows are upserted by id, so an id that matched nothing created
  // a new main post instead: in QUEUE, because an update leaves the state
  // alone, with no workflow started for it, and the hourly sweep then
  // published it. Only the first entry is checked: a comment added while
  // editing is new, and the composer gives it an id of its own making. Every
  // post is checked before any is written, so a refusal writes nothing.
  //
  // An update writes the date it is given, and a scheduled post waits in a
  // workflow that read its date when it started (see changeDate): the card
  // moved while the post still went out at the old time. Answers the queued
  // posts the update moves to another minute, whose runs are re-armed once
  // saved; like changeDate's `update`, it refuses to move one into the past,
  // which re-arming would publish at once.
  private async guardUpdateTargets(orgId: string, body: CreatePostDto) {
    const moved = new Set<string>();
    for (const post of body.posts) {
      const id = post.value?.[0]?.id;
      const existing = id
        ? await this._postRepository.getPostById(id, orgId)
        : null;
      if (!existing || existing.deletedAt || existing.parentPostId) {
        throw new BadRequestException(
          `type 'update' changes an existing post: value[0].id must be the id of a post in this workspace (the main post, not a comment). To create a post, use type 'draft', 'schedule' or 'now'.`
        );
      }
      const date = dayjs.utc(post.date || body.date);
      if (
        existing.state !== 'QUEUE' ||
        date.isSame(dayjs.utc(existing.publishDate), 'minute')
      ) {
        continue;
      }
      if (date.isBefore(dayjs.utc())) {
        throw new BadRequestException(
          "A scheduled post cannot be moved to a date that already passed. To publish it now, use type 'now', or 'schedule' with that date."
        );
      }
      moved.add(existing.id);
    }
    return moved;
  }

  /**
   * A post with media our generators made carries the platform's own "Made
   * with AI" label (the provider names its settings key) when whoever saved
   * it left the label out: MCP, the public API, the CLI, Auto Post, a Copilot
   * card. Only on providers that ask for it (`aiLabelAutoApply`). The
   * composer ticks the box itself and sends it either way, so a box the
   * person unticked stays unticked; a value a caller set is kept.
   */
  private async labelAiMedia(
    orgId: string,
    aiLabelSetting: string | undefined,
    post: CreatePostDto['posts'][number]
  ) {
    const settings = post.settings as unknown as Record<string, unknown>;
    if (!aiLabelSetting || !settings || settings[aiLabelSetting] != null) {
      return;
    }
    const mediaIds = [
      ...new Set(
        (post.value || [])
          .flatMap((p) => p.image || [])
          .map((image: any) => image?.id)
          .filter((id): id is string => typeof id === 'string' && !!id)
      ),
    ];
    if (
      (await this._mediaService.findAiGeneratedMediaIds(orgId, mediaIds))
        .length
    ) {
      settings[aiLabelSetting] = true;
    }
  }

  async createPost(
    orgId: string,
    body: CreatePostDto,
    creationMethod: CreationMethod,
    // An out-of-band update of an existing post (see createOrUpdatePost)
    inPlace = false
  ): Promise<any[]> {
    const moved =
      body.type === 'update'
        ? await this.guardUpdateTargets(orgId, body)
        : new Set<string>();

    // Every caller lands here (the composer, the public API, MCP, Copilot
    // cards, Auto Post), so the same text going out on two accounts of a
    // network that forbids it is refused here too, before anything is saved.
    if (this.queuesPost(body.type)) {
      const [refusal] = this.repeatedTextChannels(
        body.posts.map((post) => ({
          id: post.integration.id,
          identifier: (post.settings as any)?.__type,
          settings: post.settings,
          value: post.value,
        }))
      ).values();
      if (refusal) {
        throw new BadRequestException(refusal);
      }
    }

    // Every check that can refuse the request runs for every channel before
    // any channel is written. Checked one channel at a time, a refusal on the
    // second channel came after the first was saved and scheduled, and a
    // caller retrying the error (an agent, usually) got the first one twice.
    // Writing one channel does not change what these checks read for
    // another, unless two channels name the same post, so the same requests
    // are refused, only before anything is saved.
    for (const post of body.posts) {
      const queues = this.queuesPost(body.type);
      const existing =
        (queues || body.type === 'draft') && post.value?.[0]?.id
          ? await this._postRepository.getPostById(post.value[0].id, orgId)
          : null;
      // A post that went out is never turned back into a draft: it is live
      // on the network, and the composer never offers it. The Copilot card,
      // the public API and MCP are told how to edit it instead.
      if (body.type === 'draft' && existing?.state === 'PUBLISHED') {
        throw new BadRequestException(
          `This post was already published, so it cannot be saved as a draft. To edit it without publishing it again, use type 'update'.`
        );
      }
      // Whatever it asks for, a save never ends the run still sending a
      // failed post: the composer's own save would post it twice. A draft
      // ends it too (startWorkflow terminates the run before it skips the
      // start), and scheduling that draft later would post it again.
      if (existing) {
        await this.guardStillSending(existing);
      }
      // The public API may save over a post it names without its group. The
      // rows then moved to a new group, and the comments the request left out
      // stayed chained to them and went out with the post. With the stored
      // group, the sweep removes them, as it does for the composer's edit,
      // which always sends the group. (Upstream keeps the old behaviour.)
      if (!post.group && post.value?.[0]?.id) {
        const stored =
          queues || body.type === 'draft'
            ? existing
            : await this._postRepository.getPostById(post.value[0].id, orgId);
        if (stored && !stored.deletedAt && !stored.parentPostId) {
          post.group = stored.group;
        }
      }
      if (queues && existing && !body.republish) {
        this.guardAgainstRepublish(existing, 'createPost');
        // A failed post itself is the composer's to decide, with its banner;
        // a draft that came from one shows nothing and is refused here
        if (existing.state === 'DRAFT') {
          this.guardMayBeLive(
            existing,
            creationMethod === 'API' || creationMethod === 'CLI'
          );
        }
      }

      // Media entries carrying an id but no path are resolved from the database
      // at publish time by id alone, so a borrowed id would pull another
      // organization's file into this post. Reject them at the door, where the
      // organization is still in scope.
      const borrowedMediaIds = [
        ...new Set(
          (post.value || [])
            .flatMap((p) => p.image || [])
            .filter((image: any) => image?.id && !image?.path)
            .map((image: any) => image.id as string)
        ),
      ];

      if (borrowedMediaIds.length) {
        const owned = await this._mediaService.findOwnedMediaIds(
          orgId,
          borrowedMediaIds
        );

        if (owned.length !== borrowedMediaIds.length) {
          throw new BadRequestException('Media not found');
        }
      }

      // The MCP tool, the CLI and the public API name media by path and make
      // up an id for it. A video still being converted is swapped for its
      // converted file at publish time by media id, so a made-up id leaves the
      // post pointing at the original, which is removed once the conversion
      // is done. Use the id of this organization's media row with that path.
      // A conversion that finished first has moved the file already, so the
      // path the caller was handed (the row's uploadedPath) becomes the
      // converted one here, the way publishing would have swapped it.
      const mediaPaths = [
        ...new Set(
          (post.value || [])
            .flatMap((p) => p.image || [])
            .map((image: any) => image?.path)
            .filter(Boolean) as string[]
        ),
      ];

      if (mediaPaths.length) {
        const rows = await this._mediaService.findOwnedMediaByPaths(
          orgId,
          mediaPaths
        );
        // Uploaded paths first, so a row asked for by its current path wins.
        const rowByPath = new Map<string, (typeof rows)[number]>([
          ...rows
            .filter((row) => row.uploadedPath)
            .map((row) => [row.uploadedPath!, row] as const),
          ...rows.map((row) => [row.path, row] as const),
        ]);

        post.value = (post.value || []).map((p) => ({
          ...p,
          image: (p.image || []).map((image: any) => {
            const row = rowByPath.get(image?.path);
            if (!row) {
              return image;
            }
            if (row.path === image.path) {
              return { ...image, id: row.id };
            }
            return {
              ...image,
              id: row.id,
              path: row.path,
              ...(this.takesRowPoster(image, row)
                ? { thumbnail: row.thumbnail }
                : {}),
            };
          }),
        }));

        // Publish reads a video's row by id as well, so an id left over
        // after that must be this organization's or no media row at all.
        const unmatchedIds = [
          ...new Set(
            (post.value || [])
              .flatMap((p) => p.image || [])
              .filter((image: any) => image?.id && !rowByPath.has(image?.path))
              .map((image: any) => image.id as string)
          ),
        ];

        if (unmatchedIds.length) {
          const owned = (
            await this._mediaService.findOwnedMediaIds(orgId, unmatchedIds)
          ).map((row) => row.id);
          const foreign = await this._mediaService.getMediaByIds(
            unmatchedIds.filter((id) => !owned.includes(id))
          );

          if (foreign.length) {
            throw new BadRequestException('Media not found');
          }
        }
      }

      // createOrUpdatePost refuses a post id of another organization, but
      // only once it is writing. Checking here as well refuses the id before
      // the first channel is saved. A plain Error, like the repository's, so
      // the response stays what it was.
      const postIds = (post.value || []).map((p) => p.id).filter(Boolean);
      if (
        postIds.length &&
        (await this._postRepository.countPostsOfOtherOrganizations(
          orgId,
          postIds
        ))
      ) {
        throw new Error('Post not found');
      }
    }

    // Then prepare the content of every channel (thread finisher, short links,
    // stripped links), so a link shortener failing on the second channel does
    // not leave the first one saved either.
    for (const post of body.posts) {
      const provider = this._integrationManager.getSocialIntegration(
        (post.settings as any)?.__type
      );
      const removeLinks = !!provider?.stripLinks?.(post.settings);

      // A settings-only update promises the content stays as it is.
      if (body.type !== 'update') {
        const finished = this.withThreadFinisher(post);
        post.value = finished.value;
        post.settings = finished.settings;
      }
      // An update too: one can replace the media (updatePostAttachments),
      // and a label set either way is kept.
      if (provider?.aiLabelAutoApply) {
        await this.labelAiMedia(orgId, provider.aiLabelSetting, post);
      }

      const messages = (post.value || []).map((p) => p.content);
      // No point shortlinking links on platforms that strip them out anyway
      const updateContent =
        !body.shortLink || removeLinks
          ? messages
          : await this._shortLinkService.convertTextToShortLinks(
              orgId,
              messages
            );

      post.value = (post.value || []).map((p, i) => ({
        ...p,
        content: removeLinks ? stripLinks(updateContent[i]) : updateContent[i],
      }));
    }

    // What each channel costs to publish is set aside when it is saved to go
    // out, so the balance is asked about all of them at once, before any is
    // written.
    await this.assertPublishCredits(orgId, [body]);

    const postList = [];
    // Links the channels saved together, so the editor opens them as one
    // post. A post that already has a batch keeps it (see the repository).
    const batchId = uuidv4();

    // A comment automation of another organization or platform is never
    // attached, and one deleted since the editor loaded the post is removed.
    // While comment automations are off, none is attached at all.
    for (const post of body.posts) {
      if (
        post.automationId &&
        !(await this._automationService.canAttach(
          orgId,
          post.automationId,
          (post.settings as any)?.__type
        ))
      ) {
        post.automationId = '';
      }
    }

    for (const post of body.posts) {
      const { posts, previousPost } =
        await this._postRepository.createOrUpdatePost(
          body.type,
          orgId,
          body.type === 'now'
            ? dayjs().format('YYYY-MM-DDTHH:mm:00')
            : post.date || body.date,
          post,
          body.tags,
          creationMethod,
          body.inter,
          inPlace,
          batchId
        );

      if (!posts?.length) {
        return [] as any[];
      }

      // Before the workflow can pick it up. An edit that replaced the first
      // item leaves the old one's reservation to be handed back.
      for (const rootId of new Set([
        posts[0].id,
        previousPost || posts[0].id,
      ])) {
        await this.syncAfterSave(orgId, rootId);
      }

      // An update starts nothing, unless it moved a queued post (see
      // guardUpdateTargets): its run is re-armed for the new time. Read on the
      // saved row: a post its run published, or that was deleted, while this
      // request was on its way must not be restarted.
      if (
        body.type !== 'update' ||
        (moved.has(posts[0].id) &&
          posts[0].state === 'QUEUE' &&
          !posts[0].deletedAt)
      ) {
        // The row is already written, so a failure here does not undo the post:
        // it leaves it in QUEUE with nothing scheduled to publish it. Swallowing
        // that made an unreachable Temporal look exactly like a successful
        // schedule, so record it. The request still succeeds, because the post
        // does exist and can be rescheduled.
        this.startWorkflow(
          post.settings.__type.split('-')[0].toLowerCase(),
          posts[0].id,
          orgId,
          posts[0].state
        ).catch((err) => {
          Sentry.captureException(err, {
            tags: { area: 'post_workflow_start' },
            extra: { postId: posts[0].id, orgId },
          });
          console.error(
            `Could not start the publishing workflow for post ${posts[0].id}. It will not go out until it is rescheduled.`,
            err
          );
        });
      }

      // The platform sends the comments only to a subscribed channel: saving
      // a post is also the moment to renew a subscription the platform
      // dropped.
      if (post.automationId) {
        this._automationService
          .subscribeIntegration(orgId, post.integration.id)
          .catch(() => {});
      }

      // After the workflow has started, and never able to fail the save: a
      // highlight that outlives its text is cosmetic, a post with nothing
      // scheduled to publish it is not.
      const existingIds = (post.value || []).map((p) => p.id).filter(Boolean);
      await this.detachStaleAnchors(
        posts.filter((p) => existingIds.includes(p.id))
      ).catch((err) => {
        Sentry.captureException(err, {
          tags: { area: 'preview_comment_anchors' },
          extra: { postId: posts[0].id, orgId },
        });
      });

      Sentry.metrics.count('post_created', 1);
      postList.push({
        postId: posts[0].id,
        integration: post.integration.id,
      });
    }

    return postList;
  }

  // Update ONLY the provider settings of a not-yet-published post (scheduled or
  // draft). The passed keys are merged into the existing settings; content and
  // publish date stay as they are, so the running publish workflow is left
  // untouched (type "update"). Shared by the agent/MCP tool and the public API
  // PUT /posts/:id/settings so both go through one path.
  async updatePostSettings(
    orgId: string,
    postId: string,
    settings: Record<string, any>,
    creationMethod: CreationMethod
  ) {
    return this.updateUnpublishedPost(
      orgId,
      postId,
      { settings },
      creationMethod
    );
  }

  // Same as updatePostSettings for the media of the main post: the passed list
  // replaces the existing one, an empty list removes all of it. Shared by the
  // agent/MCP tool and the public API PUT /posts/:id/attachments.
  async updatePostAttachments(
    orgId: string,
    postId: string,
    attachments: MediaDto[],
    creationMethod: CreationMethod
  ) {
    return this.updateUnpublishedPost(
      orgId,
      postId,
      { image: attachments },
      creationMethod
    );
  }

  // Changes a post that was not published yet in place: the passed settings
  // are merged in, the passed media replace the main post's, and everything
  // else (content, comments, date, state) stays.
  private async updateUnpublishedPost(
    orgId: string,
    postId: string,
    changes: { settings?: Record<string, any>; image?: MediaDto[] },
    creationMethod: CreationMethod
  ): Promise<{ postId: string; publishDate: string }> {
    // Ordered as post -> comments, root includes integration and tags.
    const ordered = await this.getPostsRecursively(postId, true, orgId, true);

    const [root] = ordered;
    if (!root) {
      throw new NotFoundException('Post not found');
    }

    if (root.parentPostId) {
      throw new BadRequestException(
        'This id belongs to a comment, pass the id of the main post'
      );
    }

    if (root.state !== 'QUEUE' && root.state !== 'DRAFT') {
      throw new BadRequestException(
        'Only scheduled posts that were not published yet (or drafts) can be updated'
      );
    }

    if (
      root.state === 'QUEUE' &&
      dayjs.utc(root.publishDate).isBefore(dayjs.utc())
    ) {
      throw new BadRequestException(
        'The publish time of this post already passed, it cannot be updated'
      );
    }

    // A path is any file on the upload domain, another workspace's included,
    // so new media has to come from this organization's library. What the
    // post already carries may stay. createPost then swaps each path for the
    // id of its media row, as it does for every caller naming media by path.
    let mainImage = changes.image;
    if (changes.image) {
      let current: {
        path?: string;
        alt?: string;
        thumbnail?: string;
        thumbnailTimestamp?: number;
      }[] = [];
      try {
        current = JSON.parse(root.image || '[]');
      } catch (err) {}
      const kept = new Set(current.map((media) => media?.path));
      const added = [
        ...new Set(
          changes.image
            .map((media) => media.path)
            .filter((path) => !kept.has(path))
        ),
      ];
      const owned = added.length
        ? await this._mediaService.findOwnedMediaByPaths(orgId, added)
        : [];
      const ownedPaths = new Set(
        owned.flatMap((row) => [row.path, row.uploadedPath])
      );
      const foreign = added.filter((path) => !ownedPaths.has(path));
      if (foreign.length) {
        throw new BadRequestException(
          `Media not found: ${foreign.join(', ')}. Upload it to the media library first.`
        );
      }

      // A file the post keeps keeps its alt text and cover: the CLI passes
      // the paths alone, and so may an agent. What the caller passes wins, an
      // empty alt text included. The cover is one choice, a thumbnail or a
      // frame (a thumbnail beats the frame on every network that takes both),
      // so a caller passing either gets neither of the old ones back. A video
      // converted since one side was handed its path is the same file,
      // related through its row the way createPost relates it.
      mainImage = changes.image.map(
        (media: MediaDto & { thumbnailTimestamp?: number }) => {
          const row = owned.find(
            (r) => r.path === media.path || r.uploadedPath === media.path
          );
          const was =
            current.find((c) => c?.path === media.path) ||
            (row &&
              current.find(
                (c) =>
                  !!c?.path &&
                  (c.path === row.path || c.path === row.uploadedPath)
              ));
          if (!was) {
            return media;
          }
          const left = [
            ...(media.alt === undefined ? (['alt'] as const) : []),
            ...(media.thumbnail === undefined &&
            media.thumbnailTimestamp === undefined
              ? (['thumbnail', 'thumbnailTimestamp'] as const)
              : []),
          ].filter((key) => was[key] != null);
          return { ...media, ...pick(was, left) };
        }
      );
    }

    const integration = (root as any).integration;

    let existingSettings: Record<string, any>;
    try {
      existingSettings = JSON.parse(root.settings || '{}');
    } catch (err) {
      existingSettings = {};
    }

    // Merge: only the passed keys change, everything else stays.
    const mergedSettings = {
      ...existingSettings,
      ...(changes.settings || {}),
      __type: integration.providerIdentifier,
    };

    // Keep the existing content/ids so the posts are updated in place (the
    // workflow identity is preserved) - only the passed changes differ.
    const value = ordered.map((p) => {
      let image = [];
      try {
        image = JSON.parse(p.image || '[]');
      } catch (err) {}
      return {
        id: p.id,
        content: p.content,
        delay: p.delay || 0,
        image: p.id === root.id && mainImage ? mainImage : image,
      };
    });

    // Same server-side validation as the dashboard / public create route.
    const [validation] = await this.validatePosts(orgId, [
      {
        integration: { id: integration.id },
        settings: mergedSettings,
        value: value.map((p) => ({ content: p.content, image: p.image })),
      },
    ]);

    if (validation.emptyContent) {
      throw new BadRequestException(
        `${validation.name}: Your post should have at least one character or one image.`
      );
    }

    if (root.state !== 'DRAFT') {
      if (!validation.valid) {
        throw new BadRequestException(
          `${validation.name}: ${
            validation.settingsError || 'Please fix your settings'
          }`
        );
      }

      if (validation.errors !== true) {
        throw new BadRequestException(
          `${validation.name}: ${validation.errors}`
        );
      }

      if (validation.tooLong) {
        throw new BadRequestException(
          `${validation.name}: The maximum characters is ${validation.maximumCharacters}`
        );
      }
    }

    const date = dayjs.utc(root.publishDate).format('YYYY-MM-DDTHH:mm:ss');

    const [output] = await this.createPost(
      orgId,
      {
        date,
        // In-place update: keep the current state and leave the running
        // publish workflow alone.
        type: 'update',
        shortLink: false,
        // The repository writes the interval on every update, so a repeating
        // post would stop repeating without it.
        inter: root.intervalInDays || undefined,
        tags: ((root as any).tags || []).map((t: any) => ({
          value: t.tag.name,
          label: t.tag.name,
        })),
        posts: [
          {
            integration,
            group: root.group,
            settings: mergedSettings,
            value,
          },
        ],
      } as any,
      creationMethod,
      // In place: keep the group stable (a client may have the calendar open
      // while the post is updated out of band, and the calendar links posts by
      // group) and everything an edit in the dashboard resets.
      true
    );

    if (!output) {
      throw new BadRequestException('Failed to update the post');
    }

    return {
      postId: output.postId,
      publishDate: date,
    };
  }

  /** Paid for from the credits balance, and handed back if it fails. */
  async separatePosts(orgId: string, content: string, len: number) {
    return this._creditsService.withCredits(
      orgId,
      {
        key: `separate:${makeId(20)}`,
        amount:
          AI_FIXED_CREDIT_COSTS_PROPOSAL[
            await this._creditsService.creditPricing(orgId)
          ].separatePosts,
        action: 'separate_posts',
      },
      () => this._openaiService.separatePosts(content, len, orgId)
    );
  }

  // Every item of a post's thread is reserved under the post's id, so all of
  // a post's reservations share one prefix.
  private publishKey(rootId: string, partId = '') {
    return `publish:${rootId}:${partId}`;
  }

  // What one item of a thread costs to publish, in hundredths: 0 on a
  // network that does not bill per post. `index` 0 is the post itself. A
  // "(post:<id>)" placeholder goes out as the link to that post (updateTags),
  // so it is priced as one.
  private publishCost(
    creditPricing: CreditPricing,
    providerIdentifier: string,
    settings: any,
    message: string,
    index: number
  ) {
    return (
      this._integrationManager
        .getSocialIntegration(providerIdentifier)
        ?.creditCost?.(
          {
            type: 'publish',
            message: (message || '').replace(
              /\(post:[a-zA-Z0-9-_]+\)/g,
              'https://postqueen.app/p'
            ),
            settings,
            index,
          },
          creditPricing
        ) || 0
    );
  }

  // Whether a network bills each post, and so has reservations to keep.
  private billsPerPost(providerIdentifier?: string) {
    return (
      !!providerIdentifier &&
      !!this._integrationManager.getSocialIntegration(providerIdentifier)
        ?.creditCost
    );
  }

  private async reservedFor(orgId: string, rootId?: string) {
    if (!rootId) {
      return 0;
    }
    const open = await this._creditsService.reservations(
      orgId,
      this.publishKey(rootId)
    );
    return open.reduce((sum, reservation) => sum + reservation.credits, 0);
  }

  // A post keeps credits set aside while it is going to publish: scheduled,
  // or published and repeating (for its next run).
  private reservesPublish(post: {
    state: State;
    intervalInDays: number | null;
    deletedAt?: Date | null;
  }) {
    return (
      !post.deletedAt &&
      (post.state === 'QUEUE' ||
        (post.state === 'PUBLISHED' && !!post.intervalInDays))
    );
  }

  /**
   * What saving these posts sets aside for publishing them, in hundredths:
   * each channel's thread at its network's price, next to what the post
   * already has reserved (an edit reuses it). `needed` is what the balance
   * has to cover; below zero, the save hands credits back.
   */
  async publishCredits(
    orgId: string,
    type: CreatePostDto['type'],
    posts: CreatePostDto['posts']
  ) {
    const creditPricing = await this._creditsService.creditPricing(orgId);
    const priced = (posts || []).filter((post) => post?.integration?.id);
    const channels = await Promise.all(
      priced.map(async (post) => {
        const settings = post.settings as any;
        const rootId = post.value?.[0]?.id;
        // Priced by the channel as it is saved, never by what the request
        // says it is.
        const providerIdentifier = (
          await this._integrationService.getIntegrationByIdNotDeleted(
            orgId,
            post.integration.id
          )
        )?.providerIdentifier;
        // As it will be saved: every save but an update adds the thread
        // finisher.
        const value =
          type === 'update'
            ? post.value || []
            : this.withThreadFinisher(post).value;
        const costs: number[] = providerIdentifier
          ? value.map((part: { content?: string }, index: number) =>
              this.publishCost(
                creditPricing,
                providerIdentifier,
                settings,
                part?.content || '',
                index
              )
            )
          : [];

        let goesOut = this.queuesPost(type);
        if (type === 'update' && rootId) {
          const root = await this._postRepository.getPostById(rootId, orgId);
          goesOut = !!root && this.reservesPublish(root);
        }

        return {
          integration: post.integration.id,
          providerIdentifier,
          settings,
          costs: goesOut ? costs : [],
          cost: goesOut ? costs.reduce((sum, cost) => sum + cost, 0) : 0,
          reserved: await this.reservedFor(orgId, rootId),
        };
      })
    );

    return {
      channels,
      needed: channels.reduce(
        (sum, channel) => sum + channel.cost - channel.reserved,
        0
      ),
      creditPricing,
    };
  }

  /**
   * What publishing these posts will cost, in credits, for the composer to
   * confirm before it saves them: per channel and in total, and how much of
   * it the balance still has to cover (an edit reuses what the post has
   * reserved). Each channel says its network, how many of its posts are
   * priced as a post with a link, and the network's price for a plain post
   * and for one with a link, the same where a link changes nothing. Nothing
   * with billing off.
   */
  async quotePublishCredits(
    orgId: string,
    type: CreatePostDto['type'],
    posts: CreatePostDto['posts']
  ) {
    if (!isBillingEnabled()) {
      return { credits: 0, needed: 0, channels: [] };
    }
    const { channels, needed, creditPricing } = await this.publishCredits(
      orgId,
      type,
      posts
    );
    return {
      credits: toCredits(channels.reduce((sum, c) => sum + c.cost, 0)),
      needed: toCredits(Math.max(0, needed)),
      channels: channels
        .filter((channel) => channel.cost)
        .map((channel) => {
          // With the post's own settings, as it is charged: an X article
          // keeps the links a tweet loses.
          const rates = {
            post: this.publishCost(
              creditPricing,
              channel.providerIdentifier!,
              channel.settings,
              '',
              0
            ),
            link: this.publishCost(
              creditPricing,
              channel.providerIdentifier!,
              channel.settings,
              'https://example.com',
              0
            ),
          };
          return {
            integration: channel.integration,
            identifier: channel.providerIdentifier,
            credits: toCredits(channel.cost),
            links:
              rates.link > rates.post
                ? channel.costs.filter((cost) => cost === rates.link).length
                : 0,
            rates: { post: toCredits(rates.post), link: toCredits(rates.link) },
          };
        }),
    };
  }

  /**
   * Refused with a 402 before anything is saved, for every channel of every
   * request at once, so a group is never half scheduled for want of credits.
   */
  async assertPublishCredits(
    orgId: string,
    requests: Array<Pick<CreatePostDto, 'type' | 'posts'>>
  ) {
    if (!isBillingEnabled()) {
      return;
    }
    let needed = 0;
    for (const request of requests) {
      needed += (await this.publishCredits(orgId, request.type, request.posts))
        .needed;
    }
    if (needed > 0) {
      await this._creditsService.assertAvailable(orgId, needed);
    }
  }

  // What each item of a saved post's thread costs to publish, by the key
  // its reservation goes under.
  private async savedThreadCosts(orgId: string, rootId: string) {
    const thread = await this.getPostsRecursively(rootId, true, orgId);
    const [root] = thread;
    const costs = new Map<string, number>();
    if (root?.integration) {
      const creditPricing = await this._creditsService.creditPricing(orgId);
      const settings = JSON.parse(root.settings || '{}');
      thread.forEach((part, index) => {
        const cost = this.publishCost(
          creditPricing,
          root.integration!.providerIdentifier,
          settings,
          part.content,
          index
        );
        if (cost) {
          costs.set(this.publishKey(rootId, part.id), cost);
        }
      });
    }
    return { root, costs };
  }

  /** `assertPublishCredits` for a post already saved, about to be queued. */
  async assertSavedPublishCredits(orgId: string, rootId: string) {
    if (!isBillingEnabled()) {
      return;
    }
    const { costs } = await this.savedThreadCosts(orgId, rootId);
    let needed = -(await this.reservedFor(orgId, rootId));
    costs.forEach((cost) => (needed += cost));
    if (needed > 0) {
      await this._creditsService.assertAvailable(orgId, needed);
    }
  }

  /**
   * Makes what is set aside for a post match what it will publish: each item
   * of its thread at its price while the post is scheduled or repeats,
   * nothing otherwise, and nothing for an item no longer in the thread.
   *
   * After a save, `allowOverdraft`: the check that may refuse ran before the
   * post was saved, so what was saved is reserved even if another spend got
   * in between. What that leaves owed is not published on: `payForPublish`
   * uses a reservation only once it is paid for. A repeating post reserving
   * its next run is refused instead, item by item, and a run with nothing
   * reserved is charged when it publishes.
   */
  async syncPublishReservation(
    orgId: string,
    rootId: string,
    allowOverdraft = true
  ) {
    if (!isBillingEnabled()) {
      return;
    }

    const open = await this._creditsService.reservations(
      orgId,
      this.publishKey(rootId)
    );
    const { root, costs } = await this.savedThreadCosts(orgId, rootId);
    const wanted =
      root && this.reservesPublish(root) ? costs : new Map<string, number>();

    for (const [key, amount] of wanted) {
      try {
        await this._creditsService.reserve(orgId, {
          key,
          amount,
          action: 'publish',
          meta: { postId: rootId },
          allowOverdraft,
        });
      } catch (err) {
        if (allowOverdraft) {
          throw err;
        }
      }
    }

    for (const { idempotencyKey } of open) {
      if (idempotencyKey && !wanted.has(idempotencyKey)) {
        await this._creditsService.release(orgId, idempotencyKey);
      }
    }
  }

  // After a save the post stands whatever happens to its reservation; a sync
  // that fails is reported rather than failing the save.
  private async syncAfterSave(orgId: string, rootId: string) {
    await this.syncPublishReservation(orgId, rootId).catch((err) =>
      Sentry.captureException(err, {
        tags: { area: 'publish_credits' },
        extra: { postId: rootId, orgId },
      })
    );
  }

  // The post a thread item belongs to: itself, or the first item of its group.
  private async rootOf(
    part: Pick<
      Post,
      'id' | 'organizationId' | 'group' | 'parentPostId' | 'intervalInDays'
    >
  ) {
    return part.parentPostId
      ? this._postRepository.getRootPostByGroup(part.organizationId, part.group)
      : part;
  }

  // Whether an item that never had a reservation was scheduled before posts
  // cost credits, and so goes out free: saved before the switch, and not a
  // repeating post that has already published once (each run after that is
  // a new publish).
  private scheduledBeforeCredits(
    part: Pick<Post, 'createdAt'>,
    root: { intervalInDays: number | null; releaseId?: string | null }
  ) {
    return (
      new Date(part.createdAt) < PUBLISH_CREDITS_SINCE &&
      !(root.intervalInDays && root.releaseId)
    );
  }

  /**
   * Pays for one item of a thread as it publishes, from the reservation made
   * when it was scheduled, once that is paid for: one a save left owed (it
   * reserved after another spend took the credits its check saw) is handed
   * back and refused with a 402 unless credits have paid it since. One whose
   * reservation is gone (a repeat that could not reserve its next run, a
   * save whose reservation failed) is charged now, and refused with a 402
   * when the balance cannot pay. An item scheduled before posts cost credits
   * goes out free.
   */
  async payForPublish(providerIdentifier: string, item: Pick<Post, 'id'>) {
    if (!isBillingEnabled() || !this.billsPerPost(providerIdentifier)) {
      return;
    }

    // The workflow hands over a trimmed copy of the row, without its place
    // in the thread; the row says which post it belongs to.
    const part = await this._postRepository.getPostById(item.id);
    const root = part && (await this.rootOf(part));
    if (!part || !root) {
      return;
    }

    const key = this.publishKey(root.id, part.id);
    if (await this._creditsService.honour(part.organizationId, key)) {
      return;
    }
    if (
      !(await this._creditsService.everReserved(part.organizationId, key)) &&
      this.scheduledBeforeCredits(part, root)
    ) {
      return;
    }

    const amount = this.publishCost(
      await this._creditsService.creditPricing(part.organizationId),
      providerIdentifier,
      JSON.parse(part.settings || '{}'),
      part.content,
      part.parentPostId ? 1 : 0
    );
    await this._creditsService.spend(part.organizationId, {
      key,
      amount,
      action: 'publish',
      meta: { postId: root.id },
    });
  }

  /**
   * An item published: its reservation is used, under the id the network
   * gave it, and a repeating post reserves its next run. Never throws: the
   * item is live, and failing here would report it as not.
   */
  async settlePublish(partId: string, releaseId: string) {
    if (!isBillingEnabled()) {
      return;
    }

    try {
      const part = await this._postRepository.getPostById(partId);
      if (!part || !this.billsPerPost(part.integration?.providerIdentifier)) {
        return;
      }
      const root = await this.rootOf(part);
      if (!root) {
        return;
      }

      await this._creditsService.settle(
        part.organizationId,
        this.publishKey(root.id, part.id),
        releaseId
      );

      if (root.intervalInDays) {
        await this.syncPublishReservation(part.organizationId, root.id, false);
      }
    } catch (err) {
      Sentry.captureException(err, {
        tags: { area: 'publish_credits' },
        extra: { partId },
      });
    }
  }

  /**
   * Hands back what was set aside for items that will not publish: the one
   * that failed and the items after it in the run's thread. A post that
   * failed before its thread was read hands back all of it.
   */
  async releasePublish(partId: string, thread?: { id: string }[]) {
    if (!isBillingEnabled()) {
      return;
    }

    const part = await this._postRepository.getPostById(partId);
    if (!part || !this.billsPerPost(part.integration?.providerIdentifier)) {
      return;
    }
    const root = await this.rootOf(part);
    if (!root) {
      return;
    }

    const from = (thread || []).findIndex((item) => item?.id === partId);
    const keys =
      from !== -1
        ? thread!.slice(from).map((p) => this.publishKey(root.id, p.id))
        : root.id === part.id
        ? (
            await this._creditsService.reservations(
              part.organizationId,
              this.publishKey(root.id)
            )
          ).map((reservation) => reservation.idempotencyKey!)
        : [this.publishKey(root.id, part.id)];
    for (const key of keys) {
      await this._creditsService.release(part.organizationId, key);
    }
  }

  async changeState(
    id: string,
    state: State,
    err?: any,
    body?: any,
    reason?: string
  ) {
    return this._postRepository.changeState(id, state, err, body, reason);
  }

  async changePostStatus(
    orgId: string,
    id: string,
    status: 'draft' | 'schedule'
  ) {
    const getPostById = await this._postRepository.getPostById(id, orgId);
    if (!getPostById) {
      throw new BadRequestException('Post not found');
    }

    // A comment goes out with its main post: as a draft it would still be
    // published, and a run of its own fails and keeps what it set aside.
    if (getPostById.parentPostId) {
      throw new BadRequestException(
        'This id belongs to a comment, pass the id of the main post'
      );
    }

    if (getPostById.state === 'PUBLISHED') {
      throw new BadRequestException('Cannot change status of a published post');
    }

    // As upstream (owner, 2026-12-09): a channel that is switched off,
    // waiting for a reconnect or connected without its page takes the post,
    // and at its time the workflow fails it with the notice that says how to
    // fix the channel. A failed post moves to drafts, and is queued again,
    // unless it is still being sent, or, to be queued, may be out already.
    await this.guardStillSending(getPostById);
    if (status === 'schedule') {
      this.guardMayBeLive(getPostById);
    }

    // A draft can be saved with settings the network would refuse, and a
    // failed post may have failed on them. Queueing it is the point where
    // POST /posts would have checked them, so the same rules run here,
    // before a publishing workflow starts.
    if (
      status === 'schedule' &&
      (getPostById.state === 'DRAFT' || getPostById.state === 'ERROR')
    ) {
      const post = await this.getPost(orgId, id);
      const [check] = await this.validatePosts(orgId, [
        {
          integration: { id: post.integration },
          value: post.posts.map((p) => ({ content: p.content, image: p.image })),
          settings: post.settings,
        },
      ]);

      let error = '';
      if (check.emptyContent) {
        error = 'Your post should have at least one character or one image.';
      } else if (!check.valid) {
        error = check.settingsError || 'Please fix your settings';
      } else if (check.errors !== true) {
        error = check.errors;
      } else if (check.tooLong) {
        error = 'post is too long, please fix it';
      }

      if (error) {
        throw new BadRequestException(`${check.name}: ${error}`);
      }
    }

    const state: State = status === 'draft' ? 'DRAFT' : 'QUEUE';

    // Idempotent: already a draft — skip Temporal churn.
    if (status === 'draft' && getPostById.state === 'DRAFT') {
      return { id, state };
    }

    // Already queued, and its run has claimed it: it is being published right
    // now. A restart would end that run mid-send, and the claim it leaves
    // behind turns the post into "could not confirm". A claim with no run
    // left behind it is restarted as before, and the new run reports it.
    if (
      status === 'schedule' &&
      getPostById.state === 'QUEUE' &&
      getPostById.publishClaim &&
      (await this.isPublishRunning(id)) !== false
    ) {
      return { id, state };
    }

    if (status === 'schedule') {
      await this.assertSavedPublishCredits(orgId, id);
    }

    // A failed post keeps its link and its error as a draft, as upstream's
    // plain state change keeps them: they say whether it may be live.
    if (status === 'draft' && getPostById.state === 'ERROR') {
      await this._postRepository.changeState(id, state);
    } else if (status === 'draft') {
      await this._postRepository.setPostDraft(id);
    } else {
      await this._postRepository.changeState(id, state);
    }
    // Queued, it sets aside what it costs to publish; a draft hands it back.
    await this.syncAfterSave(orgId, id);

    try {
      await this.startWorkflow(
        getPostById.integration.providerIdentifier.split('-')[0].toLowerCase(),
        getPostById.id,
        orgId,
        state
      );
    } catch (err) {
      // The row has already moved to QUEUE, so a start failure here means a
      // post the user believes is scheduled with nothing scheduled to publish
      // it. Not fatal to the request — the hourly sweep can still pick it up
      // while it is inside the two-day window — but it must not be invisible.
      Sentry.captureException(err, {
        tags: { area: 'post_workflow_start', path: 'changePostStatus' },
        extra: { postId: id, orgId },
      });
      Logger.error(
        `Could not start the publishing workflow for post ${id} after a status change`,
        err as Error
      );
    }

    return { id, state };
  }

  async changeDate(
    orgId: string,
    id: string,
    date: string,
    action: 'schedule' | 'update' = 'schedule',
    republish = false
  ) {
    const getPostById = await this._postRepository.getPostById(id, orgId);

    // Calendar drag used to send action: 'schedule' for every drop. That
    // promotes DRAFT → QUEUE and starts Temporal, which publishes at once if
    // the slot is now or in the past (and emails the user on a provider
    // error). A draft stays a draft until the composer publishes it.
    if (getPostById?.state === 'DRAFT') {
      action = 'update';
    }

    // A `schedule` here clears releaseId/releaseURL, puts the row back in QUEUE
    // and starts the workflow — so on an already-published post it publishes
    // the same content to the customer's audience a second time. The only
    // thing standing in the way used to be a confirmation modal in the
    // calendar: a stale tab, a double drop, or any direct API call went
    // straight through, and if the new date was in the past the workflow slept
    // zero and posted immediately.
    //
    // Upstream's guard replaces the flat refusal we had here — it names the
    // platform and the original publish date, tells the caller how to edit
    // without republishing, and leaves a deliberate `republish: true` opt-in
    // for the case where publishing again is the actual intent.
    if (action === 'schedule' && !republish) {
      this.guardAgainstRepublish(getPostById, 'changeDate');
    }

    // A failed post dragged to another slot is queued again: not while its
    // run is still sending it, and not when it may be out already. The
    // calendar sends `republish` with every `schedule`, so it opts out of
    // neither.
    if (action === 'schedule' && getPostById) {
      await this.guardStillSending(getPostById);
      this.guardMayBeLive(getPostById);
    }

    if (action === 'schedule') {
      await this.assertSavedPublishCredits(orgId, id);
    }

    // A scheduled post waits in a workflow that read its publish date when it
    // started and never reads it again, so an `update` (what the route
    // defaults to, and the calendar's "Just update the post details") used
    // to move the card while the post still went out at the old time. A
    // queued post is re-armed below for its new date instead. Only the first
    // item of a thread has a run of its own, and a deleted post has none.
    //
    // An `update` must not publish anything at once, which re-arming at a
    // date already past would do: that stays `schedule`'s to ask for. It
    // needs no republish guard or credit check: the post is not published,
    // and what it reserved when it was queued does not depend on the date.
    const queued =
      getPostById?.state === 'QUEUE' &&
      !getPostById.deletedAt &&
      !getPostById.parentPostId;
    if (
      queued &&
      action !== 'schedule' &&
      dayjs.utc(date).isBefore(dayjs.utc())
    ) {
      throw new BadRequestException(
        "A scheduled post cannot be moved to a date that already passed. To publish it now, use action 'schedule'."
      );
    }

    // schedule: Set status to QUEUE and change date (reschedule the post)
    // update: Just change the date without changing the status
    const newDate = await this._postRepository.changeDate(
      orgId,
      id,
      date,
      action
    );

    if (action === 'schedule') {
      await this.syncAfterSave(orgId, id);
    }

    // Read on the updated row too: a post its run published, or that was
    // deleted, while this request was on its way is not queued any more, and
    // must not be restarted (a published one would lose its plugs and
    // repeats).
    if (
      action === 'schedule' ||
      (queued && newDate?.state === 'QUEUE' && !newDate.deletedAt)
    ) {
      try {
        // QUEUE / republish: the repository just set state to QUEUE, or the
        // post already was. Hard-code QUEUE so startWorkflow is not skipped.
        await this.startWorkflow(
          getPostById.integration.providerIdentifier
            .split('-')[0]
            .toLowerCase(),
          getPostById.id,
          orgId,
          'QUEUE'
        );
      } catch (err) {
        // Same reasoning as changePostStatus: the row says QUEUE, so a failed
        // start is a post nobody is going to publish. Report it.
        Sentry.captureException(err, {
          tags: { area: 'post_workflow_start', path: 'changeDate' },
          extra: { postId: id, orgId },
        });
        Logger.error(
          `Could not start the publishing workflow for post ${id} after a date change`,
          err as Error
        );
      }
    }

    return newDate;
  }

  async generatePostsDraft(orgId: string, body: CreateGeneratedPostsDto) {
    const getAllIntegrations = (
      await this._integrationService.getIntegrationsList(orgId)
    ).filter((f) => !f.disabled);

    // const posts = chunk(body.posts, getAllIntegrations.length);
    const allDates = dayjs()
      .isoWeek(body.week)
      .year(body.year)
      .startOf('isoWeek');

    const dates = [...new Array(7)].map((_, i) => {
      return allDates.add(i, 'day').format('YYYY-MM-DD');
    });

    const findTime = (): string => {
      const totalMinutes = Math.floor(Math.random() * 144) * 10;

      // Convert total minutes to hours and minutes
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;

      // Format hours and minutes to always be two digits
      const formattedHours = hours.toString().padStart(2, '0');
      const formattedMinutes = minutes.toString().padStart(2, '0');
      const randomDate =
        shuffle(dates)[0] + 'T' + `${formattedHours}:${formattedMinutes}:00`;

      if (dayjs(randomDate).isBefore(dayjs())) {
        return findTime();
      }

      return randomDate;
    };

    for (const integration of getAllIntegrations) {
      for (const toPost of body.posts) {
        const group = makeId(10);
        const randomDate = findTime();

        await this.createPost(
          orgId,
          {
            type: 'draft',
            date: randomDate,
            order: '',
            shortLink: false,
            tags: [],
            posts: [
              {
                group,
                integration: {
                  id: integration.id,
                },
                settings: {
                  __type: integration.providerIdentifier as any,
                  title: '',
                  tags: [],
                  subreddit: [],
                },
                value: [
                  ...toPost.list.map((l) => ({
                    id: '',
                    content: l.post,
                    delay: 0,
                    image: [],
                  })),
                  {
                    id: '',
                    delay: 0,
                    content: `Check out the full story here:\n${
                      body.postId || body.url
                    }`,
                    image: [],
                  },
                ],
              },
            ],
          },
          'WEB'
        );
      }
    }
  }

  findAllExistingCategories() {
    return this._postRepository.findAllExistingCategories();
  }

  findAllExistingTopicsOfCategory(category: string) {
    return this._postRepository.findAllExistingTopicsOfCategory(category);
  }

  findPopularPosts(category: string, topic?: string) {
    return this._postRepository.findPopularPosts(category, topic);
  }

  async findFreeDateTime(orgId: string, integrationId?: string) {
    const findTimes = await this._integrationService.findFreeDateTime(
      orgId,
      integrationId
    );
    // getPostsCountsByDates returns `times.filter(...)`, so an empty `times`
    // answers empty for every date and the recursion below walks forward one
    // day at a time forever, one query per step. That is reachable from
    // /posts/find-slot/:id with any id that is unknown, disabled, deleted or
    // owned by another org — each request pins a connection and never answers.
    // Fall back to the same slots the column defaults to (schema.prisma
    // AutoPost/Integration postingTimes) so callers still get a sane time.
    const times = findTimes.length ? findTimes : [120, 400, 700];
    return this.findFreeDateTimeRecursive(
      orgId,
      times,
      dayjs.utc().startOf('day')
    );
  }

  async createPopularPosts(post: {
    category: string;
    topic: string;
    content: string;
    hook: string;
  }) {
    return this._postRepository.createPopularPosts(post);
  }

  private async findFreeDateTimeRecursive(
    orgId: string,
    times: number[],
    date: dayjs.Dayjs,
    // Backstop: the empty-times case is guarded at the entry point, but this
    // branch is also taken when every slot on a day is past or taken, so bound
    // the walk rather than trust that it always terminates.
    daysLeft = 365
  ): Promise<string> {
    const list = await this._postRepository.getPostsCountsByDates(
      orgId,
      times,
      date
    );

    if (!list.length) {
      if (daysLeft <= 0) {
        return date.clone().add(times[0] ?? 0, 'minutes').format('YYYY-MM-DDTHH:mm:00');
      }
      return this.findFreeDateTimeRecursive(
        orgId,
        times,
        date.add(1, 'day'),
        daysLeft - 1
      );
    }

    const num = list.reduce<null | number>((prev, curr) => {
      if (prev === null || prev > curr) {
        return curr;
      }
      return prev;
    }, null) as number;

    return date.clone().add(num, 'minutes').format('YYYY-MM-DDTHH:mm:00');
  }

  // `orgId` comes only through the signed-in route. Resolving belongs to the
  // team that owns the post, and the public page is not told which
  // organization that is.
  async getComments(previewId: string, orgId?: string) {
    const posts = await this.getPostsRecursively(previewId, false);
    const comments = await this._postRepository.getCommentsForPosts(
      posts.map((p) => p.id)
    );

    return {
      canResolve: !!orgId && posts[0]?.organizationId === orgId,
      comments: comments.map((comment) => ({
        id: comment.id,
        postId: comment.postId,
        parentId: comment.parentId,
        content: comment.content,
        anchorStart: comment.anchorStart,
        anchorEnd: comment.anchorEnd,
        anchorQuote: comment.anchorQuote,
        resolvedAt: comment.resolvedAt,
        createdAt: comment.createdAt,
        name: comment.userId
          ? [comment.user?.name, comment.user?.lastName]
              .filter(Boolean)
              .join(' ')
              .trim() || null
          : comment.displayName,
        // A typed name is not an account: the page marks it, so nobody can
        // pass as a member of the team by typing their name.
        guest: !comment.userId,
      })),
    };
  }

  async createPublicComment(
    previewId: string,
    body: CreatePublicCommentDto,
    userId: string | null,
    // The signed-in commenter's name and the workspace they have open
    author?: { name?: string | null; lastName?: string | null; orgId?: string }
  ) {
    const posts = await this.getPostsRecursively(previewId, false);
    if (!posts.length) {
      throw new NotFoundException('Post not found');
    }

    let post = body.postId ? posts.find((p) => p.id === body.postId) : posts[0];
    if (!post) {
      throw new BadRequestException('Post does not belong to this preview');
    }

    if (!userId && !body.displayName?.trim()) {
      throw new BadRequestException('Name is required');
    }

    const hasStart = typeof body.anchorStart === 'number';
    const hasEnd = typeof body.anchorEnd === 'number';
    if (hasStart !== hasEnd) {
      throw new BadRequestException('Both anchor offsets are required');
    }

    if (body.parentId) {
      const parent = await this._postRepository.getCommentById(body.parentId);
      if (!parent || !posts.some((p) => p.id === parent.postId)) {
        throw new BadRequestException('Parent comment not found');
      }
      if (parent.parentId) {
        throw new BadRequestException(
          'Replies can only be added to a root comment'
        );
      }
      if (hasStart || body.anchorQuote) {
        throw new BadRequestException('Replies cannot be anchored');
      }
      post = posts.find((p) => p.id === parent.postId)!;
    }

    if (hasStart) {
      const plainText = postContentPlainText(post.content);
      if (
        body.anchorStart! < 0 ||
        body.anchorStart! >= body.anchorEnd! ||
        body.anchorEnd! > plainText.length
      ) {
        throw new BadRequestException('Anchor is out of range');
      }
      if (
        body.anchorQuote !== plainText.slice(body.anchorStart!, body.anchorEnd!)
      ) {
        throw new BadRequestException('Anchor does not match the post text');
      }
    }

    const comment = await this._postRepository.createComment(
      post.organizationId,
      userId,
      post.id,
      body.content,
      {
        displayName: userId ? undefined : body.displayName!.trim(),
        parentId: body.parentId,
        anchorStart: hasStart ? body.anchorStart : undefined,
        anchorEnd: hasStart ? body.anchorEnd : undefined,
        anchorQuote: hasStart ? body.anchorQuote : undefined,
      }
    );

    // A member of the team commenting is the team itself.
    if (!userId || author?.orgId !== post.organizationId) {
      await this.notifyPreviewComment(post.organizationId, posts[0].id, {
        name: userId
          ? [author?.name, author?.lastName].filter(Boolean).join(' ').trim()
          : body.displayName!.trim(),
        guest: !userId,
        reply: !!body.parentId,
        content: body.content,
      });
    }

    return comment;
  }

  // The team hears about a comment on one of its previews in the app, with a
  // link to the preview, at most once an hour per preview
  // (PREVIEW_COMMENT_NOTICE_EVERY_S) so a chatty guest cannot flood the bell.
  // In-app only: the publishing emails go by the success and failure
  // preferences, and a comment is neither. A notice that fails is logged and
  // never fails the comment.
  private async notifyPreviewComment(
    orgId: string,
    previewId: string,
    comment: { name: string; guest: boolean; reply: boolean; content: string }
  ) {
    try {
      const first = await ioRedis.set(
        `preview_comment_notice:${previewId}`,
        '1',
        'EX',
        PREVIEW_COMMENT_NOTICE_EVERY_S,
        'NX'
      );
      if (!first) {
        return;
      }

      // A typed name is not an account, so the notice says so, as the
      // preview page does.
      const who = comment.guest
        ? `${comment.name} (guest)`
        : comment.name || 'Someone';
      const what = comment.reply ? 'replied on' : 'commented on';
      await this._notificationService.inAppNotification(
        orgId,
        'New comment on a post preview',
        `${who} ${what} a post preview: "${commentExcerpt(comment.content)}"`,
        false,
        false,
        'info',
        `/p/${previewId}?share=true`
      );
    } catch (err) {
      Logger.warn(
        `[preview] comment notice for ${previewId} not sent: ${String(
          (err as Error)?.message || err
        )}`
      );
    }
  }

  async resolveComment(orgId: string, commentId: string, resolved: boolean) {
    const comment = await this._postRepository.getCommentById(commentId);
    if (!comment || comment.post.organizationId !== orgId) {
      throw new NotFoundException('Comment not found');
    }
    if (comment.parentId) {
      throw new BadRequestException('Only root comments can be resolved');
    }

    return this._postRepository.setCommentResolved(
      commentId,
      resolved ? new Date() : null
    );
  }

  // Moderation for the team that owns the post, the same scope as resolving:
  // anyone with the link can comment, so someone has to be able to take a
  // comment down again.
  async deleteComment(orgId: string, commentId: string) {
    const comment = await this._postRepository.getCommentById(commentId);
    if (!comment || comment.post.organizationId !== orgId) {
      throw new NotFoundException('Comment not found');
    }

    await this._postRepository.deleteCommentThread(commentId);
    return { deleted: true };
  }

  // A comment anchored to a span of text keeps its quote but loses the
  // highlight once the span no longer reads the same on the new content.
  async detachStaleAnchors(posts: { id: string; content: string }[]) {
    for (const post of posts) {
      const anchored = await this._postRepository.getAnchoredCommentsForPost(
        post.id
      );
      if (!anchored.length) {
        continue;
      }

      const plainText = postContentPlainText(post.content);
      const stale = anchored
        .filter(
          (c) => c.anchorQuote !== plainText.slice(c.anchorStart!, c.anchorEnd!)
        )
        .map((c) => c.id);

      if (stale.length) {
        await this._postRepository.detachAnchorsForPost(post.id, stale);
      }
    }
  }

  getTags(orgId: string) {
    return this._postRepository.getTags(orgId);
  }

  createTag(orgId: string, body: CreateTagDto) {
    return this._postRepository.createTag(orgId, body);
  }

  editTag(id: string, orgId: string, body: CreateTagDto) {
    return this._postRepository.editTag(id, orgId, body);
  }

  deleteTag(id: string, orgId: string) {
    return this._postRepository.deleteTag(id, orgId);
  }
}
