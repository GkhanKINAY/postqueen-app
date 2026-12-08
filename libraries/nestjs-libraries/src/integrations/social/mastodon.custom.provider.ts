import {
  AnalyticsData,
  ClientInformation,
  PostDetails,
  PostResponse,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { MastodonProvider } from '@gitroom/nestjs-libraries/integrations/social/mastodon.provider';
import { ValidityMedia } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';

export class MastodonCustomProvider extends MastodonProvider {
  override identifier = 'mastodon-custom';
  category = 'social' as const;
  override name = 'M. Instance';
  override maxConcurrentJob = 5; // Custom Mastodon instances typically have generous limits
  editor = 'normal' as const;

  // The 4-file and video-alone limits are mastodon.social's defaults. An
  // instance can raise them, so a custom one is left to say what it takes.
  override async checkValidity(
    posts: Array<ValidityMedia[]>
  ): Promise<string | true> {
    return true;
  }

  async externalUrl(url: string) {
    const form = new FormData();
    form.append('client_name', 'PostQueen');
    form.append(
      'redirect_uris',
      `${process.env.FRONTEND_URL}/integrations/social/mastodon`
    );
    form.append('scopes', this.scopes.join(' '));
    form.append('website', process.env.FRONTEND_URL!);
    const { client_id, client_secret, ...all } = await (
      await fetch(url + '/api/v1/apps', {
        method: 'POST',
        body: form,
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
      })
    ).json();

    return {
      client_id,
      client_secret,
    };
  }
  override async generateAuthUrl(
    refresh?: string,
    external?: ClientInformation
  ) {
    const state = makeId(6);
    const url = this.generateUrlDynamic(
      external?.instanceUrl!,
      state,
      external?.client_id!,
      process.env.FRONTEND_URL!,
      refresh
    );

    return {
      url,
      codeVerifier: makeId(10),
      state,
    };
  }

  override async authenticate(
    params: {
      code: string;
      codeVerifier: string;
      refresh?: string;
    },
    clientInformation?: ClientInformation
  ) {
    return this.dynamicAuthenticate(
      clientInformation?.client_id!,
      clientInformation?.client_secret!,
      clientInformation?.instanceUrl!,
      params.code
    );
  }

  // The user's instance URL, saved encrypted at connection time. Falls back to
  // the default instance for legacy integrations that predate storing it.
  protected instanceUrl(integration?: Integration) {
    try {
      const { instanceUrl } = JSON.parse(
        AuthService.fixedDecryption(integration?.customInstanceDetails || '')
      );
      return instanceUrl || process.env.MASTODON_URL || 'https://mastodon.social';
    } catch (err) {
      return process.env.MASTODON_URL || 'https://mastodon.social';
    }
  }

  override async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    return this.dynamicPost(
      id,
      accessToken,
      this.instanceUrl(integration),
      postDetails
    );
  }

  // checkPostStatus / finalizePost are inherited as-is: the instance url
  // travels inside pendingData, set here once.
  override async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    return this.dynamicPostPending(
      id,
      accessToken,
      this.instanceUrl(integration),
      postDetails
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
    return this.dynamicComment(
      id,
      postId,
      lastCommentId,
      accessToken,
      this.instanceUrl(integration),
      postDetails
    );
  }

  override async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number,
    integration?: Integration
  ): Promise<AnalyticsData[]> {
    return this.dynamicPostAnalytics(this.instanceUrl(integration), postId);
  }
}
