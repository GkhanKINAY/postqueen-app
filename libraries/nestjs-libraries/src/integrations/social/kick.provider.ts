import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import {
  BadBody,
  hasAttachedMedia,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { createHash, randomBytes } from 'crypto';

// A chat message takes 500 characters, counted as graphemes, and the schema's
// maxLength counts code points (https://docs.kick.com/apis/chat). Longer text
// is cut after 500 code points, which are never more than 500 graphemes,
// and never inside a surrogate pair: a lone half of an emoji is not valid
// text. Kept outside the class: /integrations/function can call any provider
// method by name.
const KICK_MAX_CHARACTERS = 500;
const kickContent = (text: string) =>
  Array.from(text).slice(0, KICK_MAX_CHARACTERS).join('');

export class KickProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3;
  identifier = 'kick';
  category = 'video' as const;
  name = 'Kick';
  isBetweenSteps = false;
  editor = 'normal' as const;
  scopes = ['chat:write', 'user:read', 'channel:read'];

  // Kick chat takes text only. Media attached here would be left out of a
  // message still counted as published, so the post is refused before it is
  // scheduled.
  override async checkValidity(
    posts: Array<ValidityMedia[]>
  ): Promise<string | true> {
    return hasAttachedMedia(posts)
      ? 'Kick chat messages are text only. Remove the media to post to Kick.'
      : true;
  }

  maxLength() {
    return KICK_MAX_CHARACTERS;
  }

  private generatePKCE() {
    const codeVerifier = randomBytes(64).toString('base64url');
    const challenge = Buffer.from(
      createHash('sha256').update(codeVerifier).digest()
    )
      .toString('base64')
      .replace(/=*$/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');

    return { codeVerifier, codeChallenge: challenge };
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    const { access_token, refresh_token, expires_in, ...answer } =
      await this.renewalAnswer(refreshToken, 'https://id.kick.com/oauth/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: process.env.KICK_CLIENT_ID!,
          client_secret: process.env.KICK_SECRET!,
          refresh_token: refreshToken,
        }),
      });

    // An OAuth failure names itself in error / error_description.
    if (!access_token) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(answer),
        Buffer.from('{}'),
        [answer.error, answer.error_description].filter(Boolean).join(': ') ||
          'Could not refresh the Kick access token'
      );
    }

    // Get user info
    const userInfo = await this.readAfterRenewal(() =>
      this.getUserInfo(access_token)
    );

    return {
      refreshToken: refresh_token,
      expiresIn: expires_in,
      accessToken: access_token,
      id: userInfo?.id || '',
      name: userInfo?.name || '',
      picture: userInfo?.picture || '',
      username: userInfo?.username || '',
    };
  }

  async generateAuthUrl() {
    const state = makeId(32);
    const { codeVerifier, codeChallenge } = this.generatePKCE();

    const redirectUri = `${process.env.FRONTEND_URL}/integrations/social/kick`;

    const url =
      `https://id.kick.com/oauth/authorize` +
      `?response_type=code` +
      `&client_id=${process.env.KICK_CLIENT_ID}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&scope=${encodeURIComponent(this.scopes.join(' '))}` +
      `&state=${state}` +
      `&code_challenge=${codeChallenge}` +
      `&code_challenge_method=S256`;

    return {
      url,
      codeVerifier,
      state,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const redirectUri = `${process.env.FRONTEND_URL}/integrations/social/kick${
      params.refresh ? `?refresh=${params.refresh}` : ''
    }`;

    const tokenResponse = await this.fetch('https://id.kick.com/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: process.env.KICK_CLIENT_ID!,
        client_secret: process.env.KICK_SECRET!,
        redirect_uri: redirectUri,
        code: params.code,
        code_verifier: params.codeVerifier,
      }),
    });

    const { access_token, refresh_token, expires_in, scope } =
      await tokenResponse.json();

    // Get user info
    const userInfo = await this.getUserInfo(access_token);

    return {
      id: userInfo.id,
      name: userInfo.name,
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresIn: expires_in,
      picture: userInfo.picture || '',
      username: userInfo.username,
    };
  }

  private async getUserInfo(
    accessToken: string
  ): Promise<{ id: string; name: string; username: string; picture?: string }> {
    // Use token introspect to get basic info, then fetch user details
    // Try to get full user info from the API
    const userResponse = await fetch('https://api.kick.com/public/v1/users', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    const userData = await userResponse.json();
    const user = userData.data?.[0] || userData.data;
    return {
      id: String(user.user_id || user.id),
      name: user.name,
      username: user.name,
      picture: user.profile_picture || '',
    };
  }

  // Kick answers 200 with is_sent false for a message it did not post, which
  // used to be marked published.
  private checkSent(data: any) {
    if ((data.data?.is_sent ?? data.is_sent) === false) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(data),
        '{}',
        'Kick did not send the message to the chat.'
      );
    }
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;

    // Post chat message to Kick
    // Note: Kick chat doesn't support media attachments directly in messages
    const response = await this.fetch('https://api.kick.com/public/v1/chat', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'user',
        content: kickContent(firstPost.message),
        broadcaster_user_id: parseInt(id, 10),
      }),
    });

    const data = await response.json();
    this.checkSent(data);

    return [
      {
        id: firstPost.id,
        postId: data.data?.message_id || data.message_id || makeId(10),
        releaseURL: `https://kick.com/${integration.profile || 'channel'}`,
        status: data.data?.is_sent || data.is_sent ? 'posted' : 'error',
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

    // Kick supports reply_to_message_id for replies
    const response = await this.fetch('https://api.kick.com/public/v1/chat', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'user',
        content: kickContent(commentPost.message),
        broadcaster_user_id: parseInt(id, 10),
        reply_to_message_id: lastCommentId || postId,
      }),
    });

    const data = await response.json();
    this.checkSent(data);

    return [
      {
        id: commentPost.id,
        postId: data.data?.message_id || data.message_id || makeId(10),
        releaseURL: `https://kick.com/${integration.profile || 'channel'}`,
        status: data.data?.is_sent || data.is_sent ? 'posted' : 'error',
      },
    ];
  }
}
