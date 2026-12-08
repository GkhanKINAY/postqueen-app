import {
  AnalyticsData,
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  hasAttachedMedia,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { DevToSettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/dev.to.settings.dto';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';

// Forem's version 1 API. Without this header a request is answered by the
// legacy v0 API, which Forem has deprecated; the fields read here are named
// the same in both (https://developers.forem.com/api).
const DEVTO_API_V1 = 'application/vnd.forem.api-v1+json';

export class DevToProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3; // Dev.to has moderate publishing limits
  identifier = 'devto';
  category = 'publishing' as const;
  name = 'Dev.to';
  isBetweenSteps = false;
  editor = 'markdown' as const;
  scopes = [] as string[];
  // DEV takes its pictures as the cover image (settings) or inside the
  // article's Markdown. Attached media would be left out of an article still
  // counted as published, so the post is refused before it is scheduled.
  override async checkValidity(
    posts: Array<ValidityMedia[]>
  ): Promise<string | true> {
    return hasAttachedMedia(posts)
      ? 'DEV does not take attached media. Set a cover image in the DEV settings, or put the picture in the article text.'
      : true;
  }

  maxLength() {
    return 100000;
  }
  dto = DevToSettingsDto;

  async generateAuthUrl() {
    const state = makeId(6);
    return {
      url: state,
      codeVerifier: makeId(10),
      state,
    };
  }

  override handleErrors(body: string) {
    if (body.indexOf('Canonical url has already been taken') > -1) {
      return {
        type: 'bad-body' as const,
        value:
          'Dev.to already has an article with this canonical URL. Change or remove it in the post settings, then try again.',
      };
    }

    return undefined;
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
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

  async customFields() {
    return [
      {
        key: 'apiKey',
        label: 'API key',
        validation: `/^.{3,}$/`,
        type: 'password' as const,
      },
    ];
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body = JSON.parse(Buffer.from(params.code, 'base64').toString());
    try {
      const res = await fetch('https://dev.to/api/users/me', {
        headers: {
          Accept: DEVTO_API_V1,
          'api-key': body.apiKey,
        },
      });

      // A rejected key comes back as a JSON error, which would otherwise be
      // read as a profile and save a channel without an id.
      if (!res.ok) {
        return 'Invalid credentials';
      }

      const { name, id, profile_image, username } = await res.json();

      return {
        refreshToken: '',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: body.apiKey,
        id,
        name,
        picture: profile_image || '',
        username,
      };
    } catch (err) {
      return 'Invalid credentials';
    }
  }

  @Tool({ description: 'Tag list', dataSchema: [] })
  async tags(token: string) {
    const tags = await (
      await fetch('https://dev.to/api/tags?per_page=1000&page=1', {
        headers: {
          Accept: DEVTO_API_V1,
          'api-key': token,
        },
      })
    ).json();

    return tags.map((p: any) => ({ value: p.id, label: p.name }));
  }

  @Tool({ description: 'Organization list', dataSchema: [] })
  async organizations(token: string) {
    const orgs = await (
      await fetch('https://dev.to/api/articles/me/all?per_page=1000', {
        headers: {
          Accept: DEVTO_API_V1,
          'api-key': token,
        },
      })
    ).json();

    const allOrgs: string[] = [
      ...new Set(
        orgs
          .flatMap((org: any) => org?.organization?.username)
          .filter((f: string) => f)
      ),
    ] as string[];
    const fullDetails = await Promise.all(
      allOrgs.map(async (org: string) => {
        return (
          await fetch(`https://dev.to/api/organizations/${org}`, {
            headers: {
              Accept: DEVTO_API_V1,
              'api-key': token,
            },
          })
        ).json();
      })
    );

    return fullDetails.map((org: any) => ({
      id: org.id,
      name: org.name,
      username: org.username,
    }));
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const { settings } = postDetails?.[0] || { settings: {} };
    const { id: postId, url } = await (
      await this.fetch(`https://dev.to/api/articles`, {
        method: 'POST',
        body: JSON.stringify({
          article: {
            title: settings.title,
            body_markdown: postDetails?.[0].message,
            published: true,
            ...(settings?.main_image?.path
              ? { main_image: settings?.main_image?.path }
              : {}),
            tags: settings?.tags?.map((t: any) => t.label),
            organization_id: settings.organization,
            ...(settings.canonical
              ? { canonical_url: settings.canonical }
              : {}),
          },
        }),
        headers: {
          Accept: DEVTO_API_V1,
          'Content-Type': 'application/json',
          'api-key': accessToken,
        },
      })
    ).json();

    return [
      {
        id: postDetails?.[0].id,
        status: 'completed',
        postId: String(postId),
        releaseURL: url,
      },
    ];
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    try {
      // Lifetime totals of a single article, only available to its author
      const data = await (
        await fetch(
          `https://dev.to/api/analytics/totals?article_id=${encodeURIComponent(
            postId
          )}`,
          {
            headers: {
              Accept: DEVTO_API_V1,
              'api-key': accessToken,
            },
          }
        )
      ).json();

      if (!data || data.error) {
        return [];
      }

      const result: AnalyticsData[] = [];

      if (data.page_views?.total !== undefined) {
        result.push({
          label: 'Views',
          percentageChange: 0,
          data: [{ total: String(data.page_views.total), date: today }],
        });
      }

      // reactions.total includes bookmarks (readinglist), the article page doesn't
      if (data.reactions?.total !== undefined) {
        result.push({
          label: 'Reactions',
          percentageChange: 0,
          data: [
            {
              total: String(
                data.reactions.total - (data.reactions.readinglist || 0)
              ),
              date: today,
            },
          ],
        });
      }

      if (data.reactions?.readinglist !== undefined) {
        result.push({
          label: 'Bookmarks',
          percentageChange: 0,
          data: [{ total: String(data.reactions.readinglist), date: today }],
        });
      }

      if (data.comments?.total !== undefined) {
        result.push({
          label: 'Comments',
          percentageChange: 0,
          data: [{ total: String(data.comments.total), date: today }],
        });
      }

      return result;
    } catch (err: any) {
      console.error(
        'Error fetching Dev.to post analytics:',
        err?.cause?.code || err?.message || err
      );
      return [];
    }
  }
}
