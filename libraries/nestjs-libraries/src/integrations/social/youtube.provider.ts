import {
  AnalyticsData,
  AuthTokenDetails,
  NormalizedPostMetrics,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { mapYouTubeVideoStatistics } from '@gitroom/nestjs-libraries/integrations/social/post-metrics.map';
import { chunk } from 'lodash';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import {
  YoutubeSettingsDto,
  YOUTUBE_CHANNEL_MADE_FOR_KIDS,
  YOUTUBE_TAGS_TOO_LONG,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/youtube.settings.dto';
import {
  BadBody,
  Disconnect,
  MEDIA_READ_SLOW,
  mediaStoreBusy,
  NotEnoughScopes,
  PublishedWithError,
  RefreshToken,
  RefreshUnavailable,
  SocialAbstract,
  ValidityMedia,
  rangeReadFailure,
  stripQuery,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import * as process from 'node:process';
import dayjs from 'dayjs';
import { timer } from '@gitroom/helpers/utils/timer';
import { createReadStream } from 'fs';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { setHeartbeatDetails } from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import {
  upgradeProfileImageUrl,
  youtubeChannelPictureUrl,
} from '@gitroom/nestjs-libraries/integrations/upgrade.profile.image.url';
import { DashboardFunction } from '@gitroom/nestjs-libraries/integrations/dashboard.function.decorator';

const clientAndYoutube = () => {
  const client = new google.auth.OAuth2({
    clientId: process.env.YOUTUBE_CLIENT_ID,
    clientSecret: process.env.YOUTUBE_CLIENT_SECRET,
    redirectUri: `${process.env.FRONTEND_URL}/integrations/social/youtube`,
  });

  const youtube = (newClient: OAuth2Client) =>
    google.youtube({
      version: 'v3',
      auth: newClient,
    });

  const youtubeAnalytics = (newClient: OAuth2Client) =>
    google.youtubeAnalytics({
      version: 'v2',
      auth: newClient,
    });

  const oauth2 = (newClient: OAuth2Client) =>
    google.oauth2({
      version: 'v2',
      auth: newClient,
    });

  return { client, youtube, oauth2, youtubeAnalytics };
};

@Rules(
  [
    'YouTube must have on video attachment, it cannot be empty.',
    'If the video was made or altered with AI, ask the user if they want to mark it as AI, and set made_with_ai to true only when they say yes. When made_with_ai is left out, PostQueen sets it to true for media its own generators made (aiGenerated in mediaListTool); send false only when the user wants that post unlabeled. YouTube asks for it only when the content looks realistic, not for animation or clearly unrealistic content.',
    "Leave selfDeclaredMadeForKids out unless the user said whether the video is made for kids: the channel's own setting then applies.",
    'Set paid_product_placement to true when the video includes paid promotion (a paid product placement, sponsorship or endorsement); it is sent as false otherwise.',
  ].join(' ')
)
export class YoutubeProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 200; // YouTube has strict upload quotas
  identifier = 'youtube';
  analyticsIntervals = [7, 30, 90] as const;
  // The Analytics API has no lookback limit, so the previous period loads too
  analyticsPreviousPeriod = true;
  category = 'video' as const;
  name = 'YouTube';
  isBetweenSteps = true;
  // postPending only opens the upload session: the video exists once
  // finalizePost has sent its last byte.
  pendingBeforeCreate = true;
  dto = YoutubeSettingsDto;
  // YouTube's developer policies (III.D.2.3, III.E.4) limit what PostQueen
  // keeps. A removed channel's data goes within 7 days; here within a day.
  // Statistics stay at most 30 days. A channel's name and picture are read
  // again within 30 days; reading them weekly also confirms the token still
  // works, and a channel whose token cannot be refreshed loses its YouTube
  // data 14 days later, so at most 7 + 14 days after access ended, inside
  // YouTube's 30.
  analyticsRetentionDays = 29;
  profileRetentionDays = 8;
  removedDataRetentionDays = 1;
  disconnectedDataRetentionDays = 14;
  oauthClientId = () => process.env.YOUTUBE_CLIENT_ID;
  // youtube.force-ssl allows everything youtube does (editing, deleting,
  // playlists) plus comments, so youtube itself is not requested;
  // youtubepartner is only for YouTube content-owner partners.
  scopes = [
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/youtube.force-ssl',
    'https://www.googleapis.com/auth/youtube.readonly',
    'https://www.googleapis.com/auth/youtube.upload',
    'https://www.googleapis.com/auth/yt-analytics.readonly',
  ];

  // videos.insert has a quota of its own since 2026-06-01: 100 uploads a
  // day for the whole project, reset at midnight Pacific time (YouTube Data
  // API revision history, June 1, 2026). Warned about from half of it.
  dailyPublishCap = 100;
  dailyPublishCapTimezone = 'America/Los_Angeles';

  editor = 'normal' as const;
  aiLabelSetting = 'made_with_ai';
  aiLabelAutoApply = true;
  maxLength() {
    return 5000;
  }

  override async checkValidity(
    items: Array<ValidityMedia[]>,
    settings: any,
    additionalSettings: any[],
    [description = '']: string[] = []
  ): Promise<string | true> {
    const [firstItems] = items ?? [];
    if (items?.[0]?.length !== 1) {
      return 'You need one media';
    }
    if ((firstItems?.[0]?.path?.indexOf?.('mp4') ?? -1) === -1) {
      return 'Item must be a video';
    }
    // The videos resource allows any UTF-8 in the description except < and >,
    // and measures its 5,000 limit in bytes, not characters. Both used to be
    // found only after the upload, as invalidDescription.
    if (/[<>]/.test(description)) {
      return 'YouTube descriptions cannot contain < or >';
    }
    if (Buffer.byteLength(description, 'utf8') > 5000) {
      return 'YouTube descriptions can be at most 5,000 bytes, and accented letters, emoji and non-Latin scripts take 2 to 4 bytes each';
    }
    const [, ...comments] = items;
    if (comments.length && settings?.selfDeclaredMadeForKids === 'yes') {
      return 'YouTube turns comments off on videos made for kids. Remove the comment or set Made for kids to No';
    }
    if (comments.length && settings?.type === 'private') {
      return 'YouTube does not allow comments on private videos. Remove the comment or make the video public or unlisted';
    }
    if (comments.some((media) => media?.length)) {
      return 'YouTube comments cannot contain media';
    }
    return true;
  }

  override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body';
        value: string;
      }
    | undefined {
    if (body.includes('invalidTags')) {
      return {
        type: 'bad-body',
        value: YOUTUBE_TAGS_TOO_LONG,
      };
    }

    if (body.includes('invalidTitle')) {
      return {
        type: 'bad-body',
        value:
          'YouTube refused the title, so nothing was uploaded. Use 1 to 100 characters without < or >.',
      };
    }

    if (body.includes('invalidDescription')) {
      return {
        type: 'bad-body',
        value:
          'Your video description is invalid, it may contain disallowed characters such as < or >.',
      };
    }

    if (body.includes('invalidCategoryId')) {
      return {
        type: 'bad-body',
        value: 'The selected video category is invalid.',
      };
    }

    if (body.includes('invalidPublishAt')) {
      return {
        type: 'bad-body',
        value: 'The scheduled publishing time is invalid.',
      };
    }

    if (body.includes('invalidRecordingDetails')) {
      return {
        type: 'bad-body',
        value: 'The recording details for the video are invalid.',
      };
    }

    if (body.includes('invalidVideoGameRating')) {
      return {
        type: 'bad-body',
        value: 'The video game rating is invalid.',
      };
    }

    if (body.includes('invalidFilename')) {
      return {
        type: 'bad-body',
        value: 'The video file name is invalid.',
      };
    }

    if (body.includes('defaultLanguageNotSet')) {
      return {
        type: 'bad-body',
        value:
          'We could not set the localized video details because no default language is set.',
      };
    }

    if (body.includes('invalidVideoMetadata')) {
      return {
        type: 'bad-body',
        value:
          'Some of the video details are invalid, please review the title, description and tags.',
      };
    }

    if (body.includes('mediaBodyRequired')) {
      return {
        type: 'bad-body',
        value:
          'The video file is missing or could not be read, please re-upload the video.',
      };
    }

    // thumbnails.set errors: the video is already live when they arrive, and
    // they come before 'youtube.thumbnail' (their domain) and
    // 'rateLimitExceeded' (a substring of uploadRateLimitExceeded)
    if (body.includes('invalidImage')) {
      return {
        type: 'bad-body',
        value:
          'Your video was uploaded to YouTube, but YouTube could not read the thumbnail. Set it in YouTube Studio with a JPG or PNG.',
      };
    }

    if (body.includes('uploadRateLimitExceeded')) {
      return {
        type: 'bad-body',
        value:
          'Your video was uploaded to YouTube, but this channel set too many thumbnails recently. Set this one later in YouTube Studio.',
      };
    }

    // The per-project "Video Uploads per day" cap arrives with the same
    // rateLimitExceeded reason as a short burst, so it is matched first.
    if (
      body.includes('defaultVideoInsertPerDayPerProject') ||
      body.includes('Video Uploads per day')
    ) {
      return {
        type: 'bad-body',
        value:
          'PostQueen reached its daily YouTube upload limit, so nothing was uploaded. The limit resets at midnight Pacific time. Reschedule this post for later.',
      };
    }

    // The project's daily API units: it can also run out on a later call
    // (the thumbnail, a comment), after the video is live.
    if (body.includes('quotaExceeded')) {
      return {
        type: 'bad-body',
        value:
          'PostQueen reached its daily YouTube limit, which resets at midnight Pacific time.',
      };
    }

    if (body.includes('rateLimitExceeded')) {
      return {
        type: 'bad-body',
        value:
          'You are sending requests too quickly, please wait a little while and try again.',
      };
    }

    if (body.includes('uploadLimitExceeded')) {
      return {
        type: 'bad-body',
        value:
          'You have reached your daily upload limit, please try again tomorrow.',
      };
    }

    if (body.includes('commentsDisabled')) {
      return {
        type: 'bad-body',
        value: 'Comments are turned off for this video on YouTube.',
      };
    }

    if (body.includes('youtubeSignupRequired')) {
      return {
        type: 'bad-body',
        value:
          'This Google account has no YouTube channel yet. Create one on youtube.com, then reconnect.',
      };
    }

    if (body.includes('insufficientPermissions')) {
      return {
        type: 'bad-body',
        value:
          'PostQueen is missing a YouTube permission. Reconnect the channel and allow every permission.',
      };
    }

    if (body.includes('youtube.thumbnail')) {
      return {
        type: 'bad-body',
        value:
          'Your video was uploaded to YouTube successfully, but we could not set the thumbnail: custom thumbnails require a phone-verified YouTube channel. Verify your channel at youtube.com/verify, and set this video\'s thumbnail manually in YouTube Studio.',
      };
    }

    if (body.includes('Unauthorized')) {
      return {
        type: 'refresh-token',
        value:
          'The YouTube sign-in expired or is no longer valid. Reconnect the channel.',
      };
    }

    if (body.includes('UNAUTHENTICATED') || body.includes('invalid_grant')) {
      return {
        type: 'refresh-token',
        value: 'Reconnect your YouTube channel.',
      };
    }

    return undefined;
  }

  refreshErrorMessage(err: any): string | undefined {
    const data = err?.response?.data || {};
    const text = `${data.error_subtype || ''} ${data.error_description || ''} ${
      err?.message || ''
    }`;

    if (text.includes('invalid_rapt')) {
      return 'Your Google Workspace session policy ended its access. Ask your Google Workspace admin to mark PostQueen as a trusted app and turn on "Exempt trusted apps" (https://support.google.com/a/answer/9368756) so this does not happen again.';
    }

    return undefined;
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
    // Nothing to renew with until a reconnect. Google's client would throw a
    // plain "No refresh token is set." that reads as not answered below.
    if (!refresh_token) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'There is no refresh token stored for this channel'
      );
    }
    const { client, oauth2 } = clientAndYoutube();
    client.setCredentials({ refresh_token });
    // Only invalid_grant says Google will not renew this refresh token
    // (revoked, expired, or ended by a Workspace session policy, which
    // arrives as invalid_grant with the subtype invalid_rapt). Anything else
    // (no answer, a busy server, PostQueen's own client settings) is nothing
    // a reconnect would fix: the channel is not flagged, and the next attempt
    // renews.
    const { credentials } = await client
      .refreshAccessToken()
      .catch((err: any) => {
        if (err?.response?.data?.error === 'invalid_grant') {
          throw err;
        }
        throw new RefreshUnavailable(
          `youtube could not renew the token just now: ${
            [err?.response?.status, err?.response?.data?.error]
              .filter(Boolean)
              .join(' ') ||
            err?.message ||
            String(err)
          }`
        );
      });
    const user = oauth2(client);
    const expiryDate = new Date(credentials.expiry_date!);
    const unixTimestamp =
      Math.floor(expiryDate.getTime() / 1000) -
      Math.floor(new Date().getTime() / 1000);

    const data = (await this.readAfterRenewal(() => user.userinfo.get()))
      ?.data;

    return {
      accessToken: credentials.access_token!,
      expiresIn: unixTimestamp!,
      refreshToken: credentials.refresh_token ?? refresh_token,
      id: data?.id || '',
      name: data?.name || '',
      picture: upgradeProfileImageUrl(data?.picture),
      username: '',
    };
  }

  async generateAuthUrl() {
    const state = makeId(7);
    const { client } = clientAndYoutube();
    return {
      url: client.generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent',
        state,
        redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/youtube`,
        scope: this.scopes.slice(0),
      }),
      codeVerifier: makeId(11),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const { client, oauth2 } = clientAndYoutube();
    const { tokens } = await client.getToken(params.code);
    client.setCredentials(tokens);
    const { scopes } = await client.getTokenInfo(tokens.access_token!);
    this.checkScopes(this.scopes, scopes);

    const user = oauth2(client);
    const { data } = await user.userinfo.get();

    const expiryDate = new Date(tokens.expiry_date!);
    const unixTimestamp =
      Math.floor(expiryDate.getTime() / 1000) -
      Math.floor(new Date().getTime() / 1000);

    return {
      accessToken: tokens.access_token!,
      expiresIn: unixTimestamp,
      refreshToken: tokens.refresh_token!,
      id: data.id!,
      name: data.name!,
      picture: upgradeProfileImageUrl(data?.picture),
      username: '',
      // The Google account that signed in. The channel it picks gets its own
      // id, so this is how another channel on the same grant is recognised.
      platformUserId: data.id!,
    };
  }

  // A refresh token ends the whole grant, and with it every access token it
  // issued. Google answers 400 for a token it no longer knows. The library's
  // error carries the token in its URL, so only the status goes on.
  async revokeAccess(accessToken: string, refreshToken?: string) {
    const { client } = clientAndYoutube();
    try {
      await client.revokeToken(refreshToken || accessToken);
    } catch (err: any) {
      const status = err?.response?.status || err?.status;
      if (status === 400) {
        return;
      }
      throw new Error(
        `Google did not revoke the access (${status || 'no answer'})`
      );
    }
  }

  @DashboardFunction()
  async pages(accessToken: string) {
    const { client, youtube } = clientAndYoutube();
    client.setCredentials({ access_token: accessToken });
    const youtubeClient = youtube(client);

    try {
      // Get all channels the user has access to
      const response = await youtubeClient.channels.list({
        part: ['snippet', 'contentDetails', 'statistics'],
        mine: true,
      });

      const channels = response.data.items || [];
      if (!channels.length) {
        throw new NotEnoughScopes(
          'This Google account has no YouTube channel, please create one or connect the Google account that owns your channel'
        );
      }

      return channels.map((channel) => ({
        id: channel.id!,
        name: channel.snippet?.title || 'Unnamed Channel',
        picture: {
          data: {
            url: youtubeChannelPictureUrl(channel.snippet?.thumbnails),
          },
        },
        username: channel.snippet?.customUrl || '',
        subscriberCount: channel.statistics?.subscriberCount || '0',
      }));
    } catch (error) {
      console.error('Failed to fetch YouTube channels:', error);
      throw error;
    }
  }

  // The picker sends { id }; the hourly profile read sends { page }.
  async fetchPageInformation(
    accessToken: string,
    data: { id?: string; page?: string }
  ) {
    const id = data?.id || data?.page;
    if (!id) {
      throw new Error('No YouTube channel was selected.');
    }

    const { client, youtube } = clientAndYoutube();
    client.setCredentials({ access_token: accessToken });
    const youtubeClient = youtube(client);

    try {
      // `status` costs nothing more: channels.list is 1 unit whatever parts
      // it returns.
      const response = await youtubeClient.channels.list({
        part: ['snippet', 'contentDetails', 'statistics', 'status'],
        id: [id],
      });

      const channel = response.data.items?.[0];

      if (!channel) {
        throw new Error('YouTube could not find that channel. Select it again and save.');
      }

      const additionalSettings = this.madeForKidsSettings(channel.status);

      return {
        id: channel.id!,
        name: channel.snippet?.title || 'Unnamed Channel',
        access_token: accessToken,
        picture: youtubeChannelPictureUrl(channel.snippet?.thumbnails),
        username: channel.snippet?.customUrl || '',
        ...(additionalSettings.length ? { additionalSettings } : {}),
      };
    } catch (error) {
      console.error('Failed to fetch YouTube channel information:', error);
      throw error;
    }
  }

  // The channel's own "made for kids" designation, its videos' default
  // (https://developers.google.com/youtube/v3/docs/channels#status.madeForKids),
  // as the additionalSettings entry Create Post starts a video with. Nothing
  // when YouTube does not say.
  private madeForKidsSettings(status?: { madeForKids?: boolean | null }) {
    return typeof status?.madeForKids === 'boolean'
      ? [
          {
            title: YOUTUBE_CHANNEL_MADE_FOR_KIDS,
            description:
              'Is this channel made for kids? Create Post starts each video with this answer.',
            type: 'checkbox' as const,
            value: status.madeForKids,
          },
        ]
      : [];
  }

  // A channel connected before its made-for-kids answer was kept gets it on
  // a token refresh: channels.list with the status part only, 1 unit, and
  // only while the entry is missing.
  async missingAdditionalSettings(
    accessToken: string,
    internalId: string,
    current: { title?: string }[]
  ) {
    if (
      current.some((setting) => setting?.title === YOUTUBE_CHANNEL_MADE_FOR_KIDS)
    ) {
      return [];
    }

    const { client, youtube } = clientAndYoutube();
    client.setCredentials({ access_token: accessToken });
    const { data } = await youtube(client).channels.list({
      part: ['status'],
      id: [internalId],
    });
    return this.madeForKidsSettings(data.items?.[0]?.status);
  }

  async reConnect(
    id: string,
    requiredId: string,
    accessToken: string
  ): Promise<Omit<AuthTokenDetails, 'refreshToken' | 'expiresIn'>> {
    const { client, youtube } = clientAndYoutube();
    client.setCredentials({ access_token: accessToken });

    // Not through pages(): it reports an empty list as an account without a
    // channel.
    const { data } = await youtube(client).channels.list({
      part: ['id'],
      mine: true,
    });

    // The sign-in works but the channel is no longer on this account, which
    // no refresh changes. A failed read above stays an ordinary error.
    if (!(data.items || []).some((p) => p.id === requiredId)) {
      throw new Disconnect(this.identifier, '{}', '{}', 'Channel not found');
    }

    const information = await this.fetchPageInformation(accessToken, {
      id: requiredId,
    });

    return {
      id: information.id,
      name: information.name,
      accessToken: information.access_token,
      picture: information.picture,
      username: information.username,
    };
  }

  // ---------------------------------------------------------------------------
  // RESUMABLE UPLOAD (no more videos.insert): YouTube only creates the video
  // resource when the final byte of the session is received, so a failed or
  // retried upload can never leave a video behind - and the session URI can
  // always be asked whether the video was created (the "unknown outcome" cure).
  // ---------------------------------------------------------------------------
  // YouTube requires chunk sizes to be a multiple of 256KB (except the last).
  private static readonly YOUTUBE_CHUNK_SIZE = 8 * 1024 * 1024;
  // Keep each upload batch well below the 10-minute activity timeout, the
  // workflow calls finalizePost again for the remaining bytes.
  private static readonly YOUTUBE_UPLOAD_BATCH_MS = 4 * 60 * 1000;
  // Batches in a row that ended on a read the store could not answer before
  // the post fails with MEDIA_READ_SLOW. A batch that sends some chunks and
  // then meets such a read still counts; only a batch that ends without one
  // starts the count again, which keeps it well inside the workflow's pending
  // checks. Each costs two reads 5 seconds apart and the workflow's 20 second
  // wait before the next batch. A read takes seconds when the store answers
  // 503 at once, and up to about 45 when our uploads route first waits out
  // the R2 client's three timed attempts, so 15 of them give the store from
  // about ten minutes to about half an hour to come back.
  private static readonly YOUTUBE_STORE_BUSY_BATCHES = 15;
  // YouTube only applies a custom thumbnail to a Short once the video finished
  // processing. Past this wait the thumbnail is set anyway, like before, so a
  // slow (long) video never holds its post back for more.
  private static readonly YOUTUBE_PROCESSING_WAIT_MS = 10 * 60 * 1000;

  // Returns a streaming body for the [start, end] byte range of the media so we
  // never hold the whole file in memory: a ranged GET for remote URLs, a ranged
  // read stream for local files. 'busy' when the store could not answer twice,
  // 5 seconds apart (see mediaStoreBusy): finalizePost hands the batch back to
  // the workflow to try later.
  private async youtubeChunkStream(
    path: string,
    start: number,
    end: number,
    retried = false
  ) {
    if (path.indexOf('http') === 0) {
      // identity encoding so the store keeps content-length and can answer
      // with the requested range: a transformed (compressed) response loses
      // its length, and a length-less object is answered with the full body.
      setHeartbeatDetails(
        `youtube: read media ${start}-${end} ${stripQuery(path)}`
      );
      let response: Response | undefined;
      try {
        response = await fetch(path, {
          headers: {
            Range: `bytes=${start}-${end}`,
            'accept-encoding': 'identity',
          },
          dispatcher: getSsrfSafeDispatcher(),
        } as any);
      } catch (err) {
        // no answer at all, `response` stays undefined
      }

      if (!response || mediaStoreBusy(response.status)) {
        await response?.body?.cancel().catch(() => {});
        if (!retried) {
          await timer(5000);
          return this.youtubeChunkStream(path, start, end, true);
        }
        return 'busy' as const;
      }

      // A store that ignores Range (200 with the full file) or answers with an
      // error page would corrupt the upload at this offset.
      if (response.status !== 206) {
        await response.body?.cancel().catch(() => {});
        throw new BadBody(
          this.identifier,
          rangeReadFailure(response),
          '{}',
          'The media storage did not return the requested byte range, please try again'
        );
      }

      return response.body;
    }

    return createReadStream(this.localMediaPath(path, this.identifier), {
      start,
      end,
    });
  }

  // Asks the upload session for the truth: the created video when the upload
  // completed, or the exact byte offset to resume from. We use the global fetch
  // because the probe answers with 308 (Resume Incomplete), which this.fetch
  // would treat as an error.
  private async probeUploadSession(
    accessToken: string,
    uploadUri: string,
    videoSize: number
  ): Promise<{ videoId: string } | { uploadedBytes: number }> {
    setHeartbeatDetails('youtube: probe resumable session');
    const probe = await fetch(uploadUri, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Range': `bytes */${videoSize}`,
      },
    });

    if (probe.status === 200 || probe.status === 201) {
      const { id } = await probe.json();
      return { videoId: String(id) };
    }

    if (probe.status === 308) {
      const range = probe.headers.get('range');
      return {
        uploadedBytes: range ? Number(range.split('-')[1]) + 1 : 0,
      };
    }

    const text = await probe.text().catch(() => '{}');

    // Transient Google-side errors: the session stays resumable, so throw a
    // plain error - the caller treats it as "probe again later" instead of
    // permanently failing a resumable upload.
    if (probe.status === 429 || probe.status >= 500) {
      throw new Error(
        `YouTube upload status check failed with ${probe.status}`
      );
    }

    const handleError = this.handleErrors(text);

    // this.fetch has the same 401 fallback: Google 401 bodies don't always
    // match the handleErrors strings
    if (probe.status === 401 || handleError?.type === 'refresh-token') {
      throw new RefreshToken(this.identifier, text, '{}');
    }

    throw new BadBody(
      this.identifier,
      text,
      '{}',
      probe.status === 404 || probe.status === 410
        ? 'The upload session expired before the video was uploaded, please post again'
        : handleError?.value || 'Failed to check the video upload status'
    );
  }

  // The uploaded video exists, only its thumbnail is left: YouTube ignores a
  // custom thumbnail set on a Short before processing finished, so stay
  // pending until processingDetails says it is done (or the wait runs out).
  private async youtubeProcessingStatus(
    accessToken: string,
    pendingData: {
      videoId?: string;
      processingSince?: number;
    }
  ): Promise<PendingCheckResponse> {
    const next = {
      ...pendingData,
      processingSince: pendingData.processingSince || Date.now(),
    };

    if (
      Date.now() - next.processingSince >=
      YoutubeProvider.YOUTUBE_PROCESSING_WAIT_MS
    ) {
      return { status: 'ready', pendingData: next };
    }

    try {
      const { items } = await (
        await this.fetch(
          `https://www.googleapis.com/youtube/v3/videos?part=processingDetails&id=${next.videoId}`,
          {
            headers: { Authorization: `Bearer ${accessToken}` },
          }
        )
      ).json();

      // not listed yet right after the upload, check again later
      if (!items?.length) {
        return { status: 'pending', pendingData: next };
      }

      // succeeded, failed or terminated: waiting more changes nothing
      if (items[0].processingDetails?.processingStatus !== 'processing') {
        return { status: 'ready', pendingData: next };
      }
    } catch (err) {
      if (err instanceof RefreshToken) {
        throw err;
      }

      // the video is already live, never fail the post over this read: check
      // again later, the wait above bounds it
    }

    return { status: 'pending', pendingData: next };
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost, ...comments] = postDetails;

    const { settings }: { settings: YoutubeSettingsDto } = firstPost;
    const path = firstPost?.media?.[0]?.path!;
    const videoSize = await this.mediaSize(
      path,
      this.identifier,
      'Could not determine the video size for the YouTube upload'
    );

    // Start a resumable upload session: nothing exists on the channel until
    // the final byte is received, so nothing here is irreversible yet - the
    // bytes themselves are streamed by finalizePost, outside this activity.
    const session = await this.fetch(
      'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=id,snippet,status,paidProductPlacementDetails&notifySubscribers=true',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': 'video/mp4',
          'X-Upload-Content-Length': String(videoSize),
        },
        body: JSON.stringify({
          snippet: {
            title: settings.title,
            description: firstPost?.message,
            ...(settings?.tags?.length
              ? { tags: settings.tags.map((p) => p.label) }
              : {}),
          },
          status: {
            privacyStatus: settings.type,
            // Only an answer the person gave: left out, the channel's own
            // "made for kids" setting applies, where false used to override it
            // (https://developers.google.com/youtube/v3/docs/videos#status.selfDeclaredMadeForKids).
            ...(['yes', 'no'].includes(settings.selfDeclaredMadeForKids)
              ? {
                  selfDeclaredMadeForKids:
                    settings.selfDeclaredMadeForKids === 'yes',
                }
              : {}),
            ...(this.assetBoolean(settings.made_with_ai)
              ? { containsSyntheticMedia: true }
              : {}),
          },
          // Always sent: since 2026-11-16 a video that leaves it out is not
          // declared free of paid product placement (YouTube Data API
          // revision history, November 16, 2026).
          paidProductPlacementDetails: {
            hasPaidProductPlacement: this.assetBoolean(
              settings.paid_product_placement
            ),
          },
        }),
      }
    );

    const uploadUri = session.headers.get('location');
    if (!uploadUri) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Could not start the video upload, please try again'
      );
    }

    return [
      {
        id: firstPost.id,
        releaseURL: '',
        postId: '',
        status: 'pending',
        pendingData: {
          uploadUri,
          videoSize,
          path,
          uploadedBytes: 0,
          // the YouTube setting wins, so posts that set both keep publishing
          // with the one they always had
          thumbnail:
            settings?.thumbnail?.path || firstPost?.media?.[0]?.thumbnail || '',
          postDbId: firstPost.id,
        },
      },
    ];
  }

  override async checkPostStatus(
    accessToken: string,
    pendingData: {
      uploadUri: string;
      videoSize: number;
      path: string;
      uploadedBytes: number;
      thumbnail: string;
      videoId?: string;
      postDbId?: string;
      // batches in a row that could not read the media (see finalizePost)
      storeBusy?: number;
      // set once the video exists and waits for processing (see
      // youtubeProcessingStatus)
      processingSince?: number;
    },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    // the upload is done, only the thumbnail is waiting for processing
    if (pendingData.videoId) {
      return this.youtubeProcessingStatus(accessToken, pendingData);
    }

    let probe: { videoId: string } | { uploadedBytes: number };
    try {
      probe = await this.probeUploadSession(
        accessToken,
        pendingData.uploadUri,
        pendingData.videoSize
      );
    } catch (err) {
      if (err instanceof RefreshToken || err instanceof BadBody) {
        throw err;
      }

      // transient network error, the workflow will check again
      return { status: 'pending', pendingData };
    }

    // the upload completed: the video exists, only the thumbnail may be left
    if ('videoId' in probe) {
      if (pendingData.thumbnail) {
        return this.youtubeProcessingStatus(accessToken, {
          ...pendingData,
          videoId: probe.videoId,
        });
      }

      return {
        status: 'completed',
        postId: probe.videoId,
        releaseURL: `https://www.youtube.com/watch?v=${probe.videoId}`,
      };
    }

    // bytes are still missing, finalizePost resumes from the exact offset
    return {
      status: 'ready',
      pendingData: { ...pendingData, uploadedBytes: probe.uploadedBytes },
    };
  }

  override async finalizePost(
    accessToken: string,
    pendingData: {
      uploadUri: string;
      videoSize: number;
      path: string;
      uploadedBytes: number;
      thumbnail: string;
      videoId?: string;
      postDbId?: string;
      // batches in a row that could not read the media (see finalizePost)
      storeBusy?: number;
      // set once the video exists and waits for processing (see
      // youtubeProcessingStatus)
      processingSince?: number;
    },
    integration: Integration
  ): Promise<PendingCheckResponse> {
    let videoId = pendingData.videoId;

    if (!videoId) {
      // ask the session for the truth before sending anything - a previous
      // run may have died mid-chunk, or even completed without us knowing
      const probe = await this.probeUploadSession(
        accessToken,
        pendingData.uploadUri,
        pendingData.videoSize
      );

      if ('uploadedBytes' in probe) {
        const started = Date.now();
        let uploaded = probe.uploadedBytes;

        while (uploaded < pendingData.videoSize) {
          // batch budget exhausted: hand back to the workflow, the next
          // finalizePost resumes from the offset the session reports
          if (Date.now() - started > YoutubeProvider.YOUTUBE_UPLOAD_BATCH_MS) {
            return {
              status: 'pending',
              pendingData: {
                ...pendingData,
                uploadedBytes: uploaded,
                storeBusy: 0,
              },
            };
          }

          const end =
            Math.min(
              uploaded + YoutubeProvider.YOUTUBE_CHUNK_SIZE,
              pendingData.videoSize
            ) - 1;
          const body = await this.youtubeChunkStream(
            pendingData.path,
            uploaded,
            end
          );

          // The store could not answer for this chunk. Nothing of it was sent
          // and the session stays resumable, so hand the batch back the way
          // a spent batch budget does: the workflow waits and resumes from
          // the offset the session reports. A plain error would count against
          // the workflow's error budget and end as "could not confirm",
          // although a session that never got its last byte made no video.
          if (body === 'busy') {
            const storeBusy = (pendingData.storeBusy || 0) + 1;
            if (storeBusy >= YoutubeProvider.YOUTUBE_STORE_BUSY_BATCHES) {
              throw new BadBody(
                this.identifier,
                JSON.stringify({ storeBusy, uploadedBytes: uploaded }),
                '{}',
                MEDIA_READ_SLOW
              );
            }
            return {
              status: 'pending',
              pendingData: {
                ...pendingData,
                uploadedBytes: uploaded,
                storeBusy,
              },
            };
          }

          setHeartbeatDetails('youtube: upload chunk to google');
          const upload = await fetch(pendingData.uploadUri, {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'video/mp4',
              'Content-Length': String(end - uploaded + 1),
              'Content-Range': `bytes ${uploaded}-${end}/${pendingData.videoSize}`,
            },
            body,
            // Required by undici when streaming a request body.
            duplex: 'half',
          } as any);

          // more bytes expected, resume from the offset the session reports
          if (upload.status === 308) {
            const range = upload.headers.get('range');
            if (!range) {
              // no committed range reported: don't guess the offset, let the
              // next probe find the truth
              return {
                status: 'pending',
                pendingData: {
                  ...pendingData,
                  uploadedBytes: uploaded,
                  storeBusy: 0,
                },
              };
            }
            uploaded = Number(range.split('-')[1]) + 1;
            continue;
          }

          // final chunk received: the video now exists on the channel
          if (upload.status === 200 || upload.status === 201) {
            const { id } = await upload.json();
            videoId = String(id);
            break;
          }

          const text = await upload.text().catch(() => '{}');

          // Transient Google-side errors: the session stays resumable, a plain
          // error makes the workflow probe and resume instead of failing the
          // whole upload.
          if (upload.status === 429 || upload.status >= 500) {
            throw new Error(
              `YouTube chunk upload failed with ${upload.status}`
            );
          }

          const handleError = this.handleErrors(text);

          if (upload.status === 401 || handleError?.type === 'refresh-token') {
            throw new RefreshToken(this.identifier, text, '{}');
          }

          throw new BadBody(
            this.identifier,
            text,
            '{}',
            handleError?.value || 'Failed to upload the video to YouTube'
          );
        }

        if (!videoId) {
          // all bytes sent without a confirmation, the next check asks the session
          return {
            status: 'pending',
            pendingData: {
              ...pendingData,
              uploadedBytes: uploaded,
              storeBusy: 0,
            },
          };
        }
      } else {
        videoId = probe.videoId;
      }

      // the video was just created and is still processing: the status check
      // waits for it before the thumbnail is set
      if (pendingData.thumbnail) {
        return {
          status: 'pending',
          pendingData: { ...pendingData, videoId },
        };
      }
    }

    const releaseURL = `https://www.youtube.com/watch?v=${videoId}`;

    if (pendingData.thumbnail) {
      const { client, youtube } = clientAndYoutube();
      client.setCredentials({ access_token: accessToken });
      const youtubeClient = youtube(client);

      // Read before the YouTube call and apart from it. Read inside
      // runInConcurrent, a picture that could not be fetched was matched
      // against handleErrors as text: the serialized error carries the TLS
      // option `rejectUnauthorized`, which reads as "Unauthorized", so the
      // workflow refreshed the token over and over and ended "could not
      // confirm" on a video that was live.
      let thumbnail: Buffer;
      try {
        thumbnail = await this.readOrFetch(pendingData.thumbnail);
      } catch (err) {
        const message =
          'Your video was uploaded to YouTube, but PostQueen could not read the thumbnail you picked. Set it in YouTube Studio.';
        if (pendingData.postDbId) {
          throw new PublishedWithError(
            this.identifier,
            pendingData.postDbId,
            videoId,
            releaseURL,
            message
          );
        }
        throw new BadBody(
          this.identifier,
          JSON.stringify({ thumbnail: stripQuery(pendingData.thumbnail) }),
          '{}',
          message
        );
      }

      try {
        await this.runInConcurrent(async () =>
          youtubeClient.thumbnails.set({
            videoId,
            media: { body: thumbnail },
          })
        );
      } catch (err) {
        // the video is already live: a rejected thumbnail must not lose its id
        // and URL (a token problem is left to the refresh + retry path, the
        // thumbnail call is idempotent)
        if (err instanceof BadBody && pendingData.postDbId) {
          throw new PublishedWithError(
            this.identifier,
            pendingData.postDbId,
            videoId,
            releaseURL,
            err.message
          );
        }
        throw err;
      }
    }

    return {
      status: 'completed',
      postId: videoId,
      releaseURL,
    };
  }

  // YouTube replies are one level deep, and only to the first comment of a
  // thread, so every comment goes on the video as its own top-level comment.
  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const { client, youtube } = clientAndYoutube();
    client.setCredentials({ access_token: accessToken });

    setHeartbeatDetails('youtube: insert comment');
    let data;
    try {
      ({ data } = await youtube(client).commentThreads.insert({
        part: ['snippet'],
        requestBody: {
          snippet: {
            videoId: postId,
            topLevelComment: {
              snippet: { textOriginal: commentPost.message },
            },
          },
        },
      }));
    } catch (err: any) {
      // Match on Google's answer only: the serialized error also carries the
      // request body, i.e. the user's comment text.
      const text = JSON.stringify(err?.response?.data || {});
      const handleError = this.handleErrors(text);
      if (err?.response?.status === 401 || handleError?.type === 'refresh-token') {
        throw new RefreshToken(this.identifier, text, '{}');
      }
      throw new BadBody(
        this.identifier,
        text,
        '{}',
        handleError?.value || 'Failed to post the comment on YouTube'
      );
    }

    return [
      {
        id: commentPost.id,
        postId: data.id!,
        releaseURL: `https://www.youtube.com/watch?v=${postId}&lc=${data.id}`,
        status: 'success',
      },
    ];
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that still
  // run and don't know how to resolve a `pending` response - they upload and
  // set the thumbnail inside the activity like before.
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [response] = await this.postPending(
      id,
      accessToken,
      postDetails,
      integration
    );

    if (response.status !== 'pending') {
      return [response];
    }

    let pendingData = response.pendingData;
    const started = Date.now();

    // eslint-disable-next-line no-constant-condition
    while (true) {
      // Cap below the 10-minute activity timeout of the old workflows using
      // this method, leaving room for one more full upload batch: failing here
      // is safe (no video exists until the upload completes and the abandoned
      // session just expires), timing the activity out is not. Once the video
      // exists only the quick thumbnail call is left, never fail it here.
      if (
        !pendingData.videoId &&
        Date.now() - started >
          8 * 60 * 1000 - YoutubeProvider.YOUTUBE_UPLOAD_BATCH_MS
      ) {
        throw new BadBody(
          this.identifier,
          '{}',
          '{}',
          'The video upload took too long, please try a smaller video'
        );
      }

      const finalize = await this.finalizePost(
        accessToken,
        pendingData,
        integration
      );

      if (finalize.status === 'completed') {
        return [
          {
            id: response.id,
            releaseURL: finalize.releaseURL,
            postId: finalize.postId,
            status: 'success',
          },
        ];
      }

      pendingData = finalize.pendingData;
    }
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number,
    offset = 0
  ): Promise<AnalyticsData[]> {
    try {
      // offset moves the window back, its length stays `date` days. Both
      // dates are inclusive, so an earlier window ends the day before.
      const end = dayjs().subtract(offset ? offset + 1 : 0, 'day');
      const endDate = end.format('YYYY-MM-DD');
      const startDate = end.subtract(date, 'day').format('YYYY-MM-DD');

      const { client, youtubeAnalytics } = clientAndYoutube();
      client.setCredentials({ access_token: accessToken });

      const youtubeClient = youtubeAnalytics(client);
      const { data } = await youtubeClient.reports.query({
        ids: 'channel==MINE',
        startDate,
        endDate,
        metrics:
          'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,likes,subscribersLost',
        dimensions: 'day',
        sort: 'day',
      });

      const columns = data?.columnHeaders?.map((p) => p.name)!;
      const mappedData = data?.rows?.map((p) => {
        return columns.reduce((acc, curr, index) => {
          acc[curr!] = p[index];
          return acc;
        }, {} as any);
      });

      const acc = [] as any[];
      acc.push({
        label: 'Views',
        data: mappedData?.map((p: any) => ({
          total: p.views,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Estimated Minutes Watched',
        data: mappedData?.map((p: any) => ({
          total: p.estimatedMinutesWatched,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Average View Duration',
        average: true,
        unit: 'seconds',
        data: mappedData?.map((p: any) => ({
          total: p.averageViewDuration,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Average View Percentage',
        average: true,
        unit: 'percent',
        data: mappedData?.map((p: any) => ({
          total: p.averageViewPercentage,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Subscribers Gained',
        data: mappedData?.map((p: any) => ({
          total: p.subscribersGained,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Subscribers Lost',
        lowerIsBetter: true,
        data: mappedData?.map((p: any) => ({
          total: p.subscribersLost,
          date: p.day,
        })),
      });

      acc.push({
        label: 'Likes',
        data: mappedData?.map((p: any) => ({
          total: p.likes,
          date: p.day,
        })),
      });

      return acc;
    } catch (err: any) {
      if (err instanceof RefreshToken || err instanceof BadBody) {
        throw err;
      }
      this.throwIfCannotFetch(err);
      return [];
    }
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    try {
      const { client, youtube } = clientAndYoutube();
      client.setCredentials({ access_token: accessToken });
      const youtubeClient = youtube(client);

      // Fetch video statistics
      const response = await youtubeClient.videos.list({
        part: ['statistics', 'snippet'],
        id: [postId],
      });

      const video = response.data.items?.[0];

      if (!video || !video.statistics) {
        return [];
      }

      const stats = video.statistics;
      const result: AnalyticsData[] = [];

      if (stats.viewCount !== undefined) {
        result.push({
          label: 'Views',
          percentageChange: 0,
          data: [{ total: String(stats.viewCount), date: today }],
        });
      }

      if (stats.likeCount !== undefined) {
        result.push({
          label: 'Likes',
          percentageChange: 0,
          data: [{ total: String(stats.likeCount), date: today }],
        });
      }

      if (stats.commentCount !== undefined) {
        result.push({
          label: 'Comments',
          percentageChange: 0,
          data: [{ total: String(stats.commentCount), date: today }],
        });
      }

      // No Favorites card: favoriteCount is deprecated and always 0
      // (https://developers.google.com/youtube/v3/docs/videos#statistics.favoriteCount).
      return result;
    } catch (err: any) {
      // Expired or revoked token, checkPostAnalytics refreshes it and retries once
      if (err?.response?.status === 401) {
        throw new RefreshToken(
          this.identifier,
          JSON.stringify(err.response.data || {}),
          '{}'
        );
      }
      console.error(
        'Error fetching YouTube post analytics:',
        err?.message || err
      );
      return [];
    }
  }

  async postsAnalytics(
    integrationId: string,
    accessToken: string,
    platformPostIds: string[]
  ): Promise<NormalizedPostMetrics[]> {
    const { client, youtube } = clientAndYoutube();
    client.setCredentials({ access_token: accessToken });
    const youtubeClient = youtube(client);
    const rows: NormalizedPostMetrics[] = [];

    // videos.batchGetStats: 50 videos a call, 1 unit from a quota of its
    // own, so the hourly read no longer spends the 10,000 units uploads,
    // thumbnails and comments share. youtube.readonly is enough
    // (https://developers.google.com/youtube/data/reference/rest/v3/videos/batchGetStats).
    for (const batch of chunk(platformPostIds, 50)) {
      try {
        const response = await youtubeClient.videos.batchGetStats({
          part: ['statistics'],
          id: batch,
        });
        for (const video of response.data.items || []) {
          if (!video.id) {
            continue;
          }
          rows.push(mapYouTubeVideoStatistics(video.id, video.statistics));
        }
      } catch (err) {
        if (err instanceof RefreshToken || err instanceof BadBody) {
          throw err;
        }
        this.throwIfCannotFetch(err);
        console.error('Error fetching YouTube posts analytics:', err);
      }
    }

    return rows;
  }
}
