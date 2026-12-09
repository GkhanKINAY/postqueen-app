import {
  ThirdParty,
  ThirdPartyAbstract,
} from '@gitroom/nestjs-libraries/3rdparties/thirdparty.interface';
import { DashboardFunction } from '@gitroom/nestjs-libraries/integrations/dashboard.function.decorator';
import { HttpException } from '@nestjs/common';

const BASE_URL = 'https://reel.farm/api/v1';
// The kinds of video that come with a file: a slideshow has slide images only
// (https://reel.farm/api-docs, GET /videos).
const VIDEO_TYPES = ['ugc', 'greenscreen'] as const;
// Of each kind, on one page of the library.
const PER_TYPE = 10;

@ThirdParty({
  identifier: 'reelfarm',
  title: 'Reel.Farm',
  description:
    'Import UGC and greenscreen videos from your Reel.Farm account.',
  position: 'media-library',
  fields: [],
})
export class ReelFarmProvider extends ThirdPartyAbstract {
  async checkConnection(
    apiKey: string
  ): Promise<false | { name: string; username: string; id: string }> {
    const res = await fetch(`${BASE_URL}/videos?limit=1`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
    });

    if (!res.ok) {
      return false;
    }

    return {
      name: 'Reel.Farm',
      username: 'reelfarm',
      id: apiKey.slice(-8),
    };
  }

  // One page shows up to 10 of each kind that has a file, UGC and greenscreen,
  // so neither hides the other, and counts its pages from the `total` Reel.Farm
  // answers for each. Two reads a page, under the 20 requests a minute every
  // endpoint shares; a refusal says so instead of showing an empty library
  // (https://reel.farm/api-docs).
  @DashboardFunction()
  async listMedia(
    apiKey: string,
    data?: { page?: number }
  ): Promise<{
    results: {
      id: string;
      url: string;
      thumbnail?: string;
      name: string;
      type: 'video' | 'image';
    }[];
    pages: number;
  }> {
    const page = Math.max(1, Math.floor(Number(data?.page) || 1));
    const offset = (page - 1) * PER_TYPE;

    const lists = [];
    for (const videoType of VIDEO_TYPES) {
      const res = await fetch(
        `${BASE_URL}/videos?video_type=${videoType}&status=completed&limit=${PER_TYPE}&offset=${offset}`,
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
          },
        }
      );

      if (res.status === 429) {
        const wait = Number(res.headers.get('retry-after')) || 60;
        throw new HttpException(
          `Reel.Farm takes 20 requests a minute. Try again in ${wait} seconds.`,
          429
        );
      }
      if (!res.ok) {
        throw new HttpException('Reel.Farm did not list the videos.', 502);
      }

      const body = await res.json();
      lists.push({
        videoType,
        videos: (body.videos || []) as any[],
        total: Number(body.total) || 0,
      });
    }

    return {
      results: lists.flatMap(({ videoType, videos }) =>
        videos
          .filter((v) => v.video_url)
          .map((v) => ({
            // The list documents no id; the file's address is unique too.
            id: String(v.id || v.video_id || v.video_url),
            url: v.video_url,
            thumbnail: v.thumbnail_url || v.thumbnail || v.preview_url || '',
            name: videoType,
            type: 'video' as const,
          }))
      ),
      pages: Math.max(
        1,
        ...lists.map(({ total }) => Math.ceil(total / PER_TYPE))
      ),
    };
  }

  // Every video listMedia offers is a UGC or greenscreen video, which
  // Reel.Farm's AI makes (https://reel.farm/api-docs, `video_type`), so each
  // one is saved as made with AI and a post it goes on can carry the
  // platform's label.
  async importMedia(
    apiKey: string,
    items: { url: string; name: string }[]
  ): Promise<{ url: string; name: string; aiGenerated: boolean }[]> {
    return items
      .filter((item) => item.url)
      .map((item) => ({
        url: item.url.split('#')[0].split('?')[0],
        name: item.name || 'reelfarm-video',
        aiGenerated: true,
      }));
  }

  async sendData(): Promise<string> {
    throw new Error(
      'ReelFarm media-library provider does not support sendData'
    );
  }
}
