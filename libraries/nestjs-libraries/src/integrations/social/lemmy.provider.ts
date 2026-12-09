import {
  AnalyticsData,
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { ApplicationFailure } from '@temporalio/activity';
import {
  BadBody,
  PublishedWithError,
  RefreshToken,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { LemmySettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/lemmy.dto';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';

// Lemmy counts every login in its `register` rate limit (/user/login wraps
// rate_limit.register(),
// https://github.com/LemmyNet/lemmy/blob/release/v0.19/src/api_routes_http.rs),
// and lemmy.world allows 5 of those a day per IP (GET /api/v3/site,
// local_site_rate_limit.register). So the session saved at connect is used,
// and PostQueen logs in again only once Lemmy has refused it.
//
// Lengths are counted in UTF-16 code units, as JavaScript counts them
// (https://github.com/LemmyNet/lemmy/blob/main/crates/utils/src/utils/validation.rs):
// POST_BODY_MAX_LENGTH 50,000 for a post, BODY_MAX_LENGTH 10,000 for a comment.
const LEMMY_COMMENT_MAX_LENGTH = 10000;

// The instance as the person typed it, without the slash a pasted address
// ends with, so `${service}/api/v3/...` never asks for `//api`.
const lemmyInstance = (service: string) =>
  String(service || '')
    .trim()
    .replace(/\/+$/, '');

export class LemmyProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3; // Lemmy instances typically have moderate limits
  identifier = 'lemmy';
  category = 'social' as const;
  name = 'Lemmy';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  maxLength() {
    return 50000;
  }
  dto = LemmySettingsDto;

  override handleErrors(
    body: string,
    status: number
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (body.includes('rate_limit_error')) {
      return {
        type: 'retry',
        value: 'Lemmy rate limit reached, please try again later',
      };
    }

    if (body.includes('not_logged_in') || body.includes('incorrect_login')) {
      return {
        type: 'refresh-token',
        value:
          'Lemmy refused the username or password. Reconnect the channel with your current password.',
      };
    }

    if (body.includes('missing_totp_token')) {
      return {
        type: 'bad-body',
        value:
          'This Lemmy account uses two-factor login, which PostQueen cannot complete. Turn it off for this account, then reconnect the channel.',
      };
    }

    if (
      body.includes('site_ban') ||
      body.includes('person_is_banned_from_site') ||
      body.includes('"error":"banned"')
    ) {
      return {
        type: 'bad-body',
        value: 'This account is banned on the Lemmy instance',
      };
    }

    if (
      body.includes('banned_from_community') ||
      body.includes('person_is_banned_from_community')
    ) {
      return {
        type: 'bad-body',
        value: 'This account is banned from the selected Lemmy community.',
      };
    }

    if (body.includes('only_mods_can_post_in_community')) {
      return {
        type: 'bad-body',
        value:
          'Only moderators can post in the selected Lemmy community. Pick another one.',
      };
    }

    if (body.includes('language_not_allowed')) {
      return {
        type: 'bad-body',
        value:
          "The selected Lemmy community does not accept posts in this account's language. Change the language in your Lemmy settings, or pick another community.",
      };
    }

    if (
      body.includes(
        'cannot_create_post_or_comment_in_deleted_or_removed_community'
      )
    ) {
      return {
        type: 'bad-body',
        value:
          'The selected Lemmy community was deleted or removed. Pick another one.',
      };
    }

    if (body.includes('couldnt_find_community')) {
      return {
        type: 'bad-body',
        value:
          'The selected Lemmy community no longer exists, please pick another one',
      };
    }

    if (body.includes('blocked_url')) {
      return {
        type: 'bad-body',
        value: 'The Lemmy instance blocks the URL in this post',
      };
    }

    if (body.includes('"error":"deleted"')) {
      return {
        type: 'bad-body',
        value: 'The selected Lemmy community or post was deleted',
      };
    }

    if (body.includes('"error":"locked"')) {
      return {
        type: 'bad-body',
        value: 'This Lemmy post is locked, comments cannot be added',
      };
    }

    return undefined;
  }

  // A Lemmy post has one picture (CreatePost's `custom_thumbnail`) and a
  // comment none (CreateComment takes only `content`):
  // https://github.com/LemmyNet/lemmy-js-client/blob/release/v0.19/src/types/CreatePost.ts
  // https://github.com/LemmyNet/lemmy-js-client/blob/release/v0.19/src/types/CreateComment.ts
  // Media Lemmy would not get is refused here rather than left out of a post
  // still counted as published.
  override async checkValidity(
    items: Array<ValidityMedia[]>,
    settings?: any,
    additionalSettings?: any[],
    texts: string[] = []
  ): Promise<string | true> {
    const [firstItems, ...comments] = items ?? [];
    if ((firstItems?.length ?? 0) > 1) {
      return 'A Lemmy post takes one picture, shown as its thumbnail. Keep one and remove the others.';
    }
    if (comments.some((media) => (media?.length ?? 0) > 0)) {
      return 'Lemmy comments are text only. Remove the media from the comments.';
    }
    if (
      texts
        .slice(1)
        .some((text) => (text?.length ?? 0) > LEMMY_COMMENT_MAX_LENGTH)
    ) {
      return 'A Lemmy comment can be up to 10,000 characters. Shorten the longer comments.';
    }
    if (
      firstItems?.length &&
      (firstItems?.[0]?.path?.indexOf?.('png') ?? -1) === -1 &&
      (firstItems?.[0]?.path?.indexOf?.('jpg') ?? -1) === -1 &&
      (firstItems?.[0]?.path?.indexOf?.('jpeg') ?? -1) === -1 &&
      (firstItems?.[0]?.path?.indexOf?.('gif') ?? -1) === -1 &&
      (firstItems?.[0]?.path?.indexOf?.('webp') ?? -1) === -1
    ) {
      return 'Lemmy uses the first picture as the post thumbnail, so it must be a PNG, JPG, GIF or WEBP.';
    }
    return true;
  }

  async customFields() {
    return [
      {
        key: 'service',
        label: 'Service',
        defaultValue: 'https://lemmy.world',
        validation: `/^https?:\\/\\/(www\\.)?[-a-zA-Z0-9@:%._\\+~#=]{1,256}\\.[a-zA-Z0-9()]{1,6}\\b([-a-zA-Z0-9()@:%_\\+.~#?&//=]*)$/`,
        type: 'text' as const,
      },
      {
        key: 'identifier',
        label: 'Identifier',
        validation: `/^.{3,}$/`,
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
    const body = JSON.parse(Buffer.from(params.code, 'base64').toString());
    const service = lemmyInstance(body.service);

    const load = await fetch(service + '/api/v3/user/login', {
      // @ts-ignore - undici-only option; blocks SSRF to internal IPs
      dispatcher: getSsrfSafeDispatcher(),
      body: JSON.stringify({
        username_or_email: body.identifier,
        password: body.password,
      }),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
    });

    if (load.status === 401) {
      return 'Invalid credentials';
    }

    const login = await load.json().catch(() => ({}));
    const jwt: string | undefined = login?.jwt;

    // LoginResponse's jwt is optional
    // (https://github.com/LemmyNet/lemmy-js-client/blob/release/v0.19/src/types/LoginResponse.ts):
    // an account the instance has not approved yet, or whose email is not
    // confirmed, gets no session, and a channel without one could never post.
    if (!jwt) {
      const waiting =
        load.ok ||
        ['registration_application_is_pending', 'email_not_verified'].includes(
          login?.error
        );
      return waiting
        ? 'Lemmy did not sign this account in yet. Finish what the instance asks first (its approval of the account, or the confirmation email), then connect again.'
        : 'Invalid credentials';
    }

    try {
      const user = await (
        await fetch(
          service +
            `/api/v3/user?username=${encodeURIComponent(body.identifier)}`,
          {
            // @ts-ignore - undici-only option; blocks SSRF to internal IPs
            dispatcher: getSsrfSafeDispatcher(),
            headers: {
              Authorization: `Bearer ${jwt}`,
            },
          }
        )
      ).json();

      return {
        refreshToken: jwt,
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: jwt,
        id: String(user.person_view.person.id),
        name:
          user.person_view.person.display_name ||
          user.person_view.person.name ||
          '',
        picture: user?.person_view?.person?.avatar || '',
        username: body.identifier || '',
      };
    } catch (e) {
      console.log(e);
      return 'Invalid credentials';
    }
  }

  // The instance and the login saved at connect.
  private instance(integration: Integration): {
    service: string;
    identifier: string;
    password: string;
  } {
    const body = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );
    return { ...body, service: lemmyInstance(body.service) };
  }

  // A new session, for when Lemmy has refused the saved one.
  private async login(integration: Integration): Promise<string> {
    const body = this.instance(integration);

    const options = {
      // @ts-ignore - undici-only option; blocks SSRF to internal IPs
      dispatcher: getSsrfSafeDispatcher(),
      body: JSON.stringify({
        username_or_email: body.identifier,
        password: body.password,
      }),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
    };

    let login: Response;
    try {
      login = await this.fetch(body.service + '/api/v3/user/login', options);
    } catch (err) {
      // The request body holds the stored password, so the failure is rebuilt
      // without it before it reaches the Temporal history and the Errors table.
      const json = (err as any).details?.[0]?.json || '{}';
      if (err instanceof BadBody) {
        throw new BadBody(
          this.identifier,
          json,
          {} as BodyInit,
          err.message || 'Unknown Error'
        );
      }
      if (err instanceof RefreshToken) {
        throw new RefreshToken(
          this.identifier,
          json,
          {} as BodyInit,
          err.message || 'Unknown Error'
        );
      }
      throw err;
    }

    const { jwt } = await login.json();
    if (!jwt) {
      throw new RefreshToken(
        this.identifier,
        '{}',
        {} as BodyInit,
        'Lemmy did not sign this account in. Reconnect the channel.'
      );
    }
    return jwt;
  }

  // One write with the saved session, or with a new one when Lemmy refuses
  // it (not_logged_in). A refused session created nothing, so the write is
  // sent once more; a run logs in at most once.
  private async send(
    integration: Integration,
    session: { jwt: string; renewed: boolean },
    path: string,
    payload: Record<string, unknown>
  ) {
    const { service } = this.instance(integration);
    const write = async () =>
      (
        await this.fetch(service + path, {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          body: JSON.stringify(payload),
          method: 'POST',
          headers: {
            Authorization: `Bearer ${session.jwt}`,
            'Content-Type': 'application/json',
          },
        })
      ).json();

    if (!session.jwt) {
      session.jwt = await this.login(integration);
      session.renewed = true;
    }

    try {
      return await write();
    } catch (err) {
      if (!(err instanceof RefreshToken) || session.renewed) {
        throw err;
      }
      session.jwt = await this.login(integration);
      session.renewed = true;
      return write();
    }
  }

  // Once a community has the post (or a comment), publishing it again would
  // put it there twice. Whatever the next one answered, the run ends as a
  // refusal, keeping the links of those that have it.
  private partlyPublished(
    postDbId: string,
    published: PostResponse[],
    total: number,
    what: 'post' | 'comment',
    err: unknown
  ) {
    const reason = err instanceof ApplicationFailure ? err.message : '';
    return new PublishedWithError(
      this.identifier,
      postDbId,
      published.map((p) => String(p.postId)).join(','),
      published.map((p) => p.releaseURL).join(','),
      `Lemmy published the ${what} in ${published.length} of ${total} communities, then stopped${
        reason ? `: ${reason}` : '.'
      } It was not sent again, so no community has it twice.`
    );
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<LemmySettingsDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const { service } = this.instance(integration);
    const session = { jwt: accessToken, renewed: false };

    const valueArray: PostResponse[] = [];

    const communities = firstPost.settings.subreddit;
    for (const lemmy of communities) {
      try {
        const { post_view } = await this.send(
          integration,
          session,
          '/api/v3/post',
          {
            community_id: +lemmy.value.id,
            name: lemmy.value.title,
            body: firstPost.message,
            ...(lemmy.value.url
              ? {
                  url:
                    lemmy.value.url.indexOf('http') === -1
                      ? `https://${lemmy.value.url}`
                      : lemmy.value.url,
                }
              : {}),
            ...(firstPost.media?.length
              ? { custom_thumbnail: firstPost.media[0].path }
              : {}),
            nsfw: false,
          }
        );

        valueArray.push({
          postId: post_view.post.id,
          releaseURL: service + '/post/' + post_view.post.id,
          id: firstPost.id,
          status: 'published',
        });
      } catch (err) {
        if (!valueArray.length) {
          throw err;
        }
        throw this.partlyPublished(
          firstPost.id,
          valueArray,
          communities.length,
          'post',
          err
        );
      }
    }

    return [
      {
        id: firstPost.id,
        postId: valueArray.map((p) => String(p.postId)).join(','),
        releaseURL: valueArray.map((p) => p.releaseURL).join(','),
        status: 'published',
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<LemmySettingsDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const { service } = this.instance(integration);
    const session = { jwt: accessToken, renewed: false };

    // postId can be comma-separated if posted to multiple communities
    const postIds = postId.split(',');
    const valueArray: PostResponse[] = [];

    for (const singlePostId of postIds) {
      try {
        const { comment_view } = await this.send(
          integration,
          session,
          '/api/v3/comment',
          {
            post_id: +singlePostId,
            content: commentPost.message,
          }
        );

        valueArray.push({
          postId: String(comment_view.comment.id),
          releaseURL: service + '/comment/' + comment_view.comment.id,
          id: commentPost.id,
          status: 'published',
        });
      } catch (err) {
        if (!valueArray.length) {
          throw err;
        }
        throw this.partlyPublished(
          commentPost.id,
          valueArray,
          postIds.length,
          'comment',
          err
        );
      }
    }

    return [
      {
        id: commentPost.id,
        postId: valueArray.map((p) => p.postId).join(','),
        releaseURL: valueArray.map((p) => p.releaseURL).join(','),
        status: 'published',
      },
    ];
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    fromDate: number,
    integration?: Integration
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    if (!integration?.customInstanceDetails) {
      return [];
    }

    try {
      // No new login here (Lemmy rate limits it): the stored jwt is enough,
      // and Lemmy reads a post anonymously when the jwt is no longer valid
      const { service } = this.instance(integration);

      if (!service) {
        return [];
      }

      const totals = { score: 0, upvotes: 0, downvotes: 0, comments: 0 };
      let found = 0;

      // postId can be comma-separated if posted to multiple communities
      const postIds = postId
        .split(',')
        .map((p) => p.trim())
        .filter((p) => /^\d+$/.test(p));

      for (const singlePostId of postIds) {
        // A post removed from one community must not hide the others
        try {
          const { post_view } = await (
            await this.fetch(`${service}/api/v3/post?id=${singlePostId}`, {
              // @ts-ignore - undici-only option; blocks SSRF to internal IPs
              dispatcher: getSsrfSafeDispatcher(),
              headers: {
                Authorization: `Bearer ${accessToken}`,
              },
            })
          ).json();

          if (!post_view?.counts) {
            continue;
          }

          totals.score += Number(post_view.counts.score) || 0;
          totals.upvotes += Number(post_view.counts.upvotes) || 0;
          totals.downvotes += Number(post_view.counts.downvotes) || 0;
          totals.comments += Number(post_view.counts.comments) || 0;
          found++;
        } catch (err: any) {
          // No RefreshToken rethrow: refreshToken() cannot renew a Lemmy
          // session (post() logs in again when Lemmy refuses the saved one),
          // so a refresh would only flag a working channel
          console.error(
            'Error fetching Lemmy post analytics:',
            err?.cause?.code || err?.message || err
          );
        }
      }

      if (!found) {
        return [];
      }

      return [
        {
          label: 'Score',
          percentageChange: 0,
          data: [{ total: String(totals.score), date: today }],
        },
        {
          label: 'Upvotes',
          percentageChange: 0,
          data: [{ total: String(totals.upvotes), date: today }],
        },
        {
          label: 'Downvotes',
          percentageChange: 0,
          data: [{ total: String(totals.downvotes), date: today }],
        },
        {
          label: 'Comments',
          percentageChange: 0,
          data: [{ total: String(totals.comments), date: today }],
        },
      ];
    } catch (err: any) {
      // Missing or unreadable instance details
      console.error(
        'Error reading the Lemmy instance for post analytics:',
        err?.message || err
      );
      return [];
    }
  }

  @Tool({
    description: 'Search for Lemmy communities by keyword',
    dataSchema: [
      {
        key: 'word',
        type: 'string',
        description: 'Keyword to search for',
      },
    ],
  })
  async subreddits(
    accessToken: string,
    data: any,
    id: string,
    integration: Integration
  ) {
    const { service } = this.instance(integration);

    // No login for a search (Lemmy counts logins, see above): the saved
    // session is sent as it is, and Lemmy searches anonymously when it is no
    // longer valid, as it reads a post for the statistics.
    const { communities } = await (
      await this.fetch(
        service +
          `/api/v3/search?type_=Communities&sort=Active&q=${encodeURIComponent(
            String(data?.word ?? '')
          )}`,
        {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          headers: accessToken
            ? {
                Authorization: `Bearer ${accessToken}`,
              }
            : {},
        }
      )
    ).json();

    return (communities || []).map((p: any) => ({
      title: p.community.title,
      name: p.community.title,
      id: p.community.id,
    }));
  }
}
