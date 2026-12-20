import {
  AuthTokenDetails,
  AutomationComment,
  AutomationEvent,
  AutomationWebhookRequest,
  NormalizedPostMetrics,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { parseMetaSignedRequest } from '@gitroom/nestjs-libraries/integrations/social/meta.signed.request';
import dayjs from 'dayjs';
import {
  BadBody,
  FailedRequest,
  RefreshUnavailable,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { InstagramDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/instagram.dto';
import { InstagramProvider } from '@gitroom/nestjs-libraries/integrations/social/instagram.provider';
import { META_GRAPH_API_VERSION } from '@gitroom/nestjs-libraries/integrations/social/facebook.provider';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import {
  AutomationAction,
  requestedScopes,
} from '@gitroom/nestjs-libraries/integrations/automation.decorator';

const instagramProvider = new InstagramProvider();

// An Instagram token answer as a log line: whether each token came, never
// the token, whatever shape the answer has (a `data` list, an echoed error).
const withoutTokens = (answer: unknown) =>
  JSON.stringify(answer, (key, value) =>
    /token/i.test(key) && typeof value === 'string' ? '[hidden]' : value
  );

@Rules(
  [
    "Instagram should have at least one attachment, if it's a story, each attachment is published as its own separate story.",
    'If the content of the post (text, pictures or video) was made with AI, ask the user if they want to mark it as AI, and set made_with_ai to true only when they say yes. When made_with_ai is left out, PostQueen sets it to true for media its own generators made (aiGenerated in mediaListTool); send false only when the user wants that post unlabeled.',
    'made_with_ai applies to posts, reels, carousels and stories (each story of the post carries the label).',
    "post_type is 'post' or 'story': a 'post' with one video is published as a Reel, which is what is_trial_reel is for. 'reel' is still accepted for one video and publishes the same way as 'post'.",
  ].join(' ')
)
export class InstagramStandaloneProvider
  extends SocialAbstract
  implements SocialProvider
{
  identifier = 'instagram-standalone';
  analyticsIntervals = [7, 30] as const;
  category = 'social' as const;
  name = 'Instagram\n(Standalone)';
  // one Instagram webhook callback per Meta app, for both logins
  automationWebhookGroup = 'instagram';
  isBetweenSteps = false;
  refreshCron = true;
  scopes = [
    'instagram_business_basic',
    'instagram_business_content_publish',
    'instagram_business_manage_comments',
    'instagram_business_manage_insights',
  ];
  // automations: private replies to comments
  optionalScopes = ['instagram_business_manage_messages'];
  override maxConcurrentJob = 200; // Instagram standalone has stricter limits
  // Same JPEG-only publishing as the Facebook-login tile.
  convertToJPEG = true;
  dto = InstagramDto;

  editor = 'normal' as const;
  aiLabelSetting = 'made_with_ai';
  // Media PostQueen's generators made is labeled unless the person unticks
  // it. is_ai_generated goes on a container for both logins, stories
  // included, as upstream sends it (postPending).
  aiLabelAutoApply = true;
  maxLength() {
    return 2200;
  }

  override async checkValidity(
    [firstPost]: Array<ValidityMedia[]>,
    settings: any,
    additionalSettings: any[],
    [caption]: string[] = []
  ): Promise<string | true> {
    if (!firstPost?.length) {
      return 'Should have at least one media';
    }
    const shared = await instagramProvider.checkMediaAndCaption(
      firstPost,
      caption,
      settings?.post_type,
      settings
    );
    if (shared !== true) {
      return shared;
    }
    if (settings?.post_type === 'reel') {
      if ((firstPost?.length ?? 0) !== 1) {
        return 'Reels must be a single video';
      }
      const reelVideo = firstPost?.some(
        (f) => (f?.path?.indexOf?.('mp4') ?? -1) > -1
      );
      if (!reelVideo) {
        return 'Reels must be a video';
      }
    }
    if (this.assetBoolean(settings?.is_trial_reel)) {
      // The composer hides the option on a story; the API and agents do not
      if (settings?.post_type === 'story') {
        return 'Trial Reels cannot be posted as Stories';
      }
      if ((firstPost?.length ?? 0) > 1) {
        return 'Trial Reels can only have one video';
      }
      const hasVideo = firstPost?.some(
        (f) => (f?.path?.indexOf?.('mp4') ?? -1) > -1
      );
      if (!hasVideo) {
        return 'Trial Reels must be a video';
      }
    }
    if (firstPost?.some((f) => (f?.alt?.length ?? 0) > 1000)) {
      return 'Instagram alt text can be up to 1000 characters';
    }
    return true;
  }

  public override handleErrors(
    body: string,
    status: number,
    request?: FailedRequest
  ):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry' | 'disconnect';
        value: string;
      }
    | undefined {
    // Posting runs on instagramProvider, whose fetch reads its own
    // handleErrors, so an answer for this tile alone would never be shown.
    // The shared answers are worded for both tiles instead.
    return instagramProvider.handleErrors(body, status, request);
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
    const answer = await this.renewalAnswer(
      refresh_token,
      `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${refresh_token}`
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
        `instagram-standalone could not renew the token just now: ${answer.error?.code}`
      );
    }

    // A refusal names itself in Graph's error message, as Threads' does.
    if (!access_token) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(answer),
        Buffer.from('{}'),
        answer.error?.message || 'Could not refresh the Instagram access token'
      );
    }

    const {
      user_id = '',
      name = '',
      username = '',
      profile_picture_url = '',
    } =
      (await this.readAfterRenewal(async () =>
        (
          await fetch(
            `https://graph.instagram.com/${META_GRAPH_API_VERSION}/me?fields=user_id,username,name,profile_picture_url&access_token=${access_token}`
          )
        ).json()
      )) || {};

    return {
      id: user_id,
      name,
      accessToken: access_token,
      refreshToken: access_token,
      expiresIn: dayjs().add(58, 'days').unix() - dayjs().unix(),
      picture: profile_picture_url || '',
      username,
    };
  }

  async generateAuthUrl() {
    const state = makeId(6);
    return {
      // The slash and the #weblink keep the sign-in in the browser on a
      // phone. The Instagram app claims every www.instagram.com link except
      // /oauth/authorize/* and links ending in #weblink, and reads a claimed
      // link as a profile that doesn't exist. The slash covers the first
      // page. Someone signed in is then sent on to /consent/, which the app
      // claims; the browser keeps #weblink on each of those redirects.
      url:
        `https://www.instagram.com/oauth/authorize/?enable_fb_login=0&client_id=${
          process.env.INSTAGRAM_APP_ID
        }&redirect_uri=${encodeURIComponent(
          `${
            process?.env.FRONTEND_URL?.indexOf('https') == -1
              ? `https://redirectmeto.com/${process?.env.FRONTEND_URL}`
              : `${process?.env.FRONTEND_URL}`
          }/integrations/social/instagram-standalone`
        )}&response_type=code&scope=${encodeURIComponent(
          requestedScopes(this).join(',')
        )}` +
        `&state=${state}` +
        '#weblink',
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh: string;
  }) {
    const formData = new FormData();
    formData.append('client_id', process.env.INSTAGRAM_APP_ID!);
    formData.append('client_secret', process.env.INSTAGRAM_APP_SECRET!);
    formData.append('grant_type', 'authorization_code');
    formData.append(
      'redirect_uri',
      `${
        process?.env.FRONTEND_URL?.indexOf('https') == -1
          ? `https://redirectmeto.com/${process?.env.FRONTEND_URL}`
          : `${process?.env.FRONTEND_URL}`
      }/integrations/social/instagram-standalone`
    );
    formData.append('code', params.code);

    const getAccessToken = await (
      await fetch('https://api.instagram.com/oauth/access_token', {
        method: 'POST',
        body: formData,
      })
    ).json();

    if (!getAccessToken.access_token) {
      console.error(
        'Instagram standalone token exchange failed:',
        withoutTokens(getAccessToken)
      );
      throw new Error(
        getAccessToken.error_message || 'Instagram token exchange failed'
      );
    }

    const { access_token, expires_in, ...all } = await (
      await fetch(
        'https://graph.instagram.com/access_token' +
          '?grant_type=ig_exchange_token' +
          `&client_id=${process.env.INSTAGRAM_APP_ID}` +
          `&client_secret=${process.env.INSTAGRAM_APP_SECRET}` +
          `&access_token=${getAccessToken.access_token}`
      )
    ).json();

    try {
      this.checkScopes(this.scopes, getAccessToken.permissions);
    } catch (err) {
      const { access_token: shortLivedToken, ...exchange } = getAccessToken;
      // Which account the long-lived token belongs to, or Instagram's error
      // for it. Parsed, so withoutTokens below can hide a token whatever the
      // answer holds. Bounded, since the person is waiting on this answer, and
      // a failed call logs only the kind of error: a message can carry the
      // address, and the address carries the token.
      let me: unknown;
      try {
        me = !access_token
          ? undefined
          : await (
              await fetch(
                `https://graph.instagram.com/${META_GRAPH_API_VERSION}/me?fields=user_id,username&access_token=${access_token}`,
                { signal: AbortSignal.timeout(10_000) }
              )
            ).json();
      } catch (e) {
        me = { failed: e instanceof Error ? e.name : 'Error' };
      }
      console.error(
        'Instagram standalone scope check failed:',
        withoutTokens({
          ...exchange,
          hasShortLivedToken: !!shortLivedToken,
          longLived: { hasToken: !!access_token, expires_in, ...all },
          me,
        })
      );
      throw err;
    }

    // `user_id` is the professional account (the channel's internalId), `id`
    // the app-scoped id of the person who logged in.
    const { id, user_id, name, username, profile_picture_url } = await (
      await fetch(
        `https://graph.instagram.com/${META_GRAPH_API_VERSION}/me?fields=id,user_id,username,name,profile_picture_url&access_token=${access_token}`
      )
    ).json();

    return {
      id: user_id,
      name,
      accessToken: access_token,
      refreshToken: access_token,
      expiresIn: dayjs().add(58, 'days').unix() - dayjs().unix(),
      picture: profile_picture_url,
      username,
      platformUserId: id,
      scopes: Array.isArray(getAccessToken.permissions)
        ? getAccessToken.permissions
        : String(getAccessToken.permissions || '')
            .split(',')
            .filter(Boolean),
    };
  }

  async verifyPlatformCallback(signedRequest: string) {
    return parseMetaSignedRequest(
      signedRequest,
      process.env.INSTAGRAM_APP_SECRET
    );
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<InstagramDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    return instagramProvider.post(
      id,
      accessToken,
      postDetails,
      integration,
      'graph.instagram.com'
    );
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<InstagramDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    return instagramProvider.postPending(
      id,
      accessToken,
      postDetails,
      integration,
      'graph.instagram.com'
    );
  }

  // the graph domain travels inside pendingData, so these are pure delegations
  override async checkPostStatus(
    accessToken: string,
    pendingData: any,
    integration: Integration
  ) {
    return instagramProvider.checkPostStatus(
      accessToken,
      pendingData,
      integration
    );
  }

  override async finalizePost(
    accessToken: string,
    pendingData: any,
    integration: Integration
  ) {
    return instagramProvider.finalizePost(accessToken, pendingData, integration);
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<InstagramDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    return instagramProvider.comment(
      id,
      postId,
      lastCommentId,
      accessToken,
      postDetails,
      integration,
      'graph.instagram.com'
    );
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number,
    offset = 0
  ) {
    return instagramProvider.analytics(
      id,
      accessToken,
      date,
      offset,
      'graph.instagram.com'
    );
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number,
    integration?: Integration
  ) {
    return instagramProvider.postAnalytics(
      integrationId,
      accessToken,
      postId,
      date,
      integration,
      'graph.instagram.com'
    );
  }

  postMetricsAvailable(post: {
    settings: Record<string, any>;
    publishDate: Date;
  }): boolean {
    return instagramProvider.postMetricsAvailable(post);
  }

  async postsAnalytics(
    integrationId: string,
    accessToken: string,
    platformPostIds: string[]
  ): Promise<NormalizedPostMetrics[]> {
    return instagramProvider.postsAnalytics(
      integrationId,
      accessToken,
      platformPostIds,
      'graph.instagram.com'
    );
  }

  async automationVerification(request: AutomationWebhookRequest) {
    return instagramProvider.automationVerification(
      request,
      process.env.INSTAGRAM_APP_SECRET
    );
  }

  automationEvents(payload: any): AutomationEvent[] {
    return instagramProvider.automationEvents(payload);
  }

  async subscribeToAutomations(integration: Integration) {
    const subscribe = (fields: string[]) =>
      instagramProvider.subscribeToAutomations(
        integration,
        'graph.instagram.com',
        fields,
        process.env.INSTAGRAM_APP_ID
      );

    // messages needs instagram_business_manage_messages: only when the
    // platform refused the subscription itself, the comments are subscribed
    // without them, so the public replies still run
    await subscribe(['comments', 'messages']).catch((err) =>
      err?.details?.[0]?.identifier === 'subscribe automations'
        ? subscribe(['comments'])
        : Promise.reject(err)
    );
  }

  async automationCommentExists(
    integration: Integration,
    comment: AutomationComment
  ) {
    return instagramProvider.automationCommentExists(
      integration,
      comment,
      'graph.instagram.com'
    );
  }

  @AutomationAction({
    type: 'reply',
    title: 'Reply to the comment',
    description: 'A public reply under the comment',
    scopes: ['instagram_business_manage_comments'],
    maxLength: 2200,
    linksClickable: false,
  })
  async automationReply(
    integration: Integration,
    comment: AutomationComment,
    message: string
  ) {
    return instagramProvider.automationReply(
      integration,
      comment,
      message,
      'graph.instagram.com'
    );
  }

  @AutomationAction({
    type: 'dm',
    title: 'Send a DM',
    description: 'A private message to the person who commented',
    scopes: ['instagram_business_manage_messages'],
    maxLength: 1000,
    linksClickable: true,
  })
  async automationDm(
    integration: Integration,
    comment: AutomationComment,
    message: string
  ) {
    return instagramProvider.automationDm(
      integration,
      comment,
      message,
      'graph.instagram.com'
    );
  }
}
