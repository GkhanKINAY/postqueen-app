import {
  AnalyticsData,
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import {
  BadBody,
  RefreshToken,
  RefreshUnavailable,
  SocialAbstract,
  stripQuery,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { lookup } from 'mime-types';
import * as process from 'node:process';
import dayjs from 'dayjs';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { GmbSettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/gmb.settings.dto';
import { upgradeProfileImageUrl } from '@gitroom/nestjs-libraries/integrations/upgrade.profile.image.url';
import { DashboardFunction } from '@gitroom/nestjs-libraries/integrations/dashboard.function.decorator';

const clientAndGmb = () => {
  const client = new google.auth.OAuth2({
    clientId: process.env.GOOGLE_GMB_CLIENT_ID || process.env.YOUTUBE_CLIENT_ID,
    clientSecret:
      process.env.GOOGLE_GMB_CLIENT_SECRET || process.env.YOUTUBE_CLIENT_SECRET,
    redirectUri: `${process.env.FRONTEND_URL}/integrations/social/gmb`,
  });

  const oauth2 = (newClient: OAuth2Client) =>
    google.oauth2({
      version: 'v2',
      auth: newClient,
    });

  return { client, oauth2 };
};

@Rules(
  'Google Business Profile posts can have text content and optionally one image. Posts can be updates, events, or offers. An event needs eventTitle; eventStartDate and eventEndDate are optional: without either it is dated on the day the post is published, and without an end date it ends on its start date. An end date needs a start date, and the end must not come before the start. An offer needs eventTitle, eventStartDate and eventEndDate for its title and dates, and takes no call to action.'
)
export class GmbProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3;
  identifier = 'gmb';
  analyticsIntervals = [7, 30, 90] as const;
  category = 'business' as const;
  name = 'Google Business Profile';
  isBetweenSteps = true;
  multiAdd = true;
  pageRequiredToPost = true;
  // Without its own client it signs people in through YouTube's, so a
  // YouTube revoke would end its access too.
  oauthClientId = () =>
    process.env.GOOGLE_GMB_CLIENT_ID || process.env.YOUTUBE_CLIENT_ID;
  scopes = [
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/business.manage',
  ];
  editor = 'normal' as const;
  dto = GmbSettingsDto;

  maxLength() {
    return 1500;
  }

  override async checkValidity(
    items: Array<ValidityMedia[]>,
    settings: any
  ): Promise<string | true> {
    // GMB posts can have text only, or text with one image
    if ((items?.length ?? 0) > 0 && (items?.[0]?.length ?? 0) > 1) {
      return 'Google Business Profile posts can only have one image';
    }

    // Check for video - GMB doesn't support video in local posts
    if ((items?.length ?? 0) > 0 && (items?.[0]?.length ?? 0) > 0) {
      const media = items?.[0]?.[0];
      if ((media?.path?.indexOf?.('mp4') ?? -1) > -1) {
        return 'Google Business Profile posts do not support video attachments';
      }
    }

    // Event posts require a title
    if (settings?.topicType === 'EVENT') {
      if (!settings?.eventTitle) {
        return 'Event posts require an event title';
      }
      // An event without dates is dated on the day it is published
      // (eventSchedule), as upstream sends it.
      const problem = this.scheduleProblem(settings, 'event');
      if (problem) {
        return problem;
      }
    }

    // Google reads the dates of an offer from `event`, which an offer was
    // once sent without.
    if (settings?.topicType === 'OFFER') {
      if (!settings?.eventTitle) {
        return 'Offer posts require an offer title';
      }
      if (!settings?.eventStartDate || !settings?.eventEndDate) {
        return 'Offer posts require a start and an end date';
      }
      const problem = this.scheduleProblem(settings, 'offer');
      if (problem) {
        return problem;
      }
    }

    // Google takes a photo as JPG or PNG, of 10 KB to 5 MB and at least 250
    // px on each side (https://support.google.com/business/answer/6103862;
    // the API: 10,240 bytes and 250 px on the short edge,
    // https://developers.google.com/my-business/reference/rest/v4/accounts.locations.media).
    // A photo that cannot be read is left to Google.
    const photo = items?.[0]?.[0];
    if (photo?.path) {
      const type = lookup(stripQuery(photo.path));
      if (
        type &&
        type.startsWith('image/') &&
        type !== 'image/jpeg' &&
        type !== 'image/png'
      ) {
        return 'Google Business Profile takes JPG or PNG photos. Use a JPG or PNG.';
      }

      // capped at 30 seconds so a slow host cannot hold up scheduling
      const size = await Promise.race([
        this.mediaSize(photo.path).catch(() => 0),
        new Promise<number>((resolve) =>
          setTimeout(() => resolve(0), 30_000).unref()
        ),
      ]);
      if (size > 0 && size < 10 * 1024) {
        return 'Google Business Profile photos must be at least 10 KB. Use a larger photo.';
      }
      if (size > 5 * 1024 * 1024) {
        return 'Google Business Profile photos can be up to 5 MB. Use a smaller photo.';
      }

      const { width, height } = await this.getImageDimensions(
        photo.path
      ).catch(() => ({ width: 0, height: 0 }));
      if (width > 0 && height > 0 && Math.min(width, height) < 250) {
        return 'Google Business Profile photos must be at least 250 px on each side. Use a larger photo.';
      }
    }

    return true;
  }

  // Google echoes rejected values (the post text among them) back in an
  // error's details, so a Google error object is read by its own status and
  // reasons, never searched as a whole. Any other body is searched as before.
  private googleError(body: string) {
    try {
      const error = JSON.parse(body)?.error;
      if (error && typeof error === 'object') {
        const details: any[] = Array.isArray(error.details) ? error.details : [];
        return {
          code: error.code,
          status: String(error.status || ''),
          reasons: details.map((detail) => detail?.reason).filter(Boolean),
          field: details
            .flatMap((detail) => detail?.errorDetails || [])
            .map((item: any) => item?.field)
            .find(Boolean) as string | undefined,
        };
      }
    } catch (err) {
      /**empty**/
    }
    return undefined;
  }

  override handleErrors(body: string):
    | {
        type: 'refresh-token' | 'bad-body' | 'disconnect';
        value: string;
      }
    | undefined {
    const google = this.googleError(body);
    const is = (status: string) =>
      google ? google.status === status : body.includes(status);

    if (
      is('UNAUTHENTICATED') ||
      (!google && body.includes('invalid_grant'))
    ) {
      return {
        type: 'refresh-token',
        value: 'Reconnect your Google Business Profile channel.',
      };
    }

    if (google ? google.code === 401 : body.includes('Unauthorized')) {
      return {
        type: 'refresh-token',
        value:
          'The Google sign-in expired or is no longer valid. Reconnect your Google Business Profile channel.',
      };
    }

    // A grant without business.manage: a token refresh cannot add the
    // permission, only reconnecting can.
    if (
      google
        ? google.reasons.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT')
        : body.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT')
    ) {
      return {
        type: 'disconnect',
        value:
          'PostQueen is missing a Google permission. Reconnect the channel and allow every permission.',
      };
    }

    // The token is fine but this profile refuses the post: refreshing it
    // again only repeats the refusal.
    if (is('PERMISSION_DENIED')) {
      return {
        type: 'bad-body',
        value:
          'Google refused to post to this Business Profile. Check that it is verified and not suspended, and that the connected Google account is still an owner or manager.',
      };
    }

    if (is('NOT_FOUND')) {
      return {
        type: 'bad-body',
        value:
          'Google could not find this Business Profile location. It may have been deleted.',
      };
    }

    if (is('INVALID_ARGUMENT')) {
      const field = google?.field;
      return {
        type: 'bad-body',
        value: field?.includes('media')
          ? 'Google could not download the image for this post. Try another image.'
          : field
          ? `Google refused the post because the ${field} field is not valid.`
          : 'Google refused the post content. Check the post details and try again.',
      };
    }

    if (is('RESOURCE_EXHAUSTED')) {
      return {
        type: 'bad-body',
        value:
          'Google is limiting how many requests PostQueen can send. Try again later.',
      };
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
    const { client, oauth2 } = clientAndGmb();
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
          `gmb could not renew the token just now: ${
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
      refreshToken: credentials.refresh_token || refresh_token,
      id: data?.id || '',
      name: data?.name || '',
      picture: upgradeProfileImageUrl(data?.picture),
      username: '',
    };
  }

  async generateAuthUrl() {
    const state = makeId(7);
    const { client } = clientAndGmb();
    return {
      url: client.generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent',
        state,
        redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/gmb`,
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
    const { client, oauth2 } = clientAndGmb();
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
    };
  }

  @DashboardFunction()
  async pages(accessToken: string) {
    // Get all accounts with pagination
    const allAccounts: any[] = [];
    let accountsPageToken: string | undefined;

    do {
      const params = new URLSearchParams();
      if (accountsPageToken) {
        params.set('pageToken', accountsPageToken);
      }
      const url = `https://mybusinessaccountmanagement.googleapis.com/v1/accounts${params.toString() ? `?${params}` : ''}`;

      const accountsResponse = await fetch(url, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      });
      const accountsData = await accountsResponse.json();

      // A failed listing and an account with no locations both end in
      // "Location not found" after a renewal; Google's error body tells
      // them apart (it carries no token).
      if (!accountsResponse.ok) {
        console.error(
          `Failed to fetch GMB accounts (${accountsResponse.status}):`,
          JSON.stringify(accountsData)
        );
      }

      if (accountsData.accounts) {
        allAccounts.push(...accountsData.accounts);
      }
      accountsPageToken = accountsData.nextPageToken;
    } while (accountsPageToken);

    if (allAccounts.length === 0) {
      return [];
    }

    // Get locations for each account
    const allLocations: Array<{
      id: string;
      name: string;
      address: string;
      picture: { data: { url: string } };
      accountName: string;
      locationName: string;
    }> = [];

    for (const account of allAccounts) {
      const accountName = account.name; // format: accounts/{accountId}

      try {
        // Get all locations with pagination
        let locationsPageToken: string | undefined;

        do {
          const params = new URLSearchParams({
            readMask: 'name,title,storefrontAddress,metadata',
          });
          if (locationsPageToken) {
            params.set('pageToken', locationsPageToken);
          }

          const locationsResponse = await fetch(
            `https://mybusinessbusinessinformation.googleapis.com/v1/${accountName}/locations?${params}`,
            {
              headers: {
                Authorization: `Bearer ${accessToken}`,
              },
            }
          );
          const locationsData = await locationsResponse.json();

          if (!locationsResponse.ok) {
            console.error(
              `Failed to fetch GMB locations for account ${accountName} (${locationsResponse.status}):`,
              JSON.stringify(locationsData)
            );
          }

          if (locationsData.locations) {
            for (const location of locationsData.locations) {
              // location.name is in format: locations/{locationId}
              // We need the full path: accounts/{accountId}/locations/{locationId}
              const locationId = location.name.replace('locations/', '');
              const fullResourceName = `${accountName}/locations/${locationId}`;

              const photoUrl = await this.profilePhoto(
                accessToken,
                fullResourceName
              );

              allLocations.push({
                // id is the full resource path for the v4 API: accounts/{accountId}/locations/{locationId}
                id: fullResourceName,
                name: location.title || 'Unnamed Location',
                address: [
                  ...(location.storefrontAddress?.addressLines || []),
                  location.storefrontAddress?.locality,
                  location.storefrontAddress?.administrativeArea,
                  location.storefrontAddress?.postalCode,
                ]
                  .filter((f) => f)
                  .join(', '),
                picture: { data: { url: photoUrl } },
                accountName: accountName,
                locationName: location.name,
              });
            }
          }
          locationsPageToken = locationsData.nextPageToken;
        } while (locationsPageToken);
      } catch (error) {
        // Continue with other accounts if one fails
        console.error(
          `Failed to fetch locations for account ${accountName}:`,
          error
        );
      }
    }

    return allLocations;
  }

  // A location's profile photo, or its first photo, or none. The Business
  // Information API (v1) has no way to read media (only media.upload), so it
  // is read from My Business v4, which lists a location's media under its
  // full name, accounts/{accountId}/locations/{locationId}. LOGO is the old
  // name of PROFILE.
  // https://developers.google.com/my-business/reference/rest/v4/accounts.locations.media/list
  private async profilePhoto(accessToken: string, location: string) {
    try {
      const mediaResponse = await fetch(
        `https://mybusiness.googleapis.com/v4/${location}/media?pageSize=100`,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        }
      );
      if (!mediaResponse.ok) {
        return '';
      }
      const { mediaItems = [] } = await mediaResponse.json();
      const profilePhoto = mediaItems.find(
        (m: any) =>
          m.mediaFormat === 'PHOTO' &&
          ['PROFILE', 'LOGO'].includes(m.locationAssociation?.category)
      );
      return profilePhoto?.googleUrl || mediaItems[0]?.googleUrl || '';
    } catch {
      return '';
    }
  }

  async fetchPageInformation(
    accessToken: string,
    data: { id: string; accountName: string; locationName: string }
  ) {
    // data.id is the full resource path: accounts/{accountId}/locations/{locationId}
    // data.locationName is the v1 API format: locations/{locationId}
    // Fetch location details using the v1 API format
    const locationResponse = await fetch(
      `https://mybusinessbusinessinformation.googleapis.com/v1/${data.locationName}?readMask=name,title,storefrontAddress,metadata`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );
    const locationData = await locationResponse.json();

    const photoUrl = await this.profilePhoto(accessToken, data.id);

    return {
      // Return the full resource path as id (for v4 Local Posts API)
      id: data.id,
      name: locationData.title || 'Unnamed Location',
      access_token: accessToken,
      picture: photoUrl,
      username: '',
    };
  }

  async reConnect(
    id: string,
    requiredId: string,
    accessToken: string
  ): Promise<Omit<AuthTokenDetails, 'refreshToken' | 'expiresIn'>> {
    const pages = await this.pages(accessToken);
    const findPage = pages.find((p) => p.id === requiredId);

    if (!findPage) {
      console.error(
        `GMB location ${requiredId} not found among ${pages.length} listed locations`
      );
      throw new Error('Location not found');
    }

    const information = await this.fetchPageInformation(accessToken, {
      id: requiredId,
      accountName: findPage.accountName,
      locationName: findPage.locationName,
    });

    return {
      id: information.id,
      name: information.name,
      accessToken: information.access_token,
      picture: information.picture,
      username: information.username,
    };
  }

  // The language the profile was set up in (Location.languageCode,
  // https://developers.google.com/my-business/reference/businessinformation/rest/v1/accounts.locations#Location),
  // which is the language its posts are most often written in. 'en', as
  // before, when it cannot be read: a post is not failed for it.
  private async locationLanguage(accessToken: string, id: string) {
    const location = id.split('/locations/')[1];
    if (!location) {
      return 'en';
    }
    try {
      const { languageCode } = await (
        await this.fetch(
          `https://mybusinessbusinessinformation.googleapis.com/v1/locations/${encodeURIComponent(
            location
          )}?readMask=languageCode`,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          },
          this.identifier
        )
      ).json();
      return typeof languageCode === 'string' && languageCode
        ? languageCode
        : 'en';
    } catch (err) {
      return 'en';
    }
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<GmbSettingsDto>[]
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const { settings } = firstPost;

    // Build the local post request body
    const postBody: any = {
      languageCode: await this.locationLanguage(accessToken, id),
      summary: firstPost.message,
      topicType: settings?.topicType || 'STANDARD',
    };

    // GET_OFFER is deprecated by Google and no longer offered; a post stored
    // with it keeps its button, with the same link, as Learn more. An offer
    // takes no button (Google shows its own), and the composer hides the
    // choice there, so one left over from another post type is not sent.
    const actionType =
      settings?.topicType === 'OFFER'
        ? undefined
        : settings?.callToActionType === 'GET_OFFER'
        ? 'LEARN_MORE'
        : settings?.callToActionType;

    // Add call to action if provided (and not NONE). CALL has no url: Google
    // wants it left unset and dials the profile's verified number.
    if (actionType === 'CALL') {
      postBody.callToAction = { actionType };
    } else if (
      actionType &&
      actionType !== 'NONE' &&
      settings?.callToActionUrl
    ) {
      postBody.callToAction = {
        actionType,
        url: settings.callToActionUrl,
      };
    }

    // Add media if provided
    if (firstPost.media && firstPost.media.length > 0) {
      const mediaItem = firstPost.media[0];
      postBody.media = [
        {
          mediaFormat: mediaItem.type === 'video' ? 'VIDEO' : 'PHOTO',
          sourceUrl: mediaItem.path,
        },
      ];
    }

    // Add event details if it's an event post
    if (settings?.topicType === 'EVENT' && settings?.eventTitle) {
      postBody.event = {
        title: settings.eventTitle,
        schedule: this.eventSchedule(settings),
      };
    }

    // Add offer details if it's an offer post
    if (settings?.topicType === 'OFFER') {
      postBody.offer = {
        couponCode: settings?.offerCouponCode || undefined,
        redeemOnlineUrl: settings?.offerRedeemUrl || undefined,
        termsConditions: settings?.offerTerms || undefined,
      };

      // An offer's title and dates travel in `event`, as they do for an
      // event. Only when all three were given: an offer stored before they
      // could be entered (dates left over from an event, no title) publishes
      // exactly as it did.
      if (
        settings?.eventTitle &&
        settings?.eventStartDate &&
        settings?.eventEndDate
      ) {
        postBody.event = {
          title: settings.eventTitle,
          schedule: this.eventSchedule(settings),
        };
      }
    }

    // Create the local post
    const response = await this.fetch(
      `https://mybusiness.googleapis.com/v4/${id}/localPosts`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(postBody),
      },
      'create local post'
    );

    const postData = await response.json().catch(() => ({}));

    if (postData?.state === 'REJECTED') {
      throw new BadBody(
        this.identifier,
        JSON.stringify(postData),
        JSON.stringify(postBody),
        'Google rejected this post for a content policy violation. Please review the post content and try again.'
      );
    }

    if (!postData?.name) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(postData),
        JSON.stringify(postBody),
        'Google did not confirm the post creation. Please try again.'
      );
    }

    // Extract the post ID and construct the URL
    const postId = postData.name;
    const locationId = id.split('/').pop();

    const releaseURL =
      postData.searchUrl ||
      `https://business.google.com/locations/${locationId}`;

    return [
      {
        id: firstPost.id,
        postId: postId,
        releaseURL: releaseURL,
        status: 'success',
      },
    ];
  }

  // What Google would refuse in the schedule of an event or an offer, said
  // before it is scheduled rather than at publish: an end before the start,
  // or an end already past. The publish day is not known here, so today,
  // the earliest it can be, stands for it, a day early so that someone west
  // of UTC is not refused their own today. An end date with no start date is
  // refused outright: the start would be the publish day, which may come
  // after it. A date or a time that cannot be read is left to Google.
  private scheduleProblem(
    settings: GmbSettingsDto,
    kind: 'event' | 'offer'
  ): string | undefined {
    if (settings.eventEndDate && !settings.eventStartDate) {
      return `Set a start date for this ${kind}. Without one it starts on the day it is published, which may be after its end date.`;
    }
    const day = (date?: string) =>
      date && dayjs(date).isValid() ? dayjs(date).format('YYYY-MM-DD') : '';
    const start = day(settings.eventStartDate);
    const end = day(settings.eventEndDate) || start;
    if (start && end && end < start) {
      return `This ${kind} ends before it starts. Set an end date on or after the start date.`;
    }
    if (end && end < dayjs().subtract(1, 'day').format('YYYY-MM-DD')) {
      return `This ${kind} ended on a day that has passed. Set an end date that is still ahead.`;
    }
    // On one day (no dates, or the end left to the start), the end time
    // must not come before the start time.
    const minutes = (time?: string) => {
      const [hours, mins] = String(time || '').split(':').map(Number);
      return Number.isFinite(hours) ? hours * 60 + (mins || 0) : NaN;
    };
    if (
      start === end &&
      minutes(settings.eventEndTime) < minutes(settings.eventStartTime)
    ) {
      return `This ${kind} ends before it starts. Set an end time after the start time, or a later end date.`;
    }
    return undefined;
  }

  // A date left out is the publish day (formatDate), as upstream sends it;
  // an end left out is the start, so a later start never ends before it
  // begins.
  private eventSchedule(settings: GmbSettingsDto) {
    return {
      startDate: this.formatDate(settings.eventStartDate),
      endDate: this.formatDate(
        settings.eventEndDate || settings.eventStartDate
      ),
      ...(settings.eventStartTime && {
        startTime: this.formatTime(settings.eventStartTime),
      }),
      ...(settings.eventEndTime && {
        endTime: this.formatTime(settings.eventEndTime),
      }),
    };
  }

  private formatDate(dateString?: string): any {
    if (!dateString) {
      return {
        year: dayjs().year(),
        month: dayjs().month() + 1,
        day: dayjs().date(),
      };
    }
    const date = dayjs(dateString);
    return {
      year: date.year(),
      month: date.month() + 1,
      day: date.date(),
    };
  }

  private formatTime(timeString?: string): any {
    if (!timeString) {
      return undefined;
    }
    const [hours, minutes] = timeString.split(':').map(Number);
    return {
      hours: hours || 0,
      minutes: minutes || 0,
      seconds: 0,
      nanos: 0,
    };
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number
  ): Promise<AnalyticsData[]> {
    try {
      const endDate = dayjs().format('YYYY-MM-DD');
      const startDate = dayjs().subtract(date, 'day').format('YYYY-MM-DD');

      // id is in format: accounts/{accountId}/locations/{locationId}
      // Business Profile Performance API expects: locations/{locationId}
      const locationId = id.split('/locations/')[1];
      const locationPath = `locations/${locationId}`;

      // Use the Business Profile Performance API
      const response = await fetch(
        `https://businessprofileperformance.googleapis.com/v1/${locationPath}:fetchMultiDailyMetricsTimeSeries?dailyMetrics=WEBSITE_CLICKS&dailyMetrics=CALL_CLICKS&dailyMetrics=BUSINESS_DIRECTION_REQUESTS&dailyMetrics=BUSINESS_IMPRESSIONS_DESKTOP_MAPS&dailyMetrics=BUSINESS_IMPRESSIONS_MOBILE_MAPS&dailyRange.startDate.year=${dayjs(
          startDate
        ).year()}&dailyRange.startDate.month=${
          dayjs(startDate).month() + 1
        }&dailyRange.startDate.day=${dayjs(
          startDate
        ).date()}&dailyRange.endDate.year=${dayjs(
          endDate
        ).year()}&dailyRange.endDate.month=${
          dayjs(endDate).month() + 1
        }&dailyRange.endDate.day=${dayjs(endDate).date()}`,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        }
      );

      const data = await response.json();
      this.throwIfCannotFetch(data, response.status);

      // Response structure: { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: [...] }] }
      const dailyMetricTimeSeries =
        data.multiDailyMetricTimeSeries?.[0]?.dailyMetricTimeSeries;

      if (!dailyMetricTimeSeries || dailyMetricTimeSeries.length === 0) {
        return [];
      }

      const metricLabels: { [key: string]: string } = {
        WEBSITE_CLICKS: 'Website Clicks',
        CALL_CLICKS: 'Phone Calls',
        BUSINESS_DIRECTION_REQUESTS: 'Direction Requests',
        BUSINESS_IMPRESSIONS_DESKTOP_MAPS: 'Desktop Map Views',
        BUSINESS_IMPRESSIONS_MOBILE_MAPS: 'Mobile Map Views',
      };

      const analytics: AnalyticsData[] = [];

      for (const series of dailyMetricTimeSeries) {
        const metricName = series.dailyMetric;
        const label = metricLabels[metricName] || metricName;

        const datedValues = series.timeSeries?.datedValues || [];

        const dataPoints = datedValues.map((dv: any) => ({
          total: parseInt(dv.value || '0', 10),
          date: `${dv.date.year}-${String(dv.date.month).padStart(
            2,
            '0'
          )}-${String(dv.date.day).padStart(2, '0')}`,
        }));

        if (dataPoints.length > 0) {
          analytics.push({
            label,
            percentageChange: 0,
            data: dataPoints,
          });
        }
      }

      return analytics;
    } catch (error: any) {
      if (error instanceof RefreshToken || error instanceof BadBody) {
        throw error;
      }
      this.throwIfCannotFetch(error);
      console.error('Error fetching GMB analytics:', error);
      return [];
    }
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    // Google My Business local posts don't have detailed individual post analytics
    // The API focuses on location-level metrics rather than post-level metrics
    return [];
  }
}
