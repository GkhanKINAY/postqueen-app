import {
  AnalyticsData,
  AuthTokenDetails,
  NormalizedPostMetrics,
  PendingCheckResponse,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { mapPinterestSummaryMetrics } from '@gitroom/nestjs-libraries/integrations/social/post-metrics.map';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { PinterestSettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/pinterest.dto';
import FormData from 'form-data';
import { timer } from '@gitroom/helpers/utils/timer';
import {
  BadBody,
  Disconnect,
  FailedRequest,
  RefreshToken,
  SocialAbstract,
  statusMessage,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';

// Travels through the workflow history between postPending, checkPostStatus
// and finalizePost - keep it small JSON (the media id and the pin content).
type PinterestPendingData = {
  mediaId: string; // empty for image-only pins (no asynchronous processing)
  message: string;
  settings: {
    link?: string;
    title?: string;
    dominant_color?: string;
    board: string;
    made_with_ai?: boolean;
  };
  imagePaths: string[];
  coverPath?: string;
  altText?: string;
  // Arm -> confirm -> publish handshake (same as the Facebook story flow):
  // finalizePost arms without mutating, checkPostStatus witnesses, and only a
  // witnessed attempt runs the create - so a create that dies with an unknown
  // outcome is detected instead of run again (Pinterest has no idempotency
  // key).
  attempting?: boolean;
  confirmed?: boolean;
};

@Rules(
  [
    'Pinterest requires at least one media, if posting a video, you must have two attachment, one for video, one for the cover picture, When posting a video, there can be only one, if posting images, there can be maximum 5.',
    'If the pictures or video were made or changed with AI, ask the user if they want to mark the Pin as AI modified, and set made_with_ai to true only when they say yes.',
  ].join(' ')
)
export class PinterestProvider
  extends SocialAbstract
  implements SocialProvider
{
  identifier = 'pinterest';
  analyticsIntervals = [7, 30, 90] as const;
  category = 'business' as const;
  name = 'Pinterest';
  isBetweenSteps = false;
  // postPending only uploads a video: the pin is created by finalizePost.
  pendingBeforeCreate = true;
  scopes = [
    'boards:read',
    'boards:write',
    'pins:read',
    'pins:write',
    'user_accounts:read',
  ];
  override maxConcurrentJob = 10; // Pinterest limits are per user
  // Pinterest's "AI modified" label, ticked in the composer for media our
  // generators made. Not set on the server: the field is new, from API 5.28.
  aiLabelSetting = 'made_with_ai';
  // Create Pin takes a description of up to 800 characters.
  maxLength() {
    return 800;
  }

  dto = PinterestSettingsDto;

  // Every API call goes to PINTEREST_API_URL when it is set. Apps with Trial
  // access may not create Pins on production (403, code 29), only on the
  // sandbox host, and a token from one host does not work on the other, so
  // the OAuth token exchange switches with the rest.
  private apiUrl(path: string) {
    const host = process.env.PINTEREST_API_URL || 'https://api.pinterest.com';
    return `${host.replace(/\/+$/, '')}/v5${path}`;
  }

  override async checkValidity([firstItem]: Array<ValidityMedia[]>): Promise<
    string | true
  > {
    const isMp4 = firstItem?.find(
      (item) => (item?.path?.indexOf?.('mp4') ?? -1) > -1
    );
    const isPicture = firstItem?.find(
      (item) => (item?.path?.indexOf?.('mp4') ?? -1) === -1
    );
    if ((firstItem?.length ?? 0) === 0) {
      return 'Requires at least one media';
    }
    if ((firstItem?.length ?? 0) > 5) {
      return 'You can only have up to 5 media items';
    }
    // a video alone, two videos, or a video with two more items
    if (isMp4 && (firstItem?.length !== 2 || !isPicture)) {
      return 'A Pinterest video pin needs one video and one cover image';
    }

    if (
      (firstItem?.length ?? 0) > 1 &&
      firstItem?.every((p) => (p?.path?.indexOf?.('mp4') ?? -1) === -1)
    ) {
      const loadAll = await Promise.all(
        firstItem?.map((p) => this.getImageDimensions(p?.path)) ?? []
      );
      const checkAllTheSameWidthHeight = loadAll?.every((p, i, arr) => {
        return p?.width === arr?.[0]?.width && p?.height === arr?.[0]?.height;
      });
      if (!checkAllTheSameWidthHeight) {
        return 'Requires all images to have the same width and height';
      }
    }
    return true;
  }

  editor = 'normal' as const;

  // Registering a media upload, resent after an unmapped 500: an upload no
  // Pin uses is never shown (https://developers.pinterest.com/docs/api/v5/media-create).
  protected override resendsServerError(url: string, method: string) {
    return method === 'POST' && /\/v5\/media$/.test(url);
  }

  public override handleErrors(
    body: string,
    status?: number,
    request?: FailedRequest
  ):
    | {
        type: 'refresh-token' | 'bad-body' | 'retry';
        value: string;
      }
    | undefined {
    // Pinterest refuses an app registered from 2026-09-14 on the boards and
    // Pins of a personal account, and asks not to send the request again
    // (https://developers.pinterest.com/docs/reference/error-codes/,
    // https://community.pinterest.biz/t/understanding-the-pinner-data-access-denied-access-error/51738).
    if (body.indexOf('PINNER_DATA_ACCESS_DENIED') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Pinterest does not let apps read the boards and Pins of a personal account. Switch this Pinterest account to a free business account in its settings, then try again.',
      };
    }
    if (body.indexOf('constraint: maxItems=5') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'You can upload a maximum of 5 images per post on Pinterest.',
      };
    }
    if (body.indexOf('Something went wrong on our end') > -1) {
      // Creating the Pin may have worked before the error, so it is not sent
      // again; elsewhere the same answer created nothing and is asked again.
      if (request?.method === 'POST' && /\/v5\/pins$/.test(request.url)) {
        return {
          type: 'bad-body' as const,
          value:
            'Pinterest had a problem on its side while creating the Pin, and it may be live anyway. PostQueen did not send it again, so it does not appear twice. Check the board before posting again.',
        };
      }
      return {
        type: 'retry' as const,
        value:
          'Pinterest reported a temporary error on their side. Please try posting again.',
      };
    }
    if (body.indexOf('Unable to reach the URL') > -1) {
      return {
        type: 'retry' as const,
        value:
          'Pinterest was unable to reach the URL provided. Please check the link and try again.',
      };
    }
    if (
      body.indexOf("does not match '^") > -1 &&
      body.indexOf("d+$'") > -1
    ) {
      return {
        type: 'bad-body' as const,
        value:
          'The board saved on this post is not a valid Pinterest board. Pick the board again.',
      };
    }
    if (body.indexOf('Board not found') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Pinterest could not find this board. It may have been deleted. Pick another board.',
      };
    }
    if (body.indexOf('You are not permitted to access that resource') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'The connected Pinterest account cannot post to this board. Pick a board the account owns or can save pins to.',
      };
    }
    if (body.indexOf('We blocked this link because it may lead to spam') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Pinterest blocked the link of this pin because it may lead to spam. Please check the link, or contact Pinterest about your website.',
      };
    }
    if (body.indexOf('cover_image_url or cover_image_content_type') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'When uploading a video, you must add also an image to be used as a cover image.',
      };
    }

    return undefined;
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    // Pinterest's continuous refresh tokens come back renewed on every
    // refresh, and the one sent in stops being the one to keep: storing the
    // old one again disconnects the channel when it runs out. Its own expiry
    // (refresh_token_expires_in) is not stored: the channel row has a column
    // for the access token's expiry only, and a refresh that fails asks for a
    // reconnect either way.
    const { access_token, expires_in, refresh_token, ...answer } =
      await this.renewalAnswer(refreshToken, this.apiUrl('/oauth/token'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(
            `${process.env.PINTEREST_CLIENT_ID}:${process.env.PINTEREST_CLIENT_SECRET}`
          ).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          scope: this.scopes.join(','),
          redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/pinterest`,
        }),
      });

    // A refusal names itself in its message, or in error / error_description.
    if (!access_token) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(answer),
        Buffer.from('{}'),
        answer.message ||
          [answer.error, answer.error_description].filter(Boolean).join(': ') ||
          'Could not refresh the Pinterest access token'
      );
    }

    const {
      id = '',
      profile_image,
      username = '',
    } =
      (await this.readAfterRenewal(async () =>
        (
          await fetch(this.apiUrl('/user_account'), {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${access_token}`,
            },
          })
        ).json()
      )) || {};

    return {
      id: id,
      name: username,
      accessToken: access_token,
      refreshToken: refresh_token || refreshToken,
      expiresIn: expires_in,
      picture: profile_image || '',
      username,
    };
  }

  async generateAuthUrl() {
    const state = makeId(6);
    return {
      url: `https://www.pinterest.com/oauth/?client_id=${
        process.env.PINTEREST_CLIENT_ID
      }&redirect_uri=${encodeURIComponent(
        `${process.env.FRONTEND_URL}/integrations/social/pinterest`
      )}&response_type=code&scope=${encodeURIComponent(
        'boards:read,boards:write,pins:read,pins:write,user_accounts:read'
      )}&state=${state}`,
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh: string;
  }) {
    const { access_token, refresh_token, expires_in, scope } = await (
      await fetch(this.apiUrl('/oauth/token'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(
            `${process.env.PINTEREST_CLIENT_ID}:${process.env.PINTEREST_CLIENT_SECRET}`
          ).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: params.code,
          redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/pinterest`,
        }),
      })
    ).json();

    this.checkScopes(this.scopes, scope);

    const { id, profile_image, username } = await (
      await fetch(this.apiUrl('/user_account'), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${access_token}`,
        },
      })
    ).json();

    return {
      id: id,
      name: username,
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresIn: expires_in,
      picture: profile_image,
      username,
    };
  }

  @Tool({ description: 'List of boards', dataSchema: [] })
  async boards(accessToken: string) {
    // Pinterest lists 250 boards a page, the next page named by `bookmark`
    // (https://developers.pinterest.com/docs/reference/pagination/), and an
    // account holds up to 2,000 boards
    // (https://help.pinterest.com/en/article/limits-for-pins-boards-and-follows).
    const boards: { name: string; id: string }[] = [];
    let bookmark: string | undefined;
    for (let page = 0; page < 8; page++) {
      const { items, bookmark: next } = await (
        await this.fetch(
          this.apiUrl(
            `/boards?page_size=250${
              bookmark ? `&bookmark=${encodeURIComponent(bookmark)}` : ''
            }`
          ),
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          },
          this.identifier
        )
      ).json();

      boards.push(
        ...(items || []).map((item: any) => ({
          name: item.name,
          id: item.id,
        }))
      );

      if (!next) {
        break;
      }
      bookmark = next;
    }

    return boards;
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<PinterestSettingsDto>[]
  ): Promise<PostResponse[]> {
    let mediaId = '';
    const findMp4 = postDetails?.[0]?.media?.find((p) =>
      hasExtension(p.path, 'mp4')
    );
    const picture = postDetails?.[0]?.media?.find(
      (p) => !hasExtension(p.path, 'mp4')
    );

    // Upload the video now; the processing wait moves to checkPostStatus and
    // the pin itself is only created by finalizePost, so nothing here is
    // irreversible - a failure leaves only an orphaned media upload.
    if (findMp4) {
      const { upload_url, media_id, upload_parameters } = await (
        await this.fetch(this.apiUrl('/media'), {
          method: 'POST',
          body: JSON.stringify({
            media_type: 'video',
          }),
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
        })
      ).json();

      const { data } = await this.getSsrfSafeAxios().get(findMp4.path, {
        responseType: 'stream',
      });

      const formData = Object.keys(upload_parameters)
        .filter((f) => f)
        .reduce((acc, key) => {
          acc.append(key, upload_parameters[key]);
          return acc;
        }, new FormData());

      formData.append('file', data);
      await this.getSsrfSafeAxios().post(upload_url, formData);

      mediaId = media_id;
    }

    return [
      {
        id: postDetails?.[0]?.id,
        releaseURL: '',
        postId: '',
        status: 'pending',
        pendingData: {
          mediaId,
          message: postDetails?.[0]?.message,
          settings: {
            link: postDetails?.[0]?.settings.link,
            title: postDetails?.[0]?.settings.title,
            dominant_color: postDetails?.[0]?.settings.dominant_color,
            board: postDetails?.[0]?.settings.board,
            made_with_ai: this.assetBoolean(
              postDetails?.[0]?.settings.made_with_ai
            ),
          },
          imagePaths: (postDetails?.[0]?.media || []).map((m) => m.path),
          coverPath: picture?.path,
          altText: (findMp4 || picture)?.alt?.slice(0, 500) || undefined,
        } as PinterestPendingData,
      },
    ];
  }

  override async checkPostStatus(
    accessToken: string,
    pendingData: PinterestPendingData,
    integration: Integration
  ): Promise<PendingCheckResponse> {
    // A confirmed create attempt died without reporting its result: Pinterest
    // gives no way to ask whether that pin was created, so never run the
    // create again - stop with an explicit warning instead.
    if (pendingData.attempting && pendingData.confirmed) {
      throw new BadBody(
        'pinterest',
        JSON.stringify({}),
        {} as any,
        'Pinterest may have already published this pin, please check your account before posting again to avoid duplicates'
      );
    }

    // witness the armed create so finalizePost knows the attempt is uniquely
    // accounted for before it mutates anything
    const witness = (): PendingCheckResponse =>
      pendingData.attempting && !pendingData.confirmed
        ? {
            status: 'ready',
            pendingData: { ...pendingData, confirmed: true },
          }
        : { status: 'ready', pendingData };

    // Image-only pins have no asynchronous processing step.
    if (!pendingData.mediaId) {
      return witness();
    }

    let mediafile: { status?: string };
    try {
      mediafile = await (
        await this.fetch(
          this.apiUrl('/media/' + pendingData.mediaId),
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          },
          '',
          0,
          true
        )
      ).json();
    } catch (err) {
      if (err instanceof RefreshToken) {
        throw err;
      }

      // Transient status-check error: the media may finish processing just
      // fine, keep polling - if Pinterest stays broken the workflow exhausts
      // its checks and warns the user properly.
      return { status: 'pending', pendingData };
    }

    if (mediafile.status === 'failed') {
      throw new BadBody(
        'pinterest',
        JSON.stringify({}),
        {} as any,
        'Pinterest could not process this video. Try a standard MP4, or a shorter or smaller file.'
      );
    }

    if (mediafile.status !== 'succeeded') {
      return { status: 'pending', pendingData };
    }

    return witness();
  }

  // Stops only on a token Pinterest refuses (401 asks for a refresh, 403 is
  // the post error the create would get). Anything else, a 5xx or the
  // network, goes on to arm the create, which meets it as it did before this
  // probe existed.
  private async probeToken(accessToken: string) {
    const probe = await fetch(this.apiUrl('/user_account'), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);

    if (probe?.status !== 401 && probe?.status !== 403) {
      await probe?.body?.cancel().catch(() => {});
      return;
    }

    const json = (await probe.text().catch(() => '')) || '{}';
    if (probe.status === 401) {
      throw new RefreshToken('pinterest', json, '{}');
    }
    throw new BadBody(
      'pinterest',
      json,
      '{}',
      this.handleErrors(json)?.value || statusMessage(403)
    );
  }

  override async finalizePost(
    accessToken: string,
    pendingData: PinterestPendingData,
    integration: Integration
  ): Promise<PendingCheckResponse> {
    // Create with an arm -> confirm -> publish handshake: the create only runs
    // after checkPostStatus witnessed the intent, so a run that dies
    // mid-create is detectable and the pin is never published twice.
    if (!pendingData.attempting || !pendingData.confirmed) {
      // Image pins make no API call before the create, so an expired token
      // would 401 there and the refresh retry would hit the armed state as a
      // false duplicate: probe the token read-only before arming instead.
      await this.probeToken(accessToken);

      return {
        status: 'pending',
        pendingData: { ...pendingData, attempting: true, confirmed: false },
      };
    }

    const mapImages = (pendingData.imagePaths || []).map((path) => ({ path }));

    const { id: pId } = await (
      await this.fetch(this.apiUrl('/pins'), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ...(pendingData.settings.link
            ? { link: pendingData.settings.link }
            : {}),
          ...(pendingData.settings.title
            ? { title: pendingData.settings.title }
            : {}),
          description: pendingData.message,
          ...(pendingData.settings.dominant_color
            ? { dominant_color: pendingData.settings.dominant_color }
            : {}),
          ...(pendingData.altText ? { alt_text: pendingData.altText } : {}),
          // Declared AI modified, the AiDisclosureItem for content made or
          // changed with AI; the other one, SYNTHETIC_PERFORMER, is for an
          // AI-generated person (https://developers.pinterest.com/docs/api/v5/pins-create,
          // https://community.pinterest.biz/t/pinterest-developer-monthly-newsletter-june-2026/47488).
          ...(pendingData.settings.made_with_ai
            ? { ai_disclosures: { values: ['AI_MODIFIED'] } }
            : {}),
          board_id: pendingData.settings.board,
          media_source: pendingData.mediaId
            ? {
                source_type: 'video_id',
                media_id: pendingData.mediaId,
                cover_image_url: pendingData.coverPath,
              }
            : mapImages?.length === 1
            ? {
                source_type: 'image_url',
                url: mapImages?.[0]?.path,
              }
            : {
                source_type: 'multiple_image_urls',
                items: mapImages.map((m) => ({
                  url: m.path,
                })),
              },
        }),
      })
    ).json();

    return {
      status: 'completed',
      postId: pId,
      releaseURL: `https://www.pinterest.com/pin/${pId}`,
    };
  }

  // Old blocking behavior, kept for workflow versions before v1.0.6 that still
  // run and don't know how to resolve a `pending` response - they wait for the
  // processing and create the pin inside the activity like before.
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<PinterestSettingsDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [response] = await this.postPending(id, accessToken, postDetails);

    let pendingData = response.pendingData;
    const started = Date.now();

    // eslint-disable-next-line no-constant-condition
    while (true) {
      // Cap below the 10-minute activity timeout of the old workflows using
      // this method: failing here is safe (the pin is only created once the
      // media is ready), timing the activity out is not - a retried activity
      // would upload and publish again.
      if (Date.now() - started > 8 * 60 * 1000) {
        throw new BadBody(
          'pinterest',
          JSON.stringify({}),
          {} as any,
          'The file took too long to process, please try again'
        );
      }

      const check = await this.checkPostStatus(
        accessToken,
        pendingData,
        integration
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
            id: response.id,
            postId: result.postId,
            releaseURL: result.releaseURL,
            status: 'success',
          },
        ];
      }

      // finalize only armed the handshake (nothing to wait for), loop straight
      // into the witnessing check
      pendingData = result.pendingData;
    }
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const until = dayjs().format('YYYY-MM-DD');
    // Pinterest analytics only cover the last 90 days (89 for a UTC safety margin)
    const since = dayjs()
      .subtract(Math.min(date, 89), 'day')
      .format('YYYY-MM-DD');

    const response = await fetch(
      this.apiUrl(
        `/user_account/analytics?start_date=${since}&end_date=${until}`
      ),
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      }
    );
    const json = await response.json();
    this.throwIfCannotFetch(json, response.status);
    const daily_metrics = json?.all?.daily_metrics;
    if (!daily_metrics) {
      return [];
    }

    return daily_metrics.reduce(
      (acc: any, item: any) => {
        if (typeof item?.metrics?.PIN_CLICK_RATE !== 'undefined') {
          // A fraction of impressions, per day.
          acc[0].data.push({
            date: item.date,
            total: (item.metrics.PIN_CLICK_RATE || 0) * 100,
          });

          acc[1].data.push({
            date: item.date,
            total: item.metrics.IMPRESSION,
          });

          acc[2].data.push({
            date: item.date,
            total: item.metrics.PIN_CLICK,
          });

          acc[3].data.push({
            date: item.date,
            total: item.metrics.ENGAGEMENT,
          });

          acc[4].data.push({
            date: item.date,
            total: item.metrics.SAVE,
          });
        }

        return acc;
      },
      [
        // A daily rate is averaged over the range, not added up.
        {
          label: 'Pin click rate',
          data: [] as any[],
          average: true,
          unit: 'percent' as const,
        },
        { label: 'Impressions', data: [] as any[] },
        { label: 'Pin Clicks', data: [] as any[] },
        { label: 'Engagement', data: [] as any[] },
        { label: 'Saves', data: [] as any[] },
      ]
    );
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');
    // Pinterest only serves pin analytics for the last 90 days (89 for a UTC safety margin)
    const since = dayjs().subtract(89, 'day').format('YYYY-MM-DD');

    try {
      // Fetch pin analytics from Pinterest API
      const response = await fetch(
        this.apiUrl(
          `/pins/${postId}/analytics?start_date=${since}&end_date=${today}&metric_types=IMPRESSION,PIN_CLICK,OUTBOUND_CLICK,SAVE`
        ),
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
        }
      );

      const data = await response.json();

      if (!data || !data.all) {
        return [];
      }

      const result: AnalyticsData[] = [];
      const metrics = data.all;

      // The requested metric types are period metrics: Pinterest returns them
      // in summary_metrics, never in lifetime_metrics (that only ever carries
      // TOTAL_COMMENTS / TOTAL_REACTIONS).
      if (metrics.summary_metrics) {
        const summaryMetrics = metrics.summary_metrics;

        if (summaryMetrics.IMPRESSION !== undefined) {
          result.push({
            label: 'Impressions',
            percentageChange: 0,
            data: [{ total: String(summaryMetrics.IMPRESSION), date: today }],
          });
        }

        if (summaryMetrics.PIN_CLICK !== undefined) {
          result.push({
            label: 'Pin Clicks',
            percentageChange: 0,
            data: [{ total: String(summaryMetrics.PIN_CLICK), date: today }],
          });
        }

        if (summaryMetrics.OUTBOUND_CLICK !== undefined) {
          result.push({
            label: 'Outbound Clicks',
            percentageChange: 0,
            data: [
              { total: String(summaryMetrics.OUTBOUND_CLICK), date: today },
            ],
          });
        }

        if (summaryMetrics.SAVE !== undefined) {
          result.push({
            label: 'Saves',
            percentageChange: 0,
            data: [{ total: String(summaryMetrics.SAVE), date: today }],
          });
        }
      }

      return result;
    } catch (err) {
      console.error('Error fetching Pinterest post analytics:', err);
      return [];
    }
  }

  async postsAnalytics(
    integrationId: string,
    accessToken: string,
    platformPostIds: string[]
  ): Promise<NormalizedPostMetrics[]> {
    const today = dayjs().format('YYYY-MM-DD');
    const since = dayjs().subtract(89, 'day').format('YYYY-MM-DD');
    const rows: NormalizedPostMetrics[] = [];

    for (const postId of platformPostIds) {
      try {
        const response = await this.fetch(
          this.apiUrl(
            `/pins/${postId}/analytics?start_date=${since}&end_date=${today}&metric_types=IMPRESSION,PIN_CLICK,OUTBOUND_CLICK,SAVE`
          ),
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
          },
          this.identifier
        );
        const data = await response.json();
        // Period metrics come back in summary_metrics; lifetime_metrics only
        // ever carries TOTAL_COMMENTS / TOTAL_REACTIONS (see postAnalytics)
        if (!data?.all?.summary_metrics) {
          continue;
        }
        rows.push(mapPinterestSummaryMetrics(postId, data.all.summary_metrics));
      } catch (err) {
        if (err instanceof RefreshToken || err instanceof Disconnect) {
          throw err;
        }
        console.error('Error fetching Pinterest posts analytics:', err);
      }
    }

    return rows;
  }
}
