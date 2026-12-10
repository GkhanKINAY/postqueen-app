import {
  AnalyticsData,
  AuthTokenDetails,
  NormalizedPostMetrics,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  hasKnownPostMetric,
  mapLinkedInShareStats,
} from '@gitroom/nestjs-libraries/integrations/social/post-metrics.map';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import {
  LINKEDIN_API_VERSION,
  LinkedinProvider,
  linkedinCommentMessage,
} from '@gitroom/nestjs-libraries/integrations/social/linkedin.provider';
import {
  BadBody,
  Disconnect,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { Plug } from '@gitroom/helpers/decorators/plug.decorator';
import { timer } from '@gitroom/helpers/utils/timer';
import { plugPostText } from '@gitroom/helpers/utils/strip.html.validation';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { DashboardFunction } from '@gitroom/nestjs-libraries/integrations/dashboard.function.decorator';

// Lifetime statistics of one post of the Page. The API takes a post by its
// kind: a share URN as `shares`, a ugcPost URN (video and document posts) as
// `ugcPosts`. Asked as shares, a ugcPost has no statistics.
// https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/share-statistics
export const shareStatsUrl = (organizationId: string, postUrn: string) =>
  `https://api.linkedin.com/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(
    `urn:li:organization:${organizationId}`
  )}&${
    postUrn.startsWith('urn:li:ugcPost:') ? 'ugcPosts' : 'shares'
  }=List(${encodeURIComponent(postUrn)})`;

@Rules(
  'LinkedIn can have maximum one attachment when selecting video, when choosing a carousel on LinkedIn minimum amount of attachment must be two, and only pictures, if uploading a video, LinkedIn can have only one attachment'
)
export class LinkedinPageProvider
  extends LinkedinProvider
  implements SocialProvider
{
  override identifier = 'linkedin-page';
  analyticsIntervals = [7, 30, 90] as const;
  // LinkedIn keeps 12 months of statistics, so the previous period loads too
  analyticsPreviousPeriod = true;
  category = 'social' as const;
  override name = 'LinkedIn Page';
  override isBetweenSteps = true;
  multiAdd = true;
  pageRequiredToPost = true;
  override refreshWait = true;
  override maxConcurrentJob = 2; // LinkedIn Page has professional posting limits
  // LinkedIn's data storage requirements keep a connected Page's name and
  // logo for eight weeks before they are read again. A member's own profile
  // has no such limit, so the personal tile does not set it.
  profileRetentionDays = 56;
  override scopes = [
    'openid',
    'profile',
    'w_member_social',
    'r_basicprofile',
    'rw_organization_admin',
    'w_organization_social',
    'r_organization_social',
  ];

  override editor = 'normal' as const;

  override async refreshToken(
    refresh_token: string
  ): Promise<AuthTokenDetails> {
    const {
      access_token: accessToken,
      expires_in,
      refresh_token: refreshToken,
      ...answer
    } = await this.renewalAnswer(
      refresh_token,
      'https://www.linkedin.com/oauth/v2/accessToken',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token,
          client_id: process.env.LINKEDIN_CLIENT_ID!,
          client_secret: process.env.LINKEDIN_CLIENT_SECRET!,
        }),
      }
    );

    // An OAuth failure names itself in error / error_description.
    if (!accessToken) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(answer),
        Buffer.from('{}'),
        [answer.error, answer.error_description].filter(Boolean).join(': ') ||
          'Could not refresh the LinkedIn access token'
      );
    }

    const { vanityName = '' } =
      (await this.readAfterRenewal(async () =>
        (
          await fetch('https://api.linkedin.com/v2/me', {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          })
        ).json()
      )) || {};

    const {
      name = '',
      sub: id = '',
      picture,
    } =
      (await this.readAfterRenewal(async () =>
        (
          await fetch('https://api.linkedin.com/v2/userinfo', {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          })
        ).json()
      )) || {};

    return {
      id,
      accessToken,
      refreshToken,
      expiresIn: expires_in,
      name,
      picture,
      username: vanityName,
    };
  }

  override async addComment(
    integration: Integration,
    originalIntegration: Integration,
    postId: string,
    information: any,
  ) {
    return super.addComment(
      integration,
      originalIntegration,
      postId,
      information,
      false
    );
  }

  override async repostPostUsers(
    integration: Integration,
    originalIntegration: Integration,
    postId: string,
    information: any
  ) {
    return super.repostPostUsers(
      integration,
      originalIntegration,
      postId,
      information,
      false
    );
  }

  override async generateAuthUrl() {
    const state = makeId(6);
    const codeVerifier = makeId(30);
    const url = `https://www.linkedin.com/oauth/v2/authorization?response_type=code&prompt=none&client_id=${
      process.env.LINKEDIN_CLIENT_ID
    }&redirect_uri=${encodeURIComponent(
      `${process.env.FRONTEND_URL}/integrations/social/linkedin-page`
    )}&state=${state}&scope=${encodeURIComponent(this.scopes.join(' '))}`;
    return {
      url,
      codeVerifier,
      state,
    };
  }

  @DashboardFunction()
  async companies(accessToken: string) {
    // The versioned API has no decorations, so the Pages this member manages
    // come in three steps: the role on each (organizationAcls), then their
    // names (organizationsLookup), then their logos (Images API).
    // https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/organization-access-control-by-role
    const { elements } = await (
      await fetch(
        'https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&state=APPROVED&count=100',
        { headers: this.restHeaders(accessToken) }
      )
    ).json();

    const ids: string[] = Array.from(
      new Set(
        (elements || [])
          .filter((e: any) =>
            ['ADMINISTRATOR', 'CONTENT_ADMINISTRATOR'].includes(e?.role)
          )
          // LinkedIn's own samples name the field both ways
          .map((e: any) =>
            String(e.organization ?? e.organizationTarget ?? '')
              .split(':')
              .pop()
          )
          .filter((id: string) => this.isPageId(id))
      )
    );

    const pages = await this.lookupPages(accessToken, ids);
    return Promise.all(
      ids
        .filter((id) => pages[id])
        .map(async (id) => ({
          id,
          page: id,
          username: pages[id].vanityName,
          name: pages[id].localizedName,
          picture: await this.pageLogo(accessToken, pages[id].logoV2),
        }))
    );
  }

  private restHeaders(accessToken: string) {
    return {
      Authorization: `Bearer ${accessToken}`,
      'X-Restli-Protocol-Version': '2.0.0',
      'LinkedIn-Version': LINKEDIN_API_VERSION,
    };
  }

  // id, localizedName, vanityName and logoV2 of each Page, keyed by id.
  // organizationsLookup answers a content administrator as well as an
  // administrator, which the admin-only /organizations does not.
  // https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/organization-lookup-api
  private async lookupPages(
    accessToken: string,
    ids: string[]
  ): Promise<Record<string, any>> {
    if (!ids.length) {
      return {};
    }
    const { results } = await (
      await fetch(
        `https://api.linkedin.com/rest/organizationsLookup?ids=List(${ids.join(
          ','
        )})`,
        { headers: this.restHeaders(accessToken) }
      )
    ).json();
    return results || {};
  }

  // A Page's logo is a media asset URN; the Images API gives its address
  // (downloadUrl) under the matching image URN. No logo, rather than a
  // failure, when it cannot be read: the Page still connects.
  // https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api
  private async pageLogo(accessToken: string, logo?: { original?: string; cropped?: string }) {
    const asset = String(logo?.original || logo?.cropped || '').split(':').pop();
    if (!asset) {
      return '';
    }
    try {
      const res = await fetch(
        `https://api.linkedin.com/rest/images/${encodeURIComponent(
          `urn:li:image:${asset}`
        )}`,
        { headers: this.restHeaders(accessToken) }
      );
      if (!res.ok) {
        return '';
      }
      const { downloadUrl } = await res.json();
      return typeof downloadUrl === 'string' ? downloadUrl : '';
    } catch {
      return '';
    }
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

  async fetchPageInformation(accessToken: string, params: { page: string }) {
    const pageId = params.page;
    // It goes into the URL path: anything but an organization id (e.g.
    // "../me") makes LinkedIn answer with another kind of id.
    if (!this.isPageId(String(pageId))) {
      throw new Error('Invalid LinkedIn page');
    }
    const data = (await this.lookupPages(accessToken, [String(pageId)]))[
      String(pageId)
    ];

    return {
      id: data?.id,
      name: data?.localizedName,
      access_token: accessToken,
      picture: data ? await this.pageLogo(accessToken, data.logoV2) : '',
      username: data?.vanityName,
    };
  }

  override async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body = new URLSearchParams();
    body.append('grant_type', 'authorization_code');
    body.append('code', params.code);
    body.append(
      'redirect_uri',
      `${process.env.FRONTEND_URL}/integrations/social/linkedin-page`
    );
    body.append('client_id', process.env.LINKEDIN_CLIENT_ID!);
    body.append('client_secret', process.env.LINKEDIN_CLIENT_SECRET!);

    const {
      access_token: accessToken,
      expires_in: expiresIn,
      refresh_token: refreshToken,
      scope,
    } = await (
      await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      })
    ).json();

    this.checkScopes(this.scopes, scope);

    const {
      name,
      sub: id,
      picture,
    } = await (
      await fetch('https://api.linkedin.com/v2/userinfo', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    // Without the member id every failed lookup would share one placeholder,
    // and with it the tokens of every channel connected that way.
    if (!id) {
      throw new Error('Could not load the LinkedIn profile');
    }

    const { vanityName } = await (
      await fetch('https://api.linkedin.com/v2/me', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    return {
      // namespaced placeholder so the in-between row never collides with the
      // personal LinkedIn channel row (same org + same member sub)
      id: `${this.identifier}_${id}`,
      accessToken,
      refreshToken,
      expiresIn,
      name,
      picture,
      username: vanityName,
    };
  }

  // Organization ids are numeric, the member id and its placeholder are not.
  isPageId(internalId: string) {
    return /^\d+$/.test(internalId);
  }

  // A channel that never finished the page step still carries the member id
  // (or its placeholder) from authenticate(), not an organization id.
  private checkPageId(id: string, integration: Integration) {
    if (integration?.inBetweenSteps || id.startsWith(`${this.identifier}_`)) {
      throw new BadBody(
        this.identifier,
        '{}',
        JSON.stringify({ id }),
        'This channel is not linked to a LinkedIn page. Please finish connecting it and select a page.'
      );
    }
  }

  override async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    this.checkPageId(id, integration);
    return super.post(id, accessToken, postDetails, integration, 'company');
  }

  // checkPostStatus / finalizePost are inherited as-is: the company context
  // travels inside pendingData (postType), set here once.
  override async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    this.checkPageId(id, integration);
    return super.postPending(
      id,
      accessToken,
      postDetails,
      integration,
      'company'
    );
  }

  override async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    return super.comment(
      id,
      postId,
      lastCommentId,
      accessToken,
      postDetails,
      integration,
      'company'
    );
  }

  async analytics(
    id: string,
    accessToken: string,
    date: number,
    offset = 0
  ): Promise<AnalyticsData[]> {
    // offset moves the window back, its length stays `date` days
    const end = dayjs().subtract(offset, 'days');
    const endDate = end.unix() * 1000;
    const startDate = end.subtract(date, 'days').unix() * 1000;

    const pageStatsResponse = await fetch(
      `https://api.linkedin.com/rest/organizationPageStatistics?q=organization&organization=${encodeURIComponent(
        `urn:li:organization:${id}`
      )}&timeIntervals=(timeRange:(start:${startDate},end:${endDate}),timeGranularityType:DAY)`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'LinkedIn-Version': LINKEDIN_API_VERSION,
          'X-Restli-Protocol-Version': '2.0.0',
        },
      }
    );
    const pageStats = await pageStatsResponse.json();
    this.throwIfCannotFetch(pageStats, pageStatsResponse.status);
    const elements: Root[] = pageStats?.elements || [];

    const followerStatsResponse = await fetch(
      `https://api.linkedin.com/rest/organizationalEntityFollowerStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(
        `urn:li:organization:${id}`
      )}&timeIntervals=(timeRange:(start:${startDate},end:${endDate}),timeGranularityType:DAY)`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'LinkedIn-Version': LINKEDIN_API_VERSION,
          'X-Restli-Protocol-Version': '2.0.0',
        },
      }
    );
    const followerStats = await followerStatsResponse.json();
    this.throwIfCannotFetch(followerStats, followerStatsResponse.status);
    const elements2: Root[] = followerStats?.elements || [];

    const shareStatsResponse = await fetch(
      `https://api.linkedin.com/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(
        `urn:li:organization:${id}`
      )}&timeIntervals=(timeRange:(start:${startDate},end:${endDate}),timeGranularityType:DAY)`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'LinkedIn-Version': LINKEDIN_API_VERSION,
          'X-Restli-Protocol-Version': '2.0.0',
        },
      }
    );
    const shareStats = await shareStatsResponse.json();
    this.throwIfCannotFetch(shareStats, shareStatsResponse.status);
    const elements3: Root[] = shareStats?.elements || [];

    const analytics = [...elements2, ...elements, ...elements3].reduce(
      (all, current) => {
        if (
          typeof current?.totalPageStatistics?.views?.allPageViews
            ?.pageViews !== 'undefined'
        ) {
          all['Page Views'].push({
            total: current.totalPageStatistics.views.allPageViews.pageViews,
            date: dayjs(current.timeRange.start).format('YYYY-MM-DD'),
          });
        }

        if (
          typeof current?.followerGains?.organicFollowerGain !== 'undefined'
        ) {
          all['New Organic Followers'].push({
            total: current?.followerGains?.organicFollowerGain,
            date: dayjs(current.timeRange.start).format('YYYY-MM-DD'),
          });
        }

        if (typeof current?.followerGains?.paidFollowerGain !== 'undefined') {
          all['New Paid Followers'].push({
            total: current?.followerGains?.paidFollowerGain,
            date: dayjs(current.timeRange.start).format('YYYY-MM-DD'),
          });
        }

        if (typeof current?.totalShareStatistics !== 'undefined') {
          all['Clicks'].push({
            total: current?.totalShareStatistics.clickCount,
            date: dayjs(current.timeRange.start).format('YYYY-MM-DD'),
          });

          all['Shares'].push({
            total: current?.totalShareStatistics.shareCount,
            date: dayjs(current.timeRange.start).format('YYYY-MM-DD'),
          });

          // LinkedIn gives engagement as a fraction of impressions, per day.
          all['Engagement Rate'].push({
            total: (current?.totalShareStatistics.engagement || 0) * 100,
            date: dayjs(current.timeRange.start).format('YYYY-MM-DD'),
          });

          all['Comments'].push({
            total: current?.totalShareStatistics.commentCount,
            date: dayjs(current.timeRange.start).format('YYYY-MM-DD'),
          });
        }

        return all;
      },
      {
        'Page Views': [] as any[],
        Clicks: [] as any[],
        Shares: [] as any[],
        'Engagement Rate': [] as any[],
        Comments: [] as any[],
        // followerGains are the followers won each day, not a total.
        'New Organic Followers': [] as any[],
        'New Paid Followers': [] as any[],
      }
    );

    return Object.keys(analytics).map((key) => ({
      label: key,
      data: analytics[key as keyof typeof analytics],
      percentageChange: 5,
      // A daily rate is averaged over the range, not added up.
      ...(key === 'Engagement Rate'
        ? { average: true, unit: 'percent' as const }
        : {}),
    }));
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    // Fetch lifetime share statistics for the specific post.
    // LinkedIn does not support time-bound statistics for specific share queries,
    // so no timeIntervals is sent and elements come back without a timeRange.
    // A refused or failed read throws (this.fetch) rather than coming back
    // as a post with no activity, which would be kept as zeros.
    const { elements: shareElements }: { elements: PostShareStatElement[] } =
      await (
        await this.fetch(
          shareStatsUrl(integrationId, postId),
          { headers: this.restHeaders(accessToken) },
          this.identifier
        )
      ).json();

    // Also fetch social actions (likes, comments, shares) for the specific post
    let socialActions: SocialActionsResponse | null = null;
    try {
      socialActions = await (
        await this.fetch(
          `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
            postId
          )}`,
          { headers: this.restHeaders(accessToken) },
          this.identifier
        )
      ).json();
    } catch (e) {
      if (e instanceof RefreshToken || e instanceof Disconnect) {
        throw e;
      }
      // Social actions may not be available for all posts
    }

    // Process share statistics into time series data
    const analytics = (shareElements || []).reduce(
      (all, current) => {
        if (typeof current?.totalShareStatistics !== 'undefined') {
          const dateStr = dayjs(current.timeRange?.start).format('YYYY-MM-DD');

          all['Impressions'].push({
            total: current.totalShareStatistics.impressionCount || 0,
            date: dateStr,
          });

          // Statistics of one post come without unique impressions
          // (https://learn.microsoft.com/en-us/linkedin/marketing/community-management/organizations/share-statistics#retrieve-statistics-for-specific-shares),
          // and a missing count is not a zero.
          if (
            typeof current.totalShareStatistics.uniqueImpressionsCount ===
            'number'
          ) {
            all['Unique Impressions'].push({
              total: current.totalShareStatistics.uniqueImpressionsCount,
              date: dateStr,
            });
          }

          all['Clicks'].push({
            total: current.totalShareStatistics.clickCount || 0,
            date: dateStr,
          });

          all['Likes'].push({
            total: current.totalShareStatistics.likeCount || 0,
            date: dateStr,
          });

          all['Comments'].push({
            total: current.totalShareStatistics.commentCount || 0,
            date: dateStr,
          });

          all['Shares'].push({
            total: current.totalShareStatistics.shareCount || 0,
            date: dateStr,
          });

          // A fraction of impressions, shown as a percentage
          all['Engagement'].push({
            total: (current.totalShareStatistics.engagement || 0) * 100,
            date: dateStr,
          });
        }
        return all;
      },
      {
        Impressions: [] as { total: number; date: string }[],
        'Unique Impressions': [] as { total: number; date: string }[],
        Clicks: [] as { total: number; date: string }[],
        Likes: [] as { total: number; date: string }[],
        Comments: [] as { total: number; date: string }[],
        Shares: [] as { total: number; date: string }[],
        Engagement: [] as { total: number; date: string }[],
      }
    );

    // If no time series data but we have social actions, create a single
    // data point from the counts LinkedIn actually sent: an answer without
    // likesSummary or commentsSummary says nothing about them.
    if (
      Object.values(analytics).every((arr) => arr.length === 0) &&
      socialActions
    ) {
      const today = dayjs().format('YYYY-MM-DD');
      if (socialActions.likesSummary) {
        analytics['Likes'].push({
          total: socialActions.likesSummary.totalLikes || 0,
          date: today,
        });
      }
      if (socialActions.commentsSummary) {
        analytics['Comments'].push({
          total: socialActions.commentsSummary.totalFirstLevelComments || 0,
          date: today,
        });
      }
    }

    // Filter out empty analytics
    const result = Object.entries(analytics)
      .filter(([_, data]) => data.length > 0)
      .map(([label, data]) => ({
        label,
        data,
        percentageChange: 0,
        // A rate is averaged over the range, not added up, as on the Page
        ...(label === 'Engagement'
          ? { average: true, unit: 'percent' as const }
          : {}),
      }));

    return result as any;
  }

  async postsAnalytics(
    integrationId: string,
    accessToken: string,
    platformPostIds: string[]
  ): Promise<NormalizedPostMetrics[]> {
    const rows: NormalizedPostMetrics[] = [];

    for (const postId of platformPostIds) {
      try {
        const { elements: shareElements }: { elements: PostShareStatElement[] } =
          await (
            await this.fetch(
              shareStatsUrl(integrationId, postId),
              { headers: this.restHeaders(accessToken) },
              this.identifier
            )
          ).json();

        let socialActions: SocialActionsResponse | null = null;
        try {
          socialActions = await (
            await this.fetch(
              `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
                postId
              )}`,
              { headers: this.restHeaders(accessToken) },
              this.identifier
            )
          ).json();
        } catch (e) {
          if (e instanceof RefreshToken || e instanceof Disconnect) {
            throw e;
          }
          // Social actions may not be available for all posts
        }

        const stats = shareElements?.[0]?.totalShareStatistics;
        const metrics = mapLinkedInShareStats(postId, stats, socialActions);
        if (hasKnownPostMetric(metrics)) {
          rows.push(metrics);
        }
      } catch (err) {
        if (err instanceof RefreshToken || err instanceof Disconnect) {
          throw err;
        }
        console.error('Error fetching LinkedIn posts analytics:', err);
      }
    }

    return rows;
  }

  @Plug({
    identifier: 'linkedin-page-autoRepostPost',
    title: 'Auto Repost Posts',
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
    fields: { likesAmount: string }
  ) {
    // LinkedIn leaves likesSummary out of a post nobody has liked yet
    const { likesSummary } = await (
      await this.fetch(
        `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(id)}`,
        {
          method: 'GET',
          headers: {
            'X-Restli-Protocol-Version': '2.0.0',
            'Content-Type': 'application/json',
            'LinkedIn-Version': LINKEDIN_API_VERSION,
            Authorization: `Bearer ${integration.token}`,
          },
        }
      )
    ).json();

    if ((likesSummary?.totalLikes ?? 0) >= +fields.likesAmount) {
      await timer(2000);
      await this.fetch(`https://api.linkedin.com/rest/posts`, {
        body: JSON.stringify({
          author: `urn:li:organization:${integration.internalId}`,
          commentary: '',
          visibility: 'PUBLIC',
          distribution: {
            feedDistribution: 'MAIN_FEED',
            targetEntities: [],
            thirdPartyDistributionChannels: [],
          },
          lifecycleState: 'PUBLISHED',
          isReshareDisabledByAuthor: false,
          reshareContext: {
            parent: id,
          },
        }),
        method: 'POST',
        headers: {
          'X-Restli-Protocol-Version': '2.0.0',
          'Content-Type': 'application/json',
          'LinkedIn-Version': LINKEDIN_API_VERSION,
          Authorization: `Bearer ${integration.token}`,
        },
      });
      return true;
    }

    return false;
  }

  @Plug({
    identifier: 'linkedin-page-autoPlugPost',
    title: 'Auto plug post',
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
    fields: { likesAmount: string; post: string }
  ) {
    // LinkedIn leaves likesSummary out of a post nobody has liked yet
    const { likesSummary } = await (
      await this.fetch(
        `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(id)}`,
        {
          method: 'GET',
          headers: {
            'X-Restli-Protocol-Version': '2.0.0',
            'Content-Type': 'application/json',
            'LinkedIn-Version': LINKEDIN_API_VERSION,
            Authorization: `Bearer ${integration.token}`,
          },
        }
      )
    ).json();

    if ((likesSummary?.totalLikes ?? 0) >= +fields.likesAmount) {
      await timer(2000);
      await this.fetch(
        `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(
          id
        )}/comments`,
        {
          method: 'POST',
          headers: {
            ...this.restHeaders(integration.token),
            'Content-Type': 'application/json',
          },
          // Plain text, as a first comment is (see createCommentPost), read
          // from the plug form the way the other networks' plugs read it
          body: JSON.stringify({
            actor: `urn:li:organization:${integration.internalId}`,
            object: id,
            message: linkedinCommentMessage(plugPostText(fields.post)),
          }),
        }
      );
      return true;
    }

    return false;
  }
}

export interface Root {
  pageStatisticsByIndustryV2: any[];
  pageStatisticsBySeniority: any[];
  organization: string;
  pageStatisticsByGeoCountry: any[];
  pageStatisticsByTargetedContent: any[];
  totalPageStatistics: TotalPageStatistics;
  pageStatisticsByStaffCountRange: any[];
  pageStatisticsByFunction: any[];
  pageStatisticsByGeo: any[];
  followerGains: { organicFollowerGain: number; paidFollowerGain: number };
  timeRange: TimeRange;
  totalShareStatistics: {
    uniqueImpressionsCount: number;
    shareCount: number;
    engagement: number;
    clickCount: number;
    likeCount: number;
    impressionCount: number;
    commentCount: number;
  };
}

export interface TotalPageStatistics {
  clicks: Clicks;
  views: Views;
}

export interface Clicks {
  mobileCustomButtonClickCounts: any[];
  desktopCustomButtonClickCounts: any[];
}

export interface Views {
  mobileProductsPageViews: MobileProductsPageViews;
  allDesktopPageViews: AllDesktopPageViews;
  insightsPageViews: InsightsPageViews;
  mobileAboutPageViews: MobileAboutPageViews;
  allMobilePageViews: AllMobilePageViews;
  productsPageViews: ProductsPageViews;
  desktopProductsPageViews: DesktopProductsPageViews;
  jobsPageViews: JobsPageViews;
  peoplePageViews: PeoplePageViews;
  overviewPageViews: OverviewPageViews;
  mobileOverviewPageViews: MobileOverviewPageViews;
  lifeAtPageViews: LifeAtPageViews;
  desktopOverviewPageViews: DesktopOverviewPageViews;
  mobileCareersPageViews: MobileCareersPageViews;
  allPageViews: AllPageViews;
  careersPageViews: CareersPageViews;
  mobileJobsPageViews: MobileJobsPageViews;
  mobileLifeAtPageViews: MobileLifeAtPageViews;
  desktopJobsPageViews: DesktopJobsPageViews;
  desktopPeoplePageViews: DesktopPeoplePageViews;
  aboutPageViews: AboutPageViews;
  desktopAboutPageViews: DesktopAboutPageViews;
  mobilePeoplePageViews: MobilePeoplePageViews;
  desktopCareersPageViews: DesktopCareersPageViews;
  desktopInsightsPageViews: DesktopInsightsPageViews;
  desktopLifeAtPageViews: DesktopLifeAtPageViews;
  mobileInsightsPageViews: MobileInsightsPageViews;
}

export interface MobileProductsPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface AllDesktopPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface InsightsPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface MobileAboutPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface AllMobilePageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface ProductsPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface DesktopProductsPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface JobsPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface PeoplePageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface OverviewPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface MobileOverviewPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface LifeAtPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface DesktopOverviewPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface MobileCareersPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface AllPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface CareersPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface MobileJobsPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface MobileLifeAtPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface DesktopJobsPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface DesktopPeoplePageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface AboutPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface DesktopAboutPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface MobilePeoplePageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface DesktopCareersPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface DesktopInsightsPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface DesktopLifeAtPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface MobileInsightsPageViews {
  pageViews: number;
  uniquePageViews: number;
}

export interface TimeRange {
  start: number;
  end: number;
}

// Post analytics interfaces
export interface PostShareStatElement {
  organizationalEntity: string;
  share: string;
  totalShareStatistics: {
    uniqueImpressionsCount: number;
    shareCount: number;
    engagement: number;
    clickCount: number;
    likeCount: number;
    impressionCount: number;
    commentCount: number;
  };
  timeRange?: TimeRange;
}

export interface SocialActionsResponse {
  likesSummary?: {
    totalLikes: number;
    likedByCurrentUser: boolean;
  };
  commentsSummary?: {
    totalFirstLevelComments: number;
    commentsState: string;
  };
}
