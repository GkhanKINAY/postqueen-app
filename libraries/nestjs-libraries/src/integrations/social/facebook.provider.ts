import {
  AnalyticsBreakdown,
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
import {
  mapFacebookPostInsights,
  mapFacebookVideoInsights,
} from '@gitroom/nestjs-libraries/integrations/social/post-metrics.map';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { parseMetaSignedRequest } from '@gitroom/nestjs-libraries/integrations/social/meta.signed.request';
import dayjs from 'dayjs';
import {
  BadBody,
  Disconnect,
  FailedRequest,
  RefreshToken,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  FacebookDto,
  FACEBOOK_PRESET_MAX_CHARS,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/facebook.dto';
import { DribbbleDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/dribbble.dto';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { storyVideoTooLong } from '@gitroom/helpers/utils/story.video.length';
import { timer } from '@gitroom/helpers/utils/timer';
import { createHmac, timingSafeEqual } from 'crypto';
import {
  AutomationAction,
  requestedScopes,
} from '@gitroom/nestjs-libraries/integrations/automation.decorator';
import { automationWebhooksEnabled } from '@gitroom/helpers/utils/automations.enabled';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { DashboardFunction } from '@gitroom/nestjs-libraries/integrations/dashboard.function.decorator';

export const META_GRAPH_API_VERSION = 'v25.0';

// Insights metrics, measured on v25.0 against live Pages on 2026-10-20. Meta
// removed the legacy impressions metrics (total_video_impressions among them)
// on 2026-06-15, and a single removed name fails the whole request with
// "(#100) The value must be a valid insights metric".
const FACEBOOK_POST_METRICS =
  'post_total_media_view_unique,post_reactions_by_type_total,post_clicks,post_clicks_by_type';
// A plain video answers the total_video_* metrics, a reel only
// fb_reels_total_plays and the post_video_* ones. Graph leaves out the ones
// that do not apply, so one request serves both.
const FACEBOOK_VIDEO_METRICS =
  'total_video_views,total_video_reactions_by_type_total,fb_reels_total_plays,post_video_likes_by_reaction_type,post_video_social_actions';

// Graph's reaction keys, in the order and with the names Facebook shows them
const reactionNames = {
  like: 'Like',
  love: 'Love',
  haha: 'Haha',
  wow: 'Wow',
  sorry: 'Sad',
  anger: 'Angry',
};

// Graph's post_clicks_by_type keys, in a fixed order
const clickNames = {
  'link clicks': 'Link clicks',
  'photo view': 'Photo views',
  'video play': 'Video plays',
  'other clicks': 'Other clicks',
};

// Editing the AI self-disclosure of a Page post only exists from v27.0
// ("does not apply to older versions"):
// https://developers.facebook.com/documentation/development/graph-api/changelog/version27.0
// This one call is made on it, everything else stays on META_GRAPH_API_VERSION.
const META_AI_DISCLOSURE_API_VERSION = 'v27.0';
const AI_DISCLOSURE_TIMEOUT = 30_000;
// How long a labelled video post waits for Facebook to finish processing the
// video before it is left unlabelled, well inside the post workflows' pending
// checks.
const AI_VIDEO_WAIT = 7 * 60 * 1000;

// The Graph calls that publish: a post, a video, a comment, a story, a photo
// uploaded published, and a comment automation's private reply.
const FACEBOOK_PUBLISHES =
  /\/(feed|videos|comments|photo_stories|photos|messages)\?|\/video_stories\?upload_phase=finish&/;

// A photo uploaded with published: false, to be attached to a post or a
// story later.
const unpublishedPhoto = (body: unknown) => {
  if (typeof body !== 'string') {
    return false;
  }
  try {
    return JSON.parse(body)?.published === false;
  } catch {
    return false;
  }
};

@Rules(
  [
    "Facebook posts can be text only, or include photos or a video. If it's a story, it must have at least one attachment (photo or video), and each media is published as a separate story. Video posts (not stories) can carry an optional title.",
    'If the content of the post (text, pictures or video) was made with AI, ask the user if they want to mark it as AI, and set made_with_ai to true only when they say yes. When made_with_ai is left out, PostQueen sets it to true for media its own generators made (aiGenerated in mediaListTool); send false only when the user wants that post unlabeled.',
    'made_with_ai applies to text, link, photo and video posts (Facebook adds the label right after publishing, to a video once Facebook has finished processing it, and a post is never failed over it) and to the videos of a story. Facebook documents no AI label for the photos of a story, so it is discarded for those. Never tell the user that a photo story will be marked as AI.',
  ].join(' ')
)
export class FacebookProvider extends SocialAbstract implements SocialProvider {
  identifier = 'facebook';
  analyticsIntervals = [7, 30, 90] as const;
  // Page insights keep two years and allow 90 days per since/until request
  analyticsPreviousPeriod = true;
  category = 'social' as const;
  name = 'Facebook Page';
  isBetweenSteps = true;
  multiAdd = true;
  pageRequiredToPost = true;
  // The channel holds the Page token, which does not expire when it comes
  // from a long-lived user token (Meta's access token guide).
  tokenNeverExpires = true;
  // refreshToken below answers no token: there is nothing to renew with.
  cannotRefreshToken = true;
  scopes = [
    'pages_show_list',
    'business_management',
    'pages_manage_posts',
    'pages_manage_engagement',
    'pages_read_engagement',
    'pages_read_user_content',
    'read_insights',
  ];
  // automations: page webhooks and private replies to comments
  optionalScopes = ['pages_manage_metadata', 'pages_messaging'];
  override maxConcurrentJob = 500; // Facebook has reasonable rate limits
  editor = 'normal' as const;
  aiLabelSetting = 'made_with_ai';
  // Media PostQueen's generators made is labeled unless the person unticks
  // it. The label is an edit after publishing that never fails a post
  // (markAsAiGenerated, for a video once it is processed), or a parameter of
  // the video story finish call.
  aiLabelAutoApply = true;
  maxLength() {
    return 63206;
  }
  dto = FacebookDto;

  override async checkValidity(
    [firstPost]: Array<ValidityMedia[]>,
    settings: any
  ): Promise<string | true> {
    if (settings?.post_type === 'story') {
      if (!firstPost?.length) {
        return 'Story should have at least one media';
      }
      // "A video story can not exceed 60 seconds", and Facebook says so only
      // when it publishes: https://developers.facebook.com/docs/page-stories-api
      return (
        storyVideoTooLong(settings, firstPost, {
          network: 'Facebook',
          maxSeconds: 60,
          instead: 'video post',
        }) || true
      );
    }
    // A video post uploads only the first file, and a photo post would send a
    // video to the photos endpoint, so a mix never publishes as composed.
    if (
      (firstPost?.length ?? 0) > 1 &&
      firstPost?.some((p) => hasExtension(p?.path, 'mp4'))
    ) {
      return 'Facebook posts can have several photos or one video, not both.';
    }
    return true;
  }

  // Upload steps, resent after an unmapped 500: a story video's upload
  // session, and a photo uploaded unpublished, are never shown on their own.
  // https://developers.facebook.com/docs/page-stories-api
  protected override resendsServerError(
    url: string,
    method: string,
    body?: unknown
  ) {
    return (
      method === 'POST' &&
      (/\/video_stories\?upload_phase=start&/.test(url) ||
        (/\/photos\?/.test(url) && unpublishedPhoto(body)))
    );
  }

  override handleErrors(
    body: string,
    status: number,
    request?: FailedRequest
  ):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry';
        value: string;
      }
    | undefined {
    // A security checkpoint arrives as code 190 "Error validating access
    // token" with subcode 459, 464 or 490, but a new token cannot clear it:
    // the user has to log in at facebook.com first.
    if (/"error_subcode":(459|464|490)\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Facebook has put a security check on your account. Log in at facebook.com, complete it, then try again.',
      };
    }

    // Access token validation errors - require re-authentication
    if (body.indexOf('Error validating access token') > -1) {
      return {
        type: 'refresh-token' as const,
        value: 'Please re-authenticate your Facebook account',
      };
    }

    if (body.indexOf('REVOKED_ACCESS_TOKEN') > -1) {
      return {
        type: 'refresh-token' as const,
        value: 'Access token has been revoked, please re-authenticate',
      };
    }

    // The token is valid but belongs to the user, not to the page - the page
    // was never granted to the app, so only reconnecting can fix it
    if (
      body.indexOf(
        'Unpublished posts must be posted to a page as the page itself'
      ) > -1
    ) {
      return {
        type: 'refresh-token' as const,
        value:
          'PostQueen is not authorized to publish as this page, please reconnect the channel',
      };
    }

    if (body.indexOf('(#200)') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Facebook rejected the post due to missing permissions. Make sure your Facebook account has full content access to the Page, then reconnect the channel.',
      };
    }

    if (/\b1366046\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Photos should be smaller than 4 MB and saved as JPG, PNG',
      };
    }

    // code 368 "Temporarily blocked for policies violations" (subcode
    // 1390008): Meta documents it as temporary, "wait and retry the operation"
    if (/\b1390008\b/.test(body)) {
      return {
        type: 'retry' as const,
        value: 'You are posting too fast, please slow down',
      };
    }

    // Content policy violations
    if (/\b1346003\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Content flagged as abusive by Facebook',
      };
    }

    if (/\b1404006\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          "We couldn't post your comment, A security check in facebook required to proceed.",
      };
    }

    // (#324) "Missing or invalid image file". Meta marks it is_transient
    // when Facebook could not fetch the image this time, and the refused
    // request created nothing, so it is sent again, and the line shown once
    // the retries run out does not blame the file.
    if (/\b2069019\b/.test(body)) {
      if (/"is_transient"\s*:\s*true/.test(body)) {
        return {
          type: 'retry' as const,
          value:
            'Facebook could not fetch the image from PostQueen. Please try again in a few minutes.',
        };
      }
      return {
        type: 'bad-body' as const,
        value: 'Invalid file',
      }
    }

    if (/\b1404102\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Content violates Facebook Community Standards',
      };
    }

    // Permission errors
    if (/\b1404078\b/.test(body)) {
      return {
        type: 'refresh-token' as const,
        value: 'Page publishing authorization required, please re-authenticate',
      };
    }

    if (/\b1366051\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'These photos were already posted.',
      };
    }

    if (/\b1609008\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Cannot post Facebook.com links',
      };
    }

    // Parameter validation errors
    if (/\b2061006\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid URL format in post content',
      };
    }

    if (/\b1349125\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value: 'Invalid content format',
      };
    }

    if (/\b1404112\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'For security reasons, your account has limited access to the site for a few days',
      };
    }

    if (body.indexOf('Name parameter too long') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Post content is too long',
      };
    }

    // Service errors - checking specific subcodes first. Facebook may have
    // published the post before it failed, so this is not retried.
    if (/\b(1363047|1609010)\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Facebook had a temporary problem while publishing, and the post may be live anyway. PostQueen did not send it again, so it does not appear twice. Check the Page before posting again.',
      };
    }

    if (/\b4854002\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Confirm your identity before you can publish as this Page. Open the Facebook app on your phone and follow the instructions',
      };
    }
    if (body.indexOf('(#100) No permission to publish the video') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Facebook return: No permission to publish the video',
      };
    }
    if (/"error_subcode":492\b/.test(body)) {
      return {
        type: 'bad-body' as const,
        value:
          'Your Facebook user no longer has a role on this Page. Ask a Page admin to grant you a role, then reconnect the channel',
      };
    }
    if (body.indexOf('must be granted before impersonating') > -1) {
      return {
        type: 'refresh-token' as const,
        value:
          'Facebook Page permissions are missing, please reconnect the channel and allow all permissions',
      };
    }
    if (
      /"error_subcode":33\b/.test(body) &&
      body.indexOf('does not exist') > -1
    ) {
      return {
        type: 'bad-body' as const,
        value:
          'The Facebook Page or post this was targeting no longer exists, please reconnect the channel and schedule again',
      };
    }
    if (body.indexOf('Sorry, something went wrong') > -1) {
      // On a call that publishes, Facebook may have published before the
      // error, so it is not sent again; elsewhere it is asked again.
      if (
        request?.method === 'POST' &&
        !this.resendsServerError(request.url, request.method, request.body) &&
        FACEBOOK_PUBLISHES.test(request.url)
      ) {
        return {
          type: 'bad-body' as const,
          value: /\/messages\?/.test(request.url)
            ? 'Facebook had a problem on its side while sending, and the message may have gone out anyway. PostQueen did not send it again, so it does not appear twice. Check the conversation before answering again.'
            : 'Facebook had a problem on its side while publishing, and the post may be live anyway. PostQueen did not send it again, so it does not appear twice. Check the Page before posting again.',
        };
      }
      return {
        type: 'retry' as const,
        value: 'Facebook is temporarily unavailable, please try again later',
      };
    }

    if (status === 401) {
      return {
        type: 'bad-body' as const,
        value:
          'An unknown error occurred, please try again later or contact support',
      };
    }

    return undefined;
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

  async generateAuthUrl() {
    const state = makeId(6);
    return {
      url:
        `https://www.facebook.com/${META_GRAPH_API_VERSION}/dialog/oauth` +
        `?client_id=${process.env.FACEBOOK_APP_ID}` +
        `&redirect_uri=${encodeURIComponent(
          `${process.env.FRONTEND_URL}/integrations/social/facebook`
        )}` +
        `&state=${state}` +
        `&scope=${requestedScopes(this).join(',')}` +
        // a permission declined once is only asked again with rerequest, so
        // a reconnect can grant what was unticked before
        `&auth_type=rerequest`,
      codeVerifier: makeId(10),
      state,
    };
  }

  async reConnect(
    id: string,
    requiredId: string,
    accessToken: string
  ): Promise<Omit<AuthTokenDetails, 'refreshToken' | 'expiresIn'>> {
    const information = await this.fetchPageInformation(accessToken, {
      page: requiredId,
    });

    return {
      id: information.id,
      name: information.name,
      accessToken: information.access_token,
      picture: information.picture,
      username: information.username,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const getAccessToken = await (
      await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/oauth/access_token` +
          `?client_id=${process.env.FACEBOOK_APP_ID}` +
          `&redirect_uri=${encodeURIComponent(
            `${process.env.FRONTEND_URL}/integrations/social/facebook${
              params.refresh ? `?refresh=${params.refresh}` : ''
            }`
          )}` +
          `&client_secret=${process.env.FACEBOOK_APP_SECRET}` +
          `&code=${params.code}`
      )
    ).json();

    const { access_token } = await (
      await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/oauth/access_token` +
          '?grant_type=fb_exchange_token' +
          `&client_id=${process.env.FACEBOOK_APP_ID}` +
          `&client_secret=${process.env.FACEBOOK_APP_SECRET}` +
          `&fb_exchange_token=${getAccessToken.access_token}&fields=access_token,expires_in`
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
      // The page picked next gets its own internalId; this is the person.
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
  async pages(accessToken: string) {
    const seenIds = new Set<string>();
    const allPages: any[] = [];

    const fetchPaginated = async (startUrl: string) => {
      let nextUrl: string | undefined = startUrl;
      while (nextUrl) {
        const response = await (await fetch(nextUrl)).json();
        if (response.data) {
          for (const page of response.data) {
            if (!seenIds.has(page.id)) {
              seenIds.add(page.id);
              allPages.push(page);
              continue;
            }
            // Another listing of the same page can carry the token the first
            // one did not, as fetchPageInformation finds when it saves it.
            const index = allPages.findIndex((p) => p.id === page.id);
            if (!allPages[index].access_token && page.access_token) {
              allPages[index] = page;
            }
          }
        }
        nextUrl = response.paging?.next;
      }
    };

    // Fetch pages the user explicitly shared during the OAuth dialog
    await fetchPaginated(
      `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/accounts?fields=id,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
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
                `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${business.id}/owned_pages?fields=id,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
              );
            } catch {
              // Continue with other businesses
            }

            try {
              await fetchPaginated(
                `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${business.id}/client_pages?fields=id,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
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

    // The list goes to the browser for the page picker, so it carries what
    // the picker shows and no page token: the picked page's token is read
    // again on the server when it is saved (fetchPageInformation). A page
    // listed without a token was never granted to the app in the Facebook
    // dialog, so no token can be issued for it: the picker shows it as not
    // selectable.
    return allPages.map((page: any) => ({
      id: page.id,
      name: page.name,
      username: page.username,
      picture: page.picture,
      disabledReason: !page.access_token ? ('not_granted' as const) : undefined,
    }));
  }

  async fetchPageInformation(accessToken: string, data: { page: string }) {
    const pageId = data.page;
    const fields = 'id,username,name,access_token,picture.type(large)';
    let foundWithoutToken = false;

    const searchPaginated = async (startUrl: string) => {
      let url: string | undefined = startUrl;
      while (url) {
        const response = await (await fetch(url)).json();
        if (response.data) {
          const page = response.data.find(
            (p: any) => String(p.id) === String(pageId)
          );
          // A page listed through a business the user has no role on comes
          // back without a page token, keep looking for a listing that has one
          if (page && !page.access_token) {
            foundWithoutToken = true;
          } else if (page) {
            return {
              id: page.id,
              name: page.name,
              access_token: page.access_token,
              picture: page.picture?.data?.url || '',
              username: page.username,
            };
          }
        }
        url = response.paging?.next;
      }
      return null;
    };

    // 1. Check /me/accounts
    const fromAccounts = await searchPaginated(
      `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/accounts?fields=${fields}&limit=100&access_token=${accessToken}`
    );
    if (fromAccounts) return fromAccounts;

    // 2. Check Business Manager owned_pages and client_pages
    try {
      let bizUrl:
        | string
        | undefined = `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/businesses?access_token=${accessToken}`;

      while (bizUrl) {
        const bizResponse = await (await fetch(bizUrl)).json();
        if (bizResponse.data) {
          for (const business of bizResponse.data) {
            try {
              const fromOwned = await searchPaginated(
                `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${business.id}/owned_pages?fields=${fields}&limit=100&access_token=${accessToken}`
              );
              if (fromOwned) return fromOwned;
            } catch {
              // Continue with other businesses
            }

            try {
              const fromClient = await searchPaginated(
                `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${business.id}/client_pages?fields=${fields}&limit=100&access_token=${accessToken}`
              );
              if (fromClient) return fromClient;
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

    if (foundWithoutToken) {
      throw new Error(
        'Your Facebook user has no permission to manage this page. Ask a page admin for full content access, then reconnect the channel'
      );
    }

    throw new Error('Page not found in your accounts');
  }

  // Single, read-only status check of a story video - the polling loop that
  // used to live inside post() is now driven by the post workflow.
  private async fbVideoStatus(videoId: string, accessToken: string) {
    const { status } = await (
      await this.fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${videoId}?fields=status&access_token=${accessToken}`,
        undefined,
        '',
        0,
        true
      )
    ).json();

    const videoStatus = status?.video_status || 'in_progress';

    if (videoStatus === 'error') {
      throw new BadBody(
        this.identifier,
        JSON.stringify({ status }),
        '{}',
        'Video processing failed'
      );
    }

    return videoStatus === 'upload_complete' || videoStatus === 'ready';
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<FacebookDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const isStory = firstPost?.settings?.post_type === 'story';

    if (isStory) {
      // Only upload the media here - uploads are invisible until the
      // publish calls, which run one at a time in finalizePost so a failure
      // can never re-publish the stories that already went out.
      const items = [];
      for (const media of firstPost?.media || []) {
        if (hasExtension(media.path, 'mp4')) {
          const { video_id, upload_url } = await (
            await this.fetch(
              `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${id}/video_stories?upload_phase=start&access_token=${accessToken}`,
              {
                method: 'POST',
              },
              'start video story upload'
            )
          ).json();

          await this.fetch(
            upload_url,
            {
              method: 'POST',
              headers: {
                Authorization: `OAuth ${accessToken}`,
                file_url: media.path,
              },
            },
            'upload video story'
          );

          items.push({ kind: 'video', mediaId: video_id });
        } else {
          const { id: photoId } = await (
            await this.fetch(
              `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${id}/photos?access_token=${accessToken}`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  url: media.path,
                  published: false,
                }),
              },
              'upload photo story'
            )
          ).json();

          items.push({ kind: 'photo', mediaId: photoId });
        }
      }

      return [
        {
          id: firstPost.id,
          postId: '',
          releaseURL: '',
          status: 'pending',
          pendingData: {
            postType: 'story',
            items,
            publishedCount: 0,
            lastPostId: '',
            // Read by finalizePost for the videos; a story armed before
            // this field existed has none and goes out unlabeled, as then.
            ...(this.assetBoolean(firstPost?.settings?.made_with_ai)
              ? { madeWithAi: true }
              : {}),
          },
        },
      ];
    }

    return this.postNonStory(id, accessToken, postDetails);
  }

  override async checkPostStatus(
    accessToken: string,
    pendingData: {
      postType: 'story' | 'video';
      items: { kind: 'video' | 'photo'; mediaId: string }[];
      publishedCount: number;
      lastPostId: string;
      attempting?: number | null;
      confirmed?: boolean;
      madeWithAi?: boolean;
      videoId?: string;
      started?: number;
    },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    // A video post that is live already and waits for its AI label
    if (pendingData.postType === 'video') {
      return this.checkAiVideoStatus(accessToken, pendingData);
    }

    // A confirmed publish attempt died without reporting its result: Facebook
    // has no API to ask whether a story was published, so never publish that
    // item again - stop with an explicit warning instead.
    if (pendingData.attempting != null && pendingData.confirmed) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Facebook may have already published part of the story, please check your page before posting again to avoid duplicates'
      );
    }

    // wait for every not-yet-published video to finish processing, photos are
    // ready as soon as they are uploaded
    for (const item of pendingData.items.slice(pendingData.publishedCount)) {
      if (item.kind !== 'video') {
        continue;
      }

      if (!(await this.fbVideoStatus(item.mediaId, accessToken))) {
        return { status: 'pending', pendingData };
      }
    }

    // witness the armed publish so finalizePost knows the attempt is uniquely
    // accounted for before it mutates anything
    if (pendingData.attempting != null && !pendingData.confirmed) {
      return {
        status: 'ready',
        pendingData: { ...pendingData, confirmed: true },
      };
    }

    return { status: 'ready', pendingData };
  }

  override async finalizePost(
    accessToken: string,
    pendingData: {
      postType: 'story' | 'video';
      items: { kind: 'video' | 'photo'; mediaId: string }[];
      publishedCount: number;
      lastPostId: string;
      attempting?: number | null;
      confirmed?: boolean;
      madeWithAi?: boolean;
      videoId?: string;
      started?: number;
    },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    // The video is processed: label its Page post. Nothing is published here.
    // The Page post can appear a little after the video is ready, so without
    // it the workflow checks again while the wait lasts (the edit can be sent
    // again safely).
    if (pendingData.postType === 'video') {
      const labelled = await this.markVideoAsAiGenerated(
        integration.internalId,
        pendingData.videoId!,
        accessToken,
        this.aiVideoWaitLasts(pendingData)
      );
      if (labelled === 'no-post') {
        return { status: 'pending', pendingData };
      }
      return this.videoCompleted(pendingData.videoId!);
    }

    // Publish exactly one story per call, with an arm -> confirm -> publish
    // handshake: the publish only runs after checkPostStatus witnessed the
    // intent, so a run that dies mid-publish is detectable and the item is
    // never published twice.
    if (pendingData.attempting == null || !pendingData.confirmed) {
      return {
        status: 'pending',
        pendingData: {
          ...pendingData,
          attempting: pendingData.publishedCount,
          confirmed: false,
        },
      };
    }

    const item = pendingData.items[pendingData.publishedCount];

    // The finish call of a video story takes is_ai_generated ("optional;
    // defaults to false"); photo_stories documents only the photo, so a photo
    // story goes out unlabeled until Meta documents the field there.
    // https://developers.facebook.com/docs/page-stories-api
    const { post_id: storyPostId } = await (
      await this.fetch(
        item.kind === 'video'
          ? `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${integration.internalId}/video_stories?upload_phase=finish&video_id=${item.mediaId}${
              pendingData.madeWithAi ? '&is_ai_generated=true' : ''
            }&access_token=${accessToken}`
          : `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${integration.internalId}/photo_stories?photo_id=${item.mediaId}&access_token=${accessToken}`,
        {
          method: 'POST',
        },
        item.kind === 'video'
          ? 'finish video story upload'
          : 'publish photo story'
      )
    ).json();

    const publishedCount = pendingData.publishedCount + 1;

    if (publishedCount < pendingData.items.length) {
      return {
        status: 'pending',
        pendingData: {
          ...pendingData,
          publishedCount,
          lastPostId: storyPostId,
          attempting: null,
          confirmed: false,
        },
      };
    }

    return {
      status: 'completed',
      postId: storyPostId,
      releaseURL: `https://www.facebook.com/stories/${storyPostId}`,
    };
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that don't
  // know how to resolve a `pending` response.
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<FacebookDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const [response] = await this.postPending(
      id,
      accessToken,
      postDetails,
      integration
    );

    if (response.status !== 'pending') {
      return [response];
    }

    // A video is live already and only waits for its AI label. The old
    // workflows retry this activity when it outlasts their 10 minutes, which
    // after a long upload and the label's wait would publish it again, so
    // here it goes out unlabelled, as it always did on those workflows.
    if (response.pendingData?.postType === 'video') {
      return [
        {
          id: firstPost.id,
          postId: response.pendingData.videoId,
          releaseURL:
            'https://www.facebook.com/reel/' + response.pendingData.videoId,
          status: 'success',
        },
      ];
    }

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
          'Video processing timed out'
        );
      }

      const check = await this.checkPostStatus(
        accessToken,
        pendingData,
        integration
      );

      if (check.status === 'pending') {
        pendingData = check.pendingData;
        await timer(10000);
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
            releaseURL: result.releaseURL,
            status: 'success',
          },
        ];
      }

      pendingData = result.pendingData;
    }
  }

  // The feed and video publish calls have no AI parameter: Facebook only
  // takes the AI self-disclosure as an edit of the published Page post
  // (v27.0 changelog, which names Page posts only; a video is edited through
  // its Page post, see markVideoAsAiGenerated). The post is live at this
  // point, so never fail (and risk re-publishing) it over the label - a call
  // that stalls would do the same through the activity timeout, hence the
  // deadline.
  private async markAsAiGenerated(postId: string, accessToken: string) {
    try {
      await this.fetch(
        `https://graph.facebook.com/${META_AI_DISCLOSURE_API_VERSION}/${postId}?access_token=${accessToken}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            is_ai_generated: true,
          }),
          signal: AbortSignal.timeout(AI_DISCLOSURE_TIMEOUT),
        },
        'mark as AI generated'
      );
    } catch (err) {
      console.warn('Facebook did not add the AI generated label to the post', {
        postId,
        facebook: (err as any)?.details?.[0]?.json,
        message: (err as any)?.message,
      });
    }
  }

  private videoCompleted(videoId: string): PendingCheckResponse {
    return {
      status: 'completed',
      postId: videoId,
      releaseURL: 'https://www.facebook.com/reel/' + videoId,
    };
  }

  // A labelled video post is live already, and Facebook refuses the label
  // until the video finished processing. This never fails the post or leaves
  // it unconfirmed: a failed check is tried again on the next one, and
  // without a verdict in time (or when processing failed) the post completes
  // unlabelled.
  private async checkAiVideoStatus(
    accessToken: string,
    pendingData: { videoId?: string; started?: number }
  ): Promise<PendingCheckResponse> {
    try {
      const { status } = await (
        await this.fetch(
          `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${pendingData.videoId}?fields=status&access_token=${accessToken}`,
          {
            signal: AbortSignal.timeout(AI_DISCLOSURE_TIMEOUT),
          },
          '',
          0,
          true
        )
      ).json();

      if (status?.video_status === 'ready') {
        return { status: 'ready', pendingData };
      }

      if (status?.video_status === 'error') {
        return this.videoCompleted(pendingData.videoId!);
      }
    } catch (err) {
      // tried again on the next check
    }

    if (!this.aiVideoWaitLasts(pendingData)) {
      console.warn('Facebook did not add the AI generated label to the post', {
        postId: pendingData.videoId,
        message: 'The video was not ready in time',
      });
      return this.videoCompleted(pendingData.videoId!);
    }

    return { status: 'pending', pendingData };
  }

  private aiVideoWaitLasts(pendingData: { started?: number }) {
    return (
      !!pendingData.started && Date.now() - pendingData.started <= AI_VIDEO_WAIT
    );
  }

  // Facebook shows the label on a video only when the edit goes to the
  // video's Page post: an edit of the video id is accepted and does nothing.
  // 'no-post' when the Page post is not there yet and `canWait`: the caller
  // asks again later instead of leaving the video unlabelled.
  private async markVideoAsAiGenerated(
    pageId: string,
    videoId: string,
    accessToken: string,
    canWait = false
  ): Promise<'done' | 'no-post'> {
    try {
      const { post_id } = await (
        await this.fetch(
          `https://graph.facebook.com/${META_AI_DISCLOSURE_API_VERSION}/${videoId}?fields=post_id&access_token=${accessToken}`,
          {
            signal: AbortSignal.timeout(AI_DISCLOSURE_TIMEOUT),
          },
          'read video post id'
        )
      ).json();

      if (!post_id) {
        if (canWait) {
          return 'no-post';
        }
        throw new Error('Facebook returned no post id for the video');
      }

      await this.markAsAiGenerated(`${pageId}_${post_id}`, accessToken);
    } catch (err) {
      console.warn('Facebook did not add the AI generated label to the post', {
        postId: videoId,
        facebook: (err as any)?.details?.[0]?.json,
        message: (err as any)?.message,
      });
    }
    return 'done';
  }

  private async postNonStory(
    id: string,
    accessToken: string,
    postDetails: PostDetails<FacebookDto>[]
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;

    let finalId = '';
    let finalUrl = '';
    if (hasExtension(firstPost?.media?.[0]?.path, 'mp4')) {
      const {
        id: videoId,
        permalink_url,
        ...all
      } = await (
        await this.fetch(
          `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${id}/videos?access_token=${accessToken}&fields=id,permalink_url`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              file_url: firstPost?.media?.[0]?.path!,
              description: firstPost.message,
              ...(firstPost?.settings?.title
                ? { title: firstPost.settings.title }
                : {}),
              published: true,
            }),
          },
          'upload mp4'
        )
      ).json();

      finalUrl = 'https://www.facebook.com/reel/' + videoId;
      finalId = videoId;

      // The video is live. Its label waits until Facebook has processed it,
      // which checkPostStatus polls for; finalizePost then labels it.
      if (this.assetBoolean(firstPost?.settings?.made_with_ai)) {
        return [
          {
            id: firstPost.id,
            postId: '',
            releaseURL: '',
            status: 'pending',
            pendingData: {
              postType: 'video',
              videoId,
              started: Date.now(),
            },
          },
        ];
      }
    } else {
      const uploadPhotos = !firstPost?.media?.length
        ? []
        : await Promise.all(
            firstPost.media.map(async (media) => {
              const { id: photoId } = await (
                await this.fetch(
                  `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${id}/photos?access_token=${accessToken}`,
                  {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify({
                      url: media.path,
                      published: false,
                    }),
                  },
                  'upload images slides'
                )
              ).json();

              return { media_fbid: photoId };
            })
          );

      // Background presets are only valid on text-only posts (no media) and
      // Facebook caps them at ~130 chars, so we only attach the preset when it
      // can apply.
      const presetId =
        !uploadPhotos?.length &&
        firstPost?.settings?.text_format_preset_id &&
        (firstPost.message?.length || 0) <= FACEBOOK_PRESET_MAX_CHARS
          ? firstPost.settings.text_format_preset_id
          : undefined;

      const publishFeed = async (withPreset: boolean) =>
        (
          await this.fetch(
            `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${id}/feed?access_token=${accessToken}&fields=id,permalink_url`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                ...(uploadPhotos?.length
                  ? { attached_media: uploadPhotos }
                  : {}),
                // Sent with photos too, as upstream sends it (owner,
                // 2026-12-09); the background preset stays text-only.
                ...(firstPost?.settings?.url
                  ? { link: firstPost.settings.url }
                  : {}),
                ...(withPreset && presetId
                  ? { text_format_preset_id: presetId }
                  : {}),
                message: firstPost.message,
                published: true,
              }),
            },
            'finalize upload'
          )
        ).json();

      // Facebook exposes no official preset list and adds/retires backgrounds
      // over time, so a stale text_format_preset_id can make FB reject the whole
      // post. Observed Graph API responses for a bad preset:
      //   - malformed id  -> HTTP 400, code 100, message names
      //                      "text_format_preset_id" explicitly
      //   - retired numeric id -> HTTP 500, code 1, generic "unknown error"
      //     (our fetch() retries 500s and then reports it with the body stripped)
      // So retry once without the preset on an explicit preset error or a
      // generic/unknown failure, but never on a recognized auth/token error
      // (dropping the background can't fix that). A retry that only succeeds once
      // the preset is removed confirms the preset was the cause.
      const isPresetRejection = (err: any): boolean => {
        const detail = `${err?.details?.[0]?.json ?? ''} ${err?.message ?? ''}`;
        if (
          /access token|re-authenticate|revoked|"code":\s*190\b/i.test(detail)
        ) {
          return false;
        }
        return (
          /text_format_preset_id/i.test(detail) ||
          /"code":\s*1\b/.test(detail) ||
          String(err?.message) === 'Unknown Error'
        );
      };

      let feedResult: any;
      try {
        feedResult = await publishFeed(!!presetId);
      } catch (err) {
        if (!presetId || !isPresetRejection(err)) {
          throw err;
        }
        // Surface the (recovered) rejection in the logs, since the fallback
        // below makes the activity succeed and Facebook's error would otherwise
        // be swallowed silently.
        console.warn(
          'Facebook rejected text_format_preset_id — dropping the background and publishing as plain text',
          {
            preset: presetId,
            facebook: (err as any)?.details?.[0]?.json,
            message: (err as any)?.message,
          }
        );
        feedResult = await publishFeed(false);
      }

      const { id: postId, permalink_url, ...all } = feedResult;

      finalUrl = permalink_url;
      finalId = postId;

      if (this.assetBoolean(firstPost?.settings?.made_with_ai)) {
        await this.markAsAiGenerated(postId, accessToken);
      }
    }

    return [
      {
        id: firstPost.id,
        postId: finalId,
        releaseURL: finalUrl,
        status: 'success',
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<FacebookDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const replyToId = lastCommentId || postId;

    const data = await (
      await this.fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${replyToId}/comments?access_token=${accessToken}&fields=id,permalink_url`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            ...(commentPost.media?.length
              ? { attachment_url: commentPost.media[0].path }
              : {}),
            message: commentPost.message,
          }),
        },
        'add comment'
      )
    ).json();

    return [
      {
        id: commentPost.id,
        postId: data.id,
        releaseURL: data.permalink_url,
        status: 'success',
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

    // Reach/impression metrics (page_impressions_unique, page_posts_impressions_unique,
    // page_video_views) were deprecated by Meta on 2026-06-15 and now return an
    // "invalid metric" error. They are replaced by the Media Views metrics, which
    // require Graph API v23.0+:
    //   - page_total_media_view_unique: total unique views on the page's media (reach)
    //   - page_media_view: total media views, broken down between paid and organic
    const response = await fetch(
      `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${id}/insights?metric=page_total_media_view_unique,page_media_view,page_post_engagements,page_daily_follows&access_token=${accessToken}&period=day&since=${since}&until=${until}`
    );
    const json = await response.json();
    this.throwIfCannotFetch(json, response.status);
    const { data, error } = json;

    // Throw so checkAnalytics doesn't cache the empty result for an hour.
    if (error) {
      console.warn('Facebook page insights returned an error:', { id, error });
      throw new Error(error.message);
    }

    // page_media_view returns paid/organic breakdowns as an object; sum them to
    // keep the single-total UI working.
    const sumValue = (value: any): number => {
      if (value && typeof value === 'object') {
        return Object.values(value as Record<string, number>).reduce(
          (sum: number, v: number) => sum + (Number(v) || 0),
          0
        );
      }
      return Number(value) || 0;
    };

    return (
      data?.map((d: any) => ({
        // page_total_media_view_unique counts unique viewers per day, so a
        // sum of days counts the same person again each day; it is shown as
        // the daily average. page_daily_follows is the follows won each day.
        label:
          d.name === 'page_total_media_view_unique'
            ? 'Average Daily Reach'
            : d.name === 'page_post_engagements'
            ? 'Posts Engagement'
            : d.name === 'page_daily_follows'
            ? 'New Followers'
            : 'Media views',
        ...(d.name === 'page_total_media_view_unique'
          ? { average: true, unit: 'count' as const }
          : {}),
        percentageChange: 5,
        data: (d?.values || []).map((v: any) => ({
          total: sumValue(v.value),
          date: dayjs(v.end_time).format('YYYY-MM-DD'),
        })),
      })) || []
    );
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    // The stored id (releaseId) shape depends on the post type set in post():
    //   - feed post  -> `{pageid}_{postid}` (contains `_`), has an `insights` edge
    //   - reel/video -> bare numeric video id, NO `insights` edge (only `video_insights`)
    //   - story      -> bare story id, no usable insights via this path
    // There is no separate stored type, so id shape is the discriminator. Calling
    // `/{videoId}/insights` on a video/story node returns
    // `(#100) Tried accessing nonexisting field (insights)`, which is what surfaced
    // in prod as "Error fetching Facebook post analytics: ApplicationFailure". Route
    // bare ids to the video-only edge instead.
    if (!postId.includes('_')) {
      return this.videoPostAnalytics(accessToken, postId, today);
    }

    try {
      // Fetch post insights from Facebook Graph API.
      // post_impressions_unique was deprecated by Meta on 2026-06-15; it is replaced
      // by post_total_media_view_unique (unique media views = reach), available on
      // Graph API v23.0+. Engagement metrics below are unaffected.
      const { data } = await (
        await fetch(
          `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${postId}/insights?metric=${FACEBOOK_POST_METRICS}&access_token=${accessToken}`
        )
      ).json();

      if (!data || data.length === 0) {
        return [];
      }

      const result: AnalyticsData[] = [];

      for (const metric of data) {
        // post_total_media_view_unique also answers with a `day` row after
        // its lifetime one; only the lifetime row is the post's total.
        if (metric.period && metric.period !== 'lifetime') continue;
        const value = metric.values?.[0]?.value;
        if (value === undefined) continue;

        let label = '';
        let total = '';
        let breakdowns: AnalyticsBreakdown[] = [];

        switch (metric.name) {
          case 'post_total_media_view_unique':
            label = 'Impressions';
            total = String(value);
            break;
          case 'post_clicks':
            label = 'Clicks';
            total = String(value);
            break;
          case 'post_clicks_by_type':
            // This returns an object with click types
            if (typeof value === 'object') {
              const totalClicks = Object.values(
                value as Record<string, number>
              ).reduce((sum: number, v: number) => sum + v, 0);
              label = 'Clicks by Type';
              total = String(totalClicks);
              breakdowns = this.toBreakdown('Click type', value, clickNames);
            }
            break;
          case 'post_reactions_by_type_total':
            // This returns an object with reaction types
            if (typeof value === 'object') {
              const totalReactions = Object.values(
                value as Record<string, number>
              ).reduce((sum: number, v: number) => sum + v, 0);
              label = 'Reactions';
              total = String(totalReactions);
              breakdowns = this.toBreakdown('Reaction', value, reactionNames);
            }
            break;
        }

        if (label) {
          result.push({
            label,
            percentageChange: 0,
            ...(breakdowns.length ? { breakdowns } : {}),
            data: [{ total, date: today }],
          });
        }
      }

      return result;
    } catch (err) {
      console.error('Error fetching Facebook post analytics:', err);
      return [];
    }
  }

  // A Page story has no insights at all: its bare id answers video_insights
  // with "nonexisting field" while the story is live and after it expires
  // (measured 2026-10-09), so the sync does not ask for one.
  postMetricsAvailable(post: {
    settings: Record<string, any>;
    publishDate: Date;
  }): boolean {
    return post.settings?.post_type !== 'story';
  }

  async postsAnalytics(
    integrationId: string,
    accessToken: string,
    platformPostIds: string[]
  ): Promise<NormalizedPostMetrics[]> {
    const rows: NormalizedPostMetrics[] = [];

    for (const postId of platformPostIds) {
      try {
        // A bare id is a reel, video or story, which has no `insights` edge
        // (see postAnalytics). Stories have no video_insights either, so that
        // one error stays quiet instead of being logged on every sync.
        if (!postId.includes('_')) {
          const response = await fetch(
            `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${postId}/video_insights?metric=${FACEBOOK_VIDEO_METRICS}&access_token=${accessToken}`
          );
          const json = await response.text();
          const { data, error } = JSON.parse(json || '{}');
          if (error && !/nonexisting field/i.test(error.message || '')) {
            // A dead token must still flag the channel, as this.fetch does on
            // the feed path below, even for a channel that only posts reels.
            const handled = this.handleErrors(json, response.status);
            if (handled?.type === 'refresh-token') {
              throw new RefreshToken(
                this.identifier,
                json,
                {} as BodyInit,
                handled.value
              );
            }
            console.warn('Facebook video_insights returned an error:', {
              postId,
              error,
            });
          }
          if (data?.length) {
            rows.push(mapFacebookVideoInsights(postId, data));
          }
          continue;
        }

        const response = await this.fetch(
          `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${postId}/insights?metric=${FACEBOOK_POST_METRICS}&access_token=${accessToken}`,
          {},
          this.identifier
        );
        const { data } = await (
          response
        ).json();
        if (!data || data.length === 0) {
          continue;
        }
        rows.push(mapFacebookPostInsights(postId, data));
      } catch (err) {
        if (err instanceof RefreshToken || err instanceof Disconnect) {
          throw err;
        }
        console.error('Error fetching Facebook posts analytics:', err);
      }
    }

    return rows;
  }

  // Video/reel posts store a bare video id whose node has no `insights` edge; their
  // analytics live on the `/{videoId}/video_insights` edge instead. Story posts also
  // store a bare id but have no usable insights here — the video_insights call comes
  // back with an `error` (or empty data), which we swallow to an empty result so a
  // single story/video can't break the statistics page.
  private async videoPostAnalytics(
    accessToken: string,
    videoId: string,
    today: string
  ): Promise<AnalyticsData[]> {
    try {
      // The same metrics the sync reads (FACEBOOK_VIDEO_METRICS):
      //   - total_video_views: 3s+ (or full, if shorter) plays of a plain video
      //   - total_video_reactions_by_type_total: reactions object, keyed by type
      //   - fb_reels_total_plays: plays of a reel, including replays
      //   - post_video_likes_by_reaction_type: reactions object, keyed by type
      //   - post_video_social_actions: comments/shares object, keyed by type
      // Use plain fetch (not this.fetch) so a `(#100) nonexisting field` / story
      // response doesn't throw an ApplicationFailure — we want a quiet `[]` instead.
      const { data, error } = await (
        await fetch(
          `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${videoId}/video_insights?metric=${FACEBOOK_VIDEO_METRICS}&access_token=${accessToken}`
        )
      ).json();

      // Stories (and videos without this edge) come back with an error / no data —
      // return an empty result quietly rather than logging a scary error. But a
      // `nonexisting field (video_insights)` is the only "expected" error here; any
      // other error (bad metric name, token, permissions) means the fix is silently
      // returning empty when it shouldn't be, so surface it as a warning (not a throw,
      // not a scary error) so it's diagnosable without breaking the statistics page.
      if (error || !data || data.length === 0) {
        if (error && !/nonexisting field/i.test(error.message || '')) {
          console.warn('Facebook video_insights returned an error:', {
            videoId,
            error,
          });
        }
        return [];
      }

      const result: AnalyticsData[] = [];

      for (const metric of data) {
        // Only the lifetime row is the video's total, as on the feed path.
        if (metric.period && metric.period !== 'lifetime') continue;
        const value = metric.values?.[0]?.value;
        if (value === undefined) continue;

        let label = '';
        let total = '';
        let breakdowns: AnalyticsBreakdown[] = [];

        switch (metric.name) {
          case 'total_video_views':
            label = 'Views';
            total = String(value);
            break;
          case 'fb_reels_total_plays':
            label = 'Plays';
            total = String(value);
            break;
          case 'total_video_reactions_by_type_total':
          case 'post_video_likes_by_reaction_type':
            // This returns an object with reaction types
            if (typeof value === 'object') {
              const totalReactions = Object.values(
                value as Record<string, number>
              ).reduce((sum: number, v: number) => sum + v, 0);
              label = 'Reactions';
              total = String(totalReactions);
              breakdowns = this.toBreakdown('Reaction', value, reactionNames);
            }
            break;
          case 'post_video_social_actions':
            // This returns an object with action types (comments, shares)
            if (typeof value === 'object') {
              const totalActions = Object.values(
                value as Record<string, number>
              ).reduce((sum: number, v: number) => sum + v, 0);
              label = 'Engagement';
              total = String(totalActions);
              breakdowns = this.toBreakdown('Action', value);
            }
            break;
        }

        if (label) {
          result.push({
            label,
            percentageChange: 0,
            ...(breakdowns.length ? { breakdowns } : {}),
            data: [{ total, date: today }],
          });
        }
      }

      return result;
    } catch (err) {
      console.error('Error fetching Facebook video post analytics:', err);
      return [];
    }
  }

  // Meta automation helpers, shared with the Instagram providers

  // Meta webhooks (Facebook Pages and both Instagram flavors): GET is the
  // subscription handshake, POST is signed with the app secret over the raw body
  static async metaWebhookVerification(
    request: AutomationWebhookRequest,
    secret?: string
  ): Promise<string | boolean> {
    if (request.method === 'GET') {
      return request.query['hub.mode'] === 'subscribe' &&
        automationWebhooksEnabled() &&
        request.query['hub.verify_token'] ===
          process.env.AUTOMATIONS_VERIFY_TOKEN
        ? String(request.query['hub.challenge'] || '')
        : false;
    }

    const signature = String(request.headers['x-hub-signature-256'] || '');
    if (!signature || !request.rawBody || !secret) {
      return false;
    }

    const expected = Buffer.from(
      'sha256=' +
        createHmac('sha256', secret).update(request.rawBody).digest('hex')
    );
    const received = Buffer.from(signature);
    return (
      received.length === expected.length && timingSafeEqual(received, expected)
    );
  }

  // Meta ids are numbers, page posts and comments join two with "_". Anything
  // else in a webhook is never put in a Graph API url.
  static isMetaId(value: any) {
    return /^\d{1,40}(_\d{1,40}){0,2}$/.test(String(value ?? ''));
  }

  // The direct messages of a Meta webhook delivery, the same shape on
  // Messenger and Instagram. Echoes are the messages the account sent itself.
  static metaMessageEvents(payload: any): AutomationEvent[] {
    return (payload?.entry || []).flatMap((entry: any) =>
      (entry?.messaging || [])
        .filter(
          (messaging: any) =>
            !!messaging?.message?.text &&
            !messaging?.message?.is_echo &&
            FacebookProvider.isMetaId(entry?.id) &&
            FacebookProvider.isMetaId(messaging?.sender?.id) &&
            String(messaging.sender.id) !== String(entry.id)
        )
        .map(
          (messaging: any): AutomationEvent => ({
            type: 'message',
            accountId: String(entry.id),
            senderId: String(messaging.sender.id),
            text: String(messaging.message.text),
          })
        )
    );
  }

  // Subscribes an account to the app's webhooks. On a Facebook Page the
  // Facebook and the Instagram channel of it can need other fields, the list
  // Meta has is read first and only extended. Instagram Login has no such read
  // and its fields are the app's, they are set as they are.
  static async metaSubscribe(
    fetcher: (
      url: string,
      options: RequestInit,
      identifier: string
    ) => Promise<Response>,
    host: string,
    token: string,
    appId: string | undefined,
    fields: string[],
    merge = true
  ) {
    const post = (all: string[]) =>
      fetcher(
        `https://${host}/${META_GRAPH_API_VERSION}/me/subscribed_apps?subscribed_fields=${all.join(
          ','
        )}&access_token=${token}`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(60000),
        },
        'subscribe automations'
      );

    if (!merge) {
      await post(fields);
      return;
    }

    // The Facebook and the Instagram channel of a page can subscribe at the
    // same moment and each post what it read: the fields are read again after
    // the post and the missing ones added, both end with all of them. A failed
    // read throws, posting only the new fields would remove the other ones.
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data } = await (
        await fetcher(
          `https://${host}/${META_GRAPH_API_VERSION}/me/subscribed_apps?access_token=${token}`,
          { signal: AbortSignal.timeout(60000) },
          'subscribed automations'
        )
      ).json();
      const app =
        (data || []).find((p: any) => !!appId && String(p?.id) === appId) ||
        ((data || []).length === 1 && !data[0]?.id ? data[0] : undefined);
      const current: string[] = app?.subscribed_fields || [];
      if (fields.every((field) => current.includes(field))) {
        return;
      }

      await post([...new Set([...current, ...fields])]);
      await timer(500 + Math.floor(Math.random() * 1000));
    }
  }

  // The permissions a Meta token (a page's or a user's) has now, read with
  // the app's own token: undefined when Meta can't tell (an expired token),
  // and for a token of another app. Upstream 3349231e4 + 6b1c05cf6.
  // https://developers.facebook.com/docs/graph-api/reference/debug_token/
  static async metaGrantedScopes(token: string): Promise<string[] | undefined> {
    if (
      !token ||
      !process.env.FACEBOOK_APP_ID ||
      !process.env.FACEBOOK_APP_SECRET
    ) {
      return undefined;
    }

    const { data } = await (
      await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/debug_token` +
          `?input_token=${encodeURIComponent(token)}` +
          `&access_token=${encodeURIComponent(
            `${process.env.FACEBOOK_APP_ID}|${process.env.FACEBOOK_APP_SECRET}`
          )}`,
        { signal: AbortSignal.timeout(30000) }
      )
    )
      .json()
      .catch(() => ({}));

    return data?.is_valid &&
      String(data?.app_id) === process.env.FACEBOOK_APP_ID &&
      Array.isArray(data?.scopes)
      ? data.scopes.map((scope: any) => String(scope))
      : undefined;
  }

  // The comment a webhook named, read back with the channel's own token. Only
  // a clear answer stops the automation: the platform doesn't know the
  // comment, or it is another person's, on another post, or older than the 7
  // days a private reply allows. Anything else (a permission, a timeout) lets
  // it run.
  static async metaCommentExists(
    url: string,
    comment: { senderId: string; postId: string },
    fields: { from: string; post?: string; time: string }
  ) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30000),
      });
      const json = await response.json().catch(() => ({}));
      if (!response.ok) {
        // (#100) the object does not exist, was deleted or can't be read
        return json?.error?.code !== 100;
      }

      const from = json?.[fields.from]?.id;
      if (from && String(from) !== String(comment.senderId)) {
        return false;
      }

      const post = fields.post ? json?.[fields.post]?.id : undefined;
      if (post && String(post) !== String(comment.postId)) {
        return false;
      }

      const time = json?.[fields.time];
      if (time && Date.now() - new Date(time).getTime() > 7 * 24 * 3600000) {
        return false;
      }

      return true;
    } catch (err) {
      return true;
    }
  }

  async automationVerification(request: AutomationWebhookRequest) {
    return FacebookProvider.metaWebhookVerification(
      request,
      process.env.FACEBOOK_APP_SECRET
    );
  }

  automationEvents(payload: any): AutomationEvent[] {
    const comments = (payload?.entry || []).flatMap((entry: any) =>
      (entry?.changes || [])
        .filter((change: any) => {
          const value = change?.value;
          return (
            change?.field === 'feed' &&
            value?.item === 'comment' &&
            value?.verb === 'add' &&
            FacebookProvider.isMetaId(entry?.id) &&
            FacebookProvider.isMetaId(value?.comment_id) &&
            FacebookProvider.isMetaId(value?.post_id) &&
            // top level comments only, the parent of a reply is a comment
            (!value?.parent_id || value.parent_id === value.post_id) &&
            // the person is needed to answer them once
            FacebookProvider.isMetaId(value?.from?.id) &&
            // a comment the page hid
            !value?.is_hidden &&
            // never the page itself, its own replies would trigger it again
            String(value?.from?.id || '') !== String(entry.id)
          );
        })
        .map((change: any): AutomationEvent => {
          const value = change.value;
          const postId = String(value.post_id);
          return {
            type: 'comment',
            accountId: String(entry.id),
            // posts are stored as {page}_{post}, videos with the bare id
            postIds: [postId, postId.split('_').pop()!],
            commentId: String(value.comment_id),
            senderId: String(value.from.id),
            senderName: value.from?.name,
            text: String(value.message || ''),
          };
        })
    );

    return [...comments, ...FacebookProvider.metaMessageEvents(payload)];
  }

  async grantedScopes(integration: Integration) {
    return FacebookProvider.metaGrantedScopes(integration.token);
  }

  async subscribeToAutomations(integration: Integration) {
    const subscribe = (fields: string[]) =>
      FacebookProvider.metaSubscribe(
        this.fetch.bind(this),
        'graph.facebook.com',
        integration.token,
        process.env.FACEBOOK_APP_ID,
        fields
      );

    // messages needs pages_messaging: only when the platform refused the
    // subscription itself, the comments are subscribed without them
    await subscribe(['feed', 'messages']).catch((err) =>
      err?.details?.[0]?.identifier === 'subscribe automations'
        ? subscribe(['feed'])
        : Promise.reject(err)
    );
  }

  async automationCommentExists(
    integration: Integration,
    comment: AutomationComment
  ) {
    return FacebookProvider.metaCommentExists(
      `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${encodeURIComponent(
        comment.id
      )}?fields=from,created_time&access_token=${integration.token}`,
      comment,
      { from: 'from', time: 'created_time' }
    );
  }

  @AutomationAction({
    type: 'reply',
    title: 'Reply to the comment',
    description: 'A public reply under the comment',
    scopes: ['pages_manage_engagement', 'pages_manage_metadata'],
    maxLength: 8000,
    linksClickable: true,
  })
  async automationReply(
    integration: Integration,
    comment: AutomationComment,
    message: string
  ) {
    const { id } = await (
      await this.fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${encodeURIComponent(
          comment.id
        )}/comments?access_token=${integration.token}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ message }),
          signal: AbortSignal.timeout(60000),
        },
        'automation reply'
      )
    ).json();

    return { id };
  }

  @AutomationAction({
    type: 'dm',
    title: 'Send a private message',
    description: 'A Messenger message to the person who commented',
    scopes: ['pages_messaging', 'pages_manage_metadata'],
    maxLength: 2000,
    linksClickable: true,
  })
  async automationDm(
    integration: Integration,
    comment: AutomationComment,
    message: string
  ) {
    // a private reply: one per comment, within 7 days of it
    const { message_id, recipient_id } = await (
      await this.fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/me/messages?access_token=${integration.token}`,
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
