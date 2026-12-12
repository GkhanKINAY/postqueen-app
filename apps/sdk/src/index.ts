import { CreatePostDto } from '@gitroom/nestjs-libraries/dtos/posts/create.post.dto';
import { GetPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.dto';
import fetch, { FormData } from 'node-fetch';
import { basename } from 'path';

function toQueryString(obj: Record<string, any>): string {
  const params = new URLSearchParams();
  Object.entries(obj).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      params.append(key, String(value));
    }
  });
  return params.toString();
}

/**
 * The body `post()` sends, as the API accepts it. `CreatePostDto` is the
 * server's class, and it declares fields the API fills in itself (a post's
 * `group`, each part's `id` and `delay`) or does not need (`settings` on a
 * network without required settings), so typing the argument as the class
 * made the smallest valid body fail to compile. `shortLink`, `tags`, each
 * part's `image` and each picture's `id` are filled in below when left out.
 *
 * A picture takes `alt` and `thumbnail` as the API's `MediaDto` declares
 * them. `thumbnailTimestamp`, the video frame to use as the cover in
 * milliseconds, is not declared there, but the API keeps it as sent and the
 * networks that take a cover frame read it, as they do from the app.
 */
export type PostPartInput = {
  content: string;
  image?: Array<{
    id?: string;
    path: string;
    alt?: string;
    thumbnail?: string;
    thumbnailTimestamp?: number;
  }>;
  id?: string;
  delay?: number;
};

export type PostInput = {
  integration: { id: string };
  value: PostPartInput[];
  settings?: Record<string, unknown>;
  group?: string;
};

// `customer` is optional to the API (the DTO marks it @IsOptional) but a
// plain field on the class, so a call without it did not compile.
export type PostListInput = Omit<GetPostsDto, 'customer'> & {
  customer?: string;
};

// `group` is a customer's id, from GET /public/v1/groups: only that
// customer's channels come back.
export type IntegrationListInput = {
  group?: string;
};

export type CreatePostInput = Omit<
  CreatePostDto,
  'type' | 'shortLink' | 'tags' | 'posts'
> & {
  type: 'draft' | 'schedule' | 'now' | 'update';
  shortLink?: boolean;
  tags?: CreatePostDto['tags'];
  posts: PostInput[];
};

// Content types by extension. A video was sent as image/jpeg before.
const CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
};

export default class PostQueen {
  constructor(
    private _apiKey: string,
    // Override for self-hosted installs: new PostQueen(key, 'https://your-host/api')
    private _path = process.env.POSTQUEEN_API_URL || 'https://api.postqueen.ai'
  ) {
    // A base URL that ends in `/` made every request go to //public/v1/...
    this._path = this._path.replace(/\/+$/, '');
  }

  async post(posts: CreatePostInput) {
    return (
      await fetch(`${this._path}/public/v1/posts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: this._apiKey,
        },
        // The API requires `shortLink`, `tags`, an `image` array on every
        // part and an `id` on every picture; fill them in when the caller
        // leaves them out, as the CLI does.
        body: JSON.stringify({
          shortLink: false,
          tags: [],
          ...posts,
          posts: posts.posts.map((post) => ({
            ...post,
            value: post.value.map(
              (part): PostPartInput => ({
                ...part,
                image: (part.image || []).map((media) => ({
                  ...media,
                  id: media.id || Math.random().toString(36).substring(7),
                })),
              })
            ),
          })),
        }),
      })
    ).json();
  }

  async postList(filters: PostListInput) {
    return (
      await fetch(`${this._path}/public/v1/posts?${toQueryString(filters)}`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          Authorization: this._apiKey,
        },
      })
    ).json();
  }

  async upload(file: Buffer, extension: string, fileName?: string) {
    const formData = new FormData();
    const ext = extension.replace(/^\./, '').toLowerCase();
    const type = CONTENT_TYPES[ext] || 'image/jpeg';

    // A Buffer is not a BlobPart to the current DOM types; a view of its
    // bytes is, without copying a file that can be large.
    const blob = new Blob(
      [new Uint8Array(file.buffer as ArrayBuffer, file.byteOffset, file.byteLength)],
      { type }
    );
    // The name the media library shows and finds the file by, as the CLI
    // sends it. Without one the file goes as upload.<ext>, as before.
    formData.append('file', blob, basename(fileName || '') || `upload.${ext}`);

    return (
      await fetch(`${this._path}/public/v1/upload`, {
        method: 'POST',
        // @ts-ignore
        body: formData,
        headers: {
          Authorization: this._apiKey,
        },
      })
    ).json();
  }

  async integrations(filters: IntegrationListInput = {}) {
    return (
      await fetch(`${this._path}/public/v1/integrations?${toQueryString(filters)}`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          Authorization: this._apiKey,
        },
      })
    ).json();
  }

  deletePost(id: string) {
    return fetch(`${this._path}/public/v1/posts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        Authorization: this._apiKey,
      },
    });
  }
}
