import {
  AnalyticsData,
  AuthTokenDetails,
  NormalizedPostMetrics,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { mapThreadsInsights } from '@gitroom/nestjs-libraries/integrations/social/post-metrics.map';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { parseMetaSignedRequest } from '@gitroom/nestjs-libraries/integrations/social/meta.signed.request';
import { timer } from '@gitroom/helpers/utils/timer';
import dayjs from 'dayjs';
import {
  BadBody,
  Disconnect,
  RefreshToken,
  RefreshUnavailable,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { capitalize, chunk } from 'lodash';
import { Plug } from '@gitroom/helpers/decorators/plug.decorator';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { plugPostText } from '@gitroom/helpers/utils/strip.html.validation';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { ThreadsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/threads.dto';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
// @ts-ignore
import twitter from 'twitter-text';

// The error_message values a failed media container reports, from the
// Threads media container status reference, against the video specs of the
// Threads posts reference.
const THREADS_CONTAINER_ERRORS: Record<string, string> = {
  FAILED_DOWNLOADING_VIDEO:
    'Threads could not download the video. Please try again.',
  FAILED_PROCESSING_VIDEO:
    'Threads could not process the video. Please try again.',
  FAILED_PROCESSING_AUDIO:
    "Threads could not process the video's sound. Use AAC audio, mono or stereo, then try again.",
  INVALID_AUDIO_CHANNELS:
    "Threads does not support this video's sound. Use AAC audio, mono or stereo.",
  INVALID_AUDIO_CHANNEL_LAYOUT:
    "Threads does not support this video's sound. Use AAC audio, mono or stereo.",
  INVALID_DURATION: 'Threads videos can be up to 5 minutes long.',
  INVALID_FRAME_RATE: 'Threads videos need 23 to 60 FPS.',
  // Spelled this way by Meta.
  INVALID_ASPEC_RATIO:
    "This video's shape is not supported by Threads. A 9:16 vertical video works best.",
  INVALID_BIT_RATE:
    'The video bitrate is above 100 Mbps, the most Threads accepts. Export it at a lower bitrate.',
};

@Rules(
  'If the content of the post (text, pictures or video) was made with AI, ask the user if they want to mark it as AI, and set made_with_ai to true only when they say yes. When made_with_ai is left out, PostQueen sets it to true for media its own generators made (aiGenerated in mediaListTool); send false only when the user wants that post unlabeled.'
)
export class ThreadsProvider extends SocialAbstract implements SocialProvider {
  identifier = 'threads';
  analyticsIntervals = [7, 30] as const;
  // User insights accept since/until back to April 13, 2024
  analyticsPreviousPeriod = true;
  category = 'social' as const;
  name = 'Threads';
  isBetweenSteps = false;
  scopes = [
    'threads_basic',
    'threads_content_publish',
    'threads_manage_replies',
    'threads_manage_insights',
    // 'threads_profile_discovery',
  ];
  override maxConcurrentJob = 20; // Threads limits are per profile
  refreshCron = true;

  editor = 'normal' as const;
  aiLabelSetting = 'made_with_ai';
  // Media PostQueen's generators made is labeled unless the person unticks
  // it: is_made_with_ai is a documented container parameter.
  aiLabelAutoApply = true;
  dto = ThreadsDto;
  // Creating a container, resent after an unmapped 500: a container stays
  // invisible until threads_publish, and a spare one is never published.
  protected override resendsServerError(url: string, method: string) {
    return method === 'POST' && /\/threads(\?|$)/.test(url);
  }

  maxLength() {
    return 500;
  }

  // Each entry is its own Threads post (the first one, then each reply). The
  // 500 limit is not measured here: the generic too-long check already counts
  // a Threads post in characters (countLength), an emoji as its UTF-8 bytes.
  override async checkValidity(
    posts: Array<ValidityMedia[]>,
    settings: any,
    additionalSettings: any[],
    texts: string[] = []
  ): Promise<string | true> {
    for (const media of posts || []) {
      if ((media?.length ?? 0) > 20) {
        return 'Threads carousels can have up to 20 items';
      }
      if (
        media?.some((m) =>
          ['gif', 'webp', 'avif', 'bmp', 'tif'].some((ext) =>
            hasExtension(m?.path, ext)
          )
        )
      ) {
        return 'Threads accepts JPEG or PNG images only';
      }
    }

    // "The number of links is restricted to 5 or fewer", and a post with
    // more fails since 2025-12-22
    // (https://developers.facebook.com/docs/threads/posts). A bare domain
    // such as example.com is a link too: twitter-text finds links by their
    // top-level domain, and the pattern adds an address with a scheme or
    // www. whose domain it does not know, where no link it found sits.
    for (const text of texts) {
      const found = twitter.extractUrlsWithIndices(text) as {
        url: string;
        indices: [number, number];
      }[];
      const unknown = [...text.matchAll(/(?:https?:\/\/|www\.)[^\s]+/gi)]
        .filter(
          (match) =>
            !found.some(
              ({ indices: [start, end] }) =>
                match.index! < end && match.index! + match[0].length > start
            )
        )
        .map((match) => match[0]);
      const links = new Set(
        [...found.map(({ url }) => url), ...unknown].map((link) =>
          link.toLowerCase().replace(/^https?:\/\//, '')
        )
      );
      if (links.size > 5) {
        return 'Threads allows up to 5 links per post';
      }
    }

    return true;
  }

  override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry';
        value: string;
      }
    | undefined {
    if (body.includes('Error validating access token')) {
      return { type: 'refresh-token', value: 'Threads access token expired' };
    }

    if (body.includes('2207051')) {
      return {
        type: 'bad-body',
        value:
          'Error from Meta: We restrict certain activity to protect our community',
      };
    }

    if (body.includes('4279013')) {
      return {
        type: 'bad-body',
        value:
          'User restricted',
      };
    }
    if (body.includes('4279047')) {
      return {
        type: 'bad-body',
        value:
          'Threads rejected the link in this post as an invalid link attachment, please check the link and try again',
      };
    }
    if (body.includes('The media could not be fetched from this URI')) {
      return {
        type: 'bad-body',
        value:
          "One of the media URLs is invalid or inaccessible, make sure it's being uploaded to PostQueen first",
      };
    }
    if (body.includes('4279009')) {
      return {
        type: 'retry',
        value:
          'Threads could not find the media container yet, please try again in a few seconds',
      };
    }
    // A post with more than 5 links fails at the container step
    // (https://developers.facebook.com/docs/threads/posts).
    if (body.includes('THREADS_API__LINK_LIMIT_EXCEEDED')) {
      return {
        type: 'bad-body',
        value: 'Threads allows up to 5 links per post',
      };
    }
    if (body.includes('text must be at most 500 characters')) {
      return {
        type: 'bad-body',
        value: 'Post text exceeds 500 characters limit',
      };
    }

    return undefined;
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
    const answer = await this.renewalAnswer(
      refresh_token,
      `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${refresh_token}`
    );
    const { access_token } = answer;

    // Graph answers a rate limit (codes 4, 17, 32, 613) or a passing problem
    // (is_transient) with a 400 or a 403: the token is not known to be gone,
    // so the channel is not flagged and the next attempt renews.
    if (
      [4, 17, 32, 613].includes(answer.error?.code) ||
      answer.error?.is_transient === true
    ) {
      throw new RefreshUnavailable(
        `threads could not renew the token just now: ${answer.error?.code}`
      );
    }

    // A refusal names itself in Graph's error message.
    if (!access_token) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(answer),
        Buffer.from('{}'),
        answer.error?.message || 'Could not refresh the Threads access token'
      );
    }

    const user = await this.readAfterRenewal(() =>
      this.fetchUserInfo(access_token)
    );

    return {
      id: user?.id || '',
      name: user?.name || '',
      accessToken: access_token,
      refreshToken: access_token,
      expiresIn: dayjs().add(58, 'days').unix() - dayjs().unix(),
      picture: user?.picture || '',
      username: '',
    };
  }

  async generateAuthUrl() {
    const state = makeId(6);
    return {
      // The slash and the #weblink keep the sign-in in the browser on a
      // phone: the Threads app claims every www.threads.net and
      // www.threads.com link except /oauth/authorize/* and links ending in
      // #weblink, the same rules as Instagram's. Someone not signed in to
      // Threads in the browser is sent on to www.threads.com/, which the app
      // claims; the browser keeps #weblink on that redirect.
      url:
        'https://www.threads.net/oauth/authorize/' +
        `?client_id=${process.env.THREADS_APP_ID}` +
        `&redirect_uri=${encodeURIComponent(
          `${
            process?.env.FRONTEND_URL?.indexOf('https') == -1
              ? `https://redirectmeto.com/${process?.env.FRONTEND_URL}`
              : `${process?.env.FRONTEND_URL}`
          }/integrations/social/threads`
        )}` +
        `&state=${state}` +
        `&scope=${encodeURIComponent(this.scopes.join(','))}` +
        '#weblink',
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const getAccessToken = await (
      await this.fetch(
        'https://graph.threads.net/oauth/access_token' +
          `?client_id=${process.env.THREADS_APP_ID}` +
          `&redirect_uri=${encodeURIComponent(
            `${
              process?.env.FRONTEND_URL?.indexOf('https') == -1
                ? `https://redirectmeto.com/${process?.env.FRONTEND_URL}`
                : `${process?.env.FRONTEND_URL}`
            }/integrations/social/threads`
          )}` +
          `&grant_type=authorization_code` +
          `&client_secret=${process.env.THREADS_APP_SECRET}` +
          `&code=${params.code}`
      )
    ).json();

    const { access_token } = await (
      await this.fetch(
        'https://graph.threads.net/access_token' +
          '?grant_type=th_exchange_token' +
          `&client_secret=${process.env.THREADS_APP_SECRET}` +
          `&access_token=${getAccessToken.access_token}`
      )
    ).json();

    const { id, name, username, picture } = await this.fetchUserInfo(
      access_token
    );

    return {
      id,
      name,
      accessToken: access_token,
      refreshToken: access_token,
      expiresIn: dayjs().add(58, 'days').unix() - dayjs().unix(),
      picture: picture || '',
      username: username,
      platformUserId: id,
    };
  }

  async verifyPlatformCallback(signedRequest: string) {
    return parseMetaSignedRequest(
      signedRequest,
      process.env.THREADS_APP_SECRET
    );
  }

  // Single, read-only status check of a media container - no loops and no
  // timers, so the post workflow can poll it with durable timers.
  private async checkContainerStatus(
    mediaContainerId: string,
    accessToken: string
  ): Promise<'FINISHED' | 'IN_PROGRESS' | 'PUBLISHED'> {
    const { status, error_message } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/${mediaContainerId}?fields=status,error_message&access_token=${accessToken}`
      )
    ).json();

    if (status === 'ERROR' || status === 'EXPIRED') {
      throw new BadBody(
        this.identifier,
        JSON.stringify({ status, error_message }),
        '{}',
        THREADS_CONTAINER_ERRORS[error_message] ||
          (error_message && error_message !== 'UNKNOWN'
            ? `Threads could not process the media (${error_message}). Please check the media format and try again.`
            : 'Threads could not process the media, please check the media format and try again')
      );
    }

    if (status === 'FINISHED' || status === 'PUBLISHED') {
      return status;
    }

    return 'IN_PROGRESS';
  }

  private async checkLoaded(
    mediaContainerId: string,
    accessToken: string
  ): Promise<boolean> {
    // Bounded (the old version recursed forever and could hang the activity
    // into a timeout): ~5.5 minutes at 2.2s intervals.
    for (let i = 0; i < 150; i++) {
      const status = await this.checkContainerStatus(
        mediaContainerId,
        accessToken
      );

      if (status === 'FINISHED' || status === 'PUBLISHED') {
        await timer(2000);
        return true;
      }

      await timer(2200);
    }

    throw new BadBody(
      this.identifier,
      '{}',
      '{}',
      'Threads took too long to process the media, please try again'
    );
  }

  private async fetchUserInfo(accessToken: string) {
    const { id, username, threads_profile_picture_url } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/me?fields=id,username,threads_profile_picture_url&access_token=${accessToken}`
      )
    ).json();

    return {
      id,
      name: username,
      picture: threads_profile_picture_url || '',
      username,
    };
  }

  private async createSingleMediaContent(
    userId: string,
    accessToken: string,
    media: { path: string },
    message: string,
    isCarouselItem = false,
    replyToId?: string,
    madeWithAi = false
  ): Promise<string> {
    const mediaType = hasExtension(media.path, 'mp4')
      ? 'video_url'
      : 'image_url';
    const mediaParams = new URLSearchParams({
      ...(mediaType === 'video_url' ? { video_url: media.path } : {}),
      ...(mediaType === 'image_url' ? { image_url: media.path } : {}),
      ...(isCarouselItem ? { is_carousel_item: 'true' } : {}),
      ...(replyToId ? { reply_to_id: replyToId } : {}),
      // is_made_with_ai is rejected on carousel items, it goes on the carousel
      // container instead (Threads Posts, "Label AI-generated content":
      // https://developers.facebook.com/documentation/threads/posts)
      ...(madeWithAi && !isCarouselItem ? { is_made_with_ai: 'true' } : {}),
      media_type: mediaType === 'video_url' ? 'VIDEO' : 'IMAGE',
      text: message,
      access_token: accessToken,
    });

    const { id: mediaId } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/${userId}/threads?${mediaParams.toString()}`,
        {
          method: 'POST',
        }
      )
    ).json();

    return mediaId;
  }

  private async createCarouselContent(
    userId: string,
    accessToken: string,
    media: { path: string }[],
    message: string,
    replyToId?: string,
    madeWithAi = false
  ): Promise<string> {
    // Create each media item
    const mediaIds = [];
    for (const mediaItem of media) {
      const mediaId = await this.createSingleMediaContent(
        userId,
        accessToken,
        mediaItem,
        message,
        true
      );
      mediaIds.push(mediaId);
    }

    // Wait for all media to be loaded
    await Promise.all(
      mediaIds.map((id: string) => this.checkLoaded(id, accessToken))
    );

    // Create carousel container
    const params = new URLSearchParams({
      text: message,
      media_type: 'CAROUSEL',
      children: mediaIds.join(','),
      ...(replyToId ? { reply_to_id: replyToId } : {}),
      ...(madeWithAi ? { is_made_with_ai: 'true' } : {}),
      access_token: accessToken,
    });

    const { id: containerId } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/${userId}/threads?${params.toString()}`,
        {
          method: 'POST',
        }
      )
    ).json();

    return containerId;
  }

  private async createTextContent(
    userId: string,
    accessToken: string,
    message: string,
    replyToId?: string,
    quoteId?: string,
    madeWithAi = false
  ): Promise<string> {
    const form = new FormData();
    form.append('media_type', 'TEXT');
    form.append('text', message);
    form.append('access_token', accessToken);

    if (madeWithAi) {
      form.append('is_made_with_ai', 'true');
    }

    if (replyToId) {
      form.append('reply_to_id', replyToId);
    }

    if (quoteId) {
      form.append('quote_post_id', quoteId);
    }

    const { id: contentId, ...all } = await (
      await this.fetch(`https://graph.threads.net/v1.0/${userId}/threads`, {
        method: 'POST',
        body: form,
      })
    ).json();

    return contentId;
  }

  private async publishThread(
    userId: string,
    accessToken: string,
    creationId: string
  ): Promise<{ threadId: string; permalink: string }> {
    await this.checkLoaded(creationId, accessToken);

    const { id: threadId } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/${userId}/threads_publish?creation_id=${creationId}&access_token=${accessToken}`,
        {
          method: 'POST',
        }
      )
    ).json();

    const { permalink } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/${threadId}?fields=id,permalink&access_token=${accessToken}`
      )
    ).json();

    return { threadId, permalink };
  }

  private async createThreadContent(
    userId: string,
    accessToken: string,
    postDetails: PostDetails,
    replyToId?: string,
    quoteId?: string
  ): Promise<string> {
    const madeWithAi = this.assetBoolean(postDetails.settings?.made_with_ai);

    // Handle content creation based on media type
    if (!postDetails.media || postDetails.media.length === 0) {
      // Text-only content
      return await this.createTextContent(
        userId,
        accessToken,
        postDetails.message,
        replyToId,
        quoteId,
        madeWithAi
      );
    } else if (postDetails.media.length === 1) {
      // Single media content
      return await this.createSingleMediaContent(
        userId,
        accessToken,
        postDetails.media[0],
        postDetails.message,
        false,
        replyToId,
        madeWithAi
      );
    } else {
      // Carousel content
      return await this.createCarouselContent(
        userId,
        accessToken,
        postDetails.media,
        postDetails.message,
        replyToId,
        madeWithAi
      );
    }
  }

  // The thread is live, the permalink is only cosmetic: never fail (and risk
  // re-publishing) a live post over it.
  private async threadPermalink(
    threadId: string,
    accessToken: string,
    integration: Integration
  ): Promise<string> {
    try {
      const { permalink } = await (
        await this.fetch(
          `https://graph.threads.net/v1.0/${threadId}?fields=id,permalink&access_token=${accessToken}`
        )
      ).json();
      return permalink;
    } catch (err) {
      return `https://www.threads.net/@${integration.profile}`;
    }
  }

  async postPending(
    userId: string,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      made_with_ai?: boolean;
    }>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    if (!postDetails.length) {
      return [];
    }

    const [firstPost] = postDetails;
    const madeWithAi = this.assetBoolean(firstPost.settings?.made_with_ai);

    // Carousels: only create the child containers here, the carousel container
    // itself is created by finalizePost once the children are processed.
    if ((firstPost.media?.length || 0) > 1) {
      const childIds = [];
      for (const mediaItem of firstPost.media!) {
        childIds.push(
          await this.createSingleMediaContent(
            userId,
            accessToken,
            mediaItem,
            firstPost.message,
            true
          )
        );
      }

      return [
        {
          id: firstPost.id,
          postId: '',
          releaseURL: '',
          status: 'pending',
          pendingData: {
            step: 'children',
            childIds,
            message: firstPost.message,
            ...(madeWithAi ? { madeWithAi } : {}),
          },
        },
      ];
    }

    // Text / single media: one container, nothing is visible until
    // threads_publish runs in finalizePost.
    const containerId =
      !firstPost.media || firstPost.media.length === 0
        ? await this.createTextContent(
            userId,
            accessToken,
            firstPost.message,
            undefined,
            undefined,
            madeWithAi
          )
        : await this.createSingleMediaContent(
            userId,
            accessToken,
            firstPost.media[0],
            firstPost.message,
            false,
            undefined,
            madeWithAi
          );

    return [
      {
        id: firstPost.id,
        postId: '',
        releaseURL: '',
        status: 'pending',
        pendingData: { step: 'container', containerId },
      },
    ];
  }

  override async checkPostStatus(
    accessToken: string,
    pendingData: {
      step: 'children' | 'container';
      childIds?: string[];
      containerId?: string;
      message?: string;
      madeWithAi?: boolean;
    },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    // waiting for the carousel children to be processed
    if (pendingData.step === 'children') {
      for (const childId of pendingData.childIds || []) {
        const status = await this.checkContainerStatus(childId, accessToken);
        if (status === 'IN_PROGRESS') {
          return { status: 'pending', pendingData };
        }
      }

      // all children processed, finalizePost creates the carousel container
      return { status: 'ready', pendingData };
    }

    const status = await this.checkContainerStatus(
      pendingData.containerId!,
      accessToken
    );

    if (status === 'IN_PROGRESS') {
      return { status: 'pending', pendingData };
    }

    // a previous finalizePost published but died before reporting: the post is
    // live, never publish again
    if (status === 'PUBLISHED') {
      return {
        status: 'completed',
        postId: pendingData.containerId!,
        releaseURL: `https://www.threads.net/@${integration.profile}`,
      };
    }

    return { status: 'ready', pendingData };
  }

  override async finalizePost(
    accessToken: string,
    pendingData: {
      step: 'children' | 'container';
      childIds?: string[];
      containerId?: string;
      message?: string;
      madeWithAi?: boolean;
    },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    // the carousel children are processed: create the carousel container and
    // hand back to the workflow to wait for it (an orphan container from a
    // crashed run is invisible, so re-running this is safe)
    if (pendingData.step === 'children') {
      const params = new URLSearchParams({
        text: pendingData.message || '',
        media_type: 'CAROUSEL',
        children: (pendingData.childIds || []).join(','),
        ...(pendingData.madeWithAi ? { is_made_with_ai: 'true' } : {}),
        access_token: accessToken,
      });

      const { id: containerId } = await (
        await this.fetch(
          `https://graph.threads.net/v1.0/${integration.internalId}/threads?${params.toString()}`,
          {
            method: 'POST',
          }
        )
      ).json();

      return {
        status: 'pending',
        pendingData: { step: 'container', containerId },
      };
    }

    const { id: threadId } = await (
      await this.fetch(
        `https://graph.threads.net/v1.0/${integration.internalId}/threads_publish?creation_id=${pendingData.containerId}&access_token=${accessToken}`,
        {
          method: 'POST',
        }
      )
    ).json();

    return {
      status: 'completed',
      postId: threadId,
      releaseURL: await this.threadPermalink(threadId, accessToken, integration),
    };
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that don't
  // know how to resolve a `pending` response.
  async post(
    userId: string,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      made_with_ai?: boolean;
    }>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    if (!postDetails.length) {
      return [];
    }

    const [firstPost] = postDetails;
    const [response] = await this.postPending(
      userId,
      accessToken,
      postDetails,
      integration
    );

    let pendingData = response.pendingData;
    const started = Date.now();

    // eslint-disable-next-line no-constant-condition
    while (true) {
      // Cap below the 10-minute activity timeout of the old workflows using
      // this method: failing here (non-retryable) is safe, timing the
      // activity out is not - a retried activity would publish again.
      if (Date.now() - started > 8 * 60 * 1000) {
        throw new BadBody(
          this.identifier,
          '{}',
          '{}',
          'Threads took too long to process the media, please try again'
        );
      }

      const check = await this.checkPostStatus(
        accessToken,
        pendingData,
        integration
      );

      if (check.status === 'pending') {
        pendingData = check.pendingData;
        await timer(2200);
        continue;
      }

      const result =
        check.status === 'ready'
          ? await this.finalizePost(accessToken, check.pendingData, integration)
          : check;

      if (result.status === 'completed') {
        return [
          {
            id: firstPost.id,
            postId: result.postId,
            status: 'success',
            releaseURL: result.releaseURL,
          },
        ];
      }

      pendingData = result.pendingData;
      await timer(2200);
    }
  }

  async comment(
    userId: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      made_with_ai?: boolean;
    }>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    if (!postDetails.length) {
      return [];
    }

    const [commentPost] = postDetails;
    const replyToId = lastCommentId || postId;

    // Create reply content
    const replyContentId = await this.createThreadContent(
      userId,
      accessToken,
      commentPost,
      replyToId
    );

    // Publish the reply
    const { threadId: replyThreadId, permalink } = await this.publishThread(
      userId,
      accessToken,
      replyContentId
    );

    return [
      {
        id: commentPost.id,
        postId: replyThreadId,
        status: 'success',
        releaseURL: permalink,
      },
    ];
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number,
    offset = 0
  ): Promise<AnalyticsData[]> {
    // offset moves the window back, its length stays `date` days; an earlier
    // window ends the day before the current one starts
    const end = dayjs().subtract(offset ? offset + 1 : 0, 'day');
    const until = end.endOf('day').unix();
    const since = end.subtract(date, 'day').unix();

    const response = await fetch(
      `https://graph.threads.net/v1.0/${id}/threads_insights?metric=views,likes,replies,reposts,quotes&access_token=${accessToken}&period=day&since=${since}&until=${until}`
    );
    const json = await response.json();
    this.throwIfCannotFetch(json, response.status);
    const { data } = json;

    // Asked on their own, so a refusal never drops the metrics above: link
    // clicks over the window (one total per link), and the follower count,
    // which takes no since/until and so is today's, never an earlier
    // window's (https://developers.facebook.com/docs/threads/insights).
    const extra = async (query: string) =>
      fetch(
        `https://graph.threads.net/v1.0/${id}/threads_insights?${query}&access_token=${accessToken}`
      )
        .then((res) => res.json())
        .then((res) => (Array.isArray(res?.data) ? res.data : []))
        .catch(() => [] as any[]);
    const [clicks, followers] = await Promise.all([
      extra(`metric=clicks&period=day&since=${since}&until=${until}`),
      offset ? Promise.resolve([] as any[]) : extra('metric=followers_count'),
    ]);
    const totals: AnalyticsData[] = [
      ...clicks
        .filter((d: any) => Array.isArray(d?.link_total_values))
        .map((d: any) => ({
          label: 'Link Clicks',
          percentageChange: 5,
          data: [
            {
              total: String(
                d.link_total_values.reduce(
                  (sum: number, link: any) => sum + (Number(link?.value) || 0),
                  0
                )
              ),
              date: end.format('YYYY-MM-DD'),
            },
          ],
        })),
      // A level, not a count of the period, as TikTok's followers are.
      ...followers
        .filter((d: any) => d?.total_value?.value != null)
        .map((d: any) => ({
          label: 'Followers',
          percentageChange: 5,
          aggregation: 'latest' as const,
          data: [
            {
              total: String(d.total_value.value),
              date: end.format('YYYY-MM-DD'),
            },
          ],
        })),
    ];

    return [
      ...(Array.isArray(data) ? data : []).map((d: any) => ({
        label: capitalize(d.name),
        percentageChange: 5,
        // views comes per day, the others as one total of the period
        data: d.total_value
          ? [{ total: d.total_value.value, date: end.format('YYYY-MM-DD') }]
          : Array.isArray(d.values)
            ? d.values.map((v: any) => ({
                total: v.value,
                date: dayjs(v.end_time).format('YYYY-MM-DD'),
              }))
            : [],
      })),
      ...totals,
    ];
  }

  @Plug({
    identifier: 'threads-autoPlugPost',
    title: 'Auto plug post',
    description:
      'When a post reaches a certain number of likes, add another post to it so your followers get a notification about your promotion',
    runEveryMilliseconds: 21600000,
    totalRuns: 3,
    fields: [
      {
        name: 'likesAmount',
        type: 'number',
        placeholder: 'Amount of likes',
        description: 'The amount of likes to trigger the repost',
        validation: /^\d+$/,
      },
      {
        name: 'post',
        type: 'richtext',
        placeholder: 'Post to plug',
        description: 'Message content to plug',
        validation: /^[\s\S]{3,}$/g,
      },
    ],
  })
  async autoPlugPost(
    integration: Integration,
    id: string,
    fields: { likesAmount: string; post: string }
  ) {
    const { data } = await (
      await fetch(
        `https://graph.threads.net/v1.0/${id}/insights?metric=likes&access_token=${integration.token}`
      )
    ).json();

    const {
      values: [value],
    } = data.find((p: any) => p.name === 'likes');

    if (value.value >= fields.likesAmount) {
      await timer(2000);

      const form = new FormData();
      form.append('media_type', 'TEXT');
      form.append('text', plugPostText(fields.post));
      form.append('reply_to_id', id);
      form.append('access_token', integration.token);

      const { id: replyId } = await (
        await this.fetch('https://graph.threads.net/v1.0/me/threads', {
          method: 'POST',
          body: form,
        })
      ).json();

      await (
        await this.fetch(
          `https://graph.threads.net/v1.0/${integration.internalId}/threads_publish?creation_id=${replyId}&access_token=${integration.token}`,
          {
            method: 'POST',
          }
        )
      ).json();
      return true;
    }

    return false;
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    try {
      // Fetch thread insights from Threads API
      const { data } = await (
        await fetch(
          `https://graph.threads.net/v1.0/${postId}/insights?metric=views,likes,replies,reposts,quotes&access_token=${accessToken}`
        )
      ).json();

      if (!data || data.length === 0) {
        return [];
      }

      const result: AnalyticsData[] = [];

      for (const metric of data) {
        const value = metric.values?.[0]?.value ?? metric.total_value?.value;
        if (value === undefined) continue;

        let label = '';

        switch (metric.name) {
          case 'views':
            label = 'Views';
            break;
          case 'likes':
            label = 'Likes';
            break;
          case 'replies':
            label = 'Replies';
            break;
          case 'reposts':
            label = 'Reposts';
            break;
          case 'quotes':
            label = 'Quotes';
            break;
        }

        if (label) {
          result.push({
            label,
            percentageChange: 0,
            data: [{ total: String(value), date: today }],
          });
        }
      }

      return result;
    } catch (err: any) {
      console.error(
        'Error fetching Threads post analytics:',
        err?.cause?.code || err?.message || err
      );
      return [];
    }
  }

  async postsAnalytics(
    integrationId: string,
    accessToken: string,
    platformPostIds: string[]
  ): Promise<NormalizedPostMetrics[]> {
    const rows: NormalizedPostMetrics[] = [];

    for (const postId of platformPostIds) {
      try {
        const response = await this.fetch(
          `https://graph.threads.net/v1.0/${postId}/insights?metric=views,likes,replies,reposts,quotes&access_token=${accessToken}`,
          {},
          this.identifier
        );
        const { data } = await (
          response
        ).json();
        if (!data || data.length === 0) {
          continue;
        }
        rows.push(mapThreadsInsights(postId, data));
      } catch (err) {
        if (err instanceof RefreshToken || err instanceof Disconnect) {
          throw err;
        }
        console.error('Error fetching Threads posts analytics:', err);
      }
    }

    return rows;
  }

  // override async mention(
  //   token: string,
  //   data: { query: string },
  //   id: string,
  //   integration: Integration
  // ) {
  //   const p = await (
  //     await fetch(
  //       `https://graph.threads.net/v1.0/profile_lookup?username=${data.query}&access_token=${integration.token}`
  //     )
  //   ).json();
  //
  //   return [
  //     {
  //       id: String(p.id),
  //       label: p.name,
  //       image: p.profile_picture_url,
  //     },
  //   ];
  // }
  //
  // mentionFormat(idOrHandle: string, name: string) {
  //   return `@${idOrHandle}`;
  // }
}
