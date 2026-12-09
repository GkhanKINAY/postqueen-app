import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import dayjs from 'dayjs';
import {
  BadBody,
  RefreshToken,
  SocialAbstract,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  getPublicKey,
  Relay,
  finalizeEvent,
  nip19,
  SimplePool,
} from 'nostr-tools';

import WebSocket from 'ws';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';

// @ts-ignore
global.WebSocket = WebSocket;

const list = [
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://relay.snort.social',
  'wss://temp.iris.to',
  'wss://vault.iris.to',
];

const pool = new SimplePool();

// How long a relay gets to open its connection. Without it a relay that never
// answers held the publish until the activity timed out.
const RELAY_CONNECT_TIMEOUT_MS = 5000;

const KEY_FORMAT =
  'Enter your Nostr private key as nsec1... or as 64 hex characters.';

export class NostrProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 5;
  identifier = 'nostr';
  category = 'social' as const;
  name = 'Nostr';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  toolTip = 'Paste your Nostr private key, as nsec1... or as 64 hex characters.';

  maxLength() {
    return 100000;
  }

  /**
   * The key is stored as the string the user typed, but nostr-tools takes
   * bytes: finalizeEvent hands the key straight to @noble/curves, which rejects
   * a string with "expected Uint8Array, got type=string". authenticate() has
   * always converted; post() and comment() passed the raw string through an
   * `as any`, so every publish threw.
   *
   * A private key is shown as bech32 `nsec1...` or as 32 bytes of hex
   * (https://github.com/nostr-protocol/nips/blob/master/19.md). Anything else
   * used to be read as hex anyway, into a key nobody owns.
   */
  private secretKeyBytes(key: string): Uint8Array {
    const trimmed = key.trim();
    if (trimmed.toLowerCase().startsWith('nsec1')) {
      const decoded = nip19.decode(trimmed.toLowerCase());
      if (decoded.type === 'nsec') {
        return decoded.data;
      }
    }
    if (!/^[0-9a-f]{64}$/i.test(trimmed)) {
      throw new Error(KEY_FORMAT);
    }
    return Uint8Array.from(
      (trimmed.match(/.{2}/g) || []).map((byte) => parseInt(byte, 16))
    );
  }

  async customFields() {
    return [
      {
        key: 'password',
        label: 'Nostr private key',
        validation: `/^.{3,}$/`,
        type: 'password' as const,
      },
    ];
  }

  async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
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
    const state = makeId(17);
    return {
      url: state,
      codeVerifier: makeId(10),
      state,
    };
  }

  private async findRelayInformation(pubkey: string) {
    // This queries ALL relays in parallel and resolves with
    // the first matching event from ANY relay.
    const evt = await pool.get(list, {
      kinds: [0],
      authors: [pubkey],
      limit: 1,
    });

    if (!evt) return {};

    let content: any = {};
    try {
      content = JSON.parse(evt.content || '{}');
    } catch {
      return {};
    }

    if (content.name || content.displayName || content.display_name) {
      return content;
    }

    return {};
  }

  /**
   * Sends a signed event to every relay in the list and says how many took it.
   *
   * This used to read the id back by subscribing to the author's kind-1 notes
   * and taking the first one a relay returned, which is whatever that relay
   * holds, not the note just sent: a new key got nothing (the post was saved as
   * `primal.net/e/undefined`), and a key with history got an older note, so the
   * post was linked to someone's previous one. The id never needed reading
   * back; finalizeEvent computes it. And a publish no relay accepted was still
   * reported as done. Relay.publish resolves when the relay answers OK and
   * rejects on a refusal or a timeout, so that answer is what counts.
   */
  private async publish(event: { id: string }) {
    let accepted = 0;
    const refusals: string[] = [];
    for (const relay of list) {
      try {
        // Made first and connected inside the try, so a relay whose
        // connection times out is closed as well.
        const relayInstance = new Relay(relay);
        try {
          await relayInstance.connect({ timeout: RELAY_CONNECT_TIMEOUT_MS });
          await relayInstance.publish(event as any);
          accepted++;
        } finally {
          relayInstance.close();
        }
      } catch (err: any) {
        // One relay being down or refusing is not a failed post.
        refusals.push(`${relay}: ${err?.message || String(err)}`);
      }
    }

    if (!accepted) {
      throw new BadBody(
        this.identifier,
        JSON.stringify({ refusals }),
        '{}',
        'No Nostr relay accepted the note.'
      );
    }

    return event.id;
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    try {
      const body = JSON.parse(Buffer.from(params.code, 'base64').toString());

      let secretKey: Uint8Array;
      try {
        secretKey = this.secretKeyBytes(body.password);
      } catch {
        return KEY_FORMAT;
      }
      const pubkey = getPublicKey(secretKey);

      const user = await this.findRelayInformation(pubkey);

      return {
        id: pubkey,
        name: user.display_name || user.displayName || user.name || 'No Name',
        accessToken: AuthService.fixedEncryption(
          JSON.stringify({ password: body.password })
        ),
        refreshToken: '',
        expiresIn: dayjs().add(200, 'year').unix() - dayjs().unix(),
        picture: user?.picture || '',
        username: user.name || 'nousername',
      };
    } catch (e) {
      console.log(e);
      return 'Invalid credentials';
    }
  }

  private getPassword(accessToken: string): string {
    try {
      // Current format: the private key stored as at-rest AES-encrypted JSON.
      return (
        JSON.parse(AuthService.fixedDecryption(accessToken)) as {
          password: string;
        }
      ).password;
    } catch {
      // Legacy format: channels connected before the storage format was
      // changed kept the key in a signed JWT. Read those as-is so connected
      // channels keep working without a reconnect.
      return (AuthService.verifyJWT(accessToken) as { password: string })
        .password;
    }
  }

  // The key a note is signed with. A channel connected before keys were
  // checked can hold one in neither form: it is reconnected, not published
  // again and again into the same refusal.
  private signingKey(accessToken: string): Uint8Array {
    try {
      return this.secretKeyBytes(this.getPassword(accessToken));
    } catch {
      throw new RefreshToken(
        this.identifier,
        '{}',
        '{}',
        `${KEY_FORMAT} Reconnect the channel with it.`
      );
    }
  }

  private buildContent(post: PostDetails): string {
    const mediaContent = post.media?.map((m) => m.path).join('\n\n') || '';
    return mediaContent
      ? `${post.message}\n\n${mediaContent}`
      : post.message;
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[]
  ): Promise<PostResponse[]> {
    const secretKey = this.signingKey(accessToken);
    const [firstPost] = postDetails;

    const textEvent = finalizeEvent(
      {
        kind: 1, // Text note
        content: this.buildContent(firstPost),
        tags: [],
        created_at: Math.floor(Date.now() / 1000),
      },
      secretKey
    );

    const eventId = await this.publish(textEvent);

    return [
      {
        id: firstPost.id,
        postId: String(eventId),
        releaseURL: `https://primal.net/e/${eventId}`,
        status: 'completed',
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
    const secretKey = this.signingKey(accessToken);
    const [commentPost] = postDetails;

    // NIP-10 (https://github.com/nostr-protocol/nips/blob/master/10.md): a
    // reply marks the thread's first note as "root" and the note it answers
    // as "reply"; a direct reply to the first note has the "root" tag alone.
    // A reply that named only its parent was shown out of its thread.
    const tags = [['e', postId, '', 'root', id]];
    if (lastCommentId && lastCommentId !== postId) {
      tags.push(['e', lastCommentId, '', 'reply', id]);
    }
    tags.push(['p', id]);

    const textEvent = finalizeEvent(
      {
        kind: 1, // Text note
        content: this.buildContent(commentPost),
        tags,
        created_at: Math.floor(Date.now() / 1000),
      },
      secretKey
    );

    const eventId = await this.publish(textEvent);

    return [
      {
        id: commentPost.id,
        postId: String(eventId),
        releaseURL: `https://primal.net/e/${eventId}`,
        status: 'completed',
      },
    ];
  }
}
