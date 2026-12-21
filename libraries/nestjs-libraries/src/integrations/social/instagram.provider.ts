import {
  AnalyticsData,
  AuthTokenDetails,
  AutomationComment,
  AutomationEvent,
  AutomationWebhookRequest,
  NormalizedPostMetrics,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { mapInstagramMediaInsights, mapInstagramStoryInsights, insightTimeSeries } from '@gitroom/nestjs-libraries/integrations/social/post-metrics.map';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { parseMetaSignedRequest } from '@gitroom/nestjs-libraries/integrations/social/meta.signed.request';
import { timer } from '@gitroom/helpers/utils/timer';
import dayjs from 'dayjs';
import {
  BadBody,
  Disconnect,
  FailedRequest,
  RefreshToken,
  RETRY_WAIT_DEFAULT_MS,
  SocialAbstract,
  stripQuery,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { InstagramDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/instagram.dto';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import {
  FacebookProvider,
  META_GRAPH_API_VERSION,
} from '@gitroom/nestjs-libraries/integrations/social/facebook.provider';
import {
  AutomationAction,
  requestedScopes,
} from '@gitroom/nestjs-libraries/integrations/automation.decorator';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { storyVideoTooLong } from '@gitroom/helpers/utils/story.video.length';
import { DashboardFunction } from '@gitroom/nestjs-libraries/integrations/dashboard.function.decorator';

// The calls that put something a person sees: a post's first comment, and a
// comment automation's public reply and private reply. Sent twice, each shows
// twice.
const INSTAGRAM_SENDS = /\/(comments|replies|messages)\?/;
// The call that publishes a container Instagram has finished processing.
const INSTAGRAM_PUBLISHES = /\/media_publish\?/;
// A passing server error on media_publish, read from Graph's own fields:
// subcode 2207001 or 2207082, or code 1 ("An unknown error occurred"). A
// container Instagram still says is unpublished after one is published once
// more (igMediaPublish). Text elsewhere in the answer never counts.
const INSTAGRAM_PUBLISH_PASSING =
  /"error_subcode":\s*(2207001|2207082)\b|"code":\s*1\s*[,}]/;
// Not finished yet (2207027), read from Graph's own field: that container
// cannot have been published, so media_publish is sent again.
const INSTAGRAM_NOT_FINISHED = /"error_subcode":\s*2207027\b/;

// A story refuses the post metrics as a whole ("does not support the saved,
// likes, comments metric for this media product type") and has a set of its own.
const INSTAGRAM_POST_METRICS = 'views,reach,saved,likes,comments,shares';
const INSTAGRAM_STORY_METRICS = 'views,reach,shares,replies,total_interactions';
// The newer metrics of each media type, asked on their own so a refused one
// never drops the ones above (a single unsupported name fails the request).
const INSTAGRAM_EXTRA_METRICS: Record<string, string> = {
  REELS:
    'reposts,total_interactions,ig_reels_avg_watch_time,ig_reels_video_view_total_time,reels_skip_rate',
  STORY: 'follows,profile_visits,navigation',
  FEED: 'reposts,total_interactions,follows,profile_visits',
};
// Asked once more on their own when Meta refuses the set above: the
// long-standing metrics of the media type, so a newer one Meta does not
// accept for a media never takes them down with it.
const INSTAGRAM_EXTRA_FALLBACK: Record<string, string> = {
  REELS: 'ig_reels_avg_watch_time,ig_reels_video_view_total_time',
};
// The one metric of each media type that Instagram splits by action, asked
// on its own since only that metric supports the breakdown. A reel has none.
const INSTAGRAM_ACTION_SPLITS: Record<
  string,
  { metric: string; by: string; label: string; names: Record<string, string> }
> = {
  STORY: {
    metric: 'navigation',
    by: 'story_navigation_action_type',
    label: 'Story Navigation',
    names: {
      tap_forward: 'Tap forward',
      tap_back: 'Tap back',
      tap_exit: 'Exit',
      swipe_forward: 'Swipe forward',
    },
  },
  FEED: {
    metric: 'profile_activity',
    by: 'action_type',
    label: 'Profile Activity',
    names: {
      bio_link_clicked: 'Bio link',
      call: 'Call',
      email: 'Email',
      text: 'Text',
      direction: 'Directions',
      other: 'Other',
    },
  },
};

@Rules(
  [
    "Instagram should have at least one attachment, if it's a story, each attachment is published as its own separate story.",
    'If the content of the post (text, pictures or video) was made with AI, ask the user if they want to mark it as AI, and set made_with_ai to true only when they say yes. When made_with_ai is left out, PostQueen sets it to true for media its own generators made (aiGenerated in mediaListTool); send false only when the user wants that post unlabeled.',
    'made_with_ai applies to posts, reels, carousels and stories (each story of the post carries the label).',
    "post_type is 'post' or 'story': a 'post' with one video is published as a Reel, which is what audio and is_trial_reel are for. 'reel' is still accepted for one video and publishes the same way as 'post'.",
  ].join(' ')
)
export class InstagramProvider
  extends SocialAbstract
  implements SocialProvider
{
  identifier = 'instagram';
  analyticsIntervals = [7, 30] as const;
  category = 'social' as const;
  name = 'Instagram\n(Facebook Business)';
  // one Instagram webhook callback per Meta app, for both logins
  automationWebhookGroup = 'instagram';
  isBetweenSteps = true;
  multiAdd = true;
  pageRequiredToPost = true;
  // refreshToken below answers no token: there is nothing to renew with.
  cannotRefreshToken = true;
  // The channel publishes with its Page token, which does not expire when it
  // comes from a long-lived user token (Meta's access token guide), and
  // every read a post makes tries it first (pageTokenRead). The user token
  // stored beside it lasts about 60 days and is used alone only by
  // audioSearch, which never flags the channel. So the stored expiry, the
  // user token's, is no reason to ask for a reconnect.
  tokenNeverExpires = true;
  toolTip = 'Instagram must be business and connected to a Facebook page';
  scopes = [
    'instagram_basic',
    'pages_show_list',
    'pages_read_engagement',
    'business_management',
    'instagram_content_publish',
    'instagram_manage_comments',
    'instagram_manage_insights',
  ];
  // automations: page webhooks and private replies to comments
  optionalScopes = ['pages_manage_metadata', 'instagram_manage_messages'];
  override maxConcurrentJob = 400;
  // Instagram publishes JPEG only; every other image format is converted
  // before it is handed over (posts.service updateMedia).
  convertToJPEG = true;
  editor = 'normal' as const;
  aiLabelSetting = 'made_with_ai';
  // Media PostQueen's generators made is labeled unless the person unticks
  // it. is_ai_generated goes on a container for both logins, stories
  // included, as upstream sends it (postPending).
  aiLabelAutoApply = true;
  dto = InstagramDto;
  // Creating a container, resent after an unmapped 500: a container stays
  // invisible until media_publish, and a spare one is never published.
  protected override resendsServerError(url: string, method: string) {
    return method === 'POST' && /\/media\?/.test(url);
  }

  maxLength() {
    return 2200;
  }

  /**
   * The rules both Instagram tiles share, so the standalone one delegates here
   * the same way it delegates `handleErrors`: images the JPEG conversion can
   * read (sharp has no BMP decoder), and for a post or a reel at most 20 items
   * and Instagram's caps of 30 hashtags and 20 @mentions per caption. A story
   * publishes each item as its own story and carries no caption, so neither
   * cap applies to it. Feed photos must also sit between 4:5 and 1.91:1,
   * which stories and reels do not ask for. A story video takes at most 60
   * seconds and 100 MB.
   */
  async checkMediaAndCaption(
    media: ValidityMedia[],
    caption = '',
    postType?: string,
    settings?: any
  ): Promise<string | true> {
    if (media.some((m) => hasExtension(m?.path, 'bmp'))) {
      return 'Instagram only accepts JPEG images and BMP files cannot be converted, please use a JPEG or PNG';
    }
    if (postType === 'story') {
      return this.checkStoryVideos(media, settings);
    }
    // IG Media reference (v26.0): "Carousels can have up to 20 total
    // images, videos, or a mix".
    if (media.length > 20) {
      return 'Instagram carousels can have up to 20 photos or videos';
    }
    const hashtags = caption.match(/(^|[^\p{L}\p{N}_&])#[\p{L}\p{N}_]+/gu);
    if ((hashtags?.length ?? 0) > 30) {
      return 'Instagram allows up to 30 hashtags in a caption';
    }
    const mentions = caption.match(/(^|[^\p{L}\p{N}_.])@[A-Za-z0-9._]+/gu);
    if ((mentions?.length ?? 0) > 20) {
      return 'Instagram allows up to 20 @mentions in a caption';
    }
    if (postType === 'reel') {
      return true;
    }

    // Instagram refuses a feed photo outside 4:5 to 1.91:1 only when it
    // publishes (error 36003). The ratio is rounded to two decimals, so
    // 1200x628 still counts as 1.91:1. A file sharp cannot read is left for
    // Instagram to judge. An EXIF orientation of 5 or more shows the photo a
    // quarter turn round, so it is measured the way it is shown.
    const dimensions = await Promise.all(
      media.map((m) =>
        hasExtension(m?.path, 'mp4')
          ? undefined
          : this.getImageDimensions(m?.path).then(
              ({ width, height, orientation }) =>
                (orientation ?? 0) >= 5
                  ? { width: height, height: width }
                  : { width, height },
              () => undefined
            )
      )
    );
    const outside = dimensions.findIndex((d) => {
      if (!d?.width || !d?.height) {
        return false;
      }
      const ratio = Math.round((d.width / d.height) * 100) / 100;
      return ratio < 0.8 || ratio > 1.91;
    });
    if (outside > -1) {
      return `Image ${outside + 1} is ${dimensions[outside]?.width}x${
        dimensions[outside]?.height
      }. Instagram feed photos must be between 4:5 and 1.91:1. Crop the photo or post it as a story.`;
    }
    return true;
  }

  // Story videos: "60 seconds maximum" and "File size: 100MB maximum"
  // (https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media),
  // refused by Instagram only when it publishes. The length is the one the
  // composer measured (none for an API or agent post); the size is read
  // with a HEAD capped at 30 seconds, as binary MB, and skipped when it
  // cannot be read, so a file is never refused that Instagram would take.
  private async checkStoryVideos(
    media: ValidityMedia[],
    settings?: any
  ): Promise<string | true> {
    const tooLong = storyVideoTooLong(settings, media, {
      network: 'Instagram',
      maxSeconds: 60,
      instead: 'reel',
    });
    if (tooLong) {
      return tooLong;
    }
    const sizes = await Promise.all(
      media.map((m) =>
        !hasExtension(m?.path, 'mp4')
          ? 0
          : Promise.race([
              this.mediaSize(m.path).catch(() => 0),
              new Promise<number>((resolve) =>
                setTimeout(() => resolve(0), 30_000).unref()
              ),
            ])
      )
    );
    const tooBig = sizes.findIndex((size) => size > 100 * 1024 ** 2);
    if (tooBig > -1) {
      return `Story video ${tooBig + 1} is larger than 100 MB, the most Instagram takes for a story. Use a smaller file, or post it as a reel.`;
    }
    return true;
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
    const shared = await this.checkMediaAndCaption(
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
    if (settings?.audio?.id) {
      if (settings?.post_type === 'story') {
        return 'Audio can only be added to Reels, not to Stories';
      }
      if ((firstPost?.length ?? 0) > 1) {
        return 'Audio can only be added to a single video Reel';
      }
      const hasVideo = firstPost?.some(
        (f) => (f?.path?.indexOf?.('mp4') ?? -1) > -1
      );
      if (!hasVideo) {
        return 'Audio can only be added to a video Reel';
      }
    }
    return true;
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 0,
      accessToken: '',
      id: '',
      name: '',
      picture: '',
      username: '',
    };
  }

  // media_publish makes the post live, so no answer to it is ever 'retry':
  // fetch would send the same container again, and Instagram has published
  // a container it answered with an error (2207051). Whatever code maps to
  // 'retry', the refusal keeps its text and becomes a bad body, and
  // igMediaPublish reads the container instead: published is reported, and only a passing error
  // (INSTAGRAM_PUBLISH_PASSING) on a container still unpublished is
  // published once more. 2207027, not finished yet, is still sent again:
  // that container cannot have been published. Creating a container and a
  // container's status text keep the answer as it is.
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
    const answer = this.instagramError(body, request);
    if (
      answer?.type === 'retry' &&
      request?.method === 'POST' &&
      INSTAGRAM_PUBLISHES.test(request.url) &&
      !INSTAGRAM_NOT_FINISHED.test(body)
    ) {
      return { type: 'bad-body' as const, value: answer.value };
    }
    return answer;
  }

  private instagramError(
    body: string,
    request?: FailedRequest
  ):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry' | 'disconnect';
        value: string;
      }
    | undefined {
    // Subcodes arrive in the JSON body ("error_subcode":2207001) and in a
    // failed container's status text ("error code 2207001"), so they are
    // matched as whole numbers, never inside a longer id. `publishing` only
    // picks a wording here; handleErrors keeps media_publish from 'retry'.
    const publishing =
      request?.method === 'POST' && INSTAGRAM_PUBLISHES.test(request.url);
    if (/\b2207081\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: "This account doesn't support Trial Reels",
      };
    }
    if (/\b2207078\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Instagram Trial Reel publish limit reached for this account, please try again later or publish the post as a regular Reel',
      };
    }

    if (body.indexOf('REVOKED_ACCESS_TOKEN') > -1) {
      return {
        type: 'refresh-token' as const,
        value:
          "Instagram revoked this channel's access. Please reconnect the channel.",
      };
    }

    // Graph code 100, subcode 33: the object does not exist, cannot be loaded
    // due to missing permissions, or does not support this operation.
    if (/"error_subcode":33\b/.test(body)) {
      return {
        type: 'refresh-token' as const,
        value:
          'Instagram could not find this account or media, or this channel no longer has access to it. Please reconnect the channel.',
      };
    }

    // Code 10 naming the publish permission: the token is valid but no longer
    // reaches the account (seen when it lost its link to its Facebook Page),
    // so a refresh cannot help. Both tiles publish through this provider.
    if (/\(#10\) Requires \w*_content_publish/.test(body)) {
      return {
        type: 'disconnect' as const,
        value:
          'Instagram no longer lets this channel publish to the account. If it is connected through a Facebook Page, check in Meta Business Suite that the Instagram account is still linked to that Page. Then reconnect the channel and allow all permissions.',
      };
    }

    if (
      body.toLowerCase().indexOf('the user is not an instagram business') > -1
    ) {
      return {
        type: 'refresh-token' as const,
        value:
          'Your Instagram account is not a professional (Business or Creator) account. Switch it in the Instagram app, then reconnect the channel.',
      };
    }

    if (body.toLowerCase().indexOf('session has been invalidated') > -1) {
      return {
        type: 'refresh-token' as const,
        value:
          'Your Instagram session ended, usually after a password change or a security check. Please reconnect the channel.',
      };
    }

    if (/\b2207050\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Instagram has restricted this account. Open the Instagram app, complete any steps it shows, then try again.',
      };
    }

    // Media download/upload errors. Meta documents 2207003, 2207032 and
    // 2207008 as temporary ("try again"). A container that failed to be
    // created is nothing, so that request is sent again; on media_publish
    // handleErrors makes them a bad body.
    if (/\b2207003\b/.test(body)) {
      return {
        type: 'retry' as const,
        value: 'Timeout downloading media, please try again',
      };
    }

    if (/\b2207020\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Media expired, please upload again',
      };
    }

    // Instagram answers media_publish with it too ("please try to re-create
    // media"), where handleErrors makes it a bad body.
    if (/\b2207032\b/.test(body)) {
      return {
        type: 'retry' as const,
        value: 'Failed to create media, please try again',
      };
    }

    // Meta documents 2207053 as an "unknown upload error", fixed by trying
    // again with a new container. Nothing in it says the file is too large,
    // so the limits are only what to check if it keeps failing.
    if (/\b2207053\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          "Instagram reported an unknown error while uploading the video. Please try again. If it keeps failing, export the video again within Instagram's limits (300 MB, 1920 px wide, 25 Mbps bitrate).",
      };
    }

    // Instagram failed to fetch the file from our storage. That is usually a
    // passing problem on one side or the other, so the request is sent again,
    // and the line shown once it keeps failing does not blame the file.
    if (/\b2207052\b/.test(body)) {
      return {
        type: 'retry' as const,
        value:
          'Instagram could not fetch the media file from PostQueen. Please try again in a few minutes.',
      };
    }

    if (/\b2207057\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid thumbnail offset for video',
      };
    }

    if (/\b2207026\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Unsupported video format',
      };
    }

    if (/\b2207023\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Unknown media type',
      };
    }

    // Meta's "media not found": on media_publish it is the container
    // Instagram made itself, otherwise the file it was asked to fetch. Neither
    // says the person's file is wrong, and a new attempt makes a new container.
    if (/\b2207006\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: publishing
          ? 'Instagram could not find the media it had prepared for this post, so it was not published. Please try again.'
          : 'Instagram could not fetch the media file from PostQueen. Please try again.',
      };
    }

    if (/\b2207008\b/.test(body)) {
      return {
        type: 'retry' as const,
        value: 'Media builder expired, please try again',
      };
    }

    // Content validation errors
    if (/\b2207028\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Carousel validation failed',
      };
    }

    if (/\b2207010\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Instagram captions allow 2,200 characters, 30 hashtags and 20 @ tags.',
      };
    }

    // Product tagging errors
    if (/\b2207035\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Product tag positions not supported for videos',
      };
    }

    if (/\b2207036\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Product tag positions required for photos',
      };
    }

    if (/\b2207037\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Product tag validation failed',
      };
    }

    if (/\b2207040\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Instagram allows up to 20 @ tags per post.',
      };
    }

    // Image format/size errors
    if (/\b2207004\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Instagram images must be 8 MB or smaller.',
      };
    }

    if (/\b2207005\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Unsupported image format',
      };
    }

    if (/\b2207009\b/.test(body) || /"code":36003\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Instagram feed photos must be between 4:5 and 1.91:1. Crop the photo or post it as a story.',
      };
    }

    if (body.indexOf('Page request limit reached') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Page posting for today is limited, please try again tomorrow',
      };
    }

    if (/\b2207042\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'You have reached the maximum number of posts per day allowed for your account',
      };
    }

    // Worded for both tiles, as the (#10) answer above is.
    if (body.indexOf('(#200)') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'A permission is missing for this account. If it is connected through a Facebook Page, make sure your Facebook account has full content access to that Page. Then reconnect the channel and allow all permissions.',
      };
    }

    if (body.indexOf('Not enough permissions to post') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Not enough permissions to post',
      };
    }

    // Meta put the account behind a checkpoint: the token is still valid, so a
    // refresh cannot help and every post fails until the user logs in on
    // Instagram and re-connects the channel.
    if (
      body.indexOf('You cannot access the app till you log in to') > -1 ||
      body.indexOf('Session key is malformed') > -1
    ) {
      return {
        type: 'disconnect' as const,
        value:
          'Instagram requires you to log in at instagram.com and follow its instructions before posting can resume. After that, please reconnect this channel.',
      };
    }

    // Code 190 is an expired or invalidated access token (Graph error
    // handling guide); the checkpoint case above arrives with it too.
    if (/"code":190\b/.test(body)) {
      return {
        type: 'refresh-token' as const,
        value:
          "Instagram ended this channel's session. Please reconnect the channel.",
      };
    }

    if (/\b2207051\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Instagram blocked your request',
      };
    }

    if (/\b2207001\b/.test(body)) {
      return {
        type: 'retry' as const,
        value:
          'Instagram had a temporary server problem. Please try again in a few minutes.',
      };
    }

    if (/\b1772107\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Instagram did not add the comment, the post itself was published. Please try again with different comment text',
      };
    }

    if (/\b2207082\b/.test(body)) {
      return {
        type: 'retry' as const,
        value:
          'Instagram could not process this video. If you attached audio to a video that has no sound track, set the original video volume to 0 and try again',
      };
    }

    // 2207085 is not on Meta's list of error codes. On media_publish it comes
    // as "Fatal" with "Generic Internal Error" for a container that already
    // FINISHED: Instagram took the media, so the file is not the reason
    // (igMediaPublish asks the Page whether it still has the account). In a
    // container's status it is a processing failure that names no cause.
    if (/\b2207085\b/.test(body)) {
      if (publishing) {
        return {
          type: 'bad-body' as const,
          value:
            'Instagram accepted the post but refused to publish it, reporting an internal error. Please try again later.',
        };
      }
      return {
        type: 'bad-body' as const,
        value: 'Instagram could not process the video. Please try again later.',
      };
    }

    if (/\b2207077\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Instagram Video download failed',
      };
    }

    if (body.indexOf('too little or too many attachments') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'An Instagram carousel needs 2 to 20 photos or videos.',
      }
    }

    // The container is not finished yet: publishing it again shortly after
    // is what Meta asks for.
    if (/\b2207027\b/.test(body)) {
      return {
        type: 'retry' as const,
        value:
          'Instagram is still processing the media. Please try again in a minute.',
      };
    }

    // stripHandle already drops a leading @, so what is left is a handle
    // Instagram itself refuses.
    if (/\b2207018\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'One of the collaborators could not be tagged, please check the username is correct, the account is public, and that it allows collaborator invites',
      };
    }

    if (body.indexOf('param collaborators is not allowed') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Collaborators are not allowed for carousel',
      };
    }

    // Graph rate limits: application (4), user (17), application limit
    // (341), API calls (613) and the Instagram business use case (80002).
    if (/"code":(4|17|341|613|80002)\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Meta is limiting requests for this channel right now. Wait an hour, then try again.',
      };
    }

    // Broadest check last, so a known subcode sent with this generic message
    // keeps its own answer.
    if (body.indexOf('An unknown error occurred') > -1) {
      // A comment, a reply or a private message may have gone out before the
      // error, so it is not sent again; elsewhere it is asked again (not on
      // media_publish, see handleErrors).
      if (request?.method === 'POST' && INSTAGRAM_SENDS.test(request.url)) {
        return {
          type: 'bad-body' as const,
          value: /\/comments\?/.test(request.url)
            ? 'Instagram had a problem on its side while sending, and the comment may have gone out anyway. PostQueen did not send it again, so it does not appear twice. Check the post before commenting again.'
            : 'Instagram had a problem on its side while sending, and the reply or message may have gone out anyway. PostQueen did not send it again, so it does not appear twice. Check the comment before answering again.',
        };
      }
      return {
        type: 'retry' as const,
        value: 'An unknown error occurred, please try again later',
      };
    }

    return undefined;
  }

  async reConnect(
    id: string,
    requiredId: string,
    token: string
  ): Promise<Omit<AuthTokenDetails, 'refreshToken' | 'expiresIn'>> {
    const [accessToken, userToken] = token.split('___');
    const findPage = (await this.pages(accessToken)).find(
      (p) => p.id === requiredId
    );

    // pages() lists an account only through a Page it is linked to and that
    // the person allowed. Without one there is no Page token to publish with,
    // and going on would store "undefined" as the token and report the
    // reconnect as done.
    if (!findPage) {
      throw new Error(
        'PostQueen could not find this Instagram account through the Facebook Pages you allowed. Make sure it is linked to a Facebook Page in Meta Business Suite, then reconnect the channel and select that Page when Facebook asks.'
      );
    }

    const information = await this.fetchPageInformation(accessToken, {
      id: requiredId,
      pageId: findPage.pageId,
    });

    return {
      id: information.id,
      name: information.name,
      accessToken: information.access_token,
      picture: information.picture,
      username: information.username,
    };
  }

  async generateAuthUrl() {
    const state = makeId(6);
    return {
      url:
        `https://www.facebook.com/${META_GRAPH_API_VERSION}/dialog/oauth` +
        `?client_id=${process.env.FACEBOOK_APP_ID}` +
        `&redirect_uri=${encodeURIComponent(
          `${process.env.FRONTEND_URL}/integrations/social/instagram`
        )}` +
        `&state=${state}` +
        `&scope=${encodeURIComponent(requestedScopes(this).join(','))}` +
        // a permission declined once is only asked again with rerequest, so
        // a reconnect can grant what was unticked before
        `&auth_type=rerequest`,
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh: string;
  }) {
    const getAccessToken = await (
      await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/oauth/access_token` +
          `?client_id=${process.env.FACEBOOK_APP_ID}` +
          `&redirect_uri=${encodeURIComponent(
            `${process.env.FRONTEND_URL}/integrations/social/instagram${
              params.refresh ? `?refresh=${params.refresh}` : ''
            }`
          )}` +
          `&client_secret=${process.env.FACEBOOK_APP_SECRET}` +
          `&code=${params.code}`
      )
    ).json();

    const { access_token, expires_in, ...all } = await (
      await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/oauth/access_token` +
          '?grant_type=fb_exchange_token' +
          `&client_id=${process.env.FACEBOOK_APP_ID}` +
          `&client_secret=${process.env.FACEBOOK_APP_SECRET}` +
          `&fb_exchange_token=${getAccessToken.access_token}`
      )
    ).json();

    const { data } = await (
      await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/permissions?access_token=${access_token}`
      )
    ).json();

    const permissions = data
      .filter((d: any) => d.status === 'granted')
      .map((p: any) => p.permission);
    this.checkScopes(this.scopes, permissions);

    const { id, name, picture } = await (
      await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me?fields=id,name,picture.type(large)&access_token=${access_token}`
      )
    ).json();

    return {
      id,
      name,
      accessToken: access_token,
      refreshToken: access_token,
      expiresIn: dayjs().add(59, 'days').unix() - dayjs().unix(),
      picture: picture?.data?.url || '',
      username: '',
      // The account picked next gets its own internalId; this is the person.
      platformUserId: id,
      scopes: permissions,
    };
  }

  async verifyPlatformCallback(signedRequest: string) {
    return parseMetaSignedRequest(
      signedRequest,
      process.env.FACEBOOK_APP_SECRET
    );
  }

  @DashboardFunction()
  async pages(token: string) {
    const [accessToken, userToken] = token.split('___');
    const seenPageIds = new Set<string>();
    const allFacebookPages: any[] = [];

    const fetchPaginated = async (startUrl: string) => {
      let nextUrl: string | undefined = startUrl;
      while (nextUrl) {
        const response = await (await fetch(nextUrl)).json();
        if (response.data) {
          for (const page of response.data) {
            if (!seenPageIds.has(page.id)) {
              seenPageIds.add(page.id);
              allFacebookPages.push(page);
              continue;
            }
            // Another listing of the same page can carry the token the first
            // one did not.
            const index = allFacebookPages.findIndex((p) => p.id === page.id);
            if (!allFacebookPages[index].access_token && page.access_token) {
              allFacebookPages[index] = page;
            }
          }
        }
        nextUrl = response.paging?.next;
      }
    };

    // Fetch pages the user explicitly shared during the OAuth dialog
    await fetchPaginated(
      `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/accounts?fields=id,instagram_business_account,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
    );

    // Also fetch pages via Business Manager API to discover pages
    // not selected during the OAuth page selection step
    try {
      let bizUrl:
        | string
        | undefined = `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/businesses?access_token=${accessToken}`;

      while (bizUrl) {
        const bizResponse = await (await fetch(bizUrl)).json();
        if (bizResponse.data) {
          for (const business of bizResponse.data) {
            try {
              await fetchPaginated(
                `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${business.id}/owned_pages?fields=id,instagram_business_account,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
              );
            } catch {
              // Continue with other businesses
            }

            try {
              await fetchPaginated(
                `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${business.id}/client_pages?fields=id,instagram_business_account,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
              );
            } catch {
              // Continue with other businesses
            }
          }
        }
        bizUrl = bizResponse.paging?.next;
      }
    } catch {
      // Business Manager API not available for all users
    }

    const onlyConnectedAccounts = await Promise.all(
      allFacebookPages
        .filter((f: any) => f.instagram_business_account)
        .map(async (p: any) => {
          return {
            pageId: p.id,
            pageName: p.name,
            // never granted to the app in the Facebook dialog: no page
            // token can be issued for it, and none goes to the browser
            disabledReason: !p.access_token ? 'not_granted' : undefined,
            ...(await (
              await fetch(
                `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${p.instagram_business_account.id}?fields=name,username,profile_picture_url&access_token=${accessToken}`
              )
            ).json()),
            id: p.instagram_business_account.id,
          };
        })
    );

    return onlyConnectedAccounts.map((p: any) => ({
      pageId: p.pageId,
      id: p.id,
      // Meta leaves out the name of an account that has no profile name, and
      // answers an error instead of any details when it refuses the account,
      // so the picker shows the Page it is linked to instead, as
      // fetchPageInformation saves it.
      name: p.name || p.pageName,
      username: p.username,
      picture: { data: { url: p.profile_picture_url } },
      disabledReason: p.disabledReason,
    }));
  }

  async fetchPageInformation(
    token: string,
    data: { pageId: string; id: string }
  ) {
    const [accessToken, userToken] = token.split('___');
    const { access_token, ...all } = await (
      await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${data.pageId}?fields=access_token,name,picture.type(large)&access_token=${accessToken}`
      )
    ).json();

    if (!access_token) {
      throw new Error(
        'Your Facebook user has no permission to manage this page. Ask a page admin for full content access, then reconnect the channel'
      );
    }

    const { id, name, profile_picture_url, username } = await (
      await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${data.id}?fields=username,name,profile_picture_url&access_token=${accessToken}`
      )
    ).json();

    return {
      id,
      // A channel needs a name, and Meta leaves it out for an account with no
      // profile name: such an account is saved under the Page it is linked
      // to, as the picker showed it.
      name: name || all.name || username,
      picture: profile_picture_url,
      access_token: access_token + '___' + accessToken,
      username,
    };
  }

  // Instagram rejects collaborator handles that carry a leading @ with
  // error_subcode 2207018, and the tag input stores whatever the user typed.
  private stripHandle(handle: string) {
    return handle.replace(/^@+/, '');
  }

  // A read a post makes, with the stored token: `page___user` on the
  // Facebook-login tile, one Instagram token on the standalone one. The
  // Content Publishing guide names the Page token for Facebook Login
  // (https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/content-publishing),
  // the IG Container reference the user token
  // (https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-container).
  // So the Page token, which never expires, is tried first, and only when
  // that read fails is it made with the user token, as every read was
  // before: never worse than that, and a channel whose user token has
  // expired keeps publishing. When the user token is refused too, the Page
  // token's own answer is the one given: an expired user token must not turn
  // a passing failure (a rate limit, a 500) into a request to reconnect.
  private async pageTokenRead(
    token: string,
    url: (accessToken: string) => string
  ): Promise<any> {
    const [pageToken, userToken] = token.split('___');
    try {
      return await (
        await this.fetch(url(pageToken), undefined, '', 0, true)
      ).json();
    } catch (err) {
      if (!userToken || userToken === pageToken) {
        throw err;
      }
      console.warn(
        `[instagram] read refused with the Page token, asked with the user token: ${stripQuery(
          url('')
        )}`
      );
      try {
        return await (
          await this.fetch(url(userToken), undefined, '', 0, true)
        ).json();
      } catch (userErr) {
        throw userErr instanceof RefreshToken || userErr instanceof Disconnect
          ? err
          : userErr;
      }
    }
  }

  // Single, read-only status check of a media container - the polling loops
  // that used to live inside post() are now driven by the post workflow.
  private async igContainerStatus(
    containerId: string,
    token: string,
    type: string
  ): Promise<string> {
    const { status_code, status } = await this.pageTokenRead(
      token,
      (accessToken) =>
        `https://${type}/${META_GRAPH_API_VERSION}/${containerId}?access_token=${accessToken}&fields=status_code,status`
    );

    if (status_code === 'ERROR' || status_code === 'EXPIRED') {
      const handleError = this.handleErrors(status || '', 200);
      if (handleError?.type === 'disconnect') {
        throw new Disconnect(
          this.identifier,
          JSON.stringify({ status_code, status }),
          '{}',
          handleError?.value
        );
      }
      throw new BadBody(
        this.identifier,
        JSON.stringify({ status_code, status }),
        '{}',
        handleError?.value ||
          (status !== status_code && status) ||
          'Instagram could not process the media'
      );
    }

    return status_code;
  }

  // After a refused media_publish: the container's status, which says
  // whether Instagram published it all the same, or '' when it cannot be
  // read (a failed container's ERROR included).
  private async igStatusAfterRefusal(
    containerId: string,
    token: string,
    type: string
  ): Promise<string> {
    try {
      return await this.igContainerStatus(containerId, token, type);
    } catch (e) {
      console.error(
        `Instagram refused media_publish for container ${containerId}: status probe failed`,
        e instanceof Error ? e.message : String(e)
      );
      return '';
    }
  }

  // The newest media on the account's feed, for a container Instagram
  // published although it refused media_publish, or '' when it cannot be
  // read. The feed does not list stories: its newest item would be another
  // post, so a story is never looked up here.
  private async igNewestFeedMediaId(
    igId: string,
    token: string,
    type: string
  ): Promise<string> {
    try {
      const { data } = await this.pageTokenRead(
        token,
        (accessToken) =>
          `https://${type}/${META_GRAPH_API_VERSION}/${igId}/media?fields=id&limit=1&access_token=${accessToken}`
      );
      return data?.[0]?.id || '';
    } catch {
      return '';
    }
  }

  // Publishes a container Instagram has finished, and answers the id of the
  // media it made: '' when Instagram published it without saying which
  // (the caller links to the profile then, as checkPostStatus does).
  // A refusal is not the last word: Instagram has published a container it
  // answered with an error (2207051), so the container is read before the
  // post fails. PUBLISHED: the post is live and is reported, its id looked
  // up in the account's feed for a feed post (`feedPost`). Still FINISHED
  // after a passing server error (2207001, 2207082, an unknown error), and
  // again after a pause: Instagram says it did not publish it, so it is
  // published once more, and never a third time. That is far less likely to
  // post twice than the three immediate resends before, though not proof.
  // Anything else fails with the refusal.
  // A 2207085 refusal comes after Instagram took the media, and has been
  // seen on reels of accounts whose Facebook Page had lost its link to them.
  // So on the Facebook-login tile the Page is asked, and when the link is
  // gone the refusal says so, worded as the (#10) answer in handleErrors is.
  // Either answer stays a bad body: nothing is published again.
  private async igMediaPublish(
    creationId: string,
    igId: string,
    token: string,
    type: string,
    feedPost: boolean,
    retried = false
  ): Promise<string> {
    const [accessToken] = token.split('___');
    try {
      const { id } = await (
        await this.fetch(
          `https://${type}/${META_GRAPH_API_VERSION}/${igId}/media_publish?creation_id=${creationId}&access_token=${accessToken}&field=id`,
          {
            method: 'POST',
          }
        )
      ).json();
      return id;
    } catch (err) {
      if (!(err instanceof BadBody)) {
        throw err;
      }
      const json = String((err as any)?.details?.[0]?.json ?? '');

      let status = await this.igStatusAfterRefusal(creationId, token, type);
      if (
        status === 'FINISHED' &&
        !retried &&
        INSTAGRAM_PUBLISH_PASSING.test(json)
      ) {
        // A publish still on its way shows by then
        await timer(RETRY_WAIT_DEFAULT_MS);
        status = await this.igStatusAfterRefusal(creationId, token, type);
        if (status === 'FINISHED') {
          console.log(
            `Instagram refused media_publish for container ${creationId}, still unpublished: publishing it once more`
          );
          return this.igMediaPublish(
            creationId,
            igId,
            token,
            type,
            feedPost,
            true
          );
        }
      }

      if (status === 'PUBLISHED') {
        const mediaId = feedPost
          ? await this.igNewestFeedMediaId(igId, token, type)
          : '';
        console.log(
          `Instagram refused media_publish for container ${creationId} and published it: media ${
            mediaId || 'unknown'
          }`
        );
        return mediaId;
      }

      if (type !== 'graph.facebook.com' || !/\b2207085\b/.test(json)) {
        throw err;
      }

      const linked = await this.igPageLinked(token, igId);
      console.log(
        `Instagram refused media_publish for container ${creationId} with 2207085: Page link ${
          linked === undefined ? 'unknown' : linked ? 'present' : 'missing'
        }`
      );
      if (linked === false) {
        throw new BadBody(
          this.identifier,
          json,
          '{}',
          'Instagram refused to publish the post, and this Instagram account is no longer connected to its Facebook Page. Check in Meta Business Suite that the Instagram account is linked to its Page. Then reconnect the channel and allow all permissions.'
        );
      }
      throw err;
    }
  }

  // Whether the Facebook Page behind the channel still names the account as
  // its Instagram account. Asked once with the Page token, for which `/me` is
  // the Page (with the user token it would be the person), and never resent:
  // it only words a refusal. undefined when Graph gave no Page answer.
  private async igPageLinked(
    token: string,
    igId: string
  ): Promise<boolean | undefined> {
    const [pageToken] = token.split('___');
    try {
      const response = await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me?fields=instagram_business_account&access_token=${pageToken}`,
        { signal: AbortSignal.timeout(10_000) }
      );
      const page = await response.json();
      if (!response.ok || !page?.id) {
        return undefined;
      }
      return page.instagram_business_account?.id === igId;
    } catch {
      return undefined;
    }
  }

  // The post is live, the permalink is only cosmetic: never fail (and risk
  // re-publishing) a live post over it.
  private async igPermalink(
    mediaId: string,
    token: string,
    type: string,
    integration: Integration
  ): Promise<string> {
    try {
      const { permalink } = await this.pageTokenRead(
        token,
        (accessToken) =>
          `https://${type}/${META_GRAPH_API_VERSION}/${mediaId}?fields=permalink&access_token=${accessToken}`
      );
      return permalink;
    } catch (err) {
      return `https://www.instagram.com/${integration.profile}`;
    }
  }

  async postPending(
    id: string,
    token: string,
    postDetails: PostDetails<InstagramDto>[],
    integration: Integration,
    type = 'graph.facebook.com'
  ): Promise<PostResponse[]> {
    const [accessToken] = token.split('___');
    const [firstPost] = postDetails;
    const isStory = firstPost.settings.post_type === 'story';
    const collaborators =
      firstPost?.settings?.collaborators?.length && !isStory
        ? `&collaborators=${encodeURIComponent(
            JSON.stringify(
              firstPost?.settings?.collaborators.map((p) =>
                this.stripHandle(p.label)
              )
            )
          )}`
        : ``;
    const isTrialReel = this.assetBoolean(firstPost.settings.is_trial_reel);
    // Meta documents is_ai_generated on a media container for both logins
    // (Content Publishing, "AI Content"), except carousel children. Each
    // story of a post carries it too, as upstream sends it (owner,
    // 2026-12-09).
    const madeWithAi = this.assetBoolean(firstPost.settings.made_with_ai);
    const medias = await Promise.all(
      firstPost?.media?.map(async (m) => {
        const caption =
          firstPost.media?.length === 1
            ? `&caption=${encodeURIComponent(firstPost.message)}`
            : ``;
        const isCarousel =
          (firstPost?.media?.length || 0) > 1 && !isStory
            ? `&is_carousel_item=true`
            : ``;
        const mediaType = hasExtension(m.path, 'mp4')
          ? firstPost?.media?.length === 1
            ? isStory
              ? `video_url=${m.path}&media_type=STORIES`
              : m?.thumbnail
              ? `video_url=${m.path}&media_type=REELS&cover_url=${encodeURIComponent(
                  m.thumbnail
                )}`
              : `video_url=${m.path}&media_type=REELS&thumb_offset=${
                  m?.thumbnailTimestamp || 0
                }`
            : isStory
            ? `video_url=${m.path}&media_type=STORIES`
            : `video_url=${m.path}&media_type=VIDEO&thumb_offset=${
                m?.thumbnailTimestamp || 0
              }`
          : isStory
          ? `image_url=${m.path}&media_type=STORIES`
          : `image_url=${m.path}`;

        // alt_text is only supported on images (single or carousel item),
        // not on videos or stories
        const altText =
          m.alt && !isStory && !hasExtension(m.path, 'mp4')
            ? `&alt_text=${encodeURIComponent(m.alt)}`
            : ``;

        const trialParams = isTrialReel
          ? `&trial_params=${encodeURIComponent(
              JSON.stringify({
                graduation_strategy:
                  firstPost.settings.graduation_strategy || 'MANUAL',
              })
            )}`
          : ``;

        // collaborators are not allowed on carousel child items,
        // they go on the carousel container instead
        const itemCollaborators =
          firstPost?.media?.length === 1 ? collaborators : ``;

        // is_ai_generated is rejected on carousel child items,
        // it goes on the carousel container instead
        const itemAiGenerated =
          madeWithAi && !isCarousel ? `&is_ai_generated=true` : ``;

        // audio_configuration is only supported for Reels (single video, not a story)
        // and only with Facebook Login (not Instagram Login / graph.instagram.com)
        const audioConfiguration =
          firstPost?.settings?.audio?.id &&
          type === 'graph.facebook.com' &&
          !isStory &&
          firstPost?.media?.length === 1 &&
          hasExtension(m.path, 'mp4')
            ? `&audio_configuration=${encodeURIComponent(
                JSON.stringify({
                  audio_id: firstPost.settings.audio.id,
                  ...(typeof firstPost.settings.audio.audio_volume !==
                  'undefined'
                    ? { audio_volume: +firstPost.settings.audio.audio_volume }
                    : {}),
                  ...(typeof firstPost.settings.audio.video_volume !==
                  'undefined'
                    ? { video_volume: +firstPost.settings.audio.video_volume }
                    : {}),
                })
              )}`
            : ``;

        const { id: photoId } = await (
          await this.fetch(
            `https://${type}/${META_GRAPH_API_VERSION}/${id}/media?${mediaType}${altText}${isCarousel}${itemCollaborators}${itemAiGenerated}${trialParams}${audioConfiguration}&access_token=${accessToken}${caption}`,
            {
              method: 'POST',
            }
          )
        ).json();

        return photoId;
      }) || []
    );

    // Containers are invisible until media_publish runs: the processing wait
    // and the publish itself move to checkPostStatus / finalizePost so a
    // failure there can never re-create (and re-publish) the whole post.
    return [
      {
        id: firstPost.id,
        postId: '',
        releaseURL: '',
        status: 'pending',
        pendingData: {
          type,
          postType:
            isStory && medias.length > 1
              ? 'stories'
              : medias.length === 1
              ? 'single'
              : 'carousel',
          containers: medias,
          // A single story is a 'single' too; the blocked-publish recovery
          // needs to tell it from a feed post.
          story: isStory,
          message: firstPost?.message || '',
          ...(collaborators
            ? {
                collaborators: firstPost.settings.collaborators!.map((p) =>
                  this.stripHandle(p.label)
                ),
              }
            : {}),
          ...(madeWithAi ? { madeWithAi } : {}),
        },
      },
    ];
  }

  override async checkPostStatus(
    token: string,
    pendingData: {
      type: string;
      postType: 'stories' | 'single' | 'carousel';
      containers: string[];
      message?: string;
      carouselId?: string;
      collaborators?: string[];
      madeWithAi?: boolean;
    },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    // the carousel container was already created: wait for it
    if (pendingData.carouselId) {
      const status = await this.igContainerStatus(
        pendingData.carouselId,
        token,
        pendingData.type
      );

      if (status === 'IN_PROGRESS') {
        return { status: 'pending', pendingData };
      }

      // a previous finalizePost published but died before reporting: the post
      // is live, never publish again
      if (status === 'PUBLISHED') {
        return {
          status: 'completed',
          postId: pendingData.carouselId,
          releaseURL: `https://www.instagram.com/${integration.profile}`,
        };
      }

      return { status: 'ready', pendingData };
    }

    for (const containerId of pendingData.containers) {
      const status = await this.igContainerStatus(
        containerId,
        token,
        pendingData.type
      );

      if (status === 'IN_PROGRESS') {
        return { status: 'pending', pendingData };
      }

      if (status === 'PUBLISHED') {
        // a previous finalizePost died mid-way: a single post is fully live,
        // stories are resumed by finalizePost (it skips published containers)
        if (pendingData.postType === 'single') {
          return {
            status: 'completed',
            postId: containerId,
            releaseURL: `https://www.instagram.com/${integration.profile}`,
          };
        }
      }
    }

    return { status: 'ready', pendingData };
  }

  override async finalizePost(
    token: string,
    pendingData: {
      type: string;
      postType: 'stories' | 'single' | 'carousel';
      containers: string[];
      story?: boolean;
      message?: string;
      carouselId?: string;
      collaborators?: string[];
      madeWithAi?: boolean;
    },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    const [accessToken] = token.split('___');
    const igId = integration.internalId;

    if (pendingData.postType === 'stories') {
      // Stories don't support carousels - publish each media as a separate
      // story, skipping containers a previous (crashed) run already published
      let lastMediaId = '';
      for (const mediaCreationId of pendingData.containers) {
        const status = await this.igContainerStatus(
          mediaCreationId,
          token,
          pendingData.type
        );
        if (status === 'PUBLISHED') {
          continue;
        }

        // '' for a story Instagram published without naming it
        lastMediaId =
          (await this.igMediaPublish(
            mediaCreationId,
            igId,
            token,
            pendingData.type,
            false
          )) || lastMediaId;
      }

      return {
        status: 'completed',
        postId: lastMediaId || pendingData.containers.at(-1)!,
        releaseURL: !lastMediaId
          ? `https://www.instagram.com/${integration.profile}`
          : await this.igPermalink(
              lastMediaId,
              token,
              pendingData.type,
              integration
            ),
      };
    }

    if (pendingData.postType === 'carousel' && !pendingData.carouselId) {
      // create the carousel container and hand back to the workflow to wait
      // for it (an orphan container from a crashed run is invisible, so
      // re-running this is safe)
      const { id: containerId } = await (
        await this.fetch(
          `https://${pendingData.type}/${META_GRAPH_API_VERSION}/${igId}/media?caption=${encodeURIComponent(
            pendingData.message || ''
          )}&media_type=CAROUSEL&children=${encodeURIComponent(
            pendingData.containers.join(',')
          )}${
            pendingData.collaborators?.length
              ? `&collaborators=${encodeURIComponent(
                  JSON.stringify(pendingData.collaborators)
                )}`
              : ``
          }${
            pendingData.madeWithAi ? `&is_ai_generated=true` : ``
          }&access_token=${accessToken}`,
          {
            method: 'POST',
          }
        )
      ).json();

      return {
        status: 'pending',
        pendingData: { ...pendingData, carouselId: containerId },
      };
    }

    const creationId =
      pendingData.postType === 'carousel'
        ? pendingData.carouselId
        : pendingData.containers[0];

    // The account's feed names a media Instagram published without saying
    // so; it does not list stories, nor a single post from before `story`
    // was recorded, which may be one.
    const mediaId = await this.igMediaPublish(
      creationId!,
      igId,
      token,
      pendingData.type,
      pendingData.postType === 'carousel' || pendingData.story === false
    );

    // Published without a media id: the container stands in for it and the
    // profile for its link, as checkPostStatus reports a published container
    return {
      status: 'completed',
      postId: mediaId || creationId!,
      releaseURL: mediaId
        ? await this.igPermalink(
            mediaId,
            token,
            pendingData.type,
            integration
          )
        : `https://www.instagram.com/${integration.profile}`,
    };
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that don't
  // know how to resolve a `pending` response.
  async post(
    id: string,
    token: string,
    postDetails: PostDetails<InstagramDto>[],
    integration: Integration,
    type = 'graph.facebook.com'
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const [response] = await this.postPending(
      id,
      token,
      postDetails,
      integration,
      type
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
          'Media processing timed out'
        );
      }

      const check = await this.checkPostStatus(token, pendingData, integration);

      if (check.status === 'pending') {
        pendingData = check.pendingData;
        await timer(30000);
        continue;
      }

      const result =
        check.status === 'ready'
          ? await this.finalizePost(token, check.pendingData, integration)
          : check;

      if (result.status === 'completed') {
        return [
          {
            id: firstPost.id,
            postId: result.postId,
            releaseURL: result.releaseURL,
            status: 'success',
          },
        ];
      }

      pendingData = result.pendingData;
      await timer(30000);
    }
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    token: string,
    postDetails: PostDetails<InstagramDto>[],
    integration: Integration,
    type = 'graph.facebook.com'
  ): Promise<PostResponse[]> {
    const [accessToken] = token.split('___');
    const [commentPost] = postDetails;

    const { id: commentId } = await (
      await this.fetch(
        `https://${type}/${META_GRAPH_API_VERSION}/${postId}/comments?message=${encodeURIComponent(
          commentPost.message
        )}&access_token=${accessToken}`,
        {
          method: 'POST',
        }
      )
    ).json();

    // Get the permalink from the parent post
    const { permalink } = await this.pageTokenRead(
      token,
      (readToken) =>
        `https://${type}/${META_GRAPH_API_VERSION}/${postId}?fields=permalink&access_token=${readToken}`
    );

    return [
      {
        id: commentPost.id,
        postId: commentId,
        releaseURL: permalink,
        status: 'success',
      },
    ];
  }

  private setTitle(name: string) {
    switch (name) {
      case 'likes': {
        return 'Likes';
      }

      case 'followers': {
        return 'Followers';
      }

      case 'reach': {
        return 'Reach';
      }

      // New followers per day, not the account's total.
      case 'follower_count': {
        return 'New Followers';
      }

      case 'views': {
        return 'Views';
      }

      case 'comments': {
        return 'Comments';
      }

      case 'shares': {
        return 'Shares';
      }

      case 'saves': {
        return 'Saves';
      }

      case 'replies': {
        return 'Replies';
      }

      case 'reposts': {
        return 'Reposts';
      }

      case 'total_interactions': {
        return 'Interactions';
      }

      case 'accounts_engaged': {
        return 'Accounts Engaged';
      }
    }

    return '';
  }

  // { dimension value: count } of the first breakdown of an insights metric
  private breakdownValues(metric: any): Record<string, number> {
    return (metric?.total_value?.breakdowns?.[0]?.results || []).reduce(
      (all: Record<string, number>, result: any) => ({
        ...all,
        [result.dimension_values?.[0]]: result.value,
      }),
      {}
    );
  }

  async analytics(
    id: string,
    token: string,
    date: number,
    offset = 0,
    type = 'graph.facebook.com'
  ): Promise<AnalyticsData[]> {
    const [accessToken, userToken] = token.split('___');
    // offset moves the window back, its length stays `date` days. No
    // previous period (analyticsPreviousPeriod): follower_count returns only
    // the last 30 days.
    const end = dayjs().subtract(offset, 'day');
    const until = end.startOf('day').unix();
    const since = end.subtract(date, 'day').unix();

    const firstResponse = await fetch(
      `https://${type}/${META_GRAPH_API_VERSION}/${id}/insights?metric=reach&access_token=${accessToken}&period=day&since=${since}&until=${until}`
    );
    const first = await firstResponse.json();
    this.throwIfCannotFetch(first, firstResponse.status);
    // New followers per day are asked on their own. The insights reference
    // no longer lists follower_count among its metrics and says some are not
    // available to accounts under 100 followers, and a refused name fails the
    // whole request: asked with reach, it took the whole panel down.
    // https://developers.facebook.com/docs/instagram-platform/api-reference/instagram-user/insights
    const newFollowers: any[] = await fetch(
      `https://${type}/${META_GRAPH_API_VERSION}/${id}/insights?metric=follower_count&access_token=${accessToken}&period=day&since=${since}&until=${until}`
    )
      .then((res) => res.json())
      .then((res) => (Array.isArray(res?.data) ? res.data : []))
      .catch(() => []);
    const data = [
      ...newFollowers,
      ...(Array.isArray(first?.data) ? first.data : []),
    ];

    const secondResponse = await fetch(
      `https://${type}/${META_GRAPH_API_VERSION}/${id}/insights?metric_type=total_value&metric=likes,views,comments,shares,saves,replies&access_token=${accessToken}&period=day&since=${since}&until=${until}`
    );
    const second = await secondResponse.json();
    this.throwIfCannotFetch(second, secondResponse.status);
    const { data: data2 } = second;

    // The requests added after the two above never fail the whole answer: a
    // metric Instagram refuses there must not drop the ones it gave.
    const data3: any[] = await fetch(
      `https://${type}/${META_GRAPH_API_VERSION}/${id}/insights?metric_type=total_value&metric=accounts_engaged,reposts,total_interactions&access_token=${accessToken}&period=day&since=${since}&until=${until}`
    )
      .then((res) => res.json())
      .then((res) => (Array.isArray(res?.data) ? res.data : []))
      .catch(() => []);

    // A breakdown fails the whole request when one of its metrics doesn't
    // support it, so each split is asked on its own. The follower split is
    // documented as follow_type for reach and follower_type for views.
    const breakdown = async (metrics: string, by: string): Promise<any[]> => {
      try {
        const res = await (
          await fetch(
            `https://${type}/${META_GRAPH_API_VERSION}/${id}/insights?metric_type=total_value&metric=${metrics}&breakdown=${by}&access_token=${accessToken}&period=day&since=${since}&until=${until}`
          )
        ).json();
        return Array.isArray(res?.data) ? res.data : [];
      } catch (err) {
        return [];
      }
    };

    const [byContentType, reachByFollowers, viewsByFollowers] =
      await Promise.all([
        breakdown(
          'views,reach,total_interactions,likes,comments,shares,saves',
          'media_product_type'
        ),
        breakdown('reach', 'follow_type'),
        breakdown('views', 'follower_type'),
      ]);

    const analytics: AnalyticsData[] = [];

    analytics.push(
      ...((Array.isArray(data) ? data : []) as any[])
        .filter(
          (d) => d && (Array.isArray(d.values) || d.total_value?.value != null)
        )
        .map((d: any) => ({
          label: this.setTitle(d.name),
          // Daily reach counts unique accounts per day, so a sum of days
          // counts the same account again each day; show the daily average.
          ...(d.name === 'reach' && Array.isArray(d.values)
            ? {
                label: 'Average Daily Reach',
                average: true,
                unit: 'count' as const,
              }
            : {}),
          percentageChange: 5,
          data: Array.isArray(d.values)
            ? d.values.map((v: any) => ({
                total: v?.value ?? 0,
                date: dayjs(v?.end_time).format('YYYY-MM-DD'),
              }))
            : [
                {
                  total: d.total_value.value,
                  date: dayjs().format('YYYY-MM-DD'),
                },
              ],
        }))
    );

    analytics.push(
      ...([...(Array.isArray(data2) ? data2 : []), ...data3] as any[])
        .filter((d) => d?.total_value?.value != null && this.setTitle(d.name))
        .map((d: any) => ({
          label: this.setTitle(d.name),
          percentageChange: 5,
          data: [
            {
              total: d.total_value.value,
              date: dayjs().format('YYYY-MM-DD'),
            },
          ],
        }))
    );

    // Each split goes inside the card of its metric. The content type request
    // makes a card its plain request didn't return: the period's unique
    // reach, next to the daily average above.
    const addBreakdowns = (
      list: any[],
      label: string,
      names: Record<string, string>,
      create: boolean
    ) => {
      for (const d of list) {
        const title = this.setTitle(d?.name);
        if (!title) {
          continue;
        }
        let card = analytics.find((p) => p.label === title);
        if (!card && create) {
          card = {
            label: title,
            percentageChange: 5,
            data: [
              {
                total: String(d.total_value?.value || 0),
                date: dayjs().format('YYYY-MM-DD'),
              },
            ],
          };
          analytics.push(card);
        }

        const breakdowns = this.toBreakdown(
          label,
          this.breakdownValues(d),
          names
        );
        if (card && breakdowns.length) {
          card.breakdowns = [...(card.breakdowns || []), ...breakdowns];
        }
      }
    };

    addBreakdowns(
      byContentType,
      'Content type',
      {
        post: 'Posts',
        carousel_container: 'Carousels',
        reel: 'Reels',
        reels: 'Reels',
        story: 'Stories',
        ad: 'Ads',
      },
      true
    );

    const followers = {
      follower: 'Followers',
      non_follower: 'Non-followers',
    };
    addBreakdowns(reachByFollowers, 'Audience', followers, false);
    addBreakdowns(viewsByFollowers, 'Audience', followers, false);

    return analytics;
  }

  // https://developers.facebook.com/docs/instagram-platform/content-publishing/audio-api/
  // GET /ig_audio is the only audio search Meta documents (there is no
  // /music/search edge); an empty search_query returns trending audio
  @Tool({
    description:
      'Search audio (music or original sounds) to attach to a Reel via the "audio" setting, an empty query returns trending audio',
    dataSchema: [
      {
        key: 'q',
        type: 'string',
        description: 'Search query, leave empty for trending audio',
      },
      {
        key: 'type',
        type: 'string',
        description: 'Either "music" or "original_sound", defaults to "music"',
      },
    ],
  })
  async audioSearch(
    token: string,
    data: { q?: string; type?: 'music' | 'original_sound' },
    internalId?: string
  ) {
    const [accessToken, userToken] = token.split('___');
    const audioType =
      data?.type === 'original_sound' ? 'original_sound' : 'music';

    // The Audio API asks for a user token, the one stored beside the Page
    // token, which lasts about 60 days. Once Graph refuses it, the channel
    // still publishes with its Page token, so the refusal is answered here
    // and never flags the channel for a reconnect (a RefreshToken thrown
    // through a function call would).
    let audio: any[] | undefined;
    try {
      ({ audio } = await (
        await this.fetch(
          `https://graph.facebook.com/${META_GRAPH_API_VERSION}/ig_audio?audio_type=${audioType}&user_id=${internalId}${
            data?.q ? `&search_query=${encodeURIComponent(data.q)}` : ''
          }&access_token=${userToken || accessToken}`
        )
      ).json());
    } catch (err) {
      if (err instanceof RefreshToken || err instanceof Disconnect) {
        return {
          unavailable: true as const,
          message:
            "Instagram's music list is not available: the Facebook login this channel was connected with has expired. Posts still publish.",
        };
      }
      throw err;
    }

    return (audio || []).map((audio: any) => ({
      id: audio.audio_id,
      title: audio.title || '',
      artist: audio.display_artist || audio.ig_username || '',
      image:
        audio.cover_artwork_thumbnail_uri ||
        audio.cover_artwork_thumbnail_url ||
        audio.profile_picture_url ||
        '',
      duration: audio.duration_in_ms || 0,
      previewUrl: audio.download_url || '',
    }));
  }

  async postAnalytics(
    integrationId: string,
    token: string,
    postId: string,
    date: number,
    integration?: Integration,
    type = 'graph.facebook.com'
  ): Promise<AnalyticsData[]> {
    const [accessToken, userToken] = token.split('___');
    const today = dayjs().format('YYYY-MM-DD');

    try {
      // Fetch media insights from Instagram Graph API
      const insights = async (metrics: string, breakdown = '') =>
        (
          await fetch(
            `https://${type}/${META_GRAPH_API_VERSION}/${postId}/insights?metric=${metrics}${
              breakdown ? `&breakdown=${breakdown}` : ''
            }&access_token=${accessToken}`
          )
        ).json();
      // A request added for the newer metrics: never fails the base ones.
      // When Meta refuses a metric in it (#100; a deleted media is #100
      // subcode 33), it is asked once more with `fallback` when there is
      // one. An accepted answer, or a token or rate limit error, never is.
      const optional = async (
        metrics: string,
        breakdown = '',
        fallback = ''
      ): Promise<any[]> => {
        try {
          const answer = await insights(metrics, breakdown);
          if (
            fallback &&
            answer?.error?.code === 100 &&
            answer.error.error_subcode !== 33
          ) {
            return optional(fallback, breakdown);
          }
          return Array.isArray(answer?.data) ? answer.data : [];
        } catch (err) {
          return [];
        }
      };

      // FEED, REELS or STORY: each supports other metrics. Unknown when the
      // lookup fails, and then the base metrics find a story as before.
      const media_product_type = await fetch(
        `https://${type}/${META_GRAPH_API_VERSION}/${postId}?fields=media_product_type&access_token=${accessToken}`
      )
        .then((res) => res.json())
        .then((res) => res?.media_product_type)
        .catch(() => undefined);
      let kind: string =
        media_product_type === 'REELS' || media_product_type === 'STORY'
          ? media_product_type
          : 'FEED';

      const first = await insights(
        kind === 'STORY' ? INSTAGRAM_STORY_METRICS : INSTAGRAM_POST_METRICS
      );
      let { data } = first;
      // A story: ask again with its own set, as postsAnalytics does.
      if ((first.error?.message || '').indexOf('for this media product type') > -1) {
        ({ data } = await insights(INSTAGRAM_STORY_METRICS));
        kind = 'STORY';
      }

      const split = INSTAGRAM_ACTION_SPLITS[kind];
      const [extra, splitData] = await Promise.all([
        optional(
          INSTAGRAM_EXTRA_METRICS[kind],
          '',
          INSTAGRAM_EXTRA_FALLBACK[kind]
        ),
        split ? optional(split.metric, split.by) : Promise.resolve([]),
      ]);

      const base = Array.isArray(data) ? data : [];
      if (!base.length && !extra.length && !splitData.length) {
        return [];
      }

      const result: AnalyticsData[] = [];
      // never the same card twice (a story's base set has its interactions)
      const seen = (label: string) => result.some((r) => r.label === label);

      for (const metric of [...base, ...extra]) {
        // The newer metrics come as one total_value, the base ones as values
        const dataPoints = insightTimeSeries(
          metric.values ||
            (metric.total_value ? [{ value: metric.total_value.value }] : []),
          today
        );
        if (!dataPoints.length) continue;

        let label = '';
        let extraFields: Partial<AnalyticsData> = {};

        switch (metric.name) {
          case 'views':
            label = 'Views';
            break;
          case 'reach':
            label = 'Reach';
            break;
          case 'engagement':
            label = 'Engagement';
            break;
          case 'saved':
            label = 'Saves';
            break;
          case 'likes':
            label = 'Likes';
            break;
          case 'comments':
            label = 'Comments';
            break;
          case 'shares':
            label = 'Shares';
            break;
          case 'replies':
            label = 'Replies';
            break;
          case 'total_interactions':
            label = 'Interactions';
            break;
          case 'reposts':
            label = 'Reposts';
            break;
          case 'follows':
            label = 'Follows';
            break;
          case 'profile_visits':
            label = 'Profile Visits';
            break;
          case 'navigation':
            label = 'Story Navigation';
            break;
          // Watch times come in milliseconds
          case 'ig_reels_avg_watch_time':
            label = 'Average Watch Time';
            extraFields = { average: true, unit: 'seconds' };
            dataPoints[0].total = String(
              Math.round(Number(dataPoints[0].total) / 1000)
            );
            break;
          case 'ig_reels_video_view_total_time':
            label = 'Minutes Watched';
            dataPoints[0].total = String(
              Math.round(Number(dataPoints[0].total) / 60000)
            );
            break;
          // A percentage of the plays skipped in the first seconds, kept to
          // two decimals (a count is rounded to a whole number above)
          case 'reels_skip_rate':
            label = 'Skip Rate';
            extraFields = { average: true, unit: 'percent' };
            dataPoints[0].total = String(
              Math.round(
                Number(metric.values?.[0]?.value ?? metric.total_value?.value) *
                  100
              ) / 100
            );
            break;
        }

        if (label && !seen(label)) {
          result.push({
            label,
            percentageChange: 0,
            ...extraFields,
            data: dataPoints,
          });
        }
      }

      // The split goes inside the card of its metric, made when the metric is
      // only asked with the breakdown (profile activity)
      for (const metric of splitData) {
        const breakdowns = this.toBreakdown(
          'Action',
          this.breakdownValues(metric),
          split?.names
        );
        if (!split || !breakdowns.length) {
          continue;
        }

        let card = result.find((p) => p.label === split.label);
        if (!card) {
          card = {
            label: split.label,
            percentageChange: 0,
            data: [
              { total: String(metric.total_value?.value || 0), date: today },
            ],
          };
          result.push(card);
        }
        card.breakdowns = [...(card.breakdowns || []), ...breakdowns];
      }

      return result;
    } catch (err) {
      console.error('Error fetching Instagram post analytics:', err);
      return [];
    }
  }

  // Instagram deletes a story 24 hours after it goes up. From then on Graph
  // answers its insights with "does not exist", so there is nothing to ask.
  postMetricsAvailable(post: {
    settings: Record<string, any>;
    publishDate: Date;
  }): boolean {
    return !(
      post.settings?.post_type === 'story' &&
      dayjs(post.publishDate).add(24, 'hour').isBefore(dayjs())
    );
  }

  async postsAnalytics(
    integrationId: string,
    token: string,
    platformPostIds: string[],
    type = 'graph.facebook.com'
  ): Promise<NormalizedPostMetrics[]> {
    const [accessToken] = token.split('___');
    const rows: NormalizedPostMetrics[] = [];

    for (const postId of platformPostIds) {
      try {
        const insights = async (metrics: string) =>
          (
            await this.fetch(
              `https://${type}/${META_GRAPH_API_VERSION}/${postId}/insights?metric=${metrics}&access_token=${accessToken}`,
              {},
              this.identifier
            )
          ).json();
        let story = false;
        let data: any[] | undefined;
        try {
          ({ data } = await insights(INSTAGRAM_POST_METRICS));
        } catch (err) {
          // A story's own set is asked only after that refusal, so a post or
          // reel still costs one request.
          if (
            String((err as any)?.details?.[0]?.json ?? '').indexOf(
              'for this media product type'
            ) === -1
          ) {
            throw err;
          }
          story = true;
          ({ data } = await insights(INSTAGRAM_STORY_METRICS));
        }
        if (!data || data.length === 0) {
          continue;
        }
        rows.push(
          story
            ? mapInstagramStoryInsights(postId, data)
            : mapInstagramMediaInsights(postId, data)
        );
      } catch (err) {
        const json = String((err as any)?.details?.[0]?.json ?? '');
        // A story is deleted 24 hours after it goes up, and Graph answers its
        // insights with subcode 33 "does not exist". handleErrors maps every
        // subcode 33 to refresh-token for publishing, so each expired story
        // flagged a working channel for reconnect and stopped its queue.
        // The media is gone, not the token: skip it, as facebook.provider does.
        if (
          /"error_subcode":33\b/.test(json) &&
          json.indexOf('does not exist') > -1
        ) {
          continue;
        }
        if (err instanceof RefreshToken || err instanceof Disconnect) {
          throw err;
        }
        // Graph withholds insights from media seen by too few accounts. That
        // is a quiet post, not an error worth a stack trace on every sync.
        if (json.indexOf('Not enough viewers') > -1) {
          continue;
        }
        console.error('Error fetching Instagram posts analytics:', err);
      }
    }

    return rows;
  }

  async automationVerification(
    request: AutomationWebhookRequest,
    secret = process.env.FACEBOOK_APP_SECRET
  ) {
    return FacebookProvider.metaWebhookVerification(request, secret);
  }

  automationEvents(payload: any): AutomationEvent[] {
    const comments = (payload?.entry || []).flatMap((entry: any) => {
      // Facebook Login apps deliver a "changes" array, Instagram Login apps
      // can deliver the field and value directly on the entry
      const changes = entry?.changes?.length
        ? entry.changes
        : entry?.field
        ? [{ field: entry.field, value: entry.value }]
        : [];

      return changes
        .filter((change: any) => {
          const value = change?.value;
          return (
            change?.field === 'comments' &&
            FacebookProvider.isMetaId(entry?.id) &&
            FacebookProvider.isMetaId(value?.id || value?.comment_id) &&
            FacebookProvider.isMetaId(value?.media?.id) &&
            // top level comments only: the automation's own reply is a reply
            !value?.parent_id &&
            // the person is needed to answer them once
            FacebookProvider.isMetaId(value?.from?.id) &&
            // never the account itself
            String(value?.from?.id || '') !== String(entry.id)
          );
        })
        .map((change: any): AutomationEvent => {
          const value = change.value;
          const commentId = String(value.id || value.comment_id);
          // A comment on an ad (a boosted post) names the ad's own media and,
          // as original_media_id, the post it was made from, which is the
          // post published here (Facebook Login deliveries only):
          // https://developers.facebook.com/documentation/instagram-platform/webhooks/examples
          const original = value.media.original_media_id;
          return {
            type: 'comment',
            accountId: String(entry.id),
            postIds: [
              String(value.media.id),
              ...(FacebookProvider.isMetaId(original) ? [String(original)] : []),
            ],
            commentId,
            senderId: String(value.from.id),
            senderName: value.from?.username,
            text: String(value.text || ''),
          };
        });
    });

    return [...comments, ...FacebookProvider.metaMessageEvents(payload)];
  }

  // The channel's token is its page's. Instagram Login channels have no such
  // read; their permissions stay the ones they connected with.
  async grantedScopes(integration: Integration) {
    const [accessToken] = integration.token.split('___');
    return FacebookProvider.metaGrantedScopes(accessToken);
  }

  async subscribeToAutomations(
    integration: Integration,
    type = 'graph.facebook.com',
    fields = ['feed'],
    appId = process.env.FACEBOOK_APP_ID
  ) {
    const [accessToken] = integration.token.split('___');

    // installs the app on the account (the page for Facebook Login), the
    // Instagram fields themselves are chosen in the app dashboard
    await FacebookProvider.metaSubscribe(
      this.fetch.bind(this),
      type,
      accessToken,
      appId,
      fields,
      // a page token (Facebook Login) shares the page with its Facebook channel
      type === 'graph.facebook.com'
    );
  }

  async automationCommentExists(
    integration: Integration,
    comment: AutomationComment,
    type = 'graph.facebook.com'
  ) {
    const [accessToken] = integration.token.split('___');
    return FacebookProvider.metaCommentExists(
      `https://${type}/${META_GRAPH_API_VERSION}/${encodeURIComponent(
        comment.id
      )}?fields=from,media,timestamp&access_token=${accessToken}`,
      comment,
      { from: 'from', post: 'media', time: 'timestamp' }
    );
  }

  @AutomationAction({
    type: 'reply',
    title: 'Reply to the comment',
    description: 'A public reply under the comment',
    scopes: ['instagram_manage_comments', 'pages_manage_metadata'],
    maxLength: 2200,
    linksClickable: false,
  })
  async automationReply(
    integration: Integration,
    comment: AutomationComment,
    message: string,
    type = 'graph.facebook.com'
  ) {
    const [accessToken] = integration.token.split('___');
    const { id } = await (
      await this.fetch(
        `https://${type}/${META_GRAPH_API_VERSION}/${
          encodeURIComponent(comment.id)
        }/replies?message=${encodeURIComponent(
          message
        )}&access_token=${accessToken}`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(60000),
        },
        'automation reply'
      )
    ).json();

    return { id };
  }

  @AutomationAction({
    type: 'dm',
    title: 'Send a DM',
    description: 'A private message to the person who commented',
    scopes: ['instagram_manage_messages', 'pages_manage_metadata'],
    maxLength: 1000,
    linksClickable: true,
  })
  async automationDm(
    integration: Integration,
    comment: AutomationComment,
    message: string,
    type = 'graph.facebook.com'
  ) {
    const [accessToken] = integration.token.split('___');

    // a private reply: one per comment, within 7 days of it
    const { message_id, recipient_id } = await (
      await this.fetch(
        `https://${type}/${META_GRAPH_API_VERSION}/me/messages?access_token=${accessToken}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            recipient: { comment_id: comment.id },
            message: { text: message },
          }),
          signal: AbortSignal.timeout(60000),
        },
        'automation dm'
      )
    ).json();

    return { id: message_id, recipientId: recipient_id };
  }
}
