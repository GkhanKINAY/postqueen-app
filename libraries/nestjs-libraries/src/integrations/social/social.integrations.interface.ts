import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { CreditPricing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';

export interface ClientInformation {
  client_id: string;
  client_secret: string;
  instanceUrl: string;
}
export interface IAuthenticator {
  authenticate(
    params: {
      code: string;
      codeVerifier: string;
      refresh?: string;
    },
    clientInformation?: ClientInformation,
  ): Promise<AuthTokenDetails | string>;
  refreshToken(refreshToken: string): Promise<AuthTokenDetails>;
  reConnect?(
    id: string,
    requiredId: string,
    accessToken: string,
  ): Promise<Omit<AuthTokenDetails, 'refreshToken' | 'expiresIn'>>;
  /**
   * For a provider that keeps facts about a channel in its
   * additionalSettings when its page is picked (fetchPageInformation's): the
   * entries a channel connected before that is missing, read with the token
   * a refresh just got. Given the channel's entries, it reads only when one
   * is missing, and answers the ones to add; an entry the channel has is
   * never replaced, so an edit in Publishing options stays.
   */
  missingAdditionalSettings?(
    accessToken: string,
    internalId: string,
    current: { title?: string }[],
  ): Promise<AuthTokenDetails['additionalSettings']>;
  /**
   * Gives up PostQueen's access at the platform, for a platform whose terms
   * ask for it when someone removes their channel. Called with the channel's
   * tokens when it is removed, and by the hourly erase for channels removed
   * before then, whose tokens may already be replaced; never while another
   * live channel may sign in through the same person, since one grant can
   * back several. A token the platform no longer knows counts as done, and an
   * error says why without the token. Omit it when there is nothing to revoke.
   */
  revokeAccess?(accessToken: string, refreshToken?: string): Promise<void>;
  /**
   * The OAuth client this provider signs people in with, for providers that
   * can share one (Google's products on one Google Cloud client). A revoke
   * ends the person's grant for every provider on that client, so their live
   * channels count when deciding whether a revoke is safe.
   */
  oauthClientId?: () => string | undefined;
  generateAuthUrl(
    clientInformation?: ClientInformation,
  ): Promise<GenerateAuthUrlResponse>;
  /**
   * The channel's metrics over the last `date` days. `offset` moves that
   * window back by as many days, its length unchanged: `offset = date` is the
   * previous period. Only a provider with `analyticsPreviousPeriod` is ever
   * called with an offset.
   */
  analytics?(
    id: string,
    accessToken: string,
    date: number,
    offset?: number,
  ): Promise<AnalyticsData[]>;
  /**
   * One post's metrics for the Statistics modal. `integration` is the channel
   * the post was published on, for a provider that needs more than its token
   * to reach the post (a self-hosted instance's address).
   */
  postAnalytics?(
    integrationId: string,
    accessToken: string,
    postId: string,
    fromDate: number,
    integration?: Integration,
  ): Promise<AnalyticsData[]>;
  /**
   * The final post id and URL to persist when the stored releaseId is still an
   * intermediate one (a publish id the platform swaps for the public post id
   * later). `pending` while the platform has no final id yet, `unavailable`
   * when the post will never get one (not published for public viewing),
   * undefined when there is nothing to resolve.
   */
  resolveReleaseId?(
    accessToken: string,
    releaseId: string,
    integration: Integration,
    settings: any,
    releaseURL: string,
  ): Promise<
    | { postId: string; releaseURL: string }
    | { pending: true }
    | { unavailable: true }
    | undefined
  >;
  /** The URL of a post the user connected by hand (Connect Post). */
  releaseUrl?(
    accessToken: string,
    releaseId: string,
    integration: Integration,
  ): Promise<string | undefined>;
  /**
   * Lifetime totals for many platform post ids at once. Used by the snapshot
   * sync, never by the per-post Statistics modal (that still calls
   * `postAnalytics`). Omit a field when this provider does not fetch it —
   * callers must treat `null` as "unknown", never as zero.
   */
  postsAnalytics?(
    integrationId: string,
    accessToken: string,
    platformPostIds: string[],
  ): Promise<NormalizedPostMetrics[]>;
  /**
   * Whether the platform can still report metrics for this published post.
   * The snapshot sync skips a post this returns false for, so a post the
   * platform can never answer for (a story deleted after 24 hours) costs no
   * request on every sync. Omit it to sync every published post.
   */
  postMetricsAvailable?(post: {
    settings: Record<string, any>;
    publishDate: Date;
  }): boolean;
  /**
   * Runtime kill switches belong to the provider so analytics callers stay
   * generic. When true, neither sync targets nor post-metric UI rows are
   * exposed for this provider.
   */
  analyticsDisabled?: () => boolean;
  analyticsIntervals?: readonly number[];
  /**
   * Whether analytics() honours `offset` and the platform keeps enough
   * history, so a channel view also loads the previous period for the
   * comparison. That is a second read, so a platform that bills reads (and a
   * manual-only provider) leaves it off.
   */
  analyticsPreviousPeriod?: boolean;
  /**
   * How many days back analytics reads this provider: the posts the snapshot
   * sync reads, and the channel overview of a manual-only provider. Omit it
   * for the default (90). A platform that bills every read keeps it short.
   */
  analyticsLookbackDays?: number;
  /**
   * The most posts one read of this provider's numbers asks about, the
   * newest first: the post numbers the snapshot sync reads and, in the
   * provider, its channel overview. Omit it for no cap. A platform that
   * bills every read keeps it small.
   */
  analyticsMaxPosts?: number;
  /**
   * When true, nothing reads this provider's analytics on its own: no hourly
   * or stale post sync, and a page view or the public API gets the channel
   * overview last stored instead of asking the platform. Its numbers move
   * only when someone presses Refresh in analytics.
   */
  analyticsManualOnly?: boolean;
  /**
   * How many days this provider's post statistics may be kept, for a
   * platform whose terms limit it. The hourly sync deletes older snapshots,
   * removed channels included. Omit it to keep them.
   */
  analyticsRetentionDays?: number;
  /**
   * How many days a connected channel's name and picture may be kept before
   * they are read again, and kept after the channel is removed, for a platform
   * whose terms limit it. The hourly run reads them again through
   * fetchPageInformation(token, { page: internalId }) when due, and replaces
   * a removed channel's with the network's name once it has been removed this
   * long. Omit it to keep them as they are.
   */
  profileRetentionDays?: number;
  /**
   * How many days after a channel is removed what its network gave PostQueen
   * may be kept, for a platform whose terms limit it: its name, picture,
   * public name and ids, its post statistics, and the links, errors and
   * notices of its posts. The hourly run deletes them once the channel has
   * been removed this long. Omit it to keep them.
   */
  removedDataRetentionDays?: number;
  /**
   * How many days a channel that needs reconnecting, or whose setup was never
   * finished, may keep what its network gave PostQueen, for a platform whose
   * terms limit it. After that the hourly run deletes its name, picture,
   * statistics, post links and credentials but keeps the channel and its
   * posts, so Reconnect brings it back with fresh ones. A setup never finished
   * and with no posts is removed instead. Omit it to keep them.
   */
  disconnectedDataRetentionDays?: number;
  /**
   * How many different accounts the platform lets post through PostQueen's
   * app in any 24 hours, for a platform that caps it per app: the next account
   * is refused at publish time. A daily run counts this provider's channels
   * that posted in the last 24 hours and, from half the cap, warns the alerts
   * channel in Slack, while there is still time to ask for more. Omit it when
   * the platform has no such cap.
   */
  dailyPostingAccountCap?: number;
  /**
   * How many posts the platform lets PostQueen's app publish in a day, for a
   * platform that caps the app as a whole rather than each account. Every
   * publish is counted against the platform's day, which starts at midnight
   * in `dailyPublishCapTimezone` (UTC when omitted), and the alerts channel
   * in Slack is warned when the count reaches half of it and again at 80%,
   * while there is still time to ask for more. Omit it when the platform has
   * no such cap.
   */
  dailyPublishCap?: number;
  dailyPublishCapTimezone?: string;
  changeNickname?(
    id: string,
    accessToken: string,
    name: string,
  ): Promise<{ name: string }>;
  changeProfilePicture?(
    id: string,
    accessToken: string,
    url: string,
  ): Promise<{ url: string }>;
  missing?(
    id: string,
    accessToken: string,
  ): Promise<{ id: string; url: string }[]>;
}

// A metric split by one dimension (content type, reaction, audience...).
export interface AnalyticsBreakdown {
  label: string;
  values: Array<{ label: string; total: string }>;
}

export interface AnalyticsData {
  label: string;
  data: Array<{ total: string; date: string }>;
  percentageChange: number;
  // The headline is the sum of the days unless `average` is set, for a
  // daily rate or a daily unique count. `unit` says how to show it.
  average?: boolean;
  unit?: 'percent' | 'seconds' | 'count';
  // A level read now (followers, a lifetime count), not a count per day:
  // the period value is the latest point, never the sum.
  aggregation?: 'latest';
  // The points are not one per day (a start and an end value): the period
  // value is shown, never charted.
  notDaily?: boolean;
  // The metric split by a dimension, shown in a panel of its own.
  breakdowns?: AnalyticsBreakdown[];
  // A rise is bad news (subscribers lost): the comparison shows it as such.
  lowerIsBetter?: boolean;
  // Set by the analytics service, never by a provider: the value for the
  // whole period (sum, average or latest point, as above), and the same
  // value over the previous period of the same length when the provider can
  // load it.
  total?: string;
  previous?: { total: string; from: string; to: string };
}

export type NormalizedPostMetrics = {
  platformPostId: string;
  impressions: number | null;
  reactions: number | null;
  comments: number | null;
  shares: number | null;
  raw?: Record<string, number>;
};

export type GenerateAuthUrlResponse = {
  url: string;
  codeVerifier: string;
  state: string;
};

export type AuthTokenDetails = {
  id: string;
  name: string;
  error?: string;
  accessToken: string; // The obtained access token
  refreshToken?: string; // The refresh token, if applicable
  expiresIn?: number; // The duration in seconds for which the access token is valid
  picture?: string;
  username: string;
  /**
   * The platform's id for the person who authorized the connection, when it
   * differs from `id` or may later: a page or business account connected
   * through someone's login has its own id. Stored on the channel so a
   * platform callback about that person (`verifyPlatformCallback`) can find
   * it. Optional; a provider without callbacks leaves it out.
   */
  platformUserId?: string;
  scopes?: string[]; // The permissions the user granted, when the platform reports them
  additionalSettings?: {
    title: string;
    description: string;
    type: 'checkbox' | 'text' | 'textarea';
    value: any;
    regex?: string;
  }[];
};

export interface ISocialMediaIntegration {
  post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
  ): Promise<PostResponse[]>; // Schedules a new post

  postPending?(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
  ): Promise<PostResponse[]>; // Like `post`, but may return a `pending` response the workflow resolves via checkPostStatus / finalizePost

  comment?(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration,
  ): Promise<PostResponse[]>; // Schedules a new post
}

export type PostResponse = {
  id: string; // The db internal id of the post
  postId: string; // The ID of the scheduled post returned by the platform
  releaseURL: string; // The URL of the post on the platform
  status: string; // Status of the operation or initial post status, 'pending' means the workflow must poll checkPostStatus
  pendingData?: any; // Opaque provider state used by checkPostStatus / finalizePost, never inspected by generic code
};

// Returned by checkPostStatus / finalizePost:
// 'pending' - the platform is still processing, poll again later
// 'ready' - processing is done, the workflow must call finalizePost to run the remaining mutations
// 'completed' - the post is fully published
//
// Contract: once finalizePost's mutations have actually gone through on the
// platform, checkPostStatus must return 'completed' - never 'ready' again -
// otherwise a finalizePost retry after an unknown-outcome failure would re-run
// the mutations and duplicate the post. The only exception: when finalizePost's
// mutation is idempotent (like setting a thumbnail), returning 'ready' again is
// allowed, since re-running it cannot duplicate anything.
export type PendingCheckResponse =
  | { status: 'pending'; pendingData: any }
  | { status: 'ready'; pendingData: any }
  | { status: 'completed'; postId: string; releaseURL: string };

export type PostDetails<T = any> = {
  id: string;
  message: string;
  settings: T;
  media?: MediaContent[];
  poll?: PollDetails;
};

export type PollDetails = {
  options: string[]; // Array of poll options
  duration: number; // Duration in hours for which the poll will be active
};

export type MediaContent = {
  type: 'image' | 'video'; // Type of the media content
  path: string;
  alt?: string;
  thumbnail?: string;
  thumbnailTimestamp?: number;
};

export type FetchPageInformationResult = {
  id: string;
  name: string;
  access_token: string;
  picture: string;
  username: string;
  /**
   * What the platform says about the page that the composer reads, kept as
   * the channel's additionalSettings when the page is picked, as
   * `authenticate`'s are when a channel connects. Omit it to keep what the
   * channel has.
   */
  additionalSettings?: AuthTokenDetails['additionalSettings'];
};

/**
 * Something a provider does that its network bills PostQueen for, priced by
 * the provider's `creditCost`.
 * - `publish`: one item of a thread (`index` 0 is the post itself), with the
 *   text as it is saved and the post's settings.
 * - `function`: a provider method the app calls by name
 *   (`/integrations/function`).
 * - `plug-check`: one run of a plug, which reads the post it watches.
 * - `plug-trigger`: a plug firing, or an internal plug acting.
 * - `post-metrics`: a manual analytics refresh reading `posts` posts the
 *   network has not been asked for yet this UTC day.
 * - `account-metrics`: the channel's overview, read once a UTC day by a
 *   manual refresh.
 */
export type CreditOperation =
  | { type: 'publish'; message: string; settings: any; index: number }
  | { type: 'function'; name: string }
  | { type: 'plug-check'; plug: string }
  | { type: 'plug-trigger'; plug: string; fields: Record<string, string> }
  | { type: 'post-metrics'; posts: number }
  | { type: 'account-metrics' };

export interface SocialProvider
  extends IAuthenticator, ISocialMediaIntegration {
  identifier: string;
  refreshWait?: boolean;
  // A token rejected by finalizePost means its mutation did not run (it makes
  // one mutating call): the post activity then refreshes the token and repeats
  // finalizePost itself. Without it the workflow refreshes and goes back to
  // checkPostStatus, which for an arm -> confirm -> publish provider finds the
  // confirmed attempt and stops with a false "may have already published".
  // Never set it when finalizePost can throw RefreshToken after a mutation
  // that cannot be repeated.
  refreshRepeat?: boolean;
  // postPending hands the network only the media, or opens an upload
  // session: the post itself (its text, its settings, the whole video) goes
  // in finalizePost, which creates it and can still be refused. The publish
  // activity then sends no "<network> accepted your post and is still
  // processing it" notice, which would not be true yet. Leave it unset where
  // postPending hands over the whole post for the network to process (an
  // Instagram or Threads container with its text, a TikTok upload, a
  // Facebook story's media), even when finalizePost then publishes it: the
  // network has accepted it and is processing it, as the notice says.
  pendingBeforeCreate?: boolean;
  convertToJPEG?: boolean;
  stripLinks?: (settings?: any) => boolean;
  /**
   * For a platform whose rules forbid the same text on more than one of its
   * accounts: the text a post carries there, from `message` as the publish
   * activity hands it over. A request that would put the same text on two
   * channels of this provider is refused before anything is saved, and this
   * is what is compared. Omit it where the platform has no such rule.
   */
  uniqueTextPerAccount?(message: string, settings?: any): string;
  /**
   * What an action costs from the credits balance, in hundredths
   * (`CREDIT_UNIT`), for a network that bills PostQueen per call. Nothing, or
   * 0, is free. The generic code asks and charges; what the price depends on
   * stays here. `creditPricing` is the organization's price list.
   */
  creditCost?(
    op: CreditOperation,
    creditPricing: CreditPricing
  ): number | undefined;
  refreshCron?: boolean;
  /**
   * Whether the token a channel of this provider holds never expires, so the
   * expiry stored with it is not a reason to refresh it. A Facebook Page
   * token taken from a long-lived user token has no expiration date, and the
   * provider has nothing to refresh it with: a refresh only fails and asks
   * the person to reconnect a channel that works. A token the platform
   * rejects on a post still goes through refresh as before. Such a provider
   * says cannotRefreshToken as well.
   */
  tokenNeverExpires?: boolean;
  /**
   * Whether this provider has nothing to renew a token with: its
   * refreshToken answers no access token, so a refresh can only fail, flag
   * the channel and email its person to reconnect. A refresh the code starts
   * on its own, before the token was refused, is then skipped, and so is one
   * after a read the platform refused (analytics, a post's statistics or
   * link): one refused read says nothing about publishing, as an insights
   * permission can be missing while posts go out. A token the platform
   * rejects on a post still goes through refresh as before.
   */
  cannotRefreshToken?: boolean;
  /**
   * For a platform retiring the kind of token older channels hold: whether
   * a stored token is of that kind and this instance has what it takes to
   * exchange it now. A boot job exchanges every such channel
   * (`IntegrationService.exchangeStoredTokens`). Unset: nothing to exchange.
   */
  exchangeableToken?(token: string): boolean;
  /**
   * The platform's replacement for such a token, without the person signing
   * in again. Asked once per login: every channel of that login takes the
   * answer. 'refused': the platform will never take this token, the channel
   * needs a reconnect. 'later': not this time, it is asked again. 'stop':
   * this instance cannot exchange any token (its keys are wrong), nothing
   * more is asked.
   */
  exchangeToken?(
    token: string
  ): Promise<AuthTokenDetails | 'refused' | 'later' | 'stop'>;
  /**
   * For a platform whose terms ask an app to check the tokens it keeps on a
   * schedule (Twitch: when it starts and hourly after). The hourly run asks
   * it for every live channel of the provider whose token has not expired:
   * false means the platform no longer accepts the token, and the channel
   * goes through the usual refresh, which renews it or asks its person to
   * reconnect. A check that could not be made answers true: it says nothing
   * about the token. Omit it when the platform asks for no such check.
   */
  validateSession?(
    accessToken: string,
    integration: Integration
  ): Promise<boolean>;
  /**
   * Whether postAnalytics reads without the channel's token (with the app's
   * own key), so a token past its stored expiry is not refreshed before a
   * post's statistics are read: the refresh would only rotate the token, and
   * a refused one would flag the channel and email its person to reconnect.
   */
  noRefreshBeforeCall?: boolean;
  // A message for the person whose channel could not be refreshed, when the
  // provider recognises why (e.g. a policy on their side they can change).
  refreshErrorMessage?(err: any): string | undefined;
  /**
   * A refusal only PostQueen can fix, such as its own balance with the
   * platform running out: the warning for the alerts channel in Slack, or
   * nothing. Asked with the platform's answer when a publish fails; the same
   * warning goes out at most once an hour.
   */
  ownerAlert?(body: string): string | undefined;
  dto?: any;
  maxLength: (additionalSettings?: any, settings?: any) => number;
  /**
   * `texts` runs parallel to `posts`: the text of the main post and of each
   * comment exactly as `post` / `comment` will receive it in `message` (so an
   * `html` editor still gets its markup). Optional, so a provider that only
   * looks at media ignores it.
   */
  checkValidity(
    posts: Array<{ path: string; thumbnail?: string; alt?: string }[]>,
    settings: any,
    additionalSettings: any[],
    texts?: string[],
  ): Promise<string | true>;
  checkPostStatus(
    accessToken: string,
    pendingData: any,
    integration: Integration,
  ): Promise<PendingCheckResponse>;
  migrationMatch(
    auth: Pick<AuthTokenDetails, 'id' | 'username'>,
    integration: Integration,
  ): boolean;
  finalizePost(
    accessToken: string,
    pendingData: any,
    integration: Integration,
  ): Promise<PendingCheckResponse>;
  isWeb3?: boolean;
  isChromeExtension?: boolean;
  extensionCookies?: { name: string; domain: string }[];
  editor: 'none' | 'normal' | 'markdown' | 'html';
  /**
   * The settings key of this platform's own "Made with AI" label (a boolean
   * in the post's settings). The composer ticks it when media our generators
   * made is attached, where the person sees it and can untick it. Unset: the
   * platform has none.
   */
  aiLabelSetting?: string;
  /**
   * Whether a post saved without the label (MCP, the public API, the CLI,
   * Auto Post, a Copilot card) gets it set for media our generators made.
   * Only where sending the label is safe for every account: a parameter the
   * platform documents for every API version, or an edit after publishing
   * that cannot fail the post. A label parameter a platform has only just
   * added can fail a publish for some, and keeps the composer's tick only.
   */
  aiLabelAutoApply?: boolean;
  inlineImages?: (settings?: any) => boolean;
  customFields?: () => Promise<
    {
      key: string;
      label: string;
      defaultValue?: string;
      validation: string;
      type: 'text' | 'password';
      hint?: string;
    }[]
  >;
  name: string;
  toolTip?: string;
  /**
   * Which group this provider sits in on the Add Channel grid.
   *
   * It lives on the provider rather than in a list on the frontend on purpose:
   * a map maintained elsewhere is one someone forgets to update when they add a
   * provider, and the provider then vanishes from the only screen that can
   * connect it. Unset is fine — anything without a category falls into the
   * default group, so forgetting costs a placement, never a channel.
   */
  category?: 'social' | 'chat' | 'video' | 'business' | 'publishing';
  /**
   * Whether connecting this provider is held back until the trial ends.
   *
   * It sits on the provider for the same reason `category` does: the check that
   * uses it is generic, and a list of locked identifiers kept somewhere else is
   * a list that goes stale. A provider that says nothing is not locked.
   *
   * Only ever applied when billing is on and the organization is actually
   * trialing, and only to *new* connections — an already connected channel
   * keeps working, because silencing a channel someone is publishing through is
   * a worse outcome than letting one trial account keep it.
   */
  trialLocked?: boolean;
  /**
   * Whether the Add Channel grid shows a NEW corner badge on this provider.
   *
   * Same placement rule as `category` / `trialLocked`: the flag lives on the
   * provider so the grid stays generic and forgetting to list an id elsewhere
   * cannot leave a stale badge (or miss one). Unset means no badge.
   */
  isNew?: boolean;
  oneTimeToken?: boolean;
  isBetweenSteps: boolean;
  /**
   * Whether the page picker after the login takes several pages at once,
   * each saved as a channel, as upstream's multiAdd. Without it one page is
   * picked per save.
   */
  multiAdd?: boolean;
  /**
   * Whether a channel of this provider can publish only once a page (or
   * account) was picked after the login. A channel that still holds the
   * login's id is then listed as unfinished, and its posts are stopped before
   * they are charged or sent.
   */
  pageRequiredToPost?: boolean;
  /**
   * Whether an id of this provider's channels is a page's id (not the id of
   * the login that picks the pages). Unset means the provider cannot tell.
   */
  isPageId?: (internalId: string) => boolean;
  scopes: string[];
  // Asked for at connect only when automations are on (see requestedScopes),
  // never required: a connect without them still works
  optionalScopes?: string[];
  externalUrl?: (
    url: string,
  ) => Promise<{ client_id: string; client_secret: string }>;
  mention?: (
    token: string,
    data: { query: string },
    id: string,
    integration: Integration,
  ) => Promise<
    | { id: string; label: string; image: string; doNotCache?: boolean }[]
    | { none: true }
  >;
  mentionFormat?(idOrHandle: string, name: string): string;
  fetchPageInformation?(
    accessToken: string,
    data: any,
  ): Promise<FetchPageInformationResult>;
  /**
   * Checks a callback the platform sent about one of its users (a data
   * deletion request, or the user removing the app) against this provider's
   * own app secret. Returns the platform's id for that user, or null when the
   * request was not signed by this provider's app. A provider without
   * platform callbacks leaves it out, and its callback routes answer 404.
   *
   * Every provider whose secret verifies the same request is covered by it,
   * which is how one app's callback reaches all the providers that share it.
   */
  verifyPlatformCallback?(
    signedRequest: string,
  ): Promise<{ platformUserId: string } | null>;
  // Automations: the platform webhooks of comments and messages
  automationWebhookGroup?: string; // Providers with the same group share one webhook callback and take each other's deliveries, so they must read the same payload format (Meta apps have a single Instagram callback for Facebook Login and Instagram Login)
  automationVerification?(
    request: AutomationWebhookRequest
  ): Promise<string | boolean>; // GET: the challenge to answer or false, POST: whether the signature is valid
  automationEvents?(payload: any): AutomationEvent[]; // Every comment and message of one webhook delivery
  subscribeToAutomations?(integration: Integration): Promise<void>; // Without it the platform sends no webhook for this channel
  grantedScopes?(integration: Integration): Promise<string[] | undefined>; // The permissions the channel's token has now, asked from the platform: fills them for channels connected before they were saved
  automationCommentExists?(
    integration: Integration,
    comment: AutomationComment
  ): Promise<boolean>; // Asked before answering: the comment is still there, from that person, on that post and recent. A forged or replayed webhook is never answered
}

export interface AutomationWebhookRequest {
  method: string;
  query: Record<string, any>;
  headers: Record<string, any>;
  body?: any;
  rawBody?: Buffer;
}

export type AutomationEvent =
  | {
      type: 'comment';
      accountId: string; // The channel's internalId
      postIds: string[]; // The releaseIds the commented post can be stored with, the media the comment is on first
      commentId: string;
      senderId: string;
      senderName?: string;
      text: string;
    }
  | {
      type: 'message';
      accountId: string;
      senderId: string;
      text: string;
    };

export interface AutomationComment {
  id: string;
  postId: string;
  senderId: string;
}
