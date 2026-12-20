import {
  AnalyticsData,
  AuthTokenDetails,
  NormalizedPostMetrics,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { mapTikTokVideoStats } from '@gitroom/nestjs-libraries/integrations/social/post-metrics.map';
import { chunk } from 'lodash';
import dayjs from 'dayjs';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import {
  BadBody,
  Disconnect,
  mediaStoreBusy,
  platformMessage,
  RefreshToken,
  REQUEST_NOT_COMPLETED,
  SocialAbstract,
  ValidityMedia,
  rangeReadFailure,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  TikTokDto,
  tiktokVideoTooLong,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/tiktok.dto';
import { timer } from '@gitroom/helpers/utils/timer';
import { setHeartbeatDetails } from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { createReadStream } from 'fs';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';

// What a stored releaseId is, by shape. `checkPostStatus` keeps the publish_id
// when TikTok reports no public post id, and publish ids come as
// v_pub_url~..., v_pub_file~..., p_pub_url~... and so on. Only `v_pub_url` was
// recognised, so every other kind went into video_ids, and /v2/video/query/
// answers a single non-integer id by rejecting the whole batch of twenty.
// Anything that is neither (the `missing` inbox marker, say) is skipped.
export function classifyTikTokPostId(
  postId: string
): 'video' | 'publish' | 'skip' {
  if (/^\d+$/.test(postId)) {
    return 'video';
  }
  if (postId.indexOf('_pub_') > -1) {
    return 'publish';
  }
  return 'skip';
}

type TiktokPendingData = {
  publishId: string;
  // Set only when sending the video bytes stopped on an error that was not
  // TikTok's refusal (a dropped connection, say): TikTok may have all, part
  // or none of the file, and its uploaded_bytes tells which.
  uploadStopped?: boolean;
  videoSize?: number;
  // Checks since then that found TikTok holding less than the whole video.
  uploadShortChecks?: number;
};

@Rules(
  [
    'TikTok can have one video or one picture or multiple pictures, it cannot be without an attachment.',
    'content_posting_method=DIRECT_POST publishes the post to the account. content_posting_method=UPLOAD does NOT publish: it only sends the media to the user inbox of the TikTok app, where the user must manually complete and publish it within 24 hours or it is discarded. Use DIRECT_POST unless the user explicitly asks to review or edit the post inside the TikTok app first.',
    'With content_posting_method=UPLOAD, TikTok ignores every setting except the title / post content, and keeps those for photo posts only - a video arrives in the inbox without its caption (the description is empty or just a default hashtag), so the user has to type the caption in the TikTok app. Never tell the user that video_made_with_ai, privacy_level, duet, stitch, comment, autoAddMusic, brand_content_toggle or brand_organic_toggle will be applied in UPLOAD mode - they are silently discarded. If the user asks for any of those settings, tell them it requires DIRECT_POST.',
    'Ask the user who can see the post (privacy_level, from the creatorInfo function) instead of choosing it for them. comment, duet and stitch stay false unless the user asks to allow them. When the post promotes something, set disclose to true with brand_organic_toggle (their own brand) or brand_content_toggle (a third party); branded content cannot be SELF_ONLY.',
    'duet and stitch apply to video posts only. TikTok has no equivalent field for photo posts, so those settings are discarded when the attachment is a picture. video_made_with_ai=true labels a video or a photo post as AI generated, and should be set whenever the media is AI generated. When it is left out, PostQueen sets it to true for media its own generators made (aiGenerated in mediaListTool).',
  ].join(' ')
)
export class TiktokProvider extends SocialAbstract implements SocialProvider {
  identifier = 'tiktok';
  analyticsIntervals = [7, 30] as const;
  category = 'social' as const;
  name = 'TikTok';
  isBetweenSteps = false;
  convertToJPEG = true;
  scopes = [
    'video.list',
    'user.info.basic',
    'video.publish',
    'video.upload',
    'user.info.profile',
    'user.info.stats',
  ];
  override maxConcurrentJob = 10000;
  // TikTok caps how many creators may post through an app in 24 hours, from
  // the usage estimate in its Content Posting API audit, which PostQueen's
  // app passed on 2026-11-02. The portal shows no number, so this is the low
  // end of what the audit asked for. Raise it when TikTok raises the cap.
  dailyPostingAccountCap = 300;
  dto = TikTokDto;
  editor = 'normal' as const;
  aiLabelSetting = 'video_made_with_ai';
  aiLabelAutoApply = true;
  maxLength() {
    return 2000;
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

    // TikTok's media transfer guide caps a video at 4 GB. Read with a HEAD and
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
      if (size > 4 * 1024 ** 3) {
        return 'TikTok accepts videos up to 4 GB. Use a smaller file.';
      }
    }

    // TikTok fails the whole photo post when a single image is oversized, and
    // the status only says `picture_size_check_failed` without naming it.
    if (firstItems?.every((p) => (p?.path?.indexOf?.('mp4') ?? -1) === -1)) {
      const dimensions = await Promise.all(
        firstItems?.map((p) => this.getImageDimensions(p?.path)) ?? []
      );
      const tooBig = dimensions.findIndex(
        (p) => Math.min(p?.width ?? 0, p?.height ?? 0) > 1080
      );
      if (tooBig > -1) {
        return `Image ${tooBig + 1} is ${dimensions[tooBig]?.width}x${
          dimensions[tooBig]?.height
        }, TikTok allows a maximum of 1080px on the shorter side`;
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
    // Authentication/Authorization errors - require re-authentication
    if (body.indexOf('access_token_invalid') > -1) {
      return {
        type: 'refresh-token' as const,
        value:
          'Access token invalid, please re-authenticate your TikTok account',
      };
    }

    // A fail_reason of the status check: the creator revoked the app while
    // the media was uploading. TikTok says not to retry, and the token is
    // gone, so the channel is flagged for a reconnect (Disconnect fails the
    // post as a bad body, never resent). Upstream does not map it here.
    if (body.indexOf('auth_removed') > -1) {
      return {
        type: 'disconnect' as const,
        value:
          "The TikTok account removed PostQueen's access while the post was uploading. Reconnect the channel, then schedule the post again.",
      };
    }

    // The token lacks video.publish or video.upload: a new token for the same
    // grant cannot add a scope, only a new connect can. Not a disconnect:
    // creatorInfo runs when the composer opens, and a disconnect there would
    // drop the channel before anything was posted.
    if (
      body.indexOf('scope_not_authorized') > -1 ||
      body.indexOf('scope_permission_missed') > -1
    ) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok says this channel has not given PostQueen permission to post. Reconnect the channel and allow every permission TikTok asks for.',
      };
    }

    // Rate limiting errors
    if (body.indexOf('rate_limit_exceeded') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok API rate limit exceeded, please try again later',
      };
    }

    if (body.indexOf('file_format_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok cannot read this file. Use an MP4, MOV or WebM video, or JPEG or WebP photos.',
      };
    }

    if (body.indexOf('app_version_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'In order to use the TikTok upload feature, you have to update your app to the latest version',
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
          "This TikTok account has reached TikTok's limit of about 15 posts a day from apps. Try again later, or post it from the TikTok app.",
      };
    }

    if (body.indexOf('spam_risk_too_many_pending_share') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok limits pending posts to 5 within any 24-hour period. Please check your TikTok inbox in the TikTok mobile app and try again after 24 hours.',
      };
    }

    if (body.indexOf('spam_risk') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'TikTok detected potential spam',
      };
    }

    // TikTok limits how many users of this app can post per day. That is a
    // quota on PostQueen's app, not a problem with the channel, so it only
    // disconnects when MIGRATE_PROVIDERS moves this provider to another app
    // and a reconnect would carry the channel there.
    if (body.indexOf('reached_active_user_cap') > -1) {
      const migrating = (process.env.MIGRATE_PROVIDERS || '')
        .split(',')
        .map((p) => p.trim().split(':'))
        .some(([from, to]) => from === this.identifier && !!to);

      if (migrating) {
        return {
          type: 'disconnect' as const,
          value:
            'TikTok limits how many accounts can post through PostQueen each day, and that limit is full right now. Reconnect the channel in Channels, then schedule the post again.',
        };
      }

      // This reaches the customer in the failure notice and email, for a limit
      // that is PostQueen's and not theirs, so it says their account is fine
      // and nothing is lost. dailyPostingAccountCap warns us long before.
      return {
        type: 'bad-body' as const,
        value:
          'TikTok limits how many accounts can post through PostQueen each day, and that limit is full right now. Your account is fine and your post is saved. Schedule it again later; the limit frees up within 24 hours.',
      };
    }

    // Said "not approved for public posting, contact support", which was wrong
    // twice over: every level except SELF_ONLY is refused, not just the public
    // one, and support cannot do anything about it. This gate is TikTok's app
    // audit, and it is invisible in `creator_info` - an account may be offered
    // MUTUAL_FOLLOW_FRIENDS and still be refused it by an unaudited app, so the
    // message has to name the real cause and the one level that works.
    if (
      body.indexOf('unaudited_client_can_only_post_to_private_accounts') > -1
    ) {
      return {
        type: 'bad-body' as const,
        value:
          "TikTok has not finished reviewing PostQueen's TikTok app, so for now it only accepts posts from private TikTok accounts set to Self only. Make the account private in the TikTok app, choose Self only, and schedule the post again.",
      };
    }

    if (body.indexOf('url_ownership_unverified') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok only takes media from an address verified for PostQueen. Upload the media to PostQueen, and if it already is, please contact support',
      };
    }

    if (body.indexOf('privacy_level_option_mismatch') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'TikTok no longer offers the privacy level chosen for this post. Open the post, choose one of the privacy options shown, and schedule it again.',
      };
    }

    // Content/Format validation errors
    if (body.indexOf('invalid_file_upload') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid file format or specifications not met',
      };
    }

    // The error code is invalid_param (singular), and TikTok puts the field it
    // refused in error.message.
    if (body.indexOf('invalid_param') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          platformMessage(body) ||
          'TikTok refused the post settings. Check them, then schedule the post again.',
      };
    }

    // The error code internal_error. Not retried: a publish init TikTok
    // failed on its side may still have gone through, and sending it again
    // could publish the post twice. Matched as a value, not as text, so a
    // message saying "international" is not a server error.
    if (/"code":\s*"internal(_error)?"/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          "TikTok had a server problem while taking the post. It may have gone through, so check the TikTok profile before posting it again.",
      };
    }

    // The status check's fail_reason internal, which TikTok calls retryable.
    // Only checkPostStatus reads it, for the message.
    if (/"fail_reason":\s*"internal(_error)?"/.test(body)) {
      return {
        type: 'retry' as const,
        value:
          'TikTok had a server problem and did not publish the post. Try again in a few minutes.',
      };
    }

    // Generic TikTok API errors
    if (body.indexOf('picture_size_check_failed') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Media size not supported by TikTok: images up to 1080px on the shorter side, videos at least 360px on both sides',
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

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    const value = {
      client_key: process.env.TIKTOK_CLIENT_ID!,
      client_secret: process.env.TIKTOK_CLIENT_SECRET!,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    };

    // Refresh tokens rotate: the one sent stops working as soon as the new
    // one is issued, so the answer is returned as it comes, with nothing
    // read after it that could fail and lose the new refresh token. The
    // callers store only the tokens and the expiry; the channel keeps its
    // name and picture.
    // https://developers.tiktok.com/doc/oauth-user-access-token-management
    const { access_token, refresh_token, expires_in, open_id, ...answer } =
      await this.renewalAnswer(refreshToken, 'https://open.tiktokapis.com/v2/oauth/token/', {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        method: 'POST',
        body: new URLSearchParams(value).toString(),
      });

    // An OAuth failure names itself in error / error_description, as the
    // Business tile's refresh does in its code and message.
    if (!access_token) {
      const asString = JSON.stringify(answer);
      throw new BadBody(
        this.identifier,
        asString,
        Buffer.from('{}'),
        this.handleErrors(asString)?.value ||
          [answer.error, answer.error_description].filter(Boolean).join(': ') ||
          'Could not refresh the TikTok access token'
      );
    }

    return {
      refreshToken: refresh_token,
      expiresIn: Math.min(Number(expires_in) || 7200, 7200),
      accessToken: access_token,
      id: String(open_id || '').replace(/-/g, ''),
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
        `?client_key=${process.env.TIKTOK_CLIENT_ID}` +
        `&redirect_uri=${encodeURIComponent(
          `${
            process?.env?.FRONTEND_URL?.indexOf('https') === -1
              ? 'https://redirectmeto.com/'
              : ''
          }${process?.env?.FRONTEND_URL}/integrations/social/tiktok`
        )}` +
        `&state=${state}` +
        `&response_type=code` +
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
    const value = {
      client_key: process.env.TIKTOK_CLIENT_ID!,
      client_secret: process.env.TIKTOK_CLIENT_SECRET!,
      code: params.code,
      grant_type: 'authorization_code',
      code_verifier: params.codeVerifier,
      redirect_uri: `${
        process?.env?.FRONTEND_URL?.indexOf('https') === -1
          ? 'https://redirectmeto.com/'
          : ''
      }${process?.env?.FRONTEND_URL}/integrations/social/tiktok`,
    };

    const { access_token, refresh_token, scope, expires_in } = await (
      await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        method: 'POST',
        body: new URLSearchParams(value).toString(),
      })
    ).json();

    this.checkScopes(this.scopes, scope);

    const {
      data: {
        user: { avatar_url, display_name, open_id, username },
      },
    } = await (
      await fetch(
        'https://open.tiktokapis.com/v2/user/info/?fields=open_id,avatar_url,display_name,union_id,username',
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${access_token}`,
          },
        }
      )
    ).json();

    return {
      id: open_id.replace(/-/g, ''),
      name: display_name,
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresIn: Math.min(Number(expires_in) || 7200, 7200),
      picture: avatar_url,
      username: username,
    };
  }

  /**
   * What TikTok will accept from this creator right now, asked of the platform
   * instead of assumed.
   *
   * `privacy_level_options` is the load-bearing field. An app that has not
   * passed audit may only post privately, and TikTok answers `['SELF_ONLY']`
   * for it. Offering the other three anyway is what produced
   * `unaudited_client_can_only_post_to_private_accounts` at publish time, long
   * after the user had chosen - and TikTok's Content Sharing Guidelines require
   * the privacy control to be built from this list rather than a fixed one.
   *
   * The three `*_disabled` flags are the same requirement for the interaction
   * toggles: a creator who has turned comments off on their account must not be
   * offered a switch that turns them back on.
   *
   * Replaces `maxVideoLength`, which asked this endpoint for one field and had
   * no callers anywhere in the repo.
   *
   * A tool too, so an API or MCP caller can build the same choices the
   * composer does instead of guessing a privacy level.
   *
   * When the creator cannot post right now TikTok still answers HTTP 200, with
   * the reason in `error.code` (`spam_risk_too_many_posts`,
   * `spam_risk_user_banned_from_posting`, `reached_active_user_cap`). The
   * guidelines want that attempt stopped and the user told to try again later,
   * so the code is passed on as `cannotPost` instead of reading as an account
   * with no privacy levels. The nickname is the one TikTok shows, so the
   * composer can name the account the post goes to even after the channel was
   * renamed in PostQueen.
   */
  @Tool({
    description:
      'What this TikTok account may post right now: whether it can post at all (cannotPost holds TikTok\'s reason when it cannot), the creator nickname, the privacy levels to choose from, the longest video in seconds, and whether comments, duets and stitches are turned off',
    dataSchema: [],
  })
  async creatorInfo(accessToken: string) {
    const { data, error } = await (
      await this.fetch(
        'https://open.tiktokapis.com/v2/post/publish/creator_info/query/',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            Authorization: `Bearer ${accessToken}`,
          },
        }
      )
    ).json();

    return {
      cannotPost:
        error?.code && error.code !== 'ok' ? (error.code as string) : undefined,
      creatorNickname: data?.creator_nickname as string | undefined,
      creatorUsername: data?.creator_username as string | undefined,
      creatorAvatarUrl: data?.creator_avatar_url as string | undefined,
      // No fallback list on purpose: an empty array is the honest answer when
      // TikTok did not say, and the composer shows that as a failure rather
      // than guessing an option the platform would then reject.
      privacyLevelOptions: (data?.privacy_level_options ?? []) as string[],
      maxDurationSeconds: data?.max_video_post_duration_sec as
        | number
        | undefined,
      commentDisabled: !!data?.comment_disabled,
      duetDisabled: !!data?.duet_disabled,
      stitchDisabled: !!data?.stitch_disabled,
    };
  }

  // Single status check for a publish_id, no loops and no timers: `post` returns
  // a `pending` PostResponse right after the upload, and the post workflow polls
  // this method with durable timers, so a stuck/retried check can never re-run
  // the publish and duplicate the post.
  // Status checks, about 20 seconds apart, that may find TikTok short of the
  // whole video after sending it stopped, before the post fails. Generous on
  // purpose: failing a post TikTok then publishes invites a second copy.
  private static readonly UPLOAD_SHORT_CHECKS = 15;

  override async checkPostStatus(
    accessToken: string,
    pendingData: TiktokPendingData,
    integration: Integration
  ): Promise<PendingCheckResponse> {
    let post: any;
    let publicPostId: string | undefined;
    try {
      const raw = await (
        await this.fetch(
          'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json; charset=UTF-8',
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({
              publish_id: pendingData.publishId,
            }),
          },
          '',
          0,
          true
        )
      ).text();
      ({ post, publicPostId } = this.parsePublishStatus(raw));
    } catch (err) {
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        throw err;
      }

      // Transient API error while checking the status: the post may already
      // be live, so keep polling instead of failing it - if the API stays
      // broken the caller exhausts its checks and warns the user properly.
      return { status: 'pending', pendingData };
    }

    const { status } = post?.data || {};

    if (status === 'SEND_TO_USER_INBOX') {
      // the id stays 'missing' until the user publishes the draft - the
      // publish id rides in the URL fragment so resolveReleaseId can ask later
      return {
        status: 'completed',
        releaseURL: `https://www.tiktok.com/messages?lang=en#${pendingData.publishId}`,
        postId: 'missing',
      };
    }

    if (status === 'PUBLISH_COMPLETE') {
      // the id only shows up once moderation approves the post - fall back to
      // the profile URL and keep the publish_id (resolveReleaseId fixes it later)
      return {
        status: 'completed',
        releaseURL: !publicPostId
          ? `https://www.tiktok.com/@${integration.profile}`
          : this.postUrl(integration, pendingData.publishId, publicPostId),
        postId: !publicPostId ? pendingData.publishId : publicPostId,
      };
    }

    if (status === 'FAILED') {
      const handleError = this.handleErrors(JSON.stringify(post));
      if (handleError?.type === 'disconnect') {
        throw new Disconnect(
          'titok-error-upload',
          JSON.stringify(post),
          '{}',
          handleError.value
        );
      }
      throw new BadBody(
        'titok-error-upload',
        JSON.stringify(post),
        Buffer.from(JSON.stringify(post)),
        handleError?.value ||
          `TikTok did not publish the post (${
            post?.data?.fail_reason || 'no reason given'
          })`
      );
    }

    // Sending the video stopped and TikTok holds less than all of it. Nothing
    // sends the rest, and TikTok does not fail such a publish (it stays
    // PROCESSING_UPLOAD), so without this the run would use up every check and
    // call the post unconfirmed although nothing can go live. The first checks
    // leave TikTok time to count bytes that were already on their way.
    if (
      status === 'PROCESSING_UPLOAD' &&
      pendingData.uploadStopped &&
      typeof post?.data?.uploaded_bytes === 'number' &&
      post.data.uploaded_bytes < (pendingData.videoSize || 0)
    ) {
      const uploadShortChecks = (pendingData.uploadShortChecks || 0) + 1;
      if (uploadShortChecks > TiktokProvider.UPLOAD_SHORT_CHECKS) {
        throw new BadBody(
          'tiktok-error-upload',
          JSON.stringify(post),
          Buffer.from(JSON.stringify(post)),
          REQUEST_NOT_COMPLETED
        );
      }
      return {
        status: 'pending',
        pendingData: { ...pendingData, uploadShortChecks },
      };
    }

    return { status: 'pending', pendingData };
  }

  // photo posts (p_pub_... / p_inbox_...) live under /photo/, TikTok rejects
  // /video/ for them
  private postUrl(integration: Integration, publishId: string, postId: string) {
    return `https://www.tiktok.com/@${integration.profile}/${
      publishId.indexOf('p_') === 0 ? 'photo' : 'video'
    }/${postId}`;
  }

  // TikTok returns publicaly_available_post_id as an int64, which JSON.parse
  // rounds past 2^53 - pull the digits out of the raw body before parsing.
  private parsePublishStatus(raw: string) {
    const [, publicPostId] =
      raw.match(/"publicaly_available_post_id"\s*:\s*\[\s*"?(\d+)/) || [];

    return { post: JSON.parse(raw), publicPostId };
  }

  // UPLOAD does not publish - it only drops the media into the user's TikTok
  // inbox - so only an explicit UPLOAD selects it. A missing value (drafts, or
  // any caller that skipped the setting) publishes instead of silently landing
  // in the inbox.
  private contentPostingMethod(
    firstPost: PostDetails<TikTokDto>
  ): TikTokDto['content_posting_method'] {
    return firstPost?.settings?.content_posting_method === 'UPLOAD'
      ? 'UPLOAD'
      : 'DIRECT_POST';
  }

  private postingMethod(
    method: TikTokDto['content_posting_method'],
    isPhoto: boolean
  ): string {
    switch (method) {
      case 'UPLOAD':
        return isPhoto ? '/content/init/' : '/inbox/video/init/';
      case 'DIRECT_POST':
      default:
        return isPhoto ? '/content/init/' : '/video/init/';
    }
  }

  private buildTikokPostInfoBody(firstPost: PostDetails<TikTokDto>) {
    const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
    const method = this.contentPostingMethod(firstPost);

    if (method === 'DIRECT_POST') {
      return {
        // A photo carries the AI label beside post_info, a video inside it.
        // Sent only when set, so every other photo body stays as it was.
        ...(isPhoto && this.assetBoolean(firstPost.settings.video_made_with_ai)
          ? { is_aigc: true }
          : {}),
        post_info: {
          ...(isPhoto && firstPost.settings.title
            ? { title: firstPost.settings.title.slice(0, 90) }
            : {}),
          ...(!isPhoto && firstPost.message
            ? { title: firstPost.message }
            : {}),
          ...(isPhoto ? { description: firstPost.message } : {}),
          // TikTokDto requires a privacy level, so this only covers settings
          // stored before it did - and never by publishing them publicly.
          privacy_level: firstPost.settings.privacy_level || 'SELF_ONLY',
          ...(isPhoto
            ? {}
            : { disable_duet: !this.assetBoolean(firstPost.settings.duet) }),
          disable_comment: !this.assetBoolean(firstPost.settings.comment),
          ...(isPhoto
            ? {}
            : {
                disable_stitch: !this.assetBoolean(firstPost.settings.stitch),
              }),
          ...(isPhoto
            ? {}
            : {
                is_aigc: this.assetBoolean(
                  firstPost.settings.video_made_with_ai
                ),
              }),
          // A creator who turned Disclose off has withdrawn the disclosure,
          // whatever the brand boxes still hold. API and MCP posts carry no
          // `disclose` at all, and keep their brand labels.
          brand_content_toggle:
            firstPost.settings.disclose !== false &&
            this.assetBoolean(firstPost.settings.brand_content_toggle),
          brand_organic_toggle:
            firstPost.settings.disclose !== false &&
            this.assetBoolean(firstPost.settings.brand_organic_toggle),
          ...(isPhoto
            ? {
                auto_add_music: firstPost.settings.autoAddMusic === 'yes',
              }
            : {}),
          ...(!isPhoto && firstPost?.media?.[0]?.thumbnailTimestamp != null
            ? {
                video_cover_timestamp_ms:
                  firstPost?.media?.[0]?.thumbnailTimestamp,
              }
            : {}),
        },
      };
    }

    return {
      post_info: {
        ...(isPhoto && firstPost.settings.title
          ? { title: firstPost.settings.title }
          : {}),
        ...(!isPhoto && firstPost.message ? { title: firstPost.message } : {}),
        ...(isPhoto ? { description: firstPost.message } : {}),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // OLD PULL_FROM_URL IMPLEMENTATION (kept for when the TikTok PULL bug is fixed)
  // ---------------------------------------------------------------------------
  // private buildTikokSourceInfoBody(firstPost: PostDetails<TikTokDto>) {
  //   const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
  //
  //   if (isPhoto) {
  //     return {
  //       post_mode:
  //         firstPost?.settings?.content_posting_method === 'DIRECT_POST'
  //           ? 'DIRECT_POST'
  //           : 'MEDIA_UPLOAD',
  //       media_type: 'PHOTO',
  //       source_info: {
  //         source: 'PULL_FROM_URL',
  //         photo_cover_index: 0,
  //         photo_images: firstPost.media?.map((p) => p.path),
  //       },
  //     };
  //   }
  //
  //   return {
  //     source_info: {
  //       source: 'PULL_FROM_URL',
  //       video_url: firstPost?.media?.[0]?.path!,
  //       ...(firstPost?.media?.[0]?.thumbnailTimestamp!
  //         ? {
  //             video_cover_timestamp_ms:
  //               firstPost?.media?.[0]?.thumbnailTimestamp!,
  //           }
  //         : {}),
  //     },
  //   };
  // }
  //
  // async post(
  //   id: string,
  //   accessToken: string,
  //   postDetails: PostDetails<TikTokDto>[],
  //   integration: Integration
  // ): Promise<PostResponse[]> {
  //   const [firstPost] = postDetails;
  //   const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
  //
  //   console.log({
  //     ...this.buildTikokPostInfoBody(firstPost),
  //     ...this.buildTikokSourceInfoBody(firstPost),
  //   });
  //   const {
  //     data: { publish_id },
  //   } = await (
  //     await this.fetch(
  //       `https://open.tiktokapis.com/v2/post/publish${this.postingMethod(
  //         firstPost.settings.content_posting_method,
  //         !hasExtension(firstPost?.media?.[0]?.path, 'mp4')
  //       )}`,
  //       {
  //         method: 'POST',
  //         headers: {
  //           'Content-Type': 'application/json; charset=UTF-8',
  //           Authorization: `Bearer ${accessToken}`,
  //         },
  //         body: JSON.stringify({
  //           ...this.buildTikokPostInfoBody(firstPost),
  //           ...this.buildTikokSourceInfoBody(firstPost),
  //         }),
  //       }
  //     )
  //   ).json();
  //
  //   const { url, id: videoId } = await this.uploadedVideoSuccess(
  //     integration.profile!,
  //     publish_id,
  //     accessToken
  //   );
  //
  //   return [
  //     {
  //       id: firstPost.id,
  //       releaseURL: url,
  //       postId: String(videoId),
  //       status: 'success',
  //     },
  //   ];
  // }

  // ---------------------------------------------------------------------------
  // NEW FILE_UPLOAD IMPLEMENTATION (no PULL_FROM_URL for videos)
  // ---------------------------------------------------------------------------
  // TikTok video chunk constraints: a chunk must be between 5MB and 64MB.
  // When the whole file fits in a single chunk (<= 64MB) we upload it in one
  // request; otherwise we split it into 10MB chunks (the final chunk carries
  // the remainder, which TikTok allows to exceed chunk_size).
  private static readonly TIKTOK_MAX_SINGLE_CHUNK = 64 * 1024 * 1024;
  private static readonly TIKTOK_CHUNK_SIZE = 10 * 1024 * 1024;

  private tiktokChunkPlan(videoSize: number) {
    if (videoSize <= TiktokProvider.TIKTOK_MAX_SINGLE_CHUNK) {
      return { chunkSize: videoSize, totalChunkCount: 1 };
    }

    const chunkSize = TiktokProvider.TIKTOK_CHUNK_SIZE;
    return {
      chunkSize,
      totalChunkCount: Math.floor(videoSize / chunkSize),
    };
  }

  // Returns a streaming body for the [start, end] byte range of the media so we
  // never hold the whole file in memory: a ranged GET for remote URLs, a ranged
  // read stream for local files. `release` drops the source when the upload
  // ends without reading it to the end, so its connection is not held open.
  // 'busy' when the store could not answer this time, or did not answer at
  // all, and `canRetry` says the caller may ask again (see mediaStoreBusy).
  private async tiktokChunkStream(
    path: string,
    start: number,
    end: number,
    canRetry = false
  ) {
    if (path.indexOf('http') === 0) {
      const controller = new AbortController();
      let response: Response | undefined;
      try {
        // identity encoding so the store keeps content-length and can answer
        // with the requested range, matching every other media read
        response = await fetch(path, {
          headers: {
            Range: `bytes=${start}-${end}`,
            'accept-encoding': 'identity',
          },
          dispatcher: getSsrfSafeDispatcher(),
          signal: controller.signal,
        } as any);
      } catch (err) {
        // no answer at all, `response` stays undefined: a busy store below
      }

      // A store that ignores Range (200 with the full file) or answers with an
      // error page would corrupt the upload at this offset.
      if (response?.status !== 206) {
        await response?.body?.cancel().catch(() => {});
        const status = response?.status || 0;
        if (canRetry && mediaStoreBusy(status)) {
          return 'busy' as const;
        }
        throw new BadBody(
          'tiktok-error-upload',
          response ? rangeReadFailure(response) : '{}',
          '{}',
          `We could not read this video from PostQueen's media storage${
            status ? ` (status ${status})` : ''
          }, so it was not sent to TikTok. ${
            mediaStoreBusy(status)
              ? 'Try again in a few minutes.'
              : 'Attach the video again, then schedule the post.'
          }`
        );
      }

      return { body: response.body, release: () => controller.abort() };
    }

    const stream = createReadStream(
      this.localMediaPath(path, 'tiktok-error-upload'),
      { start, end }
    );
    return { body: stream, release: () => stream.destroy() };
  }

  // Streams the video bytes to the upload_url returned by the init call.
  // We use the global fetch (not this.fetch) because chunked uploads answer
  // with 206 (Partial Content), which this.fetch would treat as an error.
  private async uploadTikTokVideoBytes(
    uploadUrl: string,
    path: string,
    videoSize: number,
    contentType: string
  ) {
    const { chunkSize, totalChunkCount } = this.tiktokChunkPlan(videoSize);

    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end =
        i === totalChunkCount - 1 ? videoSize - 1 : start + chunkSize - 1;

      await this.uploadTikTokChunk(
        uploadUrl,
        path,
        start,
        end,
        videoSize,
        contentType
      );
    }
  }

  // TikTok documents a 5xx on a chunk as a gateway or internal error and asks
  // to submit the chunk again, so the source stream is re-opened per attempt.
  // 429 is retried the same way this.fetch does, and so is a media store that
  // could not answer for the chunk.
  private async uploadTikTokChunk(
    uploadUrl: string,
    path: string,
    start: number,
    end: number,
    videoSize: number,
    contentType: string,
    totalRetries = 0
  ): Promise<void> {
    const source = await this.tiktokChunkStream(
      path,
      start,
      end,
      totalRetries <= 2
    );
    if (source === 'busy') {
      await timer(5000);
      return this.uploadTikTokChunk(
        uploadUrl,
        path,
        start,
        end,
        videoSize,
        contentType,
        totalRetries + 1
      );
    }
    const { body, release } = source;

    setHeartbeatDetails(`tiktok: upload chunk ${start}-${end}`);

    const upload = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${videoSize}`,
      },
      body,
      // Required by undici when streaming a request body.
      duplex: 'half',
    } as any).catch((err) => {
      release();
      throw err;
    });

    if (
      upload.status === 200 ||
      upload.status === 201 ||
      upload.status === 206
    ) {
      return;
    }

    // TikTok can answer before reading the whole chunk
    release();
    const text = await upload.text().catch(() => '{}');

    if (
      (upload.status >= 500 || upload.status === 429) &&
      totalRetries <= 2
    ) {
      await timer(5000);
      return this.uploadTikTokChunk(
        uploadUrl,
        path,
        start,
        end,
        videoSize,
        contentType,
        totalRetries + 1
      );
    }

    const handleError = this.handleErrors(text);
    throw new BadBody(
      'tiktok-error-upload',
      text,
      Buffer.from(text),
      handleError?.value || 'Failed to upload the video to TikTok'
    );
  }

  private buildTikokSourceInfoBody(
    firstPost: PostDetails<TikTokDto>,
    videoSize?: number
  ) {
    const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');

    // TikTok photo posts only support PULL_FROM_URL, there is no FILE_UPLOAD
    // path for photos, so this branch keeps pulling from the URL.
    if (isPhoto) {
      return {
        post_mode:
          this.contentPostingMethod(firstPost) === 'DIRECT_POST'
            ? 'DIRECT_POST'
            : 'MEDIA_UPLOAD',
        media_type: 'PHOTO',
        source_info: {
          source: 'PULL_FROM_URL',
          photo_cover_index: 0,
          photo_images: firstPost.media?.map((p) => p.path),
        },
      };
    }

    const { chunkSize, totalChunkCount } = this.tiktokChunkPlan(videoSize || 0);

    return {
      source_info: {
        source: 'FILE_UPLOAD',
        video_size: videoSize,
        chunk_size: chunkSize,
        total_chunk_count: totalChunkCount,
      },
    };
  }

  /**
   * TikTok asks for the creator's settings right before a Direct Post: an
   * account that cannot post now must not be sent the post, and a privacy
   * level it is no longer offered is refused as privacy_level_option_mismatch,
   * which TikTok counts as misuse of the API.
   * https://developers.tiktok.com/doc/content-sharing-guidelines
   * https://developers.tiktok.com/doc/content-posting-api-reference-direct-post
   *
   * One read per publish, inside its limit of 20 a minute per token. A read
   * that fails for another reason than the token leaves the decision to the
   * publish call, as before; a refusal here sends nothing, so it is final.
   */
  private async refuseWhatCreatorInfoRefuses(
    accessToken: string,
    privacyLevel: string
  ) {
    let info: Awaited<ReturnType<TiktokProvider['creatorInfo']>>;
    try {
      info = await this.creatorInfo(accessToken);
    } catch (err) {
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        throw err;
      }
      console.warn(
        `[tiktok] creator_info could not be read before publishing: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return;
    }

    const refusal = info.cannotPost
      ? this.handleErrors(info.cannotPost) || {
          type: 'bad-body' as const,
          // the composer's tiktok_cannot_post_now
          value: 'TikTok says this account cannot post right now. Try again later.',
        }
      : info.privacyLevelOptions.length &&
        !info.privacyLevelOptions.includes(privacyLevel)
      ? this.handleErrors('privacy_level_option_mismatch')
      : undefined;
    if (!refusal) {
      return;
    }

    const answer = JSON.stringify({
      creator_info: {
        cannot_post: info.cannotPost,
        privacy_level_options: info.privacyLevelOptions,
      },
      privacy_level: privacyLevel,
    });
    // Typed as the abstract fetch types a mapped answer.
    if (refusal.type === 'disconnect') {
      throw new Disconnect(this.identifier, answer, '{}', refusal.value);
    }
    if (refusal.type === 'refresh-token') {
      throw new RefreshToken(this.identifier, answer, '{}', refusal.value);
    }
    throw new BadBody(this.identifier, answer, '{}', refusal.value);
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<TikTokDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const isPhoto = !hasExtension(firstPost?.media?.[0]?.path, 'mp4');
    const videoPath = firstPost?.media?.[0]?.path!;

    if (this.contentPostingMethod(firstPost) === 'DIRECT_POST') {
      await this.refuseWhatCreatorInfoRefuses(
        accessToken,
        // the level buildTikokPostInfoBody sends
        firstPost.settings.privacy_level || 'SELF_ONLY'
      );
    }

    // For videos we only need the total size up front (HEAD / statSync) so we
    // can init the upload; the bytes themselves are streamed later, never fully
    // loaded into memory.
    const videoSize = isPhoto
      ? undefined
      : await this.mediaSize(videoPath, 'tiktok-error-upload');

    const {
      data: { publish_id, upload_url },
    } = await (
      await this.fetch(
        `https://open.tiktokapis.com/v2/post/publish${this.postingMethod(
          this.contentPostingMethod(firstPost),
          isPhoto
        )}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            ...this.buildTikokPostInfoBody(firstPost),
            ...this.buildTikokSourceInfoBody(firstPost, videoSize),
          }),
        }
      )
    ).json();

    // Videos: stream the bytes to the upload_url returned by the init call.
    const pendingData: TiktokPendingData = { publishId: publish_id };
    if (!isPhoto && upload_url && videoSize) {
      try {
        await this.uploadTikTokVideoBytes(
          upload_url,
          videoPath,
          videoSize,
          'video/mp4'
        );
      } catch (err: any) {
        // An explicit rejection from TikTok: the post won't publish, fail it
        if (err instanceof BadBody) {
          throw err;
        }

        // A network error here is ambiguous - TikTok may have received all
        // the bytes and still publish. Return pending and let checkPostStatus
        // deliver TikTok's own verdict instead of letting the caller retry
        // the publish. The error is logged because nothing else keeps it.
        console.warn(
          `[tiktok] sending video ${publish_id} stopped before TikTok answered:`,
          err?.cause?.code || err?.code || '',
          err?.cause?.message || err?.message || err
        );
        pendingData.uploadStopped = true;
        pendingData.videoSize = videoSize;
      }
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
        pendingData,
      },
    ];
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that still
  // run (scheduled posts sleep inside them until publish time) and don't know
  // how to resolve a `pending` response - they keep polling inside the
  // activity exactly like before.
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
      'titok-error-upload',
      JSON.stringify({}),
      Buffer.from(JSON.stringify({})),
      'TikTok refused to publish your post'
    );
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    try {
      // Get user stats (follower_count, following_count, likes_count, video_count)
      const userStatsResponse = await fetch(
        'https://open.tiktokapis.com/v2/user/info/?fields=follower_count,following_count,likes_count,video_count',
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        }
      );

      const userStatsData = await userStatsResponse.json();
      this.throwIfCannotFetch(userStatsData, userStatsResponse.status);
      const userStats = userStatsData?.data?.user;

      // Every value is a snapshot taken now (account levels and the lifetime
      // counts of the latest videos), hence 'latest'. The API has no date
      // range for any of them, so there is no previous period to load.
      const result: AnalyticsData[] = [];

      if (userStats) {
        if (userStats.follower_count !== undefined) {
          result.push({
            label: 'Followers',
            percentageChange: 0,
            aggregation: 'latest',
            data: [{ total: String(userStats.follower_count), date: today }],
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

        if (userStats.likes_count !== undefined) {
          result.push({
            label: 'Total Likes',
            percentageChange: 0,
            aggregation: 'latest',
            data: [{ total: String(userStats.likes_count), date: today }],
          });
        }

        if (userStats.video_count !== undefined) {
          result.push({
            label: 'Videos',
            percentageChange: 0,
            aggregation: 'latest',
            data: [{ total: String(userStats.video_count), date: today }],
          });
        }
      }

      // Get recent videos and aggregate their stats
      const videoListResponse = await fetch(
        'https://open.tiktokapis.com/v2/video/list/?fields=id',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ max_count: 20 }),
        }
      );

      const videoListData = await videoListResponse.json();
      this.throwIfCannotFetch(videoListData, videoListResponse.status);
      const videos = videoListData?.data?.videos;

      if (videos && videos.length > 0) {
        const videoIds = videos.map((v: { id: string }) => v.id);

        // Query video details to get engagement metrics
        const videoQueryResponse = await fetch(
          'https://open.tiktokapis.com/v2/video/query/?fields=id,like_count,comment_count,share_count,view_count',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({
              filters: { video_ids: videoIds },
            }),
          }
        );

        const videoQueryData = await videoQueryResponse.json();
        this.throwIfCannotFetch(videoQueryData, videoQueryResponse.status);
        const videoDetails = videoQueryData?.data?.videos;

        if (videoDetails && videoDetails.length > 0) {
          let totalViews = 0;
          let totalLikes = 0;
          let totalComments = 0;
          let totalShares = 0;

          for (const video of videoDetails) {
            totalViews += video.view_count || 0;
            totalLikes += video.like_count || 0;
            totalComments += video.comment_count || 0;
            totalShares += video.share_count || 0;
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
      }

      return result;
    } catch (err: any) {
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        throw err;
      }
      this.throwIfCannotFetch(err);
      console.error('Error fetching TikTok analytics:', err);
      return [];
    }
  }

  async missing(
    id: string,
    accessToken: string
  ): Promise<{ id: string; url: string }[]> {
    try {
      const videoListResponse = await this.fetch(
        'https://open.tiktokapis.com/v2/video/list/?fields=id,cover_image_url,title',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ max_count: 20 }),
        }
      );

      const videoListData = await videoListResponse.json();
      const videos = videoListData?.data?.videos;

      if (!videos || videos.length === 0) {
        return [];
      }

      return videos.map((v: { id: string; cover_image_url: string }) => ({
        id: String(v.id),
        url: v.cover_image_url,
      }));
    } catch (err) {
      console.error('Error fetching TikTok missing content:', err);
      return [];
    }
  }

  // Posts published before moderation finished keep their publish_id
  // (v_pub_file~... / p_pub_url~...) as releaseId - resolve it to the post id
  async resolveReleaseId(
    accessToken: string,
    releaseId: string,
    integration: Integration,
    settings: any,
    releaseURL: string
  ) {
    // a draft sent to the inbox (UPLOAD) is stored as 'missing' with its
    // publish id in the URL fragment
    const draft = releaseId === 'missing';
    const publishId = draft ? releaseURL?.split('#')[1] || '' : releaseId;
    if (
      classifyTikTokPostId(publishId) !== 'publish' &&
      publishId.indexOf('_inbox_') === -1
    ) {
      return undefined;
    }

    // TikTok only gives a post id to posts published for public viewership
    // (a draft ignores the privacy setting, the user picks it in the app)
    if (
      !draft &&
      ['SELF_ONLY', 'MUTUAL_FOLLOW_FRIENDS'].includes(settings?.privacy_level)
    ) {
      return { unavailable: true as const };
    }

    const raw = await (
      await this.fetch(
        'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            publish_id: publishId,
          }),
        },
        this.identifier
      )
    ).text();
    const { post, publicPostId } = this.parsePublishStatus(raw);

    if (draft && post?.data?.status === 'FAILED') {
      // an inbox item TikTok confirmed and then failed - the only trace of it
      console.warn(`TikTok inbox upload ${publishId} failed later: ${raw}`);
    }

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

  async releaseUrl(accessToken: string, releaseId: string) {
    const data = await (
      await this.fetch(
        'https://open.tiktokapis.com/v2/video/query/?fields=id,share_url',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            filters: {
              video_ids: [releaseId],
            },
          }),
        },
        this.identifier
      )
    ).json();

    // share_url carries tracking params (the app's client key among them)
    return data?.data?.videos?.[0]?.share_url?.split('?')[0] as
      | string
      | undefined;
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    fromDate: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');
    const kind = classifyTikTokPostId(postId);

    if (kind === 'skip') {
      return [];
    }

    try {
      if (kind === 'publish') {
        const { publicPostId } = this.parsePublishStatus(
          await (
            await this.fetch(
              'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json; charset=UTF-8',
                  Authorization: `Bearer ${accessToken}`,
                },
                body: JSON.stringify({
                  publish_id: postId,
                }),
              },
              this.identifier
            )
          ).text()
        );

        if (!publicPostId) {
          return [];
        }

        postId = publicPostId;
        if (classifyTikTokPostId(postId) !== 'video') {
          return [];
        }
      }

      // Query video details using the video ID
      const response = await this.fetch(
        'https://open.tiktokapis.com/v2/video/query/?fields=id,like_count,comment_count,share_count,view_count',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({
            filters: {
              video_ids: [postId],
            },
          }),
        },
        this.identifier
      );

      const data = await response.json();
      const video = data?.data?.videos?.[0];

      if (!video) {
        return [];
      }

      const result: AnalyticsData[] = [];

      if (video.view_count !== undefined) {
        result.push({
          label: 'Views',
          percentageChange: 0,
          data: [{ total: String(video.view_count), date: today }],
        });
      }

      if (video.like_count !== undefined) {
        result.push({
          label: 'Likes',
          percentageChange: 0,
          data: [{ total: String(video.like_count), date: today }],
        });
      }

      if (video.comment_count !== undefined) {
        result.push({
          label: 'Comments',
          percentageChange: 0,
          data: [{ total: String(video.comment_count), date: today }],
        });
      }

      if (video.share_count !== undefined) {
        result.push({
          label: 'Shares',
          percentageChange: 0,
          data: [{ total: String(video.share_count), date: today }],
        });
      }

      return result;
    } catch (err) {
      // A token TikTok refused is refreshed and the read asked again by the
      // caller; anything else is no statistics this time, and none cached.
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        throw err;
      }
      console.error('Error fetching TikTok post analytics:', err);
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
        const { publicPostId } = this.parsePublishStatus(
          await (
            await this.fetch(
              'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json; charset=UTF-8',
                  Authorization: `Bearer ${accessToken}`,
                },
                body: JSON.stringify({
                  publish_id: postId,
                }),
              },
              this.identifier
            )
          ).text()
        );
        const publicId = publicPostId ?? '';
        // Only an integer ever goes into video_ids, whatever came back.
        if (classifyTikTokPostId(publicId) === 'video') {
          resolved.push(publicId);
          requestedByResolved.set(publicId, postId);
        }
      } catch (err) {
        if (err instanceof RefreshToken || err instanceof Disconnect) {
          throw err;
        }
        console.error('Error resolving TikTok publish id:', err);
      }
    }

    const rows: NormalizedPostMetrics[] = [];
    for (const batch of chunk(resolved, 20)) {
      try {
        const response = await this.fetch(
          'https://open.tiktokapis.com/v2/video/query/?fields=id,like_count,comment_count,share_count,view_count',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({
              filters: {
                video_ids: batch,
              },
            }),
          },
          this.identifier
        );
        const data = await response.json();
        for (const video of data?.data?.videos || []) {
          const platformPostId =
            requestedByResolved.get(String(video.id)) || String(video.id);
          rows.push(mapTikTokVideoStats(platformPostId, video));
        }
      } catch (err) {
        if (err instanceof RefreshToken || err instanceof Disconnect) {
          throw err;
        }
        console.error('Error fetching TikTok posts analytics:', err);
      }
    }

    return rows;
  }
}
