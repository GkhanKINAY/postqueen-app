import {
  AnalyticsData,
  AuthTokenDetails,
  MediaContent,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { timer } from '@gitroom/helpers/utils/timer';
import dayjs from 'dayjs';
import {
  BadBody,
  RefreshToken,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { createHash, randomBytes } from 'crypto';
import FormDataNew from 'form-data';
import mime from 'mime-types';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';

// The VK API version every method call names, in one place so it moves at
// once. 5.199 is the newest one VK documents
// (https://dev.vk.ru/ru/reference/versions).
const VK_API_VERSION = '5.199';

// What posting needs: wall.post and wall.createComment the wall right,
// photos.getWallUploadServer and photos.saveWallPhoto the photos right, and
// video.save the video right. VK grants each of them to an app only in
// exceptional cases, on request to devsupport@corp.vk.com
// (https://dev.vk.ru/ru/method/wall.post,
// https://dev.vk.ru/ru/method/photos.getWallUploadServer,
// https://dev.vk.ru/ru/method/video.save).
const POSTING_RIGHTS = ['wall', 'photos', 'video'];
const POSTING_RIGHTS_MISSING =
  'VK did not grant the wall, photos and video access PostQueen needs to post for this account. VK gives apps this access only on request, so contact PostQueen support.';

export class VkProvider extends SocialAbstract implements SocialProvider {
  // VK limits are per user token: 3 requests a second
  // (https://dev.vk.ru/ru/api/api-requests).
  override maxConcurrentJob = 5;
  identifier = 'vk';
  category = 'social' as const;
  name = 'VK';
  isBetweenSteps = false;
  scopes = [
    'vkid.personal_info',
    'email',
    'wall',
    'status',
    'docs',
    'photos',
    'video',
  ];

  editor = 'normal' as const;
  // wall.post takes at most 10 photos and videos
  // (https://dev.vk.com/en/method/wall.post).
  override async checkValidity([firstPost]: Array<ValidityMedia[]>): Promise<
    string | true
  > {
    if ((firstPost?.length ?? 0) > 10) {
      return 'VK posts can have up to 10 photos and videos.';
    }
    return true;
  }

  maxLength() {
    return 2048;
  }

  async refreshToken(refresh: string): Promise<AuthTokenDetails> {
    const [oldRefreshToken, device_id] = refresh.split('&&&&');
    const formData = new FormData();
    formData.append('grant_type', 'refresh_token');
    formData.append('refresh_token', oldRefreshToken);
    formData.append('client_id', process.env.VK_ID!);
    formData.append('device_id', device_id);
    formData.append('state', makeId(32));
    formData.append('scope', this.scopes.join(' '));

    const { access_token, refresh_token, expires_in, ...answer } =
      await this.renewalAnswer(oldRefreshToken, 'https://id.vk.ru/oauth2/auth', {
        method: 'POST',
        body: formData,
      });

    // An OAuth failure names itself in error / error_description.
    if (!access_token) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(answer),
        Buffer.from('{}'),
        [answer.error, answer.error_description].filter(Boolean).join(': ') ||
          'Could not refresh the VK access token'
      );
    }

    const newFormData = new FormData();
    newFormData.append('client_id', process.env.VK_ID!);
    newFormData.append('access_token', access_token);

    const {
      user_id = '',
      first_name = '',
      last_name = '',
      avatar = '',
    } =
      (
        await this.readAfterRenewal(async () =>
          (
            await this.fetch('https://id.vk.ru/oauth2/user_info', {
              method: 'POST',
              body: newFormData,
            })
          ).json()
        )
      )?.user || {};

    return {
      id: user_id,
      name: `${first_name} ${last_name}`.trim(),
      accessToken: access_token,
      refreshToken: refresh_token + '&&&&' + device_id,
      expiresIn: dayjs().add(expires_in, 'seconds').unix() - dayjs().unix(),
      picture: avatar || '',
      username: first_name.toLowerCase(),
    };
  }

  async generateAuthUrl() {
    const state = makeId(32);
    const codeVerifier = randomBytes(64).toString('base64url');
    const challenge = Buffer.from(
      createHash('sha256').update(codeVerifier).digest()
    )
      .toString('base64')
      .replace(/=*$/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

    return {
      url:
        'https://id.vk.ru/authorize' +
        `?response_type=code` +
        `&client_id=${process.env.VK_ID}` +
        `&code_challenge_method=S256` +
        `&code_challenge=${challenge}` +
        `&redirect_uri=${encodeURIComponent(
          `${
            process?.env.FRONTEND_URL?.indexOf('https') == -1
              ? `https://redirectmeto.com/${process?.env.FRONTEND_URL}`
              : `${process?.env.FRONTEND_URL}`
          }/integrations/social/vk`
        )}` +
        `&state=${state}` +
        `&scope=${encodeURIComponent(this.scopes.join(' '))}`,
      codeVerifier,
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const [code, device_id] = params.code.split('&&&&');

    const formData = new FormData();
    formData.append('client_id', process.env.VK_ID!);
    formData.append('grant_type', 'authorization_code');
    formData.append('code_verifier', params.codeVerifier);
    formData.append('device_id', device_id);
    formData.append('code', code);
    formData.append(
      'redirect_uri',
      `${
        process?.env.FRONTEND_URL?.indexOf('https') == -1
          ? `https://redirectmeto.com/${process?.env.FRONTEND_URL}`
          : `${process?.env.FRONTEND_URL}`
      }/integrations/social/vk`
    );

    const { access_token, scope, refresh_token, expires_in } = await (
      await this.fetch('https://id.vk.ru/oauth2/auth', {
        method: 'POST',
        body: formData,
      })
    ).json();

    // The answer lists the rights VK granted in `scope`, space-separated
    // (https://id.vk.ru/about/business/go/docs/ru/vkid/latest/vk-id/connection/api-integration/api-description).
    // A channel without the posting rights would fail every post, so it is
    // not connected. An answer without the list is not refused.
    if (typeof scope === 'string' && scope) {
      const granted = decodeURIComponent(scope).split(/[\s,]+/);
      if (!POSTING_RIGHTS.every((right) => granted.includes(right))) {
        return POSTING_RIGHTS_MISSING;
      }
    }

    const newFormData = new FormData();
    newFormData.append('client_id', process.env.VK_ID!);
    newFormData.append('access_token', access_token);

    const {
      user: { user_id, first_name, last_name, avatar },
    } = await (
      await this.fetch('https://id.vk.ru/oauth2/user_info', {
        method: 'POST',
        body: newFormData,
      })
    ).json();

    return {
      id: user_id,
      name: first_name + ' ' + last_name,
      accessToken: access_token,
      refreshToken: refresh_token + '&&&&' + device_id,
      expiresIn: dayjs().add(expires_in, 'seconds').unix() - dayjs().unix(),
      picture: avatar || '',
      username: first_name.toLowerCase(),
    };
  }

  // One file at a time: each takes two or three calls, and a user token gets
  // 3 requests a second (https://dev.vk.ru/ru/api/api-requests), so ten
  // files sent at once ran into error 6.
  private async uploadMedia(
    userId: string,
    accessToken: string,
    post: PostDetails
  ): Promise<{ id: string; type: string }[]> {
    const uploaded: { id: string; type: string }[] = [];
    for (const media of post?.media || []) {
      uploaded.push(await this.uploadFile(userId, accessToken, media));
    }
    return uploaded;
  }

  private async uploadFile(
    userId: string,
    accessToken: string,
    media: MediaContent
  ): Promise<{ id: string; type: string }> {
    const isVideo = hasExtension(media.path, 'mp4');
    const all = await this.vkCall(() =>
      this.fetch(
        isVideo
          ? `https://api.vk.ru/method/video.save?access_token=${accessToken}&v=${VK_API_VERSION}`
          : `https://api.vk.ru/method/photos.getWallUploadServer?owner_id=${userId}&access_token=${accessToken}&v=${VK_API_VERSION}`
      )
    );

    const { data } = await this.getSsrfSafeAxios().get(media.path!, {
      responseType: 'stream',
    });

    const slash = media.path.split('/').at(-1);

    // video.save's upload_url takes the file as `video_file`; only the
    // wall photo server takes `photo`. Videos were sent as `photo`.
    const formData = new FormDataNew();
    formData.append(isVideo ? 'video_file' : 'photo', data, {
      filename: slash,
      contentType: mime.lookup(slash!) || '',
    });
    const value = (
      await this.getSsrfSafeAxios().post(
        all.response.upload_url,
        formData,
        {
          headers: {
            ...formData.getHeaders(),
          },
        }
      )
    ).data;

    if (isVideo) {
      return {
        id: all.response.video_id,
        type: 'video',
      };
    }

    const formSend = new FormData();
    formSend.append('photo', value.photo);
    formSend.append('server', value.server);
    formSend.append('hash', value.hash);

    const saved = await this.vkCall(() =>
      fetch(
        `https://api.vk.ru/method/photos.saveWallPhoto?access_token=${accessToken}&v=${VK_API_VERSION}`,
        {
          method: 'POST',
          body: formSend,
        }
      )
    );
    const { id } = saved.response[0];

    return {
      id,
      type: 'photo',
    };
  }

  // Too many requests per second (6) means VK did not run the call, so it is
  // sent again after a second, twice at most. These calls answer HTTP 200, so
  // this.fetch never sees the error to retry it itself.
  private async vkCall(request: () => Promise<Response>) {
    for (let attempt = 0; ; attempt++) {
      const all = await (await request()).json();
      if (all?.error?.error_code === 6 && attempt < 2) {
        await timer(1000);
        continue;
      }
      this.checkApiError(all);
      return all;
    }
  }

  // VK answers HTTP 200 with { error } instead of { response } on failures,
  // so this.fetch never sees them and the post used to be marked completed.
  private checkApiError(all: any) {
    if (!all?.error) {
      return;
    }
    const json = JSON.stringify(all);
    const message = all.error.error_msg || 'VK rejected the request';
    if (all.error.error_code === 5) {
      throw new RefreshToken(this.identifier, json, Buffer.from('{}'), message);
    }
    // Access denied (15, https://dev.vk.ru/ru/reference/errors): for a post
    // on the user's own wall, the token lacks a right VK grants only on
    // request.
    if (all.error.error_code === 15) {
      throw new BadBody(
        this.identifier,
        json,
        Buffer.from('{}'),
        `VK refused access (${message}). ${POSTING_RIGHTS_MISSING}`
      );
    }
    // Too many requests per second (6), still there after vkCall's retries.
    if (all.error.error_code === 6) {
      throw new BadBody(
        this.identifier,
        json,
        Buffer.from('{}'),
        'VK is limiting how fast PostQueen can call it. Reschedule the post a few minutes later.'
      );
    }
    // Flood control (9) and a method's daily limit (29). Thrown untyped, the
    // post was published again, up to five times, into the same limit.
    if ([9, 29].includes(all.error.error_code)) {
      throw new BadBody(
        this.identifier,
        json,
        Buffer.from('{}'),
        `VK is limiting how often this account can post (${message}). Reschedule the post for later.`
      );
    }
    throw new BadBody(this.identifier, json, Buffer.from('{}'), message);
  }

  async post(
    userId: string,
    accessToken: string,
    postDetails: PostDetails[]
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;

    // Upload media for the first post
    const mediaList = await this.uploadMedia(userId, accessToken, firstPost);

    const body = new FormData();
    body.append('message', firstPost.message);

    if (mediaList.length) {
      body.append(
        'attachments',
        mediaList.map((p) => `${p.type}${userId}_${p.id}`).join(',')
      );
    }

    const all = await this.vkCall(() =>
      this.fetch(
        `https://api.vk.ru/method/wall.post?v=${VK_API_VERSION}&access_token=${accessToken}&client_id=${process.env.VK_ID}`,
        {
          method: 'POST',
          body,
        }
      )
    );
    const { response } = all;

    return [
      {
        id: firstPost.id,
        postId: String(response?.post_id),
        releaseURL: `https://vk.com/feed?w=wall${userId}_${response?.post_id}`,
        status: 'completed',
      },
    ];
  }

  async comment(
    userId: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;

    // Upload media for the comment
    const mediaList = await this.uploadMedia(userId, accessToken, commentPost);

    const body = new FormData();
    body.append('message', commentPost.message);
    body.append('post_id', postId);

    if (mediaList.length) {
      body.append(
        'attachments',
        mediaList.map((p) => `${p.type}${userId}_${p.id}`).join(',')
      );
    }

    const all = await this.vkCall(() =>
      this.fetch(
        `https://api.vk.ru/method/wall.createComment?v=${VK_API_VERSION}&access_token=${accessToken}&client_id=${process.env.VK_ID}`,
        {
          method: 'POST',
          body,
        }
      )
    );
    const { response } = all;

    return [
      {
        id: commentPost.id,
        postId: String(response?.comment_id),
        releaseURL: `https://vk.com/feed?w=wall${userId}_${postId}`,
        status: 'completed',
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
      // post() publishes on the user's own wall, so the owner is the user id
      const all = await (
        await this.fetch(
          `https://api.vk.ru/method/wall.getById?v=${VK_API_VERSION}&access_token=${accessToken}&posts=${integrationId}_${postId}`
        )
      ).json();
      this.checkApiError(all);

      const post = all.response?.items?.[0];

      if (!post) {
        return [];
      }

      const result: AnalyticsData[] = [];

      if (post.views?.count !== undefined) {
        result.push({
          label: 'Views',
          percentageChange: 0,
          data: [{ total: String(post.views.count), date: today }],
        });
      }

      if (post.likes?.count !== undefined) {
        result.push({
          label: 'Likes',
          percentageChange: 0,
          data: [{ total: String(post.likes.count), date: today }],
        });
      }

      if (post.reposts?.count !== undefined) {
        result.push({
          label: 'Reposts',
          percentageChange: 0,
          data: [{ total: String(post.reposts.count), date: today }],
        });
      }

      if (post.comments?.count !== undefined) {
        result.push({
          label: 'Comments',
          percentageChange: 0,
          data: [{ total: String(post.comments.count), date: today }],
        });
      }

      return result;
    } catch (err: any) {
      // Expired or revoked token, checkPostAnalytics refreshes it and retries once
      if (err instanceof RefreshToken) {
        throw err;
      }
      console.error(
        'Error fetching VK post analytics:',
        err?.cause?.code || err?.message || err
      );
      return [];
    }
  }
}
