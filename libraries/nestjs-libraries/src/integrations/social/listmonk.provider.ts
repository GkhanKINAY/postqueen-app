import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import {
  hasAttachedMedia,
  SocialAbstract,
  ValidityMedia,
} from '../social.abstract';
import {
  AnalyticsData,
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from './social.integrations.interface';
import dayjs from 'dayjs';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { ListmonkDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/listmonk.dto';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import slugify from 'slugify';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';

@Rules(
  'ListMonk sends the content as an email: pictures go inside the content as <img src="..."> where they should appear, the src must be a picture from the media library (upload it with uploadFromUrlTool first), attachments are not sent'
)
export class ListmonkProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 100; // Bluesky has moderate rate limits
  identifier = 'listmonk';
  category = 'publishing' as const;
  name = 'ListMonk';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'html' as const;
  dto = ListmonkDto;

  // ListMonk sends pictures inside the content. Attachments would be left
  // out of a campaign still counted as published, so the post is refused
  // before it is scheduled.
  override async checkValidity(
    posts: Array<ValidityMedia[]>
  ): Promise<string | true> {
    return hasAttachedMedia(posts)
      ? 'ListMonk does not send attachments. Put the pictures inside the content instead.'
      : true;
  }

  maxLength() {
    return 100000000;
  }

  // ListMonk refuses an API user it does not know with 403 "invalid API
  // credentials", and one whose role lacks a permission with 403
  // "permission denied: <permission>"
  // (https://github.com/knadh/listmonk/blob/master/internal/auth/auth.go).
  override handleErrors(
    body: string,
    status: number
  ): { type: 'refresh-token' | 'bad-body'; value: string } | undefined {
    if (status !== 403) {
      return undefined;
    }

    if (body.includes('invalid API credentials')) {
      return {
        type: 'refresh-token',
        value:
          'ListMonk refused the API user or token. Reconnect the channel with current credentials.',
      };
    }

    const permission = body.match(/permission denied: ([\w:]+)/)?.[1];
    if (permission) {
      return {
        type: 'bad-body',
        value: `The ListMonk API user's role does not have the ${permission} permission. Add it to the role in ListMonk.`,
      };
    }

    return undefined;
  }

  inlineImages() {
    return true;
  }

  async customFields() {
    return [
      {
        key: 'url',
        label: 'URL',
        defaultValue: '',
        validation: `/^(https?:\\/\\/)(?:\\S+(?::\\S*)?@)?(?:(?:localhost)|(?:\\d{1,3}(?:\\.\\d{1,3}){3})|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63})(?::\\d{2,5})?(?:\\/[^\\s?#]*)?(?:\\?[^\\s#]*)?(?:#[^\\s]*)?$/`,
        type: 'text' as const,
      },
      {
        key: 'username',
        label: 'Username',
        validation: `/^.+$/`,
        type: 'text' as const,
      },
      {
        key: 'password',
        label: 'Password',
        validation: `/^.{3,}$/`,
        type: 'password' as const,
      },
    ];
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

  async generateAuthUrl() {
    const state = makeId(6);
    return {
      url: state,
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body: { url: string; username: string; password: string } =
      JSON.parse(Buffer.from(params.code, 'base64').toString());

    try {
      const basic = Buffer.from(body.username + ':' + body.password).toString(
        'base64'
      );

      const settings = await fetch(body.url + '/api/settings', {
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Basic ' + basic,
        },
      });
      const answer = await settings.text();

      // The site name and logo are settings, which need the settings:get
      // permission (https://listmonk.app/docs/roles-and-permissions/). Posting
      // does not, so an API user without it is connected too, named after
      // the instance's address: ListMonk checks the credentials before the
      // permission, so "permission denied" means they are valid
      // (https://github.com/knadh/listmonk/blob/master/internal/auth/auth.go).
      if (
        !settings.ok &&
        !(settings.status === 403 && answer.includes('permission denied'))
      ) {
        return 'Invalid credentials';
      }
      const data = settings.ok ? JSON.parse(answer).data || {} : {};
      const name = data['app.site_name'] || new URL(body.url).host;

      return {
        refreshToken: basic,
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: basic,
        id: Buffer.from(body.url).toString('base64'),
        name,
        picture: data['app.logo_url'] || '',
        username: name,
      };
    } catch (e) {
      console.log(e);
      return 'Invalid credentials';
    }
  }

  @Tool({ description: 'List of available lists', dataSchema: [] })
  async list(
    token: string,
    data: any,
    internalId: string,
    integration: Integration
  ) {
    const body: { url: string; username: string; password: string } =
      JSON.parse(
        AuthService.fixedDecryption(integration.customInstanceDetails!)
      );

    const auth = Buffer.from(`${body.username}:${body.password}`).toString(
      'base64'
    );

    // Every list at once: a page holds 20 by default, and the picker has no
    // paging (https://listmonk.app/docs/apis/lists/).
    const postTypes = await (
      await this.fetch(`${body.url}/api/lists?per_page=all`, {
        headers: {
          Authorization: `Basic ${auth}`,
        },
      })
    ).json();

    return postTypes.data.results.map((p: any) => ({ id: p.id, name: p.name }));
  }

  @Tool({ description: 'List of available templates', dataSchema: [] })
  async templates(
    token: string,
    data: any,
    internalId: string,
    integration: Integration
  ) {
    const body: { url: string; username: string; password: string } =
      JSON.parse(
        AuthService.fixedDecryption(integration.customInstanceDetails!)
      );

    const auth = Buffer.from(`${body.username}:${body.password}`).toString(
      'base64'
    );

    const postTypes = await (
      await this.fetch(`${body.url}/api/templates`, {
        headers: {
          Authorization: `Basic ${auth}`,
        },
      })
    ).json();

    return [
      { id: 0, name: 'Default' },
      ...postTypes.data.map((p: any) => ({ id: p.id, name: p.name })),
    ];
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<ListmonkDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const body: { url: string; username: string; password: string } =
      JSON.parse(
        AuthService.fixedDecryption(integration.customInstanceDetails!)
      );

    const auth = Buffer.from(`${body.username}:${body.password}`).toString(
      'base64'
    );

    const sendBody = `
<style>
.content {
  padding: 20px;
  font-size: 15px;
  line-height: 1.6;
}
.content img {
  max-width: 100%;
  height: auto;
}
</style>
<div class="hidden-preheader"
       style="display:none !important; visibility:hidden; opacity:0; overflow:hidden;
              max-height:0; max-width:0; line-height:1px; font-size:1px; color:transparent;
              mso-hide:all;">
    <!-- A short visible decoy (optional): shows as "." or short text in preview -->
    ${postDetails?.[0]?.settings?.preview || ''}
    <!-- Then invisible padding to eat up preview characters -->
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    <!-- Repeat the trio (zero-width space, zero-width non-joiner, nbsp, BOM) a bunch of times -->
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
    &#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;&#8203;&zwnj;&nbsp;&#65279;
  </div>
  
  <div class="content">
    ${postDetails[0].message}
  </div>
`;

    const {
      data: {
        uuid: postId,
        id: campaignId,
        archive,
        archive_slug: archiveSlug,
      },
    } = await (
      await this.fetch(body.url + '/api/campaigns', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Basic ${auth}`,
        },
        body: JSON.stringify({
          // ListMonk requires a name (https://listmonk.app/docs/apis/campaigns/),
          // and the slug of a subject in a script slugify does not know, such
          // as Chinese, is empty.
          name:
            slugify(postDetails[0].settings.subject, {
              lower: true,
              strict: true,
              trim: true,
            }) || postDetails[0].settings.subject,
          type: 'regular',
          content_type: 'html',
          subject: postDetails[0].settings.subject,
          lists: [+postDetails[0].settings.list],
          body: sendBody,
          ...(+postDetails?.[0]?.settings?.template
            ? { template_id: +postDetails[0].settings.template }
            : {}),
        }),
      })
    ).json();

    await this.fetch(body.url + `/api/campaigns/${campaignId}/status`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Basic ${auth}`,
      },
      body: JSON.stringify({
        status: 'running',
      }),
    });

    // The campaign's preview needs a ListMonk login, so it is no link to
    // share. Its public page is /archive/<slug or uuid>, and only for a
    // campaign in the public archive
    // (https://listmonk.app/docs/archives/,
    // https://github.com/knadh/listmonk/blob/master/cmd/campaigns.go), which
    // a campaign is not unless asked for.
    return [
      {
        id: postDetails[0].id,
        status: 'completed',
        releaseURL: archive
          ? `${body.url}/archive/${archiveSlug || postId}`
          : '',
        postId,
      },
    ];
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number,
    integration?: Integration
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');
    const perPage = 50;
    const maxPages = 10;

    if (!integration?.customInstanceDetails) {
      return [];
    }

    try {
      const body: { url: string; username: string; password: string } =
        JSON.parse(
          AuthService.fixedDecryption(integration.customInstanceDetails)
        );

      const auth = Buffer.from(`${body.username}:${body.password}`).toString(
        'base64'
      );

      // The campaign is stored by its uuid and /api/campaigns/:id only takes the
      // numeric id, so look for it in the newest campaigns
      let campaign: any;
      for (let page = 1; page <= maxPages && !campaign; page++) {
        const { data } = await (
          await this.fetch(
            `${body.url}/api/campaigns?order_by=created_at&order=desc&no_body=true&per_page=${perPage}&page=${page}`,
            {
              headers: {
                Authorization: `Basic ${auth}`,
              },
            }
          )
        ).json();

        const results = data?.results || [];
        campaign = results.find((p: any) => p.uuid === postId);

        if (results.length < perPage) {
          break;
        }
      }

      if (!campaign) {
        return [];
      }

      const result: AnalyticsData[] = [];

      if (campaign.sent !== undefined) {
        result.push({
          label: 'Sent',
          percentageChange: 0,
          data: [{ total: String(campaign.sent), date: today }],
        });
      }

      if (campaign.views !== undefined) {
        result.push({
          label: 'Views',
          percentageChange: 0,
          data: [{ total: String(campaign.views), date: today }],
        });
      }

      if (campaign.clicks !== undefined) {
        result.push({
          label: 'Clicks',
          percentageChange: 0,
          data: [{ total: String(campaign.clicks), date: today }],
        });
      }

      if (campaign.bounces !== undefined) {
        result.push({
          label: 'Bounces',
          percentageChange: 0,
          data: [{ total: String(campaign.bounces), date: today }],
        });
      }

      return result;
    } catch (err: any) {
      // The credentials are static, a refresh cannot fix a rejected login
      console.error(
        'Error fetching ListMonk post analytics:',
        err?.cause?.code || err?.message || err
      );
      return [];
    }
  }
}
