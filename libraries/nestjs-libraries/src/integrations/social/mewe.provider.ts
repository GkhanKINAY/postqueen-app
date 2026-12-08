import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import {
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { MeweDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/mewe.dto';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import mime from 'mime-types';

export class MeweProvider extends SocialAbstract implements SocialProvider {
  identifier = 'mewe';
  category = 'social' as const;
  name = 'MeWe';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  dto = MeweDto;

  private get meweHost() {
    return process.env.MEWE_HOST || 'https://mewe.com';
  }

  private authHeaders(apiToken: string) {
    return {
      'X-App-Id': process.env.MEWE_APP_ID!,
      'X-Api-Key': process.env.MEWE_API_KEY!,
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    };
  }

  // A photo upload, resent after an unmapped 500: a photo no post uses is
  // never shown.
  protected override resendsServerError(url: string, method: string) {
    return method === 'POST' && url.endsWith('/api/dev/photo/upload');
  }

  maxLength() {
    return 63206;
  }

  override handleErrors(
    body: string,
    status: number
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (status === 401) {
      return {
        type: 'refresh-token' as const,
        value: 'MeWe signed PostQueen out. Reconnect the channel.',
      };
    }

    // 420 is MeWe's rate limit status. Matching "420" in the body also
    // matched ids and timestamps.
    if (status === 420 || body.indexOf('Enhance Your Calm') > -1) {
      return {
        type: 'retry' as const,
        value:
          'MeWe is limiting how fast PostQueen can post. Reschedule the post a few minutes later.',
      };
    }

    if (body.indexOf('Forbidden') > -1) {
      return {
        type: 'bad-body' as const,
        value: 'Insufficient permissions for this action',
      };
    }

    return undefined;
  }

  // Only pictures are uploaded (uploadPhoto); a video used to be left out
  // without a word and the post went out without it.
  override async checkValidity(
    posts: Array<ValidityMedia[]>
  ): Promise<string | true> {
    if (
      posts?.some((item) =>
        item?.some((media) => !!media?.path && hasExtension(media.path, 'mp4'))
      )
    ) {
      return 'MeWe posts can include pictures but not videos.';
    }
    return true;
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
      url:
        `${this.meweHost}/login` +
        `?client_id=${process.env.MEWE_APP_ID}` +
        `&redirect_uri=${encodeURIComponent(
          `${process.env.FRONTEND_URL}/integrations/social/mewe`
        )}` +
        `&state=${state}`,
      codeVerifier: makeId(10),
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const loginRequestToken = params.code;

    if (!loginRequestToken) {
      return 'No login request token received. Please try again.';
    }

    try {
      // Exchange loginRequestToken for apiToken
      const tokenResponse = await fetch(
        `${this.meweHost}/api/dev/token?loginRequestToken=${loginRequestToken}`,
        {
          method: 'GET',
          headers: {
            'X-App-Id': process.env.MEWE_APP_ID!,
            'X-Api-Key': process.env.MEWE_API_KEY!,
          },
        }
      );

      if (!tokenResponse.ok) {
        return 'Failed to exchange token. Please try again.';
      }

      const tokenData = await tokenResponse.json();

      if (tokenData.pending) {
        return 'Login request is still pending. Please approve on MeWe and try again.';
      }

      if (!tokenData.apiToken) {
        return 'No API token received. Please try again.';
      }

      const apiToken = tokenData.apiToken;
      const expiresAt = tokenData.expiresAt;

      // Fetch user profile
      const profileResponse = await fetch(`${this.meweHost}/api/dev/me`, {
        method: 'GET',
        headers: this.authHeaders(apiToken),
      });

      if (!profileResponse.ok) {
        return 'Failed to fetch MeWe profile.';
      }

      const profile = await profileResponse.json();

      const expiresIn = expiresAt
        ? dayjs(expiresAt).unix() - dayjs().unix()
        : dayjs().add(30, 'days').unix() - dayjs().unix();

      return {
        id: profile.userId,
        name:
          profile.name ||
          `${profile.firstName || ''} ${profile.lastName || ''}`.trim(),
        accessToken: apiToken,
        refreshToken: '',
        expiresIn,
        picture: '',
        username: profile.handle || '',
      };
    } catch (e) {
      console.log(e);
      return 'MeWe authentication failed. Please try again.';
    }
  }

  @Tool({ description: 'Groups', dataSchema: [] })
  async groups(
    accessToken: string,
    params: any,
    id: string,
    integration: Integration
  ) {
    try {
      const allGroups: any[] = [];
      let nextUrl: string | null = `${this.meweHost}/api/dev/groups`;

      while (nextUrl) {
        const response = await fetch(nextUrl, {
          method: 'GET',
          headers: this.authHeaders(accessToken),
        });

        if (!response.ok) break;

        const data = await response.json();
        allGroups.push(...(data.groups || []));
        nextUrl = data.nextPage ? `${this.meweHost}${data.nextPage}` : null;
      }

      return allGroups.map((group: any) => ({
        id: String(group.groupId),
        name: group.name,
      }));
    } catch (err) {
      return [];
    }
  }

  private async uploadPhoto(
    accessToken: string,
    mediaPath: string
  ): Promise<string> {
    // The media path is user-influenced, so it is read the way every other
    // provider reads it: remote URLs through the SSRF-safe client, local
    // paths only inside UPLOAD_DIRECTORY.
    const fileName = mediaPath.split('/').pop() || 'photo.jpg';
    const blob = new Blob([new Uint8Array(await this.readOrFetch(mediaPath))], {
      type: mime.lookup(fileName) || 'image/jpeg',
    });

    const form = new FormData();
    form.append('file', blob, fileName);

    // A refusal goes through runStreamedUpload's classification like
    // this.fetch, so it is typed instead of published again.
    const uploadData = await this.runStreamedUpload(async () => {
      const uploadResponse = await fetch(
        `${this.meweHost}/api/dev/photo/upload`,
        {
          method: 'POST',
          headers: {
            'X-App-Id': process.env.MEWE_APP_ID!,
            'X-Api-Key': process.env.MEWE_API_KEY!,
            Authorization: `Bearer ${accessToken}`,
          },
          body: form,
        }
      );

      if (!uploadResponse.ok) {
        throw {
          // the request, as axios gives it, for runStreamedUpload
          config: {
            method: 'post',
            url: `${this.meweHost}/api/dev/photo/upload`,
          },
          response: {
            status: uploadResponse.status,
            data: await uploadResponse.text().catch(() => '{}'),
          },
        };
      }

      return uploadResponse.json();
    }, this.identifier);
    return uploadData.id;
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<MeweDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const postType = firstPost.settings.postType || 'group';
    const groupId = firstPost.settings.group;

    // Upload photos if present (exclude videos)
    const imageMedia =
      firstPost.media?.filter((m) => !m.path || !hasExtension(m.path, 'mp4')) ||
      [];

    const uploadedPhotoIds: string[] = [];
    for (const media of imageMedia) {
      const photoId = await this.uploadPhoto(accessToken, media.path);
      uploadedPhotoIds.push(photoId);
    }

    const postBody: Record<string, any> = { text: firstPost.message };
    if (uploadedPhotoIds.length > 0) {
      postBody.uploadedPhotoIds = uploadedPhotoIds;
    }

    const postUrl =
      postType === 'timeline'
        ? `${this.meweHost}/api/dev/me/post`
        : `${this.meweHost}/api/dev/group/${groupId}/post`;

    // MeWe post endpoint may return 204 (no content), so use raw fetch
    await this.runStreamedUpload(async () => {
      const postResponse = await fetch(postUrl, {
        method: 'POST',
        headers: this.authHeaders(accessToken),
        body: JSON.stringify(postBody),
      });

      if (!postResponse.ok) {
        throw {
          response: {
            status: postResponse.status,
            data: await postResponse.text().catch(() => '{}'),
          },
        };
      }
    }, this.identifier);

    const postId = makeId(12);

    const releaseURL = postType === 'timeline' ? `https://mewe.com/${integration.profile}/posts` : `https://mewe.com/group/${firstPost.settings.group}`;

    return [
      {
        id: firstPost.id,
        postId,
        releaseURL,
        status: 'success',
      },
    ];
  }
}
