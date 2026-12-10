import {
  AnalyticsData,
  AuthTokenDetails,
  NormalizedPostMetrics,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { mapTikTokBusinessVideoStats } from '@gitroom/nestjs-libraries/integrations/social/post-metrics.map';
import { classifyTikTokPostId } from '@gitroom/nestjs-libraries/integrations/social/tiktok.provider';
import { chunk } from 'lodash';
import dayjs from 'dayjs';
import {
  BadBody,
  Disconnect,
  RefreshToken,
  RefreshUnavailable,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  TikTokDto,
  tiktokVideoTooLong,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/tiktok.dto';
import { timer } from '@gitroom/helpers/utils/timer';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';

// The Business API's codes for a rate limit (40016 and 40100 per app, 40133
// per account) and for a problem on its side (50000 and 50002, 60001
// maintenance), matched as a value in a JSON body.
const TIKTOK_BUSINESS_RATE_LIMITED = /"code":\s*(40016|40100|40133)\b/;
const TIKTOK_BUSINESS_SERVER_ERROR = /"code":\s*(50000|50002|60001)\b/;

// Who sees a photo post: the person's choice, or only them when none came
// with it (a post made through the API or by an agent), as TikTok's own
// provider does. Never public by default.
const photoPrivacy = (settings?: { privacy_level?: string }) =>
  settings?.privacy_level || 'SELF_ONLY';

@Rules(
  [
    'TikTok Business can have one video or one picture or multiple pictures (up to 35), it cannot be without an attachment.',
    'content_posting_method=DIRECT_POST publishes the post to the account. content_posting_method=UPLOAD does NOT publish: it only saves the media as a draft in the user inbox of the TikTok app, where the user must manually complete and publish it. Use DIRECT_POST unless the user explicitly asks to review or edit the post inside the TikTok app first.',
    'With content_posting_method=UPLOAD, TikTok ignores every setting except the title / post content, and keeps those for photo posts only - a video arrives in the inbox without its caption (the description is empty or just a default hashtag), so the user has to type the caption in the TikTok app. Never tell the user that video_made_with_ai, privacy_level, duet, stitch, comment, autoAddMusic, brand_content_toggle or brand_organic_toggle will be applied in UPLOAD mode - they are silently discarded. If the user asks for any of those settings, tell them it requires DIRECT_POST.',
    'duet and stitch apply to video posts only. privacy_level and autoAddMusic apply to photo posts only - the TikTok Business API posts videos publicly and has no privacy field for them, so send privacy_level=PUBLIC_TO_EVERYONE with a video (the field is still required) and never tell the user a video will be private. A video sent with content_posting_method=DIRECT_POST and any other privacy_level is refused; when the user wants a video that is not public, use content_posting_method=UPLOAD so they choose its privacy in the TikTok app. For a photo post, ask the user who can see it (privacy_level, from the creatorInfo function) instead of choosing it for them.',
    'video_made_with_ai=true labels a video or a photo post as AI generated (TikTok shows "Creator labeled as AI-generated", which cannot be removed later), and should be set whenever the media is AI generated. It is applied only with content_posting_method=DIRECT_POST. When it is left out, PostQueen sets it to true for media its own generators made (aiGenerated in mediaListTool).',
    'The music setting attaches a commercial music library track (found via the musicSearch function) to a video or photo post, and the location setting tags the post with a location (found via the locationSearch function). Both apply only with content_posting_method=DIRECT_POST. music.audio_volume / music.video_volume (0-100, default 50) apply to video posts only. For photos, autoAddMusic=yes attaches a RANDOM commercial music library track and overrides any music selection - use autoAddMusic=no when the user wants a specific track.',
    'Media is pulled by TikTok from its URL, so the media must be uploaded to PostQueen and the media domain must be a verified URL property of the TikTok Business app. When a post fails on URL ownership and its media came from another address, upload it with uploadFromUrlTool and use the new path; when the media was already on PostQueen, it is a PostQueen setting, not a problem with the post: do not retry, tell the user to contact support.',
  ].join(' ')
)
export class TiktokBusinessProvider
  extends SocialAbstract
  implements SocialProvider
{
  identifier = 'tiktok-business';
  analyticsIntervals = [7, 30] as const;
  category = 'social' as const;
  // Add Channel lists both TikTok connections by this name; two cards reading
  // "Tiktok" and "TikTok" gave no way to tell them apart.
  name = 'TikTok Business';
  isBetweenSteps = false;
  convertToJPEG = true;
  scopes = [
    'user.info.basic',
    'user.info.username',
    'user.info.stats',
    'video.list',
    'video.upload',
    'video.publish',
  ];
  override maxConcurrentJob = 10000;
  dto = TikTokDto;
  editor = 'normal' as const;
  aiLabelSetting = 'video_made_with_ai';
  aiLabelAutoApply = true;
  maxLength() {
    // Business API caption limit for videos (photos allow 4,000)
    return 2200;
  }

  private baseUrl = 'https://business-api.tiktok.com/open_api/v1.3';

  // The TikTok developer portal only accepts redirect URLs that end with "/"
  // for Business apps, so the trailing slash here is not cosmetic - the
  // redirect_uri sent on the token exchange must match the registered one.
  private redirectUri() {
    return `${
      process?.env?.FRONTEND_URL?.indexOf('https') === -1
        ? 'https://redirectmeto.com/'
        : ''
    }${process?.env?.FRONTEND_URL}/integrations/social/tiktok-business/`;
  }

  override async checkValidity(
    items: Array<ValidityMedia[]>,
    settings?: any
  ): Promise<string | true> {
    const [firstItems] = items ?? [];
    if ((firstItems?.length ?? 0) === 0) {
      return 'No video / images selected';
    }
    const tooLong = tiktokVideoTooLong(settings, firstItems);
    if (tooLong) {
      return tooLong;
    }
    if (
      (firstItems?.length ?? 0) > 1 &&
      firstItems?.some((p) => (p?.path?.indexOf?.('mp4') ?? -1) > -1)
    ) {
      return 'Only pictures are supported when selecting multiple items';
    } else if (
      firstItems?.length !== 1 &&
      (firstItems?.[0]?.path?.indexOf?.('mp4') ?? -1) > -1
    ) {
      return 'You need one media';
    }
    if ((firstItems?.length ?? 0) > 35) {
      return 'You can select up to 35 pictures';
    }
    // Photos are converted to JPEG before publishing (convertToJPEG), and
    // sharp cannot read a BMP, so it would reach TikTok unconverted.
    if (firstItems?.some((p) => hasExtension(p?.path, 'bmp'))) {
      return 'TikTok only accepts JPEG or WebP pictures and BMP files cannot be converted, please use a JPEG or PNG';
    }

    // The video endpoint is "Publish a public video post to an owned
    // account" and has no privacy field, so a video an API or agent caller
    // sent as private would go out public. Upload saves it as a draft in the
    // TikTok app instead, where its privacy is chosen. The composer already
    // sends public for a Business video.
    // https://business-api.tiktok.com/portal/docs/publish-a-public-video-post-to-an-owned-account/v1.3
    if (
      firstItems?.length === 1 &&
      hasExtension(firstItems[0]?.path, 'mp4') &&
      settings?.content_posting_method !== 'UPLOAD' &&
      settings?.privacy_level &&
      settings.privacy_level !== 'PUBLIC_TO_EVERYONE'
    ) {
      return 'TikTok Business publishes videos publicly. Choose Public, or use Upload to review it in the TikTok app first.';
    }

    // The Business video endpoint caps a video at 1 GB. Read with a HEAD and
    // taken as binary GB, so a file is never refused that TikTok would take;
    // when the size cannot be read, TikTok decides.
    if (firstItems?.length === 1 && hasExtension(firstItems[0]?.path, 'mp4')) {
      // capped at 30 seconds so a slow host cannot hold up scheduling
      const size = await Promise.race([
        this.mediaSize(firstItems[0].path).catch(() => 0),
        new Promise<number>((resolve) =>
          setTimeout(() => resolve(0), 30_000).unref()
        ),
      ]);
      if (size > 1024 ** 3) {
        return 'TikTok Business accepts videos up to 1 GB. Use a smaller file.';
      }
    }

    // The Business photo endpoint takes at most 1080x1920 (or 1920x1080) and
    // fails the whole post when a single image is bigger, at publish time.
    // Conversion to JPEG keeps the size, so it is checked here.
    if (firstItems?.every((p) => (p?.path?.indexOf?.('mp4') ?? -1) === -1)) {
      const dimensions = await Promise.all(
        firstItems?.map((p) => this.getImageDimensions(p?.path)) ?? []
      );
      const tooBig = dimensions.findIndex(
        (p) =>
          Math.min(p?.width ?? 0, p?.height ?? 0) > 1080 ||
          Math.max(p?.width ?? 0, p?.height ?? 0) > 1920
      );
      if (tooBig > -1) {
        return `Image ${tooBig + 1} is ${dimensions[tooBig]?.width}x${
          dimensions[tooBig]?.height
        }, TikTok Business allows a maximum of 1080x1920 (or 1920x1080)`;
      }
    }
    return true;
  }

  override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry' | 'disconnect';
        value: string;
      }
    | undefined {
    // Authentication/Authorization errors - require re-authentication.
    // The Business API answers HTTP 200 with a non-zero `code`, so token
    // problems are detected from the body, not the status code: 40102
    // expired, 40104 empty, 40105 invalid or revoked.
    if (
      /"code":\s*(40102|40104|40105)\b/.test(body) ||
      body.indexOf('Access token is incorrect') > -1 ||
      // code 40000 wording seen on /business/video/publish/
      body.indexOf('The access token is invalid') > -1
    ) {
      return {
        type: 'refresh-token' as const,
        value:
          'Access token invalid, please re-authenticate your TikTok account',
      };
    }

    // A reason of the status check: the creator revoked the app while the
    // media was uploading. TikTok says not to retry, and the token is gone,
    // so the channel is flagged for a reconnect (Disconnect fails the post as
    // a bad body, never resent). Upstream reads it as a refresh-token error.
    if (body.indexOf('auth_removed') > -1) {
      return {
        type: 'disconnect' as const,
        value:
          "The TikTok account removed PostQueen's access while the post was uploading. Reconnect the channel, then schedule the post again.",
      };
    }

    // Rate limiting errors: 40016 and 40100 per app, 40133 per account.
    if (TIKTOK_BUSINESS_RATE_LIMITED.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok is limiting requests from PostQueen right now. Try again in a few minutes.',
      };
    }

    // Server errors: 50000 and 50002 on TikTok's side, 60001 maintenance. Not
    // retried: a publish TikTok failed on its side may still have gone
    // through, and sending it again could publish the post twice. Matched as
    // a value, not as text, so a message saying "international" is not a
    // server error.
    if (TIKTOK_BUSINESS_SERVER_ERROR.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          "TikTok had a server problem while taking the post. It may have gone through, so check the TikTok profile before posting it again.",
      };
    }

    // The status check's reason internal, which TikTok calls retryable. Only
    // checkPostStatus reads it, for the message.
    if (/"reason":\s*"internal"/.test(body)) {
      return {
        type: 'retry' as const,
        value:
          'TikTok had a server problem and did not publish the post. Try again in a few minutes.',
      };
    }

    if (body.indexOf('file_format_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok cannot read this file. Use an MP4, MOV or WebM video, or JPEG or WebP photos.',
      };
    }

    if (body.indexOf('duration_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok refused the video length. Videos must be 3 seconds to 10 minutes, and no longer than this account allows.',
      };
    }

    if (body.indexOf('frame_rate_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok refused the video. It must be between 23 and 60 frames per second.',
      };
    }

    if (body.indexOf('video_pull_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Failed to pull video from URL, please check the URL',
      };
    }

    if (body.indexOf('photo_pull_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok could not download the photos from PostQueen in time. Try again, and contact support if it keeps happening.',
      };
    }

    if (body.indexOf('spam_risk_user_banned_from_posting') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Account banned from posting, please check TikTok account status',
      };
    }

    if (body.indexOf('spam_risk_text') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok detected potential spam in the post text',
      };
    }

    if (body.indexOf('spam_risk_too_many_posts') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          "This TikTok account has reached TikTok's limit of 15 posts a day from apps. Try again later, or post it from the TikTok app.",
      };
    }

    if (body.indexOf('spam_risk') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok detected potential spam',
      };
    }

    // The Business API answers with a non-zero code and only this sentence,
    // never the url_ownership_unverified name the Content Posting API uses.
    // Media from another address needs uploading; media already on PostQueen
    // means the upload domain is not verified for the app.
    if (
      body.indexOf('url_ownership_unverified') > -1 ||
      body.indexOf('URL ownership verification') > -1
    ) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok only takes media from an address verified for PostQueen. Upload the media to PostQueen, and if it already is, please contact support',
      };
    }

    if (body.indexOf('publish_cancelled') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok cancelled the upload, please try again',
      };
    }

    if (body.indexOf('picture_size_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok refused the media size. Photos can be at most 1080x1920 or 1920x1080, and videos must be at least 360px on each side.',
      };
    }

    if (body.indexOf('TikTok API error') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok API error, please try again',
      };
    }

    // Fall back to parent class error handling
    return undefined;
  }

  // Every Business API endpoint (except OAuth) authenticates with the
  // `Access-Token` header and wraps the payload in {code, message, data} -
  // errors come back as HTTP 200 with a non-zero code.
  private async fetchUserInformation(accessToken: string, businessId: string) {
    const information = await (
      await this.fetch(
        `${this.baseUrl}/business/get/?business_id=${encodeURIComponent(
          businessId
        )}&fields=${encodeURIComponent(
          JSON.stringify(['username', 'display_name', 'profile_image'])
        )}`,
        {
          method: 'GET',
          headers: {
            'Access-Token': accessToken,
          },
        }
      )
    ).json();

    // A non-zero code arrives as HTTP 200: without this check the auth flow
    // would "succeed" with an undefined name/picture/profile and create a
    // broken channel.
    if (information?.code !== 0) {
      const asString = JSON.stringify(information);
      const handleError = this.handleErrors(asString);
      throw new BadBody(
        'tiktok-business',
        asString,
        Buffer.from('{}'),
        handleError?.value ||
          information?.message ||
          'Could not load the TikTok business account'
      );
    }

    return {
      display_name: information.data?.display_name,
      profile_image: information.data?.profile_image,
      username: information.data?.username,
    };
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    const response = await this.renewalAnswer(
      refreshToken,
      `${this.baseUrl}/tt_user/oauth2/refresh_token/`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          client_id: process.env.TIKTOK_BUSINESS_CLIENT_ID!,
          client_secret: process.env.TIKTOK_BUSINESS_CLIENT_SECRET!,
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }),
      }
    );

    // The Business API says a rate limit or a problem on its side with HTTP
    // 200 and a code (handleErrors lists them): the token is not known to be
    // gone, so the channel is not flagged and the next attempt renews.
    const asString = JSON.stringify(response);
    if (
      TIKTOK_BUSINESS_RATE_LIMITED.test(asString) ||
      TIKTOK_BUSINESS_SERVER_ERROR.test(asString)
    ) {
      throw new RefreshUnavailable(
        `tiktok-business could not renew the token just now: ${response.code}`
      );
    }

    // OAuth failures also arrive as HTTP 200 with a non-zero code and no data -
    // without this check the destructure below throws an unclassified TypeError.
    if (response?.code !== 0 || !response?.data?.access_token) {
      const handleError = this.handleErrors(asString);
      throw new BadBody(
        'tiktok-business',
        asString,
        Buffer.from('{}'),
        handleError?.value ||
          response?.message ||
          'Could not refresh the TikTok access token'
      );
    }

    const { access_token, refresh_token, open_id } = response.data;

    // A refresh can hand back a new refresh token in place of the one sent,
    // as TikTok's own OAuth does, so nothing is read after it that could
    // fail and lose it. The callers store only the tokens and the expiry;
    // the channel keeps its name and picture.
    return {
      refreshToken: refresh_token,
      expiresIn: dayjs().add(23, 'hours').unix() - dayjs().unix(),
      accessToken: access_token,
      // open_id is stored verbatim: it doubles as the business_id parameter of
      // every Business API call, so it must not be normalized.
      id: open_id,
      name: '',
      picture: '',
      username: '',
    };
  }

  async generateAuthUrl() {
    const state = makeId(20);

    return {
      url:
        'https://www.tiktok.com/v2/auth/authorize/' +
        `?client_key=${process.env.TIKTOK_BUSINESS_CLIENT_ID}` +
        `&redirect_uri=${encodeURIComponent(this.redirectUri())}` +
        `&state=${state}` +
        `&response_type=code` +
        `&disable_auto_auth=1` +
        `&scope=${encodeURIComponent(this.scopes.join(','))}`,
      codeVerifier: state,
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    // A redirect without an auth_code (consent declined or TikTok-side error)
    // otherwise reaches the token endpoint and fails as 40002 "Please provide
    // the auth_code", which hides the real cause in the logs.
    if (!params.code) {
      throw new BadBody(
        'tiktok-business',
        JSON.stringify({ reason: 'no auth_code in the redirect' }),
        Buffer.from('{}'),
        'TikTok did not return an authorization code, the authorization was not completed'
      );
    }

    const response = await (
      await fetch(`${this.baseUrl}/tt_user/oauth2/token/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          client_id: process.env.TIKTOK_BUSINESS_CLIENT_ID!,
          client_secret: process.env.TIKTOK_BUSINESS_CLIENT_SECRET!,
          grant_type: 'authorization_code',
          auth_code: params.code,
          redirect_uri: this.redirectUri(),
        }),
      })
    ).json();

    // Same HTTP 200 + non-zero code envelope as the refresh call: an expired
    // auth_code or mismatched redirect_uri must surface TikTok's reason instead
    // of a TypeError on the destructure.
    if (response?.code !== 0 || !response?.data?.access_token) {
      const asString = JSON.stringify(response);
      const handleError = this.handleErrors(asString);
      throw new BadBody(
        'tiktok-business',
        asString,
        Buffer.from('{}'),
        handleError?.value ||
          response?.message ||
          'Could not authenticate the TikTok business account'
      );
    }

    const { access_token, refresh_token, scope, open_id } = response.data;

    this.checkScopes(this.scopes, scope);

    const { display_name, profile_image, username } =
      await this.fetchUserInformation(access_token, open_id);

    return {
      id: open_id,
      name: display_name,
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresIn: dayjs().add(23, 'hours').unix() - dayjs().unix(),
      picture: profile_image || '',
      username: username,
    };
  }

  // Single status check for a publish_id, no loops and no timers: `post` returns
  // a `pending` PostResponse right after the publish call, and the post workflow
  // polls this method with durable timers, so a stuck/retried check can never
  // re-run the publish and duplicate the post.
  override async checkPostStatus(
    accessToken: string,
    pendingData: { publishId: string },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    let body: string;
    let post: any;
    try {
      body = await (
        await this.fetch(
          `${this.baseUrl}/business/publish/status/?business_id=${encodeURIComponent(
            integration.internalId
          )}&publish_id=${encodeURIComponent(pendingData.publishId)}`,
          {
            method: 'GET',
            headers: {
              'Access-Token': accessToken,
            },
          },
          '',
          0,
          true
        )
      ).text();
      post = JSON.parse(body);
    } catch (err) {
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        throw err;
      }

      // Transient API error while checking the status: the post may already
      // be live, so keep polling instead of failing it - if the API stays
      // broken the caller exhausts its checks and warns the user properly.
      return { status: 'pending', pendingData };
    }

    // Errors arrive as HTTP 200 with a non-zero code, invisible to this.fetch:
    // a token error must surface as RefreshToken, anything else is treated as
    // transient and keeps polling (same rationale as the catch above).
    if (post?.code !== 0) {
      const asString = JSON.stringify(post);
      const handleError = this.handleErrors(asString);
      if (handleError?.type === 'refresh-token') {
        throw new RefreshToken('tiktok-business', asString, '{}', handleError.value);
      }
      if (handleError?.type === 'disconnect') {
        throw new Disconnect('tiktok-business', asString, '{}', handleError.value);
      }
      return { status: 'pending', pendingData };
    }

    const { status, reason } = post?.data || {};

    if (status === 'SEND_TO_USER_INBOX') {
      // the id stays 'missing' until the user publishes the draft - the
      // share id rides in the URL fragment so resolveReleaseId can ask later
      return {
        status: 'completed',
        releaseURL: `https://www.tiktok.com/messages?lang=en#${pendingData.publishId}`,
        postId: 'missing',
      };
    }

    if (status === 'PUBLISH_COMPLETE') {
      // post_ids can lag up to 3 minutes behind PUBLISH_COMPLETE, and never
      // shows up at all for non-public posts - fall back to the profile URL
      // and keep the share_id (resolveReleaseId fixes it later).
      const publicPostId = this.publicPostId(body);

      return {
        status: 'completed',
        releaseURL: !publicPostId
          ? `https://www.tiktok.com/@${integration.profile}`
          : this.postUrl(integration, pendingData.publishId, publicPostId),
        postId: !publicPostId ? pendingData.publishId : publicPostId,
      };
    }

    if (status === 'FAILED') {
      const handleError = this.handleErrors(
        `${reason || ''} ${JSON.stringify(post)}`
      );
      if (handleError?.type === 'disconnect') {
        throw new Disconnect(
          'tiktok-business-error-upload',
          JSON.stringify(post),
          '{}',
          handleError.value
        );
      }
      throw new BadBody(
        'tiktok-business-error-upload',
        JSON.stringify(post),
        Buffer.from(JSON.stringify(post)),
        handleError?.value ||
          `TikTok did not publish the post (${reason || 'no reason given'})`
      );
    }

    return { status: 'pending', pendingData };
  }

  // UPLOAD does not publish - it only drops the media into the user's TikTok
  // inbox as a draft - so only an explicit UPLOAD selects it. A missing value
  // (drafts, or any caller that skipped the setting) publishes instead of
  // silently landing in the inbox.
  private contentPostingMethod(
    firstPost: PostDetails<TikTokDto>
  ): TikTokDto['content_posting_method'] {
    return firstPost?.settings?.content_posting_method === 'UPLOAD'
      ? 'UPLOAD'
      : 'DIRECT_POST';
  }

  // The Business API is PULL_FROM_URL only: TikTok downloads the media from its
  // URL, there is no FILE_UPLOAD / chunked upload variant of these endpoints.
  private buildVideoBody(businessId: string, firstPost: PostDetails<TikTokDto>) {
    const isDraft = this.contentPostingMethod(firstPost) === 'UPLOAD';

    return {
      business_id: businessId,
      video_url: firstPost?.media?.[0]?.path!,
      ...(firstPost?.media?.[0]?.thumbnail
        ? { custom_thumbnail_url: firstPost?.media?.[0]?.thumbnail }
        : firstPost?.media?.[0]?.thumbnailTimestamp
        ? { thumbnail_offset: firstPost?.media?.[0]?.thumbnailTimestamp }
        : {}),
      post_info: {
        ...(firstPost.message ? { caption: firstPost.message } : {}),
        // The video endpoint has no privacy_level field - unlike photos,
        // videos publish publicly (TikTok documents it as "Publish a public
        // video post to an owned account").
        // Disclose turned off withdraws the disclosure (see tiktok.provider.ts).
        is_brand_organic:
          firstPost.settings.disclose !== false &&
          this.assetBoolean(firstPost.settings.brand_organic_toggle),
        is_branded_content:
          firstPost.settings.disclose !== false &&
          this.assetBoolean(firstPost.settings.brand_content_toggle),
        ...(isDraft
          ? { upload_to_draft: true }
          : {
              disable_comment: !this.assetBoolean(firstPost.settings.comment),
              disable_duet: !this.assetBoolean(firstPost.settings.duet),
              disable_stitch: !this.assetBoolean(firstPost.settings.stitch),
              is_ai_generated: this.assetBoolean(
                firstPost.settings.video_made_with_ai
              ),
              ...(firstPost.settings.location?.id
                ? {
                    location_id: firstPost.settings.location.id,
                    location_name: firstPost.settings.location.name,
                  }
                : {}),
              // The API defaults both volumes to 0 (muted) - the TikTok app
              // defaults to 50, so a selected track without explicit volumes
              // follows the app behavior instead of publishing a silent post.
              ...(firstPost.settings.music?.id
                ? {
                    music_sound_info: {
                      music_sound_id: firstPost.settings.music.id,
                      music_sound_volume:
                        typeof firstPost.settings.music.audio_volume !==
                        'undefined'
                          ? +firstPost.settings.music.audio_volume
                          : 50,
                      video_original_sound_volume:
                        typeof firstPost.settings.music.video_volume !==
                        'undefined'
                          ? +firstPost.settings.music.video_volume
                          : 50,
                    },
                  }
                : {}),
            }),
      },
    };
  }

  // autoAddMusic picks a random commercial-library track instead of TikTok's
  // auto_add_music flag, so the attached music is chosen by PostQueen rather than
  // silently by TikTok. Returns undefined when the trending list is empty or
  // unavailable - the photo body then falls back to auto_add_music.
  private async pickRandomMusicId(
    accessToken: string,
    businessId: string
  ): Promise<string | undefined> {
    const tracks = await this.musicSearch(accessToken, {}, businessId);
    if (!tracks.length) {
      return undefined;
    }
    return tracks[Math.floor(Math.random() * tracks.length)].id;
  }

  private async buildPhotoBody(
    businessId: string,
    firstPost: PostDetails<TikTokDto>,
    accessToken: string
  ) {
    const isDraft = this.contentPostingMethod(firstPost) === 'UPLOAD';

    // Random music wins over an explicitly selected track: the UI hides the
    // music selector while "add random music" is on, so a stale selection must
    // not silently override it.
    const musicId =
      firstPost.settings.autoAddMusic === 'yes'
        ? !isDraft
          ? await this.pickRandomMusicId(accessToken, businessId)
          : undefined
        : firstPost.settings.music?.id;

    return {
      business_id: businessId,
      photo_images: firstPost.media?.map((p) => p.path),
      photo_cover_index: 0,
      post_info: {
        ...(firstPost.settings.title
          ? { title: firstPost.settings.title.slice(0, 90) }
          : {}),
        ...(firstPost.message ? { caption: firstPost.message } : {}),
        // Disclose turned off withdraws the disclosure (see tiktok.provider.ts).
        is_brand_organic:
          firstPost.settings.disclose !== false &&
          this.assetBoolean(firstPost.settings.brand_organic_toggle),
        is_branded_content:
          firstPost.settings.disclose !== false &&
          this.assetBoolean(firstPost.settings.brand_content_toggle),
        ...(isDraft
          ? { is_draft: true }
          : {
              privacy_level: photoPrivacy(firstPost.settings),
              // "Supported value: true. Omit this field if you do not want to
              // enable the setting" (added 2026-11-27), so an unlabeled photo
              // body stays as it was.
              // https://business-api.tiktok.com/portal/docs/publish-a-photo-post-to-an-owned-account/v1.3
              ...(this.assetBoolean(firstPost.settings.video_made_with_ai)
                ? { is_ai_generated: true }
                : {}),
              disable_comment: !this.assetBoolean(firstPost.settings.comment),
              // TikTok's own recommended-music flag is only a fallback for
              // when no track could be picked from the trending list.
              auto_add_music:
                !musicId && firstPost.settings.autoAddMusic === 'yes',
              ...(firstPost.settings.location?.id
                ? {
                    location_id: firstPost.settings.location.id,
                    location_name: firstPost.settings.location.name,
                  }
                : {}),
              // Unlike videos, the photo music_sound_info has no volume fields.
              ...(musicId
                ? {
                    music_sound_info: {
                      music_sound_id: musicId,
                    },
                  }
                : {}),
            }),
      },
    };
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<TikTokDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');

    const body = isPhoto
      ? await this.buildPhotoBody(id, firstPost, accessToken)
      : this.buildVideoBody(id, firstPost);

    const publish = await (
      await this.fetch(
        `${this.baseUrl}${
          isPhoto ? '/business/photo/publish/' : '/business/video/publish/'
        }`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Access-Token': accessToken,
          },
          body: JSON.stringify(body),
        }
      )
    ).json();

    // The Business API reports failures as HTTP 200 with a non-zero code, so
    // this.fetch cannot catch them - classify the body here.
    if (publish?.code !== 0 || !publish?.data?.share_id) {
      const asString = JSON.stringify(publish);
      const handleError = this.handleErrors(asString);
      if (handleError?.type === 'refresh-token') {
        throw new RefreshToken(
          'tiktok-business',
          asString,
          JSON.stringify(body),
          handleError.value
        );
      }
      if (handleError?.type === 'disconnect') {
        throw new Disconnect(
          'tiktok-business',
          asString,
          JSON.stringify(body),
          handleError.value
        );
      }
      throw new BadBody(
        'tiktok-business-error-upload',
        asString,
        Buffer.from(JSON.stringify(body)),
        handleError?.value || publish?.message || 'TikTok refused the post'
      );
    }

    // The publish is now irreversible on TikTok's side: return `pending` so the
    // workflow polls checkPostStatus instead of blocking (and possibly timing
    // out and re-posting) inside this activity.
    return [
      {
        id: firstPost.id,
        releaseURL: '',
        postId: '',
        status: 'pending',
        pendingData: { publishId: publish.data.share_id },
      },
    ];
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that still
  // run and don't know how to resolve a `pending` response - they keep polling
  // inside the activity exactly like before.
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<TikTokDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [response] = await this.postPending(
      id,
      accessToken,
      postDetails,
      integration
    );

    const started = Date.now();

    for (const _ of Array(27).keys()) {
      // ~9 minutes at 20s interval
      const check = await this.checkPostStatus(
        accessToken,
        response.pendingData,
        integration
      );

      if (check.status === 'completed') {
        return [
          {
            id: response.id,
            releaseURL: check.releaseURL,
            postId: String(check.postId),
            status: 'success',
          },
        ];
      }

      // Cap below the 10-minute activity timeout of the old workflows using
      // this method: failing here (non-retryable) is safe, timing the activity
      // out is not - a retried activity would publish the post again.
      if (Date.now() - started > 8 * 60 * 1000) {
        break;
      }

      await timer(20000);
    }

    throw new BadBody(
      'tiktok-business-error-upload',
      JSON.stringify({}),
      Buffer.from(JSON.stringify({})),
      'TikTok refused to publish your post'
    );
  }

  /**
   * The Business counterpart of the TikTok tile's `creatorInfo`, in the same
   * shape, because both tiles share one composer. The account's own switches
   * come from `/business/video/settings/` and the name from `/business/get/`.
   *
   * `privacyLevelOptions` only matters for photos: the Business video endpoint
   * publishes publicly and has no privacy field. There is no `cannotPost`, the
   * Business API has no such answer.
   */
  @Tool({
    description:
      'What this TikTok Business account may post: the account nickname, the privacy levels a photo post can use (videos always post publicly), the longest video in seconds, and whether comments, duets and stitches are turned off',
    dataSchema: [],
  })
  async creatorInfo(accessToken: string, _data: unknown, id: string) {
    const settings = await (
      await this.fetch(
        `${this.baseUrl}/business/video/settings/?business_id=${encodeURIComponent(
          id
        )}`,
        {
          method: 'GET',
          headers: {
            'Access-Token': accessToken,
          },
        }
      )
    ).json();

    // Same HTTP 200 + non-zero code envelope as musicSearch, but no empty
    // answer here: an empty privacy list would read as an account that may not
    // post photos at all, so a failure has to reach the composer as one.
    if (settings?.code !== 0) {
      const asString = JSON.stringify(settings);
      const handleError = this.handleErrors(asString);
      if (handleError?.type === 'refresh-token') {
        throw new RefreshToken('tiktok-business', asString, '{}', handleError.value);
      }
      throw new BadBody(
        'tiktok-business',
        asString,
        Buffer.from('{}'),
        handleError?.value ||
          settings?.message ||
          'Could not load the TikTok business account settings'
      );
    }

    const { display_name, username, profile_image } =
      await this.fetchUserInformation(accessToken, id);
    const data = settings.data;

    return {
      creatorNickname: display_name as string | undefined,
      creatorUsername: username as string | undefined,
      creatorAvatarUrl: profile_image as string | undefined,
      privacyLevelOptions: (data?.privacy_level_options ?? []) as string[],
      maxDurationSeconds: data?.max_video_post_duration_sec as
        | number
        | undefined,
      commentDisabled: !!data?.comment_disabled,
      duetDisabled: !!data?.duet_disabled,
      stitchDisabled: !!data?.stitch_disabled,
    };
  }

  // The trending list has no text search parameter - genre / country / date
  // range are the only filters - so the UI filters the returned list locally.
  @Tool({
    description:
      'Load commercial music library tracks that can be attached to a post via the "music" setting',
    dataSchema: [
      {
        key: 'genre',
        type: 'string',
        description:
          'Genre to filter the tracks by (for example POP, ROCK, ELECTRONIC), leave empty for all genres',
      },
    ],
  })
  async musicSearch(
    accessToken: string,
    data: { genre?: string },
    id: string
  ) {
    const music = await (
      await this.fetch(
        `${this.baseUrl}/discovery/cml/trending_list/?business_id=${encodeURIComponent(
          id
        )}${data?.genre ? `&genre=${encodeURIComponent(data.genre)}` : ''}`,
        {
          method: 'GET',
          headers: {
            'Access-Token': accessToken,
          },
        }
      )
    ).json();

    // Errors arrive as HTTP 200 with a non-zero code, invisible to this.fetch:
    // a token error must surface as RefreshToken so the function endpoint
    // refreshes and retries, anything else just returns no tracks.
    if (music?.code !== 0) {
      const asString = JSON.stringify(music);
      const handleError = this.handleErrors(asString);
      if (handleError?.type === 'refresh-token') {
        throw new RefreshToken('tiktok-business', asString, '{}', handleError.value);
      }
      return [];
    }

    return (music?.data?.list || [])
      .map((track: any) => ({
        // music_sound_id only accepts a song_clip_id: the publish endpoints
        // reject a commercial_music_id with the generic 51065 "Something is
        // wrong" error (verified against the live API). Chart tracks sometimes
        // have no full_duration_song_clip - their 30-day trending clip is the
        // only publishable id (tracks with neither are filtered out below).
        id:
          track?.full_duration_song_clip?.song_clip_id ||
          track?.trending_song_clip?.song_clip_id,
        title: track?.commercial_music_name || '',
        artist: track?.artist || '',
        image: track?.thumbnail_url || '',
        duration:
          (track?.duration || track?.trending_song_clip?.duration || 0) * 1000,
        previewUrl:
          track?.preview_url || track?.trending_song_clip?.preview_url || '',
      }))
      .filter((track: { id?: string }) => track.id);
  }

  @Tool({
    description:
      'Search location tags that can be attached to a post via the "location" setting',
    dataSchema: [
      {
        key: 'q',
        type: 'string',
        description: 'Search query for the location',
      },
    ],
  })
  async locationSearch(accessToken: string, data: { q: string }, id: string) {
    if (!data?.q) {
      return [];
    }

    const locations = await (
      await this.fetch(
        `${this.baseUrl}/business/publish/location/?business_id=${encodeURIComponent(
          id
        )}&search_query=${encodeURIComponent(data.q.slice(0, 100))}`,
        {
          method: 'GET',
          headers: {
            'Access-Token': accessToken,
          },
        }
      )
    ).json();

    // Same HTTP 200 + non-zero code envelope as musicSearch.
    if (locations?.code !== 0) {
      const asString = JSON.stringify(locations);
      const handleError = this.handleErrors(asString);
      if (handleError?.type === 'refresh-token') {
        throw new RefreshToken('tiktok-business', asString, '{}', handleError.value);
      }
      return [];
    }

    return (locations?.data?.locations || []).map((location: any) => ({
      id: location?.location_id,
      name: location?.location_name || '',
      address: location?.location_address || '',
    }));
  }

  private async loadVideoList(
    accessToken: string,
    businessId: string,
    fields: string[]
  ) {
    const videoListData = await (
      await this.fetch(
        `${this.baseUrl}/business/video/list/?business_id=${encodeURIComponent(
          businessId
        )}&fields=${encodeURIComponent(
          JSON.stringify(fields)
        )}&max_count=20`,
        {
          method: 'GET',
          headers: {
            'Access-Token': accessToken,
          },
        }
      )
    ).json();

    // Same HTTP 200 + non-zero code envelope: a token error must surface as
    // RefreshToken so the analytics/missing callers refresh and retry instead
    // of silently showing empty data until the user reconnects.
    this.throwIfTokenError(videoListData);

    return videoListData?.data?.videos;
  }

  // photo posts (p_pub_... / p_inbox_...) live under /photo/, TikTok rejects
  // /video/ for them
  private postUrl(integration: Integration, publishId: string, postId: string) {
    return `https://www.tiktok.com/@${integration.profile}/${
      publishId.indexOf('p_') === 0 ? 'photo' : 'video'
    }/${postId}`;
  }

  // post_ids holds int64 ids that exceed Number.MAX_SAFE_INTEGER, so the id
  // must be read from the raw body instead of the parsed JSON
  private publicPostId(body: string) {
    return body.match(/"post_ids"\s*:\s*\[\s*"?(\d+)"?/)?.[1];
  }

  private throwIfTokenError(body: { code?: number }) {
    if (body?.code === 0) {
      return;
    }
    const asString = JSON.stringify(body);
    const handleError = this.handleErrors(asString);
    if (handleError?.type === 'refresh-token') {
      throw new RefreshToken('tiktok-business', asString, '{}', handleError.value);
    }
    if (handleError?.type === 'disconnect') {
      throw new Disconnect('tiktok-business', asString, '{}', handleError.value);
    }
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    try {
      // Real-time account stats (followers, following, likes, videos)
      const userStatsData = await (
        await this.fetch(
          `${this.baseUrl}/business/get/?business_id=${encodeURIComponent(
            id
          )}&fields=${encodeURIComponent(
            JSON.stringify([
              'followers_count',
              'following_count',
              'total_likes',
              'videos_count',
            ])
          )}`,
          {
            method: 'GET',
            headers: {
              'Access-Token': accessToken,
            },
          }
        )
      ).json();

      this.throwIfTokenError(userStatsData);

      const userStats = userStatsData?.data;

      // Every value is a snapshot taken now (lifetime account counts and the
      // lifetime counts of the latest videos), hence 'latest'. The daily
      // business/get metrics that could load a previous period need the
      // user.insights scope, which this provider does not request.
      const result: AnalyticsData[] = [];

      if (userStats) {
        if (userStats.followers_count !== undefined) {
          result.push({
            label: 'Followers',
            percentageChange: 0,
            aggregation: 'latest',
            data: [{ total: String(userStats.followers_count), date: today }],
          });
        }

        if (userStats.following_count !== undefined) {
          result.push({
            label: 'Following',
            percentageChange: 0,
            aggregation: 'latest',
            data: [{ total: String(userStats.following_count), date: today }],
          });
        }

        if (userStats.total_likes !== undefined) {
          result.push({
            label: 'Total Likes',
            percentageChange: 0,
            aggregation: 'latest',
            data: [{ total: String(userStats.total_likes), date: today }],
          });
        }

        if (userStats.videos_count !== undefined) {
          result.push({
            label: 'Videos',
            percentageChange: 0,
            aggregation: 'latest',
            data: [{ total: String(userStats.videos_count), date: today }],
          });
        }
      }

      // Recent posts with their lifetime engagement, aggregated
      const videos = await this.loadVideoList(accessToken, id, [
        'item_id',
        'likes',
        'comments',
        'shares',
        'video_views',
      ]);

      if (videos && videos.length > 0) {
        let totalViews = 0;
        let totalLikes = 0;
        let totalComments = 0;
        let totalShares = 0;

        for (const video of videos) {
          totalViews += video.video_views || 0;
          totalLikes += video.likes || 0;
          totalComments += video.comments || 0;
          totalShares += video.shares || 0;
        }

        result.push({
          label: 'Views',
          percentageChange: 0,
          aggregation: 'latest',
          data: [{ total: String(totalViews), date: today }],
        });

        result.push({
          label: 'Recent Likes',
          percentageChange: 0,
          aggregation: 'latest',
          data: [{ total: String(totalLikes), date: today }],
        });

        result.push({
          label: 'Recent Comments',
          percentageChange: 0,
          aggregation: 'latest',
          data: [{ total: String(totalComments), date: today }],
        });

        result.push({
          label: 'Recent Shares',
          percentageChange: 0,
          aggregation: 'latest',
          data: [{ total: String(totalShares), date: today }],
        });
      }

      return result;
    } catch (err) {
      // The callers catch RefreshToken and retry with a refreshed token -
      // swallowing it here would leave the panel empty until a manual reconnect.
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        throw err;
      }
      this.throwIfCannotFetch(err);
      console.error('Error fetching TikTok Business analytics:', err);
      return [];
    }
  }

  async missing(
    id: string,
    accessToken: string
  ): Promise<{ id: string; url: string }[]> {
    try {
      const videos = await this.loadVideoList(accessToken, id, [
        'item_id',
        'thumbnail_url',
      ]);

      if (!videos || videos.length === 0) {
        return [];
      }

      return videos.map((v: { item_id: string; thumbnail_url: string }) => ({
        id: String(v.item_id),
        url: v.thumbnail_url,
      }));
    } catch (err) {
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        throw err;
      }
      console.error('Error fetching TikTok Business missing content:', err);
      return [];
    }
  }

  // Posts saved before post_ids became available keep their share_id
  // (v_pub_... / p_pub_...) as releaseId - resolve it to the public post id
  async resolveReleaseId(
    accessToken: string,
    releaseId: string,
    integration: Integration,
    settings: any,
    releaseURL: string
  ) {
    // a draft sent to the inbox (UPLOAD) is stored as 'missing' with its
    // share id in the URL fragment
    const draft = releaseId === 'missing';
    const publishId = draft ? releaseURL?.split('#')[1] || '' : releaseId;
    if (
      classifyTikTokPostId(publishId) !== 'publish' &&
      publishId.indexOf('_inbox_') === -1
    ) {
      return undefined;
    }

    // privacy_level only applies to photo posts here (and not to a draft, the
    // user picks it in the app), and TikTok only gives a post id to posts
    // published for public viewership
    if (
      !draft &&
      publishId.indexOf('p_pub_') === 0 &&
      ['SELF_ONLY', 'MUTUAL_FOLLOW_FRIENDS'].includes(photoPrivacy(settings))
    ) {
      return { unavailable: true as const };
    }

    const body = await (
      await this.fetch(
        `${this.baseUrl}/business/publish/status/?business_id=${encodeURIComponent(
          integration.internalId
        )}&publish_id=${encodeURIComponent(publishId)}`,
        {
          method: 'GET',
          headers: {
            'Access-Token': accessToken,
          },
        }
      )
    ).text();

    const post = JSON.parse(body);
    this.throwIfTokenError(post);

    if (draft && post?.data?.status === 'FAILED') {
      // an inbox item TikTok confirmed and then failed - the only trace of it
      console.warn(`TikTok inbox upload ${publishId} failed later: ${body}`);
    }

    const publicPostId = this.publicPostId(body);
    if (!publicPostId) {
      // a draft with no public post (not published yet, or published as
      // non-public) keeps opening the inbox instead of asking to retry
      return draft ? undefined : { pending: true as const };
    }

    return {
      postId: publicPostId,
      releaseURL: this.postUrl(integration, publishId, publicPostId),
    };
  }

  // a post connected by hand: /video/<id> also reaches photo posts, TikTok
  // redirects it to /photo/<id>
  async releaseUrl(
    accessToken: string,
    releaseId: string,
    integration: Integration
  ) {
    return `https://www.tiktok.com/@${integration.profile}/video/${releaseId}`;
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    fromDate: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    // Posts saved before post_ids became available keep their share_id
    // (v_pub_url~... / p_pub_url~... / v_pub_file~...) as releaseId - resolve
    // it to the public post id first. See classifyTikTokPostId.
    const kind = classifyTikTokPostId(postId);

    if (kind === 'skip') {
      return [];
    }

    if (kind === 'publish') {
      const body = await (
        await this.fetch(
          `${this.baseUrl}/business/publish/status/?business_id=${encodeURIComponent(
            integrationId
          )}&publish_id=${encodeURIComponent(postId)}`,
          {
            method: 'GET',
            headers: {
              'Access-Token': accessToken,
            },
          }
        )
      ).text();

      this.throwIfTokenError(JSON.parse(body));

      const publicPostId = this.publicPostId(body);
      if (!publicPostId) {
        return [];
      }

      postId = publicPostId;
      if (classifyTikTokPostId(postId) !== 'video') {
        return [];
      }
    }

    try {
      const videoQueryData = await (
        await this.fetch(
          `${this.baseUrl}/business/video/list/?business_id=${encodeURIComponent(
            integrationId
          )}&fields=${encodeURIComponent(
            JSON.stringify(['item_id', 'likes', 'comments', 'shares', 'video_views'])
          )}&filters=${encodeURIComponent(
            JSON.stringify({ video_ids: [postId] })
          )}`,
          {
            method: 'GET',
            headers: {
              'Access-Token': accessToken,
            },
          }
        )
      ).json();

      this.throwIfTokenError(videoQueryData);

      const video = videoQueryData?.data?.videos?.[0];

      if (!video) {
        return [];
      }

      const result: AnalyticsData[] = [];

      if (video.video_views !== undefined) {
        result.push({
          label: 'Views',
          percentageChange: 0,
          data: [{ total: String(video.video_views), date: today }],
        });
      }

      if (video.likes !== undefined) {
        result.push({
          label: 'Likes',
          percentageChange: 0,
          data: [{ total: String(video.likes), date: today }],
        });
      }

      if (video.comments !== undefined) {
        result.push({
          label: 'Comments',
          percentageChange: 0,
          data: [{ total: String(video.comments), date: today }],
        });
      }

      if (video.shares !== undefined) {
        result.push({
          label: 'Shares',
          percentageChange: 0,
          data: [{ total: String(video.shares), date: today }],
        });
      }

      return result;
    } catch (err: any) {
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        throw err;
      }
      console.error(
        'Error fetching TikTok Business post analytics:',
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
    const resolved: string[] = [];
    const requestedByResolved = new Map<string, string>();

    for (const postId of platformPostIds) {
      const kind = classifyTikTokPostId(postId);
      if (kind === 'skip') {
        continue;
      }
      if (kind === 'video') {
        resolved.push(postId);
        requestedByResolved.set(postId, postId);
        continue;
      }
      try {
        const body = await (
          await this.fetch(
            `${this.baseUrl}/business/publish/status/?business_id=${encodeURIComponent(
              integrationId
            )}&publish_id=${encodeURIComponent(postId)}`,
            {
              method: 'GET',
              headers: {
                'Access-Token': accessToken,
              },
            }
          )
        ).text();
        this.throwIfTokenError(JSON.parse(body));
        const publicId = this.publicPostId(body) ?? '';
        // Only an integer ever goes into video_ids, whatever came back.
        if (classifyTikTokPostId(publicId) === 'video') {
          resolved.push(publicId);
          requestedByResolved.set(publicId, postId);
        }
      } catch (err) {
        if (err instanceof RefreshToken || err instanceof Disconnect) {
          throw err;
        }
        console.error('Error resolving TikTok Business publish id:', err);
      }
    }

    const rows: NormalizedPostMetrics[] = [];
    for (const batch of chunk(resolved, 20)) {
      try {
        const videoQueryData = await (
          await this.fetch(
            `${this.baseUrl}/business/video/list/?business_id=${encodeURIComponent(
              integrationId
            )}&fields=${encodeURIComponent(
              JSON.stringify(['item_id', 'likes', 'comments', 'shares', 'video_views'])
            )}&filters=${encodeURIComponent(
              JSON.stringify({ video_ids: batch })
            )}`,
            {
              method: 'GET',
              headers: {
                'Access-Token': accessToken,
              },
            }
          )
        ).json();
        this.throwIfTokenError(videoQueryData);
        for (const video of videoQueryData?.data?.videos || []) {
          const resolvedId = String(video.item_id || video.id);
          rows.push(
            mapTikTokBusinessVideoStats(
              requestedByResolved.get(resolvedId) || resolvedId,
              video
            )
          );
        }
      } catch (err) {
        if (err instanceof RefreshToken || err instanceof Disconnect) {
          throw err;
        }
        console.error('Error fetching TikTok Business posts analytics:', err);
      }
    }

    return rows;
  }
}
