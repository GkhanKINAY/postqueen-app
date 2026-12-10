import { TweetV2, TwitterApi } from 'twitter-api-v2';
import { createHmac, randomBytes } from 'crypto';
import { parseFragment } from 'parse5';
import {
  AnalyticsData,
  AuthTokenDetails,
  CreditOperation,
  NormalizedPostMetrics,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  mapXPublicMetrics,
  sumXPublicMetrics,
} from '@gitroom/nestjs-libraries/integrations/social/post-metrics.map';
import { lookup } from 'mime-types';
import sharp from 'sharp';
import { setHeartbeatDetails } from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import {
  BadBody,
  Disconnect,
  FailedRequest,
  platformMessage,
  RefreshToken,
  RefreshUnavailable,
  retryWait,
  SocialAbstract,
  stripQuery,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { Plug } from '@gitroom/helpers/decorators/plug.decorator';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { timer } from '@gitroom/helpers/utils/timer';
import dayjs from 'dayjs';
import { chunk, uniqBy } from 'lodash';
// @ts-ignore
import twitter from 'twitter-text';
import {
  hasHtmlTag,
  plugPostText,
  stripHtmlValidation,
} from '@gitroom/helpers/utils/strip.html.validation';
import { stripLinks as removeLinks } from '@gitroom/helpers/utils/strip.links';
import {
  CreditPricing,
  X_CREDIT_COSTS,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { XDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/x.dto';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { upgradeProfileImageUrl } from '@gitroom/nestjs-libraries/integrations/upgrade.profile.image.url';
import { isAllowedUploadPath } from '@gitroom/helpers/utils/valid.url.path';
import { DashboardFunction } from '@gitroom/nestjs-libraries/integrations/dashboard.function.decorator';

// Travels through the workflow history between postPending, checkPostStatus
// and finalizePost - keep it small JSON (media ids and the tweet content).
type XPendingData = {
  message: string;
  settings: {
    who_can_reply_post?:
      'everyone' | 'following' | 'mentionedUsers' | 'subscribers' | 'verified';
    community?: string;
    made_with_ai?: boolean;
    paid_partnership?: boolean;
    post_type?: 'post' | 'article';
    article_title?: string;
    article_status?: 'draft' | 'published';
  };
  mediaIds: string[];
  // Article cover selected in the settings, uploaded separately from the post
  // media (which is embedded in the article body).
  coverMediaId?: string;
  // Pictures placed inside the article body, by their src.
  inlineMediaIds?: Record<string, string>;
  // Media still transcoding on X's side, waiting for STATUS = succeeded.
  processingIds: string[];
  // Arm -> confirm -> publish handshake (same as the Facebook story flow):
  // finalizePost arms without mutating, checkPostStatus witnesses, and only a
  // witnessed attempt runs the create - so a create that dies with an unknown
  // outcome is detected instead of run again (X has no idempotency key).
  attempting?: boolean;
  confirmed?: boolean;
};

// The most posts one analytics Refresh reads on X: the latest 100 of the
// 7-day window (analyticsLookbackDays), one timeline page of X's largest
// max_results. X bills every post a read returns and the credits balance
// pays for it, so this is far fewer than upstream's 32 pages (owner,
// 2026-12-09).
export const X_ANALYTICS_MAX_POSTS = 100;

// Shown before scheduling and again if X refuses the post at publish time.
const CASHTAG_LIMIT =
  'X allows only one cashtag (like $TSLA) per post sent through its API. Remove the others.';

// The OAuth 2.0 client of the same X app (a Web App, which is a confidential
// client). With it, channels connect with OAuth 2.0 and the ones still on
// OAuth 1.0a are exchanged; without it, everything stays on OAuth 1.0a as
// before. X stops taking OAuth 1.0a on 2027-03-31, and apps created now
// cannot use it at all
// (https://docs.x.com/fundamentals/authentication/oauth-2-0/oauth-1-0a-token-exchange).
const xOAuth2Client = () =>
  process.env.X_CLIENT_ID && process.env.X_CLIENT_SECRET
    ? {
        clientId: process.env.X_CLIENT_ID,
        clientSecret: process.env.X_CLIENT_SECRET,
      }
    : undefined;

const X_OAUTH2_TOKEN_URL = 'https://api.x.com/2/oauth2/token';
const X_OAUTH2_TIMEOUT_MS = 30 * 1000;
const X_OAUTH2_RETRY_MAX_MS = 5 * 1000;

type XOAuth2Token = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scopes: string[];
};

@Rules(
  `X can have maximum 4 pictures, or maximum one video, it can also be without attachments, it can also be published as a long-form article (draft or published) when post_type is set to article, in an article pictures go inside the content as <img src="..."> where they should appear (the src must be a picture from the media library, upload it with uploadFromUrlTool first). When made_with_ai is left out, PostQueen sets it to true for media its own generators made (aiGenerated in mediaListTool); send false only when the user wants that post unlabeled. X forbids the same text on more than one account, so when a post goes to several X channels each one needs its own wording, or it is refused. ${
    process.env.STRIP_LINKS_FROM_X_POSTS
      ? 'do not add links, they will be stripped from the post'
      : ''
  }`,
)
export class XProvider extends SocialAbstract implements SocialProvider {
  identifier = 'x';
  category = 'social' as const;
  name = 'X';
  trialLocked = true;
  isBetweenSteps = false;
  // What an OAuth 2.0 connect asks for, each for what this provider calls
  // (https://docs.x.com/fundamentals/authentication/guides/v2-authentication-mapping):
  // tweet.read + users.read for every read (users/me, users/by/username, a
  // post's or the timeline's metrics, the plugs' like count), tweet.write for
  // posts, replies, reposts and articles
  // (https://docs.x.com/x-api/articles/introduction), media.write for the
  // upload, its status and the alt text (POST /2/media/metadata), and
  // offline.access for the refresh token. OAuth 1.0a channels have no
  // scopes, the app's permission applies.
  scopes = [
    'tweet.read',
    'tweet.write',
    'users.read',
    'media.write',
    'offline.access',
  ];
  // Every channel of one X account shares its OAuth 2.0 tokens: X keeps one
  // live grant per user per app, and a renewal replaces the refresh token,
  // so a connect or a renewal in one workspace is copied to the others.
  oneTimeToken = true;
  // A token refused on the create (finalizePost) means nothing was
  // published: it is renewed and the create runs again. An OAuth 2.0 token
  // lasts two hours, so this is how most posts meet it.
  refreshRepeat = true;
  // postPending only uploads the media: the post is created by finalizePost.
  pendingBeforeCreate = true;
  // X bills every post read (once per post per UTC day), so analytics
  // covers the last week and is read only when someone presses Refresh.
  analyticsIntervals = [7] as const;
  analyticsDisabled = () => !!process.env.DISABLE_X_ANALYTICS;
  analyticsLookbackDays = 7;
  analyticsMaxPosts = X_ANALYTICS_MAX_POSTS;
  analyticsManualOnly = true;

  // X bills every call (see X_CREDIT_COSTS). A post is priced by the text
  // that reaches X, so a link this instance strips is not a link post, and
  // an article by its body.
  creditCost(op: CreditOperation, creditPricing: CreditPricing) {
    const costs = X_CREDIT_COSTS[creditPricing];
    switch (op.type) {
      case 'publish': {
        const article = op.index === 0 && op.settings?.post_type === 'article';
        // An article's pictures are uploads, not links in its text.
        const text = article
          ? op.message.replace(/<img\b[^<>]*>/gi, '')
          : this.toTweetText(op.message);
        return this.hasXLink(text, op.index === 0 ? op.settings : undefined)
          ? costs.postWithLink
          : costs.post;
      }
      case 'function':
        // Both read one user. The other methods the app calls cost nothing.
        return ['mention', 'subscriptionInfo'].includes(op.name)
          ? costs.userRead
          : undefined;
      case 'plug-check':
        return costs.postRead;
      case 'plug-trigger': {
        // Auto plug replies with a post; the auto repost reposts.
        if (op.plug !== 'autoPlugPost') {
          return costs.interaction;
        }
        return this.hasXLink(plugPostText(op.fields.post || ''))
          ? costs.postWithLink
          : costs.post;
      }
      case 'post-metrics':
        return op.posts * costs.metricsPostRead;
      case 'account-metrics':
        return costs.metricsAccount;
    }
  }

  // Whether X bills the text as a post with a URL ($0.20 against $0.015,
  // https://docs.x.com/x-api/getting-started/pricing). X finds links the way
  // its own twitter-text does, a bare domain on any of its top-level domains
  // included, so that decides it rather than a list of our own. A link this
  // instance strips never reaches X; an article keeps its links.
  private hasXLink(text: string, settings?: any) {
    return (
      twitter.extractUrls(
        this.stripLinks(settings) ? removeLinks(text) : text
      ).length > 0
    );
  }

  // X's developer policy: "Never post identical or substantially similar
  // content across multiple accounts" (https://docs.x.com/developer-terms/policy,
  // Spam, bots, and automation). The text a post carries on X, compared
  // across the channels of one request (see SocialProvider).
  uniqueTextPerAccount(message: string, settings?: any) {
    const text =
      settings?.post_type === 'article' ? message : this.toTweetText(message);
    return this.stripLinks(settings) ? removeLinks(text) : text;
  }

  // PostQueen's own X API balance or monthly cap ran out: every X post fails
  // until the owner tops it up, so the alerts channel hears of it.
  ownerAlert(body: string) {
    if (body.includes('credits-depleted')) {
      return "X refused a post because PostQueen's X API credit balance is empty. Every X post fails until it is topped up or auto-recharge is on at https://console.x.com.";
    }
    if (body.includes('usage-capped')) {
      return "X refused a post because PostQueen's X API usage cap for this billing cycle is reached. Every X post fails until the cap is raised at https://console.x.com.";
    }
    return undefined;
  }

  // X rate limits are per user (300 posts / 3 hours), not per app, so the cap
  // only needs to keep bursts polite. With the pending flow the slot is held
  // for actual API work only (processing waits live in workflow timers), so a
  // single slot is no longer required - it would serialize every customer's
  // status checks behind uploads.
  override maxConcurrentJob = 10;
  toolTip =
    'You will be logged in into your current account, if you would like a different account, change it first on X';

  // The provider receives the rich HTML so articles keep their formatting;
  // regular tweets are stripped to plain text inside the provider.
  editor = 'html' as const;
  aiLabelSetting = 'made_with_ai';
  aiLabelAutoApply = true;
  dto = XDto;

  /**
   * Whether X said, when this channel was connected, that the account has no
   * subscription. `authenticate` keeps `subscription_type` on the "Verified"
   * entry of additionalSettings, so nothing is asked of X per post.
   *
   * Only exactly `None` counts, the same one-directional rule the composer
   * applies to the live answer from `subscriptionInfo`: a paid tier, a value
   * this code has not seen, and a channel connected before the answer was kept
   * all leave every option standing, because refusing something X would have
   * allowed is the worse failure. The kept answer is as old as the connection;
   * a reconnect refreshes it, and the refusals below say so.
   */
  private withoutPremium(additionalSettings?: any) {
    return (
      Array.isArray(additionalSettings) &&
      additionalSettings.find((p: any) => p?.title === 'Verified')
        ?.subscriptionType === 'None'
    );
  }

  maxLength(additionalSettings?: any, settings?: any) {
    // Articles are long-form content, the tweet character limit doesn't apply.
    if (settings?.post_type === 'article') {
      return 100000;
    }

    // Posts over 280 characters are a subscription feature, so the "Long
    // posts" switch cannot unlock them for an account X said has none.
    if (this.withoutPremium(additionalSettings)) {
      return 280;
    }

    // Accepts either the parsed additionalSettings array (from validation) or a
    // plain boolean (legacy callers). "Verified" => premium => higher limit.
    // Premium accounts can post up to 25,000 characters (help.x.com).
    const isTwitterPremium = Array.isArray(additionalSettings)
      ? !!additionalSettings.find((p: any) => p?.title === 'Verified')?.value
      : !!additionalSettings;
    return isTwitterPremium ? 25000 : 280;
  }

  // Article bodies hold pictures, tweets only take attachments.
  inlineImages(settings?: any) {
    return settings?.post_type === 'article';
  }

  // Articles keep their links and the sources of their pictures, links are
  // only stripped from tweets.
  stripLinks(settings?: any) {
    return (
      !!process.env.STRIP_LINKS_FROM_X_POSTS &&
      settings?.post_type !== 'article'
    );
  }

  // With `editor = 'html'` the activity hands the provider HTML (needed for
  // articles); everything that becomes a tweet has to be flattened back to the
  // plain text X expects - same output the old 'normal' editor produced.
  private toTweetText(message: string) {
    // Without a tag left it is either plain API text or HTML whose tags were
    // all stripped (a <span> only), which is still encoded text. Its
    // entities are decoded, &amp; last so nothing decodes twice; a
    // non-breaking space is a space, as on the 'normal' path below. A <br> is
    // kept by the html path, so its line break goes through the 'normal'
    // path below.
    if (!hasHtmlTag(message)) {
      return message
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&');
    }

    return stripHtmlValidation('normal', message, true);
  }

  override async checkValidity(
    [firstPost, ...comments]: Array<{ path: string }[]>,
    settings: any,
    additionalSettings: any[],
    texts: string[] = [],
  ): Promise<string | true> {
    const withoutPremium = this.withoutPremium(additionalSettings);

    if (settings?.post_type !== 'article') {
      if (
        withoutPremium &&
        ['subscribers', 'verified'].includes(settings?.who_can_reply_post)
      ) {
        return 'X only lets Premium accounts limit replies to subscribers or verified accounts, reconnect the channel if this account has Premium now';
      }

      // Every tweet, the first and each thread reply, takes up to 4 pictures,
      // or one GIF, or one video, never a mix (create-post reference:
      // media.media_ids holds at most 4, and a GIF or a video goes alone).
      for (const media of [firstPost || [], ...comments]) {
        const alone = media.filter(
          (m) => hasExtension(m.path, 'mp4') || hasExtension(m.path, 'gif'),
        );
        if (alone.length && media.length > 1) {
          return 'X allows one video or one GIF per post, without other media';
        }
        if (media.length > 4) {
          return 'X allows up to 4 pictures per post';
        }
      }

      // X refuses a post with more than one cashtag when it comes through
      // the API, so it is caught here instead of at publish time. The same
      // cashtag twice, in any case, is still one.
      if (
        texts.some(
          (text) =>
            new Set(
              twitter
                .extractCashtags(this.toTweetText(text || ''))
                .map((tag) => tag.toLowerCase()),
            ).size > 1,
        )
      ) {
        return CASHTAG_LIMIT;
      }
      return true;
    }

    if (withoutPremium) {
      return 'X articles need an X Premium subscription, reconnect the channel if this account has Premium now';
    }

    if (
      [...(firstPost || []), ...comments.flat()].some((m) =>
        hasExtension(m.path, 'mp4'),
      )
    ) {
      return 'X articles only support images';
    }

    // Replies can only be attached to the seed post a published article
    // creates - a draft has no post to reply to.
    if (settings?.article_status !== 'published' && comments.length) {
      return 'A draft article cannot have thread replies, remove them or publish the article';
    }

    return true;
  }

  override handleErrors(
    body: string,
    status?: number,
    request?: FailedRequest,
  ):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry' | 'disconnect';
        value: string;
      }
    | undefined {
    // 403 on an OAuth 2.0 token without a scope the call needs, listed in
    // missing_scopes (https://docs.x.com/x-api/fundamentals/response-codes-and-errors).
    // A renewal keeps the same scopes, so only a reconnect helps, as for
    // Twitch and Google Business Profile.
    if (body.includes('missing-scopes') || body.includes('missing_scopes')) {
      return {
        type: 'disconnect',
        value:
          'PostQueen is missing an X permission. Reconnect the X channel and allow every permission.',
      };
    }
    if (body.includes('You are not permitted to perform this action')) {
      return {
        type: 'bad-body',
        value:
          'X refused this post without saying why. Check the text length, media and reply settings, then try again.',
      };
    }
    if (body.includes('Service Unavailable')) {
      // Creating a post (POST /2/tweets, a thread reply too), an article
      // draft or its publish may have worked before the error, and X has no
      // idempotency key, so it is not sent again; an upload step or a read
      // is asked again.
      if (request?.method === 'POST') {
        if (/\/2\/tweets(\?|$)/.test(request.url)) {
          return {
            type: 'bad-body',
            value:
              'X was unavailable while creating the post, and it may be live anyway. PostQueen did not send it again, so it does not appear twice. Check the profile before posting again.',
          };
        }
        if (/\/2\/articles\/[^/?]+\/publish(\?|$)/.test(request.url)) {
          return {
            type: 'bad-body',
            value:
              'X was unavailable while publishing the article, and it may be live anyway. PostQueen did not send it again, so it does not appear twice. Check the profile and your article drafts on X before posting again.',
          };
        }
        if (/\/2\/articles\/draft(\?|$)/.test(request.url)) {
          return {
            type: 'bad-body',
            value:
              'X was unavailable while saving the article draft, and it may be saved anyway. PostQueen did not send it again, so it does not appear twice. Check your article drafts on X before trying again.',
          };
        }
      }
      return {
        type: 'retry',
        value: 'X is currently unavailable, please try again later',
      };
    }
    if (body.includes('Too Many Requests')) {
      return {
        type: 'retry',
        value: 'X rate limit reached, please try again later',
      };
    }
    if (body.includes('maximum of one cashtag')) {
      return {
        type: 'bad-body',
        value: CASHTAG_LIMIT,
      };
    }
    if (body.includes('maximum of 4 items')) {
      return {
        type: 'bad-body',
        value: 'There must be a maximum of 4 items per post',
      };
    }
    if (body.includes('Unsupported Authentication')) {
      return {
        type: 'refresh-token',
        value:
          'X did not accept how this channel signed in. Reconnect the X channel and try again.',
      };
    }

    // Also what a publish that X took but answered with a 5xx gets on its
    // retry, so the post may be live already.
    if (/create a (Tweet|post) with duplicate content/.test(body)) {
      return {
        type: 'bad-body',
        value:
          'X says you posted this text recently. If X was having problems, it may already be live. Check your profile before posting again.',
      };
    }

    if (body.includes('usage-capped')) {
      return {
        type: 'bad-body',
        value:
          "PostQueen's X API allowance ran out, so nothing was published. Please contact support.",
      };
    }

    // 402 Payment Required: the app's pay-per-use balance is empty
    // (https://docs.x.com/x-api/fundamentals/response-codes-and-errors,
    // .../credits-depleted). Nothing was created, and a resend fails the
    // same way until the balance is topped up; ownerAlert tells the owner.
    if (body.includes('credits-depleted')) {
      return {
        type: 'bad-body',
        value:
          "PostQueen's X API balance ran out, so nothing was published. Please contact support.",
      };
    }

    if (body.includes('user-suspended')) {
      return {
        type: 'bad-body',
        value:
          'X says this account is suspended, so nothing was published. Check the account on x.com.',
      };
    }
    if (body.includes('Your account is not permitted to access this feature')) {
      return {
        type: 'bad-body',
        value: 'X blocked your request',
      };
    }
    if (body.includes('The Tweet contains an invalid URL.')) {
      return {
        type: 'bad-body',
        value:
          'X says a link in this post is not valid or not allowed. Check or remove the link and try again.',
      };
    }
    const videoLength = body.match(
      /not allowed to post a video longer than (\d+) minutes/,
    );
    if (videoLength) {
      return {
        type: 'bad-body',
        value: `X lets this account post videos up to ${videoLength[1]} minutes. Trim the video and schedule it again.`,
      };
    }
    if (body.includes('Your account is temporarily locked')) {
      return {
        type: 'bad-body',
        value:
          'Your X account is temporarily locked, log in to x.com to unlock it and then try again',
      };
    }
    if (body.includes('Crypto addresses are prohibited')) {
      return {
        type: 'bad-body',
        value:
          'X does not allow crypto addresses in posts from this account. Remove the address and try again.',
      };
    }
    if (body.includes('Your media IDs are invalid')) {
      return {
        type: 'bad-body',
        value:
          'X rejected the attached media, please re-upload the media and try again',
      };
    }
    if (body.includes('not authorized to create or publish articles')) {
      return {
        type: 'bad-body',
        value: 'Publishing articles on X requires an X Premium subscription',
      };
    }
    if (body.includes('Please include either text or media in your Tweet')) {
      return {
        type: 'bad-body',
        value:
          'One of the posts in this thread has no text or media, please add some text or remove it',
      };
    }
    if (body.includes('"title":"Unauthorized"')) {
      return {
        type: 'refresh-token',
        value: 'X rejected the connected account, please reconnect your account',
      };
    }
    return undefined;
  }

  // One post read, where listing the likers read a user per like, and
  // counted at most a page of them.
  private async likeCount(client: TwitterApi, id: string) {
    const { data } = await client.v2.singleTweet(id, {
      'tweet.fields': ['public_metrics'],
    });
    return data?.public_metrics?.like_count || 0;
  }

  @Plug({
    identifier: 'x-autoRepostPost',
    title: 'Auto Repost Posts',
    disabled: !!process.env.DISABLE_X_ANALYTICS,
    description:
      'When a post reaches a certain number of likes, repost it to increase engagement (1 week old posts)',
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
    ],
  })
  async autoRepostPost(
    integration: Integration,
    id: string,
    fields: { likesAmount: string },
  ) {
    const client = this.getClient(integration.token);

    if ((await this.likeCount(client, id)) >= +fields.likesAmount) {
      await timer(2000);
      await client.v2.retweet(integration.internalId, id);
      return true;
    }

    return false;
  }

  // There is no "Add Re-posters" plug (other X accounts reposting the post):
  // X's developer policy forbids posting identical content across multiple
  // accounts (https://docs.x.com/developer-terms/policy). A post saved with
  // it still lists it in its settings; processInternalPlug finds no such
  // plug and skips it, without a charge.

  @Plug({
    identifier: 'x-autoPlugPost',
    title: 'Auto plug post',
    disabled: !!process.env.DISABLE_X_ANALYTICS,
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
    fields: { likesAmount: string; post: string },
  ) {
    const client = this.getClient(integration.token);

    if ((await this.likeCount(client, id)) >= +fields.likesAmount) {
      await timer(2000);

      const plugText = plugPostText(fields.post);
      await client.v2.tweet({
        text: this.stripLinks() ? removeLinks(plugText) : plugText,
        reply: { in_reply_to_tweet_id: id },
      });
      return true;
    }

    return false;
  }

  // A channel on OAuth 1.0a holds a token that never expires and no refresh
  // token: a refused one can only be reconnected, which an empty answer
  // asks for. An OAuth 2.0 access token lasts two hours, and its refresh
  // token is single-use: each renewal answers a new one and the one sent
  // stops working
  // (https://docs.x.com/fundamentals/authentication/oauth-2-0/oauth-1-0a-token-exchange).
  // Nothing is read after the renewal: a failed read would lose the only
  // refresh token that still works.
  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    const empty = {
      id: '',
      name: '',
      accessToken: '',
      refreshToken: '',
      expiresIn: 0,
      picture: '',
      username: '',
    };
    if (!refreshToken || !xOAuth2Client()) {
      return empty;
    }

    const { token, refusal, unavailable } = await this.oauth2Token({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    if (unavailable) {
      throw new RefreshUnavailable(`X did not renew the token: ${refusal}`);
    }
    if (!token) {
      throw new BadBody(
        this.identifier,
        '{}',
        Buffer.from('{}'),
        `X did not renew the token: ${refusal}`
      );
    }

    return {
      ...empty,
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresIn: token.expiresIn,
    };
  }

  private callbackUrl() {
    return (
      (process.env.X_URL || process.env.FRONTEND_URL) + `/integrations/social/x`
    );
  }

  async generateAuthUrl() {
    // Authorization Code with PKCE (S256), for the scopes above
    // (https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code).
    const oauth2 = xOAuth2Client();
    if (oauth2) {
      const { url, codeVerifier, state } = new TwitterApi(
        oauth2
      ).generateOAuth2AuthLink(this.callbackUrl(), { scope: this.scopes });
      return { url, codeVerifier, state };
    }

    const client = new TwitterApi({
      appKey: process.env.X_API_KEY!,
      appSecret: process.env.X_API_SECRET!,
    });
    const { url, oauth_token, oauth_token_secret } =
      await client.generateAuthLink(this.callbackUrl(), {
        authAccessType: 'write',
        linkMode: 'authenticate',
        forceLogin: false,
      });
    return {
      url,
      codeVerifier: oauth_token + ':' + oauth_token_secret,
      state: oauth_token,
    };
  }

  async authenticate(params: { code: string; codeVerifier: string }) {
    const { code, codeVerifier } = params;

    // Each connect finishes the way it began: one started on OAuth 1.0a kept
    // "oauth_token:oauth_token_secret" as its verifier, a PKCE verifier is
    // base64url and has no colon.
    if (!this.isOAuth1Token(codeVerifier)) {
      const { token, refusal } = await this.oauth2Token({
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
        redirect_uri: this.callbackUrl(),
      });
      if (!token) {
        throw new BadBody(
          this.identifier,
          '{}',
          Buffer.from('{}'),
          `X did not accept the authorization: ${refusal}`
        );
      }
      this.checkScopes(this.scopes, token.scopes);

      return {
        ...(await this.account(this.getClient(token.accessToken))),
        accessToken: token.accessToken,
        refreshToken: token.refreshToken,
        expiresIn: token.expiresIn,
        scopes: token.scopes,
      };
    }

    const [oauth_token, oauth_token_secret] = codeVerifier.split(':');

    const startingClient = new TwitterApi({
      appKey: process.env.X_API_KEY!,
      appSecret: process.env.X_API_SECRET!,
      accessToken: oauth_token,
      accessSecret: oauth_token_secret,
    });

    const { accessToken, client, accessSecret } =
      await startingClient.login(code);

    return {
      ...(await this.account(client)),
      accessToken: accessToken + ':' + accessSecret,
      refreshToken: '',
      expiresIn: 999999999,
    };
  }

  // Who just connected, and the subscription X says the account has.
  private async account(client: TwitterApi) {
    const {
      data: {
        username,
        verified,
        profile_image_url,
        name,
        id,
        subscription_type,
      },
    } = await client.v2.me({
      'user.fields': [
        'username',
        'verified',
        'verified_type',
        'subscription_type',
        'profile_image_url',
        'name',
      ],
    });

    return {
      id: String(id),
      name,
      picture: upgradeProfileImageUrl(profile_image_url),
      username,
      additionalSettings: [
        {
          title: 'Verified',
          description: 'Is this a verified user? (Premium)',
          type: 'checkbox' as const,
          // A business or government check is `verified` without a
          // subscription, so an account X says has none starts on 280.
          value: subscription_type === 'None' ? false : verified,
          // Read by `withoutPremium`. Kept as X said it, with no fallback:
          // "X did not say" must stay apart from "X said None".
          subscriptionType: subscription_type,
        },
      ],
    };
  }

  /**
   * What X says this account may use right now.
   *
   * `subscription_type` is the field that answers the question the composer
   * actually has, and `verified` is not. `verified` is true for blue, business
   * and government alike, while restricted reply audiences and Articles are
   * subscription features rather than verification ones — so a verified
   * business account with no subscription reads as entitled, and a
   * subscriber who has not been through verification reads as not.
   *
   * X documents four values, `None` / `Basic` / `Premium` / `PremiumPlus`, and
   * returns the real one only for the authenticated user, which is exactly
   * whose token this is. Measured against a live token on 2026-09-18: a blue
   * account answered `verified: true`, `verified_type: 'blue'`,
   * `subscription_type: 'Premium'`.
   *
   * `verified` and `verifiedType` ride along because they cost nothing here
   * and the caller can then explain *why* something is unavailable rather than
   * only that it is.
   */
  @DashboardFunction()
  async subscriptionInfo(accessToken: string) {
    const client = this.getClient(accessToken);
    let data: any;
    try {
      ({ data } = await client.v2.me({
        'user.fields': [
          'username',
          'verified',
          'verified_type',
          'subscription_type',
        ],
      }));
    } catch (err) {
      // An OAuth 2.0 token past its two hours is renewed and asked again by
      // the caller. An OAuth 1.0a one never expires, and answers nothing as
      // before.
      if (!this.isOAuth1Token(accessToken)) {
        this.throwIfTokenRefused(err);
      }
      throw err;
    }

    return {
      // No fallback: "X did not say" and "X said None" have to stay
      // distinguishable, because only the second one may take an option away.
      subscriptionType: (data as any)?.subscription_type as string | undefined,
      verified: !!data?.verified,
      verifiedType: (data as any)?.verified_type as string | undefined,
    };
  }

  // What a channel connected with OAuth 1.0a stores: "token:secret". An
  // OAuth 2.0 token is base64url, which has no colon.
  private isOAuth1Token(token: string) {
    return token.includes(':');
  }

  // The one client for the token a channel holds, whichever kind it is: an
  // OAuth 1.0a pair signed with the app's consumer keys until the channel is
  // exchanged or reconnected, an OAuth 2.0 bearer after.
  private getClient(accessToken: string) {
    if (!this.isOAuth1Token(accessToken)) {
      return new TwitterApi(accessToken);
    }

    const [accessTokenSplit, accessSecretSplit] = accessToken.split(':');
    return new TwitterApi({
      appKey: process.env.X_API_KEY!,
      appSecret: process.env.X_API_SECRET!,
      accessToken: accessTokenSplit,
      accessSecret: accessSecretSplit,
    });
  }

  // The same for a call made with this.fetch.
  private authorization(method: string, url: string, accessToken: string) {
    if (!this.isOAuth1Token(accessToken)) {
      return `Bearer ${accessToken}`;
    }

    const [accessTokenSplit, accessSecretSplit] = accessToken.split(':');
    return this.signOAuth1(method, url, accessTokenSplit, accessSecretSplit);
  }

  // twitter-api-v2 throws ApiResponseError, which never passes through
  // this.fetch/handleErrors: a refused token is renewed by the caller, and a
  // grant without a scope a call needs is reconnected.
  private throwIfTokenRefused(err: any) {
    const body = JSON.stringify(err?.data || {});
    const handled = this.handleErrors(body, err?.code);
    if (handled?.type === 'disconnect') {
      throw new Disconnect(
        this.identifier,
        body,
        Buffer.from('{}'),
        handled.value
      );
    }
    if (err?.code === 401 || handled?.type === 'refresh-token') {
      throw new RefreshToken(this.identifier, body, Buffer.from('{}'));
    }
    return handled;
  }

  // X's OAuth 2.0 token endpoint, for the code of a connect, a renewal and
  // the exchange of an OAuth 1.0a token. A confidential client signs in with
  // Basic client_id:client_secret
  // (https://docs.x.com/fundamentals/authentication/oauth-2-0/user-access-token).
  // No answer, a 429 or a 5xx is asked again twice after a short wait (what
  // Retry-After says, when that is short), then answers `unavailable`: the
  // token is not known to be refused. A call is given up after 30 seconds.
  private async oauth2Token(
    params: Record<string, string>,
    attempt = 0
  ): Promise<{
    token?: XOAuth2Token;
    error?: string;
    refusal?: string;
    unavailable?: boolean;
  }> {
    const { clientId, clientSecret } = xOAuth2Client()!;
    const again = async (wait: number) => {
      if (attempt >= 2 || wait > X_OAUTH2_RETRY_MAX_MS) {
        return undefined;
      }
      await timer(wait);
      return this.oauth2Token(params, attempt + 1);
    };

    let response: Response;
    try {
      response = await fetch(X_OAUTH2_TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(
            `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`
          ).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(X_OAUTH2_TIMEOUT_MS),
      });
    } catch (err) {
      return (
        (await again(1000 * (attempt + 1))) || {
          unavailable: true,
          error: 'unreachable',
          refusal: 'X did not answer',
        }
      );
    }

    const body = (await response.json().catch(() => ({}))) as Record<
      string,
      any
    >;

    // An OAuth failure names itself in error / error_description; the answer
    // carries no token then.
    if (!response.ok || !body?.access_token) {
      const refusal =
        [body?.error, body?.error_description]
          .filter((part) => typeof part === 'string' && part)
          .join(': ') || `${response.status}`;
      if (response.status === 429 || response.status >= 500) {
        return (
          (await again(retryWait(response.headers.get('retry-after')))) || {
            unavailable: true,
            error:
              typeof body?.error === 'string'
                ? body.error
                : `${response.status}`,
            refusal,
          }
        );
      }
      return {
        error:
          typeof body?.error === 'string' ? body.error : `${response.status}`,
        refusal,
      };
    }

    return {
      token: {
        accessToken: body.access_token,
        refreshToken: body.refresh_token || '',
        expiresIn: Number(body.expires_in) || 7200,
        scopes: String(body.scope || '')
          .split(' ')
          .filter((scope) => scope),
      },
    };
  }

  // Whether a stored token is on OAuth 1.0a, which X retires, and this
  // instance has the OAuth 2.0 keys to exchange it.
  exchangeableToken(token: string) {
    return !!xOAuth2Client() && this.isOAuth1Token(token);
  }

  /**
   * An OAuth 1.0a token exchanged for an OAuth 2.0 pair, without the person
   * signing in again
   * (https://docs.x.com/fundamentals/authentication/oauth-2-0/oauth-1-0a-token-exchange).
   * The pair gets only this provider's scopes, which a "Read and write"
   * authorization covers. Exchanging the same token again ends the pair it
   * gave before, and so does any new OAuth 2.0 grant of that account: the
   * caller asks once per account, and never for an account that already has
   * a pair.
   *
   * invalid_grant is X's answer both for a token revoked and for one another
   * app issued, so the token is tried once more as OAuth 1.0a (one user read):
   * a token that still works there means these OAuth 2.0 keys belong to
   * another app, and nothing more is asked ('stop'). invalid_scope is an
   * authorization without write access, which could not post either. A pair
   * X gave without every scope this provider asks a connect for is not this
   * person's doing ('stop' too: nothing changes and the log says so, rather
   * than every channel being asked to reconnect). No answer from X is
   * 'later'.
   */
  async exchangeToken(
    token: string
  ): Promise<AuthTokenDetails | 'refused' | 'later' | 'stop'> {
    const [accessToken, accessSecret] = token.split(':');
    let answer: { token?: XOAuth2Token; error?: string; unavailable?: boolean };
    try {
      answer = await this.oauth2Token({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: accessToken,
        subject_token_type: 'urn:x:params:oauth:token-type:oauth1_token',
        oauth_token_secret: accessSecret,
        scope: this.scopes.join(' '),
      });
    } catch (err) {
      return 'later';
    }

    if (answer.unavailable) {
      return 'later';
    }

    if (answer.token) {
      if (!this.scopes.every((scope) => answer.token!.scopes.includes(scope))) {
        return 'stop';
      }
      return {
        id: '',
        name: '',
        picture: '',
        username: '',
        accessToken: answer.token.accessToken,
        refreshToken: answer.token.refreshToken,
        expiresIn: answer.token.expiresIn,
        scopes: answer.token.scopes,
      };
    }

    if (
      answer.error === 'invalid_client' ||
      answer.error === 'unauthorized_client'
    ) {
      return 'stop';
    }

    if (answer.error === 'invalid_scope') {
      return 'refused';
    }

    if (answer.error === 'invalid_grant') {
      try {
        await this.getClient(token).v2.me();
        return 'stop';
      } catch (err: any) {
        return err?.code === 401 ? 'refused' : 'later';
      }
    }

    // rate_limited, temporarily_unavailable, a 5xx, or anything unknown
    return 'later';
  }

  private signOAuth1(
    method: string,
    url: string,
    accessToken: string,
    accessSecret: string,
  ): string {
    const pct = (s: string) =>
      encodeURIComponent(s)
        .replace(/!/g, '%21')
        .replace(/\*/g, '%2A')
        .replace(/'/g, '%27')
        .replace(/\(/g, '%28')
        .replace(/\)/g, '%29');

    const params: Record<string, string> = {
      oauth_consumer_key: process.env.X_API_KEY!,
      oauth_nonce: randomBytes(16).toString('hex'),
      oauth_signature_method: 'HMAC-SHA1',
      oauth_timestamp: String(Math.floor(Date.now() / 1000)),
      oauth_token: accessToken,
      oauth_version: '1.0',
    };

    const paramString = Object.keys(params)
      .sort()
      .map((k) => `${pct(k)}=${pct(params[k])}`)
      .join('&');

    const baseString = [
      method.toUpperCase(),
      pct(url.split('?')[0]),
      pct(paramString),
    ].join('&');

    const signingKey = `${pct(process.env.X_API_SECRET!)}&${pct(accessSecret)}`;
    params.oauth_signature = createHmac('sha1', signingKey)
      .update(baseString)
      .digest('base64');

    return (
      'OAuth ' +
      Object.keys(params)
        .sort()
        .map((k) => `${pct(k)}="${pct(params[k])}"`)
        .join(', ')
    );
  }

  // X's v2 chunked upload requires a Buffer per APPEND segment, so we read one
  // ranged chunk at a time (mediaChunk) instead of buffering the whole video.
  // 1MB is the exact chunk size client.v2.uploadMedia used in production, so
  // it is proven against X's APPEND limits; larger chunks are documented but
  // unproven here.
  private static readonly X_UPLOAD_CHUNK_SIZE = 1024 * 1024;

  private async uploadVideoInChunks(client: TwitterApi, path: string) {
    const totalBytes = await this.mediaSize(path, this.identifier);
    const mediaType = String(lookup(path) || 'video/mp4');

    // twitter-api-v2 is not this.fetch, so these legs record their own
    // heartbeat details - otherwise a stall here reports only the generic
    // "x: publish" stage marker set by the activity.
    setHeartbeatDetails(`x: upload initialize (${totalBytes} bytes)`);
    const init = await client.v2.post<{ data: { id: string } }>(
      'media/upload/initialize',
      {
        media_type: mediaType,
        total_bytes: totalBytes,
        media_category: 'tweet_video',
      },
    );
    const mediaId = init.data.id;

    const chunkSize = XProvider.X_UPLOAD_CHUNK_SIZE;
    const totalChunkCount = Math.ceil(totalBytes / chunkSize);
    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize, totalBytes) - 1;
      setHeartbeatDetails(
        `x: upload append ${i + 1}/${totalChunkCount} media=${mediaId}`,
      );
      await client.v2.post(
        `media/upload/${mediaId}/append`,
        {
          segment_index: i,
          media: await this.mediaChunk(path, start, end, this.identifier),
        },
        { forceBodyMode: 'form-data' },
      );
    }

    setHeartbeatDetails(`x: upload finalize media=${mediaId}`);
    const finalize = await client.v2.post<{
      data: {
        id: string;
        processing_info?: { state: string; check_after_secs?: number };
      };
    }>(`media/upload/${mediaId}/finalize`);

    const processing = finalize.data.processing_info;

    // An explicit rejection right at finalize: the video will never process.
    if (processing?.state === 'failed') {
      throw new BadBody(
        this.identifier,
        JSON.stringify(processing),
        Buffer.from('{}'),
        `X failed to process the uploaded video${
          (processing as any)?.error?.message
            ? `: ${(processing as any).error.message}`
            : ''
        }`,
      );
    }

    // Per the docs a missing processing_info means the media is ready to use;
    // anything else keeps transcoding asynchronously and must reach
    // `succeeded` before the media_id can be attached to a post.
    return {
      mediaId,
      processing: !!processing && processing.state !== 'succeeded',
    };
  }

  // Single STATUS read for a media_id, no loops and no timers - the polling
  // loop lives in the post workflow (checkPostStatus) or, for the legacy
  // paths, in waitForMediaProcessing.
  private async mediaProcessingStatus(client: TwitterApi, mediaId: string) {
    setHeartbeatDetails(`x: media status media=${mediaId}`);
    const status = await client.v2.get<{
      data: {
        processing_info?: {
          state: string;
          check_after_secs?: number;
          error?: { message?: string };
        };
      };
    }>('media/upload', { command: 'STATUS', media_id: mediaId });

    return status.data.processing_info;
  }

  // Blocking processing wait, used by the paths that still resolve everything
  // inside one activity (comments, and post() for pre-v1.0.6 workflows).
  private async waitForMediaProcessing(client: TwitterApi, mediaId: string) {
    // X drives the pace via check_after_secs; cap on accumulated wait time
    // (long videos can legitimately process for many minutes) instead of an
    // attempt count, but never poll forever.
    let waitedMs = 0;
    const maxWaitMs = 7 * 60 * 1000;
    let processing = await this.mediaProcessingStatus(client, mediaId);

    while (processing && processing.state !== 'succeeded') {
      if (processing.state === 'failed' || waitedMs >= maxWaitMs) {
        throw new BadBody(
          this.identifier,
          JSON.stringify(processing),
          Buffer.from('{}'),
          `X failed to process the uploaded video${
            processing?.error?.message ? `: ${processing.error.message}` : ''
          }`,
        );
      }

      const waitMs = (processing.check_after_secs || 1) * 1000;
      await timer(waitMs);
      waitedMs += waitMs;
      processing = await this.mediaProcessingStatus(client, mediaId);
    }
  }

  // With ten X activities running concurrently (maxConcurrentJob), a user
  // publishing several posts at the same minute can 429 on the upload
  // endpoints; twitter-api-v2 errors never pass through this.fetch's backoff,
  // so retry them here instead of hard-failing the post. Nothing is published
  // at upload time, so a retried upload can never duplicate a post.
  private async uploadWithRateLimitRetry<T>(
    func: () => Promise<T>,
    totalRetries = 0,
  ): Promise<T> {
    try {
      return await func();
    } catch (err: any) {
      if (totalRetries <= 2 && (err?.code === 429 || err?.rateLimitError)) {
        await timer(5000 * (totalRetries + 1));
        return this.uploadWithRateLimitRetry(func, totalRetries + 1);
      }

      throw err;
    }
  }

  // X takes JPG, PNG, WEBP and GIF pictures of up to 5 MB on a post, and an
  // animated GIF of up to 15 MB in a chunked upload, which uploadMedia is
  // (https://docs.x.com/x-api/media/introduction#images-gifs-and-subtitles).
  // Read as decimal megabytes, the smaller reading.
  private static readonly X_IMAGE_MAX_BYTES = 5 * 1000 * 1000;
  private static readonly X_IMAGE_MAX_WIDTH = 2048;

  /**
   * A picture as it goes on a post, and its type. What the file is decides,
   * not its name. Only a GIF goes as a GIF, an animated one still animated.
   * A JPG, PNG or WEBP keeps its format and goes as it is, unless it is wider
   * than 2048 pixels or over 5 MB: then it is made 2048 wide (never wider
   * than it was) and, while still over 5 MB, compressed harder. Any other
   * format becomes a JPG, or a PNG when it has transparency. A picture that
   * is encoded again loses its EXIF orientation, so that is applied first.
   */
  private async tweetImage(
    input: Buffer,
  ): Promise<{ buffer: Buffer; mediaType: string }> {
    const meta = await sharp(input).metadata();

    if (meta.format === 'gif') {
      return {
        buffer: await sharp(input, { animated: true })
          .resize({ width: 1000, withoutEnlargement: true })
          .gif()
          .toBuffer(),
        mediaType: 'image/gif',
      };
    }

    const kept = ['jpeg', 'png', 'webp'].includes(meta.format || '')
      ? (meta.format as 'jpeg' | 'png' | 'webp')
      : undefined;
    if (
      kept &&
      (meta.width || 0) <= XProvider.X_IMAGE_MAX_WIDTH &&
      input.length <= XProvider.X_IMAGE_MAX_BYTES
    ) {
      return { buffer: input, mediaType: `image/${kept}` };
    }

    const encode = (format: 'jpeg' | 'png' | 'webp', quality = 90) => {
      const image = sharp(input)
        .rotate()
        .resize({
          width: XProvider.X_IMAGE_MAX_WIDTH,
          withoutEnlargement: true,
        });
      return (
        format === 'png'
          ? image.png({ compressionLevel: 9 })
          : format === 'webp'
            ? image.webp({ quality })
            : image.jpeg({ quality, mozjpeg: true })
      ).toBuffer();
    };

    const format = kept || (meta.hasAlpha ? 'png' : 'jpeg');
    let buffer = await encode(format);
    if (buffer.length <= XProvider.X_IMAGE_MAX_BYTES) {
      return { buffer, mediaType: `image/${format}` };
    }

    // Still over 5 MB: lossy, as WEBP where transparency has to stay.
    const lossy = meta.hasAlpha || format === 'webp' ? 'webp' : 'jpeg';
    for (const quality of [80, 65, 50]) {
      buffer = await encode(lossy, quality);
      if (buffer.length <= XProvider.X_IMAGE_MAX_BYTES) {
        break;
      }
    }
    return { buffer, mediaType: `image/${lossy}` };
  }

  // The person's alt text on a picture or GIF, set before the post that
  // carries it is created (POST /2/media/metadata, up to 1,000 characters
  // as MediaDto holds it, https://docs.x.com/x-api/media/create-media-metadata).
  // Best-effort: X refusing it is logged and the post goes out without it.
  private async setAltText(client: TwitterApi, mediaId: string, alt?: string) {
    const text = (alt || '').trim();
    if (!text) {
      return;
    }

    setHeartbeatDetails(`x: alt text media=${mediaId}`);
    try {
      await client.v2.createMediaMetadata(mediaId, { alt_text: { text } });
    } catch (err: any) {
      console.warn('X did not add the alt text to the media', {
        mediaId,
        x: platformMessage(err?.data) || err?.code,
      });
    }
  }

  private async uploadMediaEntries(
    client: TwitterApi,
    postDetails: PostDetails<any>[],
    asArticleImage = false,
  ) {
    // Media is uploaded sequentially on purpose: uploading everything with
    // Promise.all holds every file in memory at the same time.
    const media = {} as Record<string, string[]>;
    const processingIds: string[] = [];
    for (const p of postDetails) {
      for (const m of p?.media || []) {
        setHeartbeatDetails(`x: upload media ${stripQuery(m.path)}`);
        const uploaded = await this.runInConcurrent(
          async () =>
            hasExtension(m.path, 'mp4')
              ? this.uploadWithRateLimitRetry(() =>
                  this.uploadVideoInChunks(client, m.path),
                )
              : {
                  // Articles reject GIF media, so article images are
                  // uploaded as JPEG with the tweet_image category the
                  // article references them by.
                  mediaId: await this.uploadWithRateLimitRetry(async () => {
                    if (asArticleImage) {
                      return client.v2.uploadMedia(
                        await sharp(await this.readOrFetch(m.path))
                          .resize({
                            width: 1000,
                          })
                          .jpeg()
                          .toBuffer(),
                        {
                          media_type: 'image/jpeg' as any,
                          media_category: 'tweet_image' as any,
                        },
                      );
                    }
                    const image = await this.tweetImage(
                      await this.readOrFetch(m.path),
                    );
                    return client.v2.uploadMedia(image.buffer, {
                      media_type: image.mediaType as any,
                    });
                  }),
                  processing: false,
                },
          true,
        );

        if (!uploaded?.mediaId) {
          continue;
        }

        if (!hasExtension(m.path, 'mp4')) {
          await this.setAltText(client, uploaded.mediaId, m.alt);
        }

        media[p.id] = media[p.id] || [];
        media[p.id].push(uploaded.mediaId);

        if (uploaded.processing) {
          processingIds.push(uploaded.mediaId);
        }
      }
    }

    return { media, processingIds };
  }

  // Legacy blocking upload (comments, and pre-v1.0.6 workflows through
  // post()): waits for the processing inside the activity like before.
  private async uploadMedia(
    client: TwitterApi,
    postDetails: PostDetails<any>[],
  ) {
    const { media, processingIds } = await this.uploadMediaEntries(
      client,
      postDetails,
    );

    for (const mediaId of processingIds) {
      await this.waitForMediaProcessing(client, mediaId);
    }

    return media;
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      community?: string;
      who_can_reply_post:
        | 'everyone'
        | 'following'
        | 'mentionedUsers'
        | 'subscribers'
        | 'verified';
      made_with_ai?: boolean;
      paid_partnership?: boolean;
      post_type?: 'post' | 'article';
      article_title?: string;
      article_status?: 'draft' | 'published';
      article_cover?: { id: string; path: string };
    }>[],
    integration: Integration,
  ): Promise<PostResponse[]> {
    const client = this.getClient(accessToken);
    const [firstPost] = postDetails;
    const isArticle = firstPost?.settings?.post_type === 'article';

    // Upload the media now; the transcoding wait moves to checkPostStatus and
    // the tweet itself is only created by finalizePost, so nothing here is
    // irreversible - a failure leaves only orphaned media.
    const { media, processingIds } = await this.uploadMediaEntries(
      client,
      [firstPost],
      isArticle,
    );

    // The article cover is picked in the settings, separate from the post
    // media (which is embedded in the article body).
    const coverPath = isArticle
      ? firstPost?.settings?.article_cover?.path
      : undefined;
    const coverMediaId = coverPath
      ? (
          await this.uploadMediaEntries(
            client,
            [{ id: 'article-cover', media: [{ path: coverPath }] } as any],
            true,
          )
        ).media['article-cover']?.[0]
      : undefined;

    // Pictures placed in the article body are uploaded the same way and take
    // the place of their <img> in finalizeArticle.
    const inlineImages = isArticle
      ? [...new Set(this.articleImages(parseFragment(firstPost.message)))]
      : [];
    const { media: inlineMedia } = await this.uploadMediaEntries(
      client,
      inlineImages.map(
        (path, index) => ({ id: String(index), media: [{ path }] } as any)
      ),
      true
    );

    return [
      {
        id: firstPost.id,
        releaseURL: '',
        postId: '',
        status: 'pending',
        pendingData: {
          // Articles keep the HTML (converted to Draft.js in finalizePost),
          // tweets are flattened to plain text.
          message: isArticle
            ? firstPost.message
            : this.toTweetText(firstPost.message),
          settings: {
            who_can_reply_post: firstPost?.settings?.who_can_reply_post,
            community: firstPost?.settings?.community,
            made_with_ai: firstPost?.settings?.made_with_ai,
            paid_partnership: firstPost?.settings?.paid_partnership,
            post_type: firstPost?.settings?.post_type,
            article_title: firstPost?.settings?.article_title,
            article_status: firstPost?.settings?.article_status,
          },
          mediaIds: (media[firstPost.id] || []).filter((f) => f),
          ...(coverMediaId ? { coverMediaId } : {}),
          ...(inlineImages.length
            ? {
                inlineMediaIds: Object.fromEntries(
                  inlineImages.map((path, index) => [
                    path,
                    inlineMedia[String(index)]?.[0],
                  ])
                ),
              }
            : {}),
          processingIds,
        } as XPendingData,
      },
    ];
  }

  override async checkPostStatus(
    accessToken: string,
    pendingData: XPendingData,
    integration: Integration,
  ): Promise<PendingCheckResponse> {
    // A confirmed create attempt died without reporting its result: X gives
    // no cheap way to ask whether that tweet was created, so never run the
    // create again - stop with an explicit warning instead.
    if (pendingData.attempting && pendingData.confirmed) {
      throw new BadBody(
        this.identifier,
        '{}',
        Buffer.from('{}'),
        'X may have already published this post, please check your account before posting again to avoid duplicates',
      );
    }

    const client = this.getClient(accessToken);

    // Check every media still transcoding; keep the ones not succeeded yet.
    const stillProcessing: string[] = [];
    for (const mediaId of pendingData.processingIds || []) {
      let processing:
        | {
            state: string;
            check_after_secs?: number;
            error?: { message?: string };
          }
        | undefined;
      try {
        processing = await this.mediaProcessingStatus(client, mediaId);
      } catch (err: any) {
        // Classified here so revoked tokens, missing scopes and suspended
        // accounts fail properly instead of burning the whole check budget
        // as "transient".
        const body = JSON.stringify(err?.data || {});
        const handleError = this.throwIfTokenRefused(err);

        if (handleError?.type === 'bad-body') {
          throw new BadBody(
            this.identifier,
            body,
            Buffer.from('{}'),
            handleError.value,
          );
        }

        // Transient status-check error: the media may finish transcoding just
        // fine, keep polling - if X stays broken the workflow exhausts its
        // checks and warns the user properly.
        return { status: 'pending', pendingData };
      }

      if (processing?.state === 'failed') {
        throw new BadBody(
          this.identifier,
          JSON.stringify(processing),
          Buffer.from('{}'),
          `X failed to process the uploaded video${
            processing?.error?.message ? `: ${processing.error.message}` : ''
          }`,
        );
      }

      // A missing processing_info means the media is ready to use.
      if (processing && processing.state !== 'succeeded') {
        stillProcessing.push(mediaId);
      }
    }

    if (stillProcessing.length) {
      return {
        status: 'pending',
        pendingData: { ...pendingData, processingIds: stillProcessing },
      };
    }

    // witness the armed create so finalizePost knows the attempt is uniquely
    // accounted for before it mutates anything
    if (pendingData.attempting && !pendingData.confirmed) {
      return {
        status: 'ready',
        pendingData: { ...pendingData, processingIds: [], confirmed: true },
      };
    }

    return {
      status: 'ready',
      pendingData: { ...pendingData, processingIds: [] },
    };
  }

  // Pictures of the article body at any depth. Only http(s) files from where
  // uploads are allowed are kept: anything else would be read from the disk or
  // fetched from an arbitrary site when it's uploaded to X.
  private articleImages(node: any): string[] {
    if (node.nodeName === 'img') {
      const src =
        (node.attrs || []).find((a: any) => a.name === 'src')?.value || '';
      return /^https?:\/\//i.test(src) && isAllowedUploadPath(src) ? [src] : [];
    }

    return (node.childNodes || []).flatMap((child: any) =>
      this.articleImages(child)
    );
  }

  // Converts the editor HTML (already sanitized by stripHtmlValidation's
  // 'html' mode - only p, h1-h3, ul, li, strong, u, a, br and img survive) into
  // the content_state the X Articles API expects. Pictures in the body become
  // atomic image blocks where they are, the post media is appended at the end
  // (the cover travels separately).
  // X's schema is a snake_case Draft.js dialect with additionalProperties
  // disallowed: blocks only accept key/text/type/data/entity_ranges/
  // inline_style_ranges (no depth).
  private articleContentState(
    html: string,
    embeddedMediaIds: string[],
    inlineMediaIds: Record<string, string> = {}
  ) {
    const blocks: any[] = [];
    const entities: any[] = [];

    const walkInline = (
      node: any,
      ctx: { text: string; styles: any[]; entityRanges: any[] },
    ) => {
      for (const child of node.childNodes || []) {
        if (child.nodeName === '#text') {
          ctx.text += child.value || '';
          continue;
        }

        // A soft line break (Shift+Enter) has no text of its own; it is the
        // newline Draft.js keeps inside a block for one.
        if (child.nodeName === 'br') {
          ctx.text += '\n';
          continue;
        }

        const offset = ctx.text.length;
        walkInline(child, ctx);
        const length = ctx.text.length - offset;
        if (!length) {
          continue;
        }

        if (child.nodeName === 'strong') {
          ctx.styles.push({ offset, length, style: 'bold' });
        }

        if (child.nodeName === 'a') {
          const url = (child.attrs || []).find(
            (a: any) => a.name === 'href',
          )?.value;
          if (url) {
            const key = entities.length;
            entities.push({
              key: String(key),
              value: {
                type: 'link',
                mutability: 'mutable',
                data: { url },
              },
            });
            ctx.entityRanges.push({ offset, length, key });
          }
        }
      }
    };

    const makeBlock = (
      text: string,
      type: string,
      styles: any[] = [],
      entityRanges: any[] = [],
    ) => ({
      key: `b${blocks.length}`,
      text,
      type,
      ...(styles.length ? { inline_style_ranges: styles } : {}),
      ...(entityRanges.length ? { entity_ranges: entityRanges } : {}),
    });

    const pushBlock = (node: any, type: string) => {
      const ctx = { text: '', styles: [] as any[], entityRanges: [] as any[] };
      walkInline(node, ctx);
      if (ctx.text.trim()) {
        blocks.push(makeBlock(ctx.text, type, ctx.styles, ctx.entityRanges));
      }

      // pictures inside the node (a list item can hold one) follow its text
      for (const src of this.articleImages(node)) {
        if (inlineMediaIds[src]) {
          pushImage(inlineMediaIds[src]);
        }
      }
    };

    const pushImage = (mediaId: string) => {
      const key = entities.length;
      entities.push({
        key: String(key),
        value: {
          type: 'image',
          mutability: 'immutable',
          data: {
            media_items: [
              // Must match the category the media was uploaded with -
              // lowercase, like the upload endpoint (the uppercase
              // TWEET_IMAGE in the docs example is wrong).
              { media_category: 'tweet_image', media_id: mediaId },
            ],
          },
        },
      });
      blocks.push(
        makeBlock(' ', 'atomic', [], [{ offset: 0, length: 1, key }])
      );
    };

    const fragment = parseFragment(html) as any;
    for (const node of fragment.childNodes || []) {
      switch (node.nodeName) {
        case 'h1':
          pushBlock(node, 'header-one');
          break;
        case 'h2':
          pushBlock(node, 'header-two');
          break;
        case 'h3':
          // header-three is documented as valid but X's draft endpoint 503s on
          // it (https://devcommunity.x.com/t/-/271312), downgrade to header-two
          // until X fixes their side.
          pushBlock(node, 'header-two');
          break;
        case 'ul':
        case 'ol':
          for (const li of (node.childNodes || []).filter(
            (n: any) => n.nodeName === 'li',
          )) {
            pushBlock(
              li,
              node.nodeName === 'ol'
                ? 'ordered-list-item'
                : 'unordered-list-item',
            );
          }
          break;
        case '#text':
          if ((node.value || '').trim()) {
            blocks.push(makeBlock(node.value, 'unstyled'));
          }
          break;
        default:
          pushBlock(node, 'unstyled');
          break;
      }
    }

    // The API requires at least one block.
    if (!blocks.length) {
      blocks.push(makeBlock(stripHtmlValidation('none', html), 'unstyled'));
    }

    for (const mediaId of embeddedMediaIds) {
      pushImage(mediaId);
    }

    return { blocks, entities };
  }

  private async finalizeArticle(
    accessToken: string,
    pendingData: XPendingData,
    integration: Integration,
  ): Promise<PendingCheckResponse> {
    const settings = pendingData.settings || {};
    const coverMediaId = pendingData.coverMediaId;
    // All the post media is embedded in the article body; the cover comes
    // from its own settings field.
    const embeddedMediaIds = (pendingData.mediaIds || []).filter((f) => f);

    const draftUrl = 'https://api.x.com/2/articles/draft';
    const draftResponse = await this.fetch(draftUrl, {
      method: 'POST',
      headers: {
        Authorization: this.authorization('POST', draftUrl, accessToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: settings.article_title,
        content_state: this.articleContentState(
          pendingData.message,
          embeddedMediaIds,
          pendingData.inlineMediaIds,
        ),
        ...(coverMediaId
          ? {
              cover_media: {
                // Lowercase, matching the category the upload stored.
                media_category: 'tweet_image',
                media_id: coverMediaId,
              },
            }
          : {}),
      }),
    });
    const draftJson = (await draftResponse.json()) as {
      data?: { id: string };
      errors?: any[];
    };

    // The articles endpoints can return 2xx with an errors array (e.g. a
    // rejected cover) - don't swallow it.
    if (draftJson?.errors?.length) {
      console.log(
        'X article draft returned errors:',
        JSON.stringify(draftJson.errors),
      );
    }

    if (!draftJson?.data?.id) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(draftJson),
        Buffer.from('{}'),
        'X could not create the article draft',
      );
    }

    if (settings.article_status !== 'published') {
      return {
        status: 'completed',
        postId: draftJson.data.id,
        releaseURL: `https://x.com/i/articles`,
      };
    }

    const publishUrl = `https://api.x.com/2/articles/${draftJson.data.id}/publish`;
    let publishResponse: Response;
    try {
      publishResponse = await this.fetch(publishUrl, {
        method: 'POST',
        headers: {
          Authorization: this.authorization('POST', publishUrl, accessToken),
          'Content-Type': 'application/json',
        },
      });
    } catch (err) {
      // The draft is made by now: a renewed token and finalizePost run
      // again (refreshRepeat) would make a second one.
      if (err instanceof RefreshToken) {
        throw new BadBody(
          this.identifier,
          '{}',
          Buffer.from('{}'),
          'X created the article draft but could not publish it, check your drafts on X'
        );
      }
      throw err;
    }
    const publishJson = (await publishResponse.json()) as {
      data?: { post_id: string };
      errors?: any[];
    };

    if (publishJson?.errors?.length) {
      console.log(
        'X article publish returned errors:',
        JSON.stringify(publishJson.errors),
      );
    }

    if (!publishJson?.data?.post_id) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(publishJson),
        Buffer.from('{}'),
        'X created the article draft but could not publish it, check your drafts on X',
      );
    }

    return {
      status: 'completed',
      postId: publishJson.data.post_id,
      releaseURL: `https://twitter.com/${integration.profile}/status/${publishJson.data.post_id}`,
    };
  }

  override async finalizePost(
    accessToken: string,
    pendingData: XPendingData,
    integration: Integration,
  ): Promise<PendingCheckResponse> {
    // Create with an arm -> confirm -> publish handshake: the create only runs
    // after checkPostStatus witnessed the intent, so a run that dies
    // mid-create is detectable and the tweet is never published twice. The
    // same protection covers articles - creating a draft isn't idempotent
    // either.
    if (!pendingData.attempting || !pendingData.confirmed) {
      return {
        status: 'pending',
        pendingData: { ...pendingData, attempting: true, confirmed: false },
      };
    }

    if (pendingData.settings?.post_type === 'article') {
      return this.finalizeArticle(accessToken, pendingData, integration);
    }

    const settings = pendingData.settings || {};
    const mediaIds = (pendingData.mediaIds || []).filter((f) => f);

    const tweetUrl = 'https://api.x.com/2/tweets';
    const tweetBody = {
      ...(!settings.who_can_reply_post ||
      settings.who_can_reply_post === 'everyone'
        ? {}
        : {
            reply_settings: settings.who_can_reply_post,
          }),
      ...(settings.community
        ? {
            share_with_followers: true,
            community_id: settings.community?.split('/').pop() || '',
          }
        : {}),
      text: this.stripLinks()
        ? removeLinks(pendingData.message)
        : pendingData.message,
      ...(mediaIds.length ? { media: { media_ids: mediaIds } } : {}),
      made_with_ai: this.assetBoolean(settings.made_with_ai),
      paid_partnership: this.assetBoolean(settings.paid_partnership),
    };

    const tweetResponse = await this.fetch(tweetUrl, {
      method: 'POST',
      headers: {
        Authorization: this.authorization('POST', tweetUrl, accessToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(tweetBody),
    });
    const { data } = (await tweetResponse.json()) as {
      data: { id: string };
    };

    return {
      status: 'completed',
      postId: data.id,
      releaseURL: `https://twitter.com/${integration.profile}/status/${data.id}`,
    };
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that still
  // run and don't know how to resolve a `pending` response - they wait for the
  // transcoding and create the tweet inside the activity like before.
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      community?: string;
      who_can_reply_post:
        | 'everyone'
        | 'following'
        | 'mentionedUsers'
        | 'subscribers'
        | 'verified';
      made_with_ai?: boolean;
      paid_partnership?: boolean;
    }>[],
    integration: Integration,
  ): Promise<PostResponse[]> {
    const [response] = await this.postPending(
      id,
      accessToken,
      postDetails,
      integration,
    );

    let pendingData = response.pendingData;
    const started = Date.now();

    // eslint-disable-next-line no-constant-condition
    while (true) {
      // Cap below the 10-minute activity timeout of the old workflows using
      // this method: failing here is safe (the tweet is only created once the
      // media is ready), timing the activity out is not - a retried activity
      // would upload and publish again.
      if (Date.now() - started > 8 * 60 * 1000) {
        throw new BadBody(
          this.identifier,
          '{}',
          Buffer.from('{}'),
          'X took too long to process the media, please try again',
        );
      }

      const check = await this.checkPostStatus(
        accessToken,
        pendingData,
        integration,
      );

      if (check.status === 'pending') {
        pendingData = check.pendingData;
        await timer(20000);
        continue;
      }

      const result =
        check.status === 'ready'
          ? await this.finalizePost(accessToken, check.pendingData, integration)
          : check;

      if (result.status === 'completed') {
        return [
          {
            postId: result.postId,
            id: response.id,
            releaseURL: result.releaseURL,
            status: 'posted',
          },
        ];
      }

      // finalize only armed the handshake (nothing to wait for), loop straight
      // into the witnessing check
      pendingData = result.pendingData;
    }
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<{
      active_thread_finisher: boolean;
      thread_finisher: string;
      made_with_ai?: boolean;
      paid_partnership?: boolean;
    }>[],
    integration: Integration,
  ): Promise<PostResponse[]> {
    const client = this.getClient(accessToken);
    const [commentPost] = postDetails;

    // upload media for the comment
    const uploadAll = await this.uploadMedia(client, [commentPost]);

    const media_ids = (uploadAll[commentPost.id] || []).filter((f) => f);

    const replyToId = lastCommentId || postId;

    // Comments are always tweets - flatten the editor HTML to plain text.
    const commentText = this.toTweetText(commentPost.message);

    const tweetUrl = 'https://api.x.com/2/tweets';
    const tweetBody = {
      text: this.stripLinks() ? removeLinks(commentText) : commentText,
      ...(media_ids.length ? { media: { media_ids } } : {}),
      reply: { in_reply_to_tweet_id: replyToId },
      made_with_ai: this.assetBoolean(commentPost?.settings?.made_with_ai),
      paid_partnership: this.assetBoolean(
        commentPost?.settings?.paid_partnership,
      ),
    };

    const tweetResponse = await this.fetch(tweetUrl, {
      method: 'POST',
      headers: {
        Authorization: this.authorization('POST', tweetUrl, accessToken),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(tweetBody),
    });
    const { data } = (await tweetResponse.json()) as {
      data: { id: string };
    };

    return [
      {
        postId: data.id,
        id: commentPost.id,
        releaseURL: `https://twitter.com/${integration.profile}/status/${data.id}`,
        status: 'posted',
      },
    ];
  }

  // The latest posts of the window, one page (X_ANALYTICS_MAX_POSTS). Each
  // post comes with its metrics, so no lookup by ids follows: it was a
  // second request for posts just read (X bills a post once per UTC day,
  // so it cost nothing more), and X refuses more than 100 ids in one.
  // https://docs.x.com/x-api/users/get-posts (max_results 5 to 100)
  private loadLatestTweets = async (
    client: TwitterApi,
    id: string,
    until: string,
    since: string,
  ): Promise<TweetV2[]> => {
    const tweets = await client.v2.userTimeline(id, {
      'tweet.fields': ['public_metrics'],
      'user.fields': [],
      'poll.fields': [],
      'place.fields': [],
      'media.fields': [],
      exclude: ['replies', 'retweets'],
      start_time: since,
      end_time: until,
      max_results: X_ANALYTICS_MAX_POSTS,
    });

    return tweets.data.data || [];
  };

  async analytics(
    id: string,
    accessToken: string,
    date: number,
  ): Promise<AnalyticsData[]> {
    if (this.analyticsDisabled()) {
      return [];
    }

    const until = dayjs().endOf('day');
    const since = dayjs().subtract(date > 100 ? 100 : date, 'day');

    const client = this.getClient(accessToken);

    try {
      const tweets = uniqBy(
        await this.loadLatestTweets(
          client,
          id,
          until.format('YYYY-MM-DDTHH:mm:ssZ'),
          since.format('YYYY-MM-DDTHH:mm:ssZ'),
        ),
        (p) => p.id,
      );

      if (tweets.length === 0) {
        return [];
      }

      const metrics = sumXPublicMetrics(
        tweets.map((tweet) => tweet.public_metrics)
      );

      const xChannelLabels: Record<string, string> = {
        impression_count: 'Impressions',
        like_count: 'Likes',
        retweet_count: 'Retweets',
        reply_count: 'Replies',
        quote_count: 'Quotes',
        bookmark_count: 'Bookmarks',
      };

      return Object.entries(metrics).map(([key, value]) => ({
        label: xChannelLabels[key] || key,
        percentageChange: 5,
        // a start and an end value, the window's total: not a daily series
        notDaily: true,
        data: [
          {
            total: String(0),
            date: since.format('YYYY-MM-DD'),
          },
          {
            total: String(value),
            date: until.format('YYYY-MM-DD'),
          },
        ],
      }));
    } catch (err: any) {
      if (
        err instanceof RefreshToken ||
        err instanceof Disconnect ||
        err instanceof BadBody
      ) {
        throw err;
      }
      // twitter-api-v2 throws ApiResponseError, which never passes through
      // this.fetch/handleErrors: classify it here so revoked tokens and
      // missing scopes fail as reconnect, not as an empty period.
      this.throwIfCannotFetch(err, err?.code);
      console.log(err);
    }
    return [];
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number,
  ): Promise<AnalyticsData[]> {
    if (this.analyticsDisabled()) {
      return [];
    }

    const today = dayjs().format('YYYY-MM-DD');

    const client = this.getClient(accessToken);

    try {
      // Fetch the specific tweet with public metrics
      const tweet = await client.v2.singleTweet(postId, {
        'tweet.fields': ['public_metrics', 'created_at'],
      });

      if (!tweet?.data?.public_metrics) {
        return [];
      }

      const metrics = tweet.data.public_metrics;

      const result: AnalyticsData[] = [];

      if (metrics.impression_count !== undefined) {
        result.push({
          label: 'Impressions',
          percentageChange: 0,
          data: [{ total: String(metrics.impression_count), date: today }],
        });
      }

      if (metrics.like_count !== undefined) {
        result.push({
          label: 'Likes',
          percentageChange: 0,
          data: [{ total: String(metrics.like_count), date: today }],
        });
      }

      if (metrics.retweet_count !== undefined) {
        result.push({
          label: 'Retweets',
          percentageChange: 0,
          data: [{ total: String(metrics.retweet_count), date: today }],
        });
      }

      if (metrics.reply_count !== undefined) {
        result.push({
          label: 'Replies',
          percentageChange: 0,
          data: [{ total: String(metrics.reply_count), date: today }],
        });
      }

      if (metrics.quote_count !== undefined) {
        result.push({
          label: 'Quotes',
          percentageChange: 0,
          data: [{ total: String(metrics.quote_count), date: today }],
        });
      }

      if (metrics.bookmark_count !== undefined) {
        result.push({
          label: 'Bookmarks',
          percentageChange: 0,
          data: [{ total: String(metrics.bookmark_count), date: today }],
        });
      }

      return result;
    } catch (err: any) {
      if (
        err instanceof RefreshToken ||
        err instanceof Disconnect ||
        err instanceof BadBody
      ) {
        throw err;
      }
      this.throwIfCannotFetch(err, err?.code);
      console.log('Error fetching X post analytics:', err);
    }

    return [];
  }

  async postsAnalytics(
    integrationId: string,
    accessToken: string,
    platformPostIds: string[],
  ): Promise<NormalizedPostMetrics[]> {
    if (this.analyticsDisabled() || platformPostIds.length === 0) {
      return [];
    }

    const client = this.getClient(accessToken);

    const ids = uniqBy(platformPostIds, (id) => id);
    const rows: NormalizedPostMetrics[] = [];

    for (const batch of chunk(ids, 100)) {
      try {
        const data = await client.v2.tweets(batch, {
          'tweet.fields': ['public_metrics'],
        });
        for (const tweet of data.data || []) {
          rows.push(mapXPublicMetrics(tweet.id, tweet.public_metrics));
        }
      } catch (err: any) {
        if (
          err instanceof RefreshToken ||
          err instanceof Disconnect ||
          err instanceof BadBody
        ) {
          throw err;
        }
        this.throwIfCannotFetch(err, err?.code);
        console.log('Error fetching an X posts analytics batch:', err);
      }
    }

    return rows;
  }

  override async mention(token: string, d: { query: string }) {
    const client = this.getClient(token);

    try {
      const data = await client.v2.userByUsername(d.query, {
        'user.fields': ['username', 'name', 'profile_image_url'],
      });

      if (!data?.data?.username) {
        return [];
      }

      return [
        {
          id: data.data.username,
          image: upgradeProfileImageUrl(data.data.profile_image_url),
          label: data.data.name,
        },
      ];
    } catch (err) {
      // An OAuth 2.0 token past its two hours is renewed and asked again by
      // the caller, not read as "nobody by that name". An OAuth 1.0a one
      // never expires, and answers nobody as before.
      if (!this.isOAuth1Token(token)) {
        this.throwIfTokenRefused(err);
      }
      console.log(err);
    }
    return [];
  }

  mentionFormat(idOrHandle: string, name: string) {
    return `@${idOrHandle}`;
  }
}
