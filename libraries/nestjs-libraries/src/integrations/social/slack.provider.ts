import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { timer } from '@gitroom/helpers/utils/timer';
import {
  BadBody,
  RefreshToken,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { SlackDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/slack.dto';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';

// A section block holds at most 3,000 characters (Block Kit reference), so
// long text is cut into several sections, at a line break when one is in
// reach so a paragraph is not split mid-sentence; a surrogate pair is never
// split. Text that fits stays one section, exactly as it was sent before.
// No text, as on a media-only post, is no section: Slack refuses a section
// whose text is empty.
// Kept outside the class on purpose: /integrations/function can call any
// provider method by name with the channel token as the first argument, and
// this one would hand that token straight back.
export const slackSectionBlocks = (text: string) => {
  if (!text) {
    return [];
  }
  const parts: string[] = [];
  let rest = text;
  while (rest.length > 3000) {
    let cut = rest.lastIndexOf('\n', 3000);
    if (cut <= 0) {
      cut = /[\uD800-\uDBFF]/.test(rest[2999]) ? 2999 : 3000;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  parts.push(rest);

  return parts.map((part) => ({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: part,
    },
  }));
};

// A picture as an image block. Its alt_text is required and holds up to
// 2,000 characters
// (https://docs.slack.dev/reference/block-kit/blocks/image-block/).
export const slackImageBlock = (media: { path: string; alt?: string }) => ({
  type: 'image',
  image_url: media.path,
  alt_text: (media.alt || '').slice(0, 2000),
});

// The most pages of 200 channels read for the channel picker.
const SLACK_CHANNEL_PAGES = 25;

export class SlackProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 10; // Slack limits are per workspace
  identifier = 'slack';
  category = 'chat' as const;
  name = 'Slack';
  isBetweenSteps = false;
  editor = 'normal' as const;
  scopes = [
    'channels:read',
    'chat:write',
    'users:read',
    'groups:read',
    'channels:join',
    'chat:write.customize',
  ];
  dto = SlackDto;

  // A message holds at most 50 blocks and a section block at most 3,000
  // characters (Block Kit reference), so no text longer than 50 full
  // sections can be sent.
  maxLength() {
    return 150000;
  }

  // Every entry is its own message: the post, then each thread reply.
  override async checkValidity(
    posts: Array<ValidityMedia[]>,
    settings: any,
    additionalSettings: any[],
    texts: string[] = []
  ): Promise<string | true> {
    // Pictures go out as image blocks; Slack has no video block, and a video
    // sent as one fails. Uploading files would need files:write, which
    // existing connections were never granted.
    if (
      (posts || []).some((media) =>
        media?.some((m) => hasExtension(m?.path, 'mp4'))
      )
    ) {
      return 'Slack posts can include pictures but not videos';
    }

    if (
      (posts || []).some(
        (media, index) =>
          slackSectionBlocks(texts[index] || '').length +
            (media?.length ?? 0) >
          50
      )
    ) {
      return 'A Slack message can hold at most 50 blocks: each picture is one, and the text takes one per 3,000 characters';
    }

    return true;
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 1000000,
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
      url: `https://slack.com/oauth/v2/authorize?client_id=${
        process.env.SLACK_ID
      }&redirect_uri=${encodeURIComponent(
        `${
          process?.env?.FRONTEND_URL?.indexOf('https') === -1
            ? 'https://redirectmeto.com/'
            : ''
        }${process?.env?.FRONTEND_URL}/integrations/social/slack`
      )}&scope=channels:read,chat:write,users:read,groups:read,channels:join,chat:write.customize&state=${state}`,
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const { access_token, team, bot_user_id, scope } = await (
      await this.fetch(`https://slack.com/api/oauth.v2.access`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: process.env.SLACK_ID!,
          client_secret: process.env.SLACK_SECRET!,
          code: params.code,
          redirect_uri: `${
            process?.env?.FRONTEND_URL?.indexOf('https') === -1
              ? 'https://redirectmeto.com/'
              : ''
          }${process?.env?.FRONTEND_URL}/integrations/social/slack${
            params.refresh ? `?refresh=${params.refresh}` : ''
          }`,
        }),
      })
    ).json();

    this.checkScopes(this.scopes, scope.split(','));

    const { user } = await (
      await fetch(`https://slack.com/api/users.info?user=${bot_user_id}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${access_token}`,
        },
      })
    ).json();

    return {
      id: team.id,
      name: user.real_name,
      accessToken: access_token,
      refreshToken: 'null',
      expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
      picture: user?.profile?.image_original || '',
      username: user.name,
    };
  }

  @Tool({
    description: 'Get list of channels',
    dataSchema: [],
  })
  async channels(accessToken: string, params: any, id: string) {
    // Slack answers 100 channels a page unless asked for more (200 is the
    // most it recommends), so a workspace past that lost the rest. Archived
    // channels take no posts and are left out.
    // https://docs.slack.dev/reference/methods/conversations.list
    const channels: { id: string; name: string }[] = [];
    let cursor = '';
    for (let page = 0; page < SLACK_CHANNEL_PAGES; page++) {
      const list = await (
        await fetch(
          `https://slack.com/api/conversations.list?types=public_channel,private_channel&exclude_archived=true&limit=200${
            cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
          }`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          }
        )
      ).json();

      channels.push(
        ...(list.channels || []).map((p: any) => ({
          id: p.id,
          name: p.name,
        }))
      );
      cursor = list.response_metadata?.next_cursor || '';
      if (!cursor) {
        break;
      }
    }

    return channels;
  }

  // A rate-limited chat.postMessage comes back as HTTP 429 with Retry-After,
  // and Slack has not posted the message, so it is sent again after the wait,
  // twice at most. Other answers go to checkApiError as they are.
  private async postMessage(accessToken: string, payload: object) {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`https://slack.com/api/chat.postMessage`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      if (res.status === 429 && attempt < 2) {
        // a missing header is a second, not "right away" (Number(null) is 0)
        const header = res.headers.get('retry-after');
        const retryAfter = header === null ? NaN : Number(header);
        await res.text().catch(() => '');
        await timer(
          Math.min(Number.isFinite(retryAfter) ? retryAfter : 1, 30) * 1000
        );
        continue;
      }
      return res
        .json()
        .catch(() => ({
          ok: false,
          error: res.status === 429 ? 'ratelimited' : `http_${res.status}`,
        }));
    }
  }

  // Slack answers HTTP 200 with { ok: false, error } on failures, so the post
  // used to be marked completed with no message in the channel.
  private checkApiError(all: any) {
    if (all?.ok !== false) {
      return;
    }
    const json = JSON.stringify(all);
    const handleError = this.handleErrors(json);
    if (handleError?.type === 'refresh-token') {
      throw new RefreshToken(
        this.identifier,
        json,
        Buffer.from('{}'),
        handleError.value
      );
    }
    throw new BadBody(
      this.identifier,
      json,
      Buffer.from('{}'),
      handleError?.value || 'Slack rejected the request'
    );
  }

  override handleErrors(
    body: string
  ): { type: 'refresh-token' | 'bad-body'; value: string } | undefined {
    let all: any = {};
    try {
      all = JSON.parse(body);
    } catch {
      return undefined;
    }
    if (all?.ok !== false) {
      return undefined;
    }
    const error = String(all.error || '');

    if (
      [
        'invalid_auth',
        'not_authed',
        'token_revoked',
        'token_expired',
        'account_inactive',
      ].includes(error)
    ) {
      return {
        type: 'refresh-token',
        value: 'Slack signed PostQueen out of this workspace. Reconnect Slack.',
      };
    }
    if (error === 'missing_scope') {
      return {
        type: 'refresh-token',
        value:
          'PostQueen is missing a Slack permission. Reconnect Slack and allow every permission.',
      };
    }
    if (error === 'channel_not_found' || error === 'not_in_channel') {
      return {
        type: 'bad-body',
        value:
          'Invite the PostQueen app to this Slack channel with /invite, or pick another channel.',
      };
    }
    if (error === 'is_archived') {
      return {
        type: 'bad-body',
        value:
          'This Slack channel is archived. Unarchive it, or pick another channel.',
      };
    }
    if (error.startsWith('restricted_action')) {
      return {
        type: 'bad-body',
        value: 'A Slack workspace setting stops apps posting here.',
      };
    }
    if (error === 'ratelimited' || error === 'rate_limited') {
      return {
        type: 'bad-body',
        value:
          'Slack is limiting how fast PostQueen can post. Reschedule the post a few minutes later.',
      };
    }
    if (body.includes('downloading image failed')) {
      return {
        type: 'bad-body',
        value: 'Slack could not download a picture in this post.',
      };
    }

    return {
      type: 'bad-body',
      value: `Slack rejected the post: ${
        [error, ...(all.errors || [])].filter(Boolean).join(': ') ||
        'no reason given'
      }`,
    };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const channel = firstPost.settings.channel;

    // Join the channel first
    await fetch(`https://slack.com/api/conversations.join`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        channel,
      }),
    });

    // Post the main message
    const posted = await this.postMessage(accessToken, {
      channel,
      username: integration.name,
      icon_url: integration.picture,
      blocks: [
        ...slackSectionBlocks(firstPost.message),
        ...(firstPost.media?.length ? firstPost.media.map(slackImageBlock) : []),
      ],
    });
    this.checkApiError(posted);
    const { ts, channel: responseChannel } = posted;

    const permalink = await this.permalink(accessToken, responseChannel, ts);

    return [
      {
        id: firstPost.id,
        postId: ts,
        releaseURL: permalink || '',
        status: 'posted',
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const channel = commentPost.settings.channel;

    // Post the threaded reply. thread_ts is always the post's own ts: Slack
    // threads are one level deep and want the parent's ts, never a reply's
    // (lastCommentId), which it used to be from the second reply on.
    const posted = await this.postMessage(accessToken, {
      channel,
      username: integration.name,
      icon_url: integration.picture,
      thread_ts: postId,
      blocks: [
        ...slackSectionBlocks(commentPost.message),
        ...(commentPost.media?.length
          ? commentPost.media.map(slackImageBlock)
          : []),
      ],
    });
    this.checkApiError(posted);
    const { ts, channel: responseChannel } = posted;

    const permalink = await this.permalink(accessToken, responseChannel, ts);

    return [
      {
        id: commentPost.id,
        postId: ts,
        releaseURL: permalink || '',
        status: 'posted',
      },
    ];
  }

  // The link to a message already posted. Asked after the post went out, so
  // nothing here may fail it: a failure the workflow saw would post the
  // message again. Without a link the post still counts as published.
  private async permalink(accessToken: string, channel: string, ts: string) {
    try {
      const { permalink } = await (
        await fetch(
          `https://slack.com/api/chat.getPermalink?channel=${encodeURIComponent(
            channel
          )}&message_ts=${encodeURIComponent(ts)}`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          }
        )
      ).json();
      return typeof permalink === 'string' ? permalink : '';
    } catch {
      return '';
    }
  }

  async changeProfilePicture(id: string, accessToken: string, url: string) {
    return {
      url,
    };
  }

  async changeNickname(id: string, accessToken: string, name: string) {
    return {
      name,
    };
  }
}
