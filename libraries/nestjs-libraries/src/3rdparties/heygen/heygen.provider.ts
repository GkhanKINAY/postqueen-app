import {
  ThirdParty,
  ThirdPartyAbstract,
} from '@gitroom/nestjs-libraries/3rdparties/thirdparty.interface';
import { OpenaiService } from '@gitroom/nestjs-libraries/openai/openai.service';
import { DashboardFunction } from '@gitroom/nestjs-libraries/integrations/dashboard.function.decorator';
import { AI_FIXED_CREDIT_COSTS_PROPOSAL } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';

// HeyGen's v3 API. v1 and v2 reached their end of support on 2026-10-31
// (https://developers.heygen.com/docs/endpoint-version-comparison.md).
const HEYGEN_API = 'https://api.heygen.com';
// The most pages of looks read for the picker: 500 avatars.
const HEYGEN_MAX_PAGES = 10;

// HeyGen's Idempotency-Key: 1 to 255 characters of [A-Za-z0-9_:.-]
// (https://developers.heygen.com/docs/reference/create-video.md).
const HEYGEN_IDEMPOTENCY_KEY = /^[A-Za-z0-9_:.-]{1,255}$/;
// Marks a job whose video was asked for with captions.
const CAPTIONED = ':captioned';

const heygenHeaders = (apiKey: string) => ({
  accept: 'application/json',
  'x-api-key': apiKey,
});

// HeyGen's own reason ({ error: { message } }), cut to one short line.
const heygenError = (body: any, fallback: string) => {
  const message = body?.error?.message;
  return typeof message === 'string' && message
    ? `${fallback}: ${message.slice(0, 280)}`
    : fallback;
};

const heygenGet = async (apiKey: string, path: string) => {
  const res = await fetch(`${HEYGEN_API}${path}`, {
    method: 'GET',
    headers: heygenHeaders(apiKey),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(heygenError(body, 'HeyGen did not answer'));
  }
  return body;
};

const heygenList = async (apiKey: string, path: string) =>
  (await heygenGet(apiKey, path))?.data || [];

@ThirdParty({
  identifier: 'heygen',
  title: 'HeyGen',
  description: 'HeyGen is a platform for creating AI-generated avatars videos.',
  position: 'media',
  fields: [],
})
export class HeygenProvider extends ThirdPartyAbstract<{
  voice: string;
  avatar: string;
  aspect_ratio: string;
  captions: string;
}> {
  // @ts-ignore
  constructor(private _openaiService: OpenaiService) {
    super();
  }

  async checkConnection(
    apiKey: string
  ): Promise<false | { name: string; username: string; id: string }> {
    const list = await fetch(`${HEYGEN_API}/v3/users/me`, {
      method: 'GET',
      headers: heygenHeaders(apiKey),
    });

    if (!list.ok) {
      return false;
    }

    // v3 has no user id: the username is the stable handle, as before.
    const { data } = await list.json();
    const name = [data?.first_name, data?.last_name]
      .filter(Boolean)
      .join(' ');

    return {
      name: name || data?.username || data?.email || 'HeyGen',
      username: data?.username || data?.email || '',
      id: data?.username || data?.email || '',
    };
  }

  // One gpt-6.2-sol call at low effort on the post's text, which the route
  // caps at 5,000 characters: our model, not the HeyGen account's, so it is
  // paid from the credits balance at the price of the same call on a feed
  // item (up to 8,000 characters).
  @DashboardFunction({
    creditCost: (creditPricing) =>
      AI_FIXED_CREDIT_COSTS_PROPOSAL[creditPricing].autopostText,
  })
  async generateVoice(apiKey: string, data: { text: string }) {
    return {
      voice: await this._openaiService.generateVoiceFromText(data.text),
    };
  }

  @DashboardFunction()
  async voices(apiKey: string) {
    // The account's own voices first, then HeyGen's public ones, 20 in all
    // as before. Only voices that are ready can speak a video.
    const own = await heygenList(
      apiKey,
      '/v3/models/audio/voices?type=private&limit=100'
    );
    const shared = await heygenList(
      apiKey,
      '/v3/models/audio/voices?type=public&limit=20'
    );

    return [...own, ...shared]
      .filter((voice: any) => !voice.status || voice.status === 'ACTIVE')
      .slice(0, 20)
      .map((voice: any) => ({
        voice_id: voice.voice_id,
        name: voice.name,
        language: voice.language,
      }));
  }

  @DashboardFunction()
  async avatars(apiKey: string) {
    // The account's own looks: video avatars, photo avatars (the old talking
    // photos) and studio avatars alike. A look's id is what POST /v3/videos
    // takes as avatar_id, whatever its kind.
    const looks: any[] = [];
    let token = '';
    for (let page = 0; page < HEYGEN_MAX_PAGES; page++) {
      const res = await heygenGet(
        apiKey,
        `/v3/avatars/looks?ownership=private&limit=50${
          token ? `&token=${encodeURIComponent(token)}` : ''
        }`
      );
      looks.push(...(res?.data || []));
      if (!res?.has_more || !res?.next_token) {
        break;
      }
      token = res.next_token;
    }

    return looks.map((look) => ({
      avatar_id: look.id,
      avatar_name: look.name,
      preview_image_url: look.preview_image_url,
    }));
  }

  // The engine a look renders with. v2 rendered a video avatar as a Digital
  // Twin and a photo as a Photo Avatar, which v3 calls Avatar III; left out,
  // v3 picks Avatar IV, so the same form made a different video. A look
  // whose engines leave Avatar III out, or whose engines could not be read,
  // keeps HeyGen's default rather than an engine it may refuse
  // (https://developers.heygen.com/docs/reference/create-video.md, `engine`;
  // a look's engines: https://developers.heygen.com/docs/reference/get-avatar-look.md).
  private async engine(apiKey: string, lookId: string) {
    const engines = await heygenGet(
      apiKey,
      `/v3/avatars/looks/${encodeURIComponent(lookId)}`
    )
      .then((body) => body?.data?.supported_api_engines)
      .catch((): undefined => undefined);
    return Array.isArray(engines) && engines.includes('avatar_iii')
      ? { engine: { type: 'avatar_iii' } }
      : {};
  }

  // Starts the video and answers its id: a render takes minutes, so the
  // browser asks checkData for it until it is done instead of holding one
  // request open. HeyGen answers a request whose Idempotency-Key it saw in the
  // last 24 hours with the first one's video, so a retry of a request whose
  // answer was lost renders nothing twice
  // (https://developers.heygen.com/docs/reference/create-video.md).
  async sendData(
    apiKey: string,
    data: {
      voice: string;
      avatar: string;
      aspect_ratio: string;
      captions: string;
      selectedVoice: string;
      // Was the v2 character type. v3 takes any look's id as an avatar, so
      // it is no longer read; kept so the form's payload stays valid.
      type: 'talking_photo' | 'avatar';
    },
    idempotencyKey?: string
  ): Promise<{ jobId: string }> {
    const captions = data.captions === 'yes';
    const created = await fetch(`${HEYGEN_API}/v3/videos`, {
      method: 'POST',
      body: JSON.stringify({
        type: 'avatar',
        avatar_id: data.avatar,
        ...(await this.engine(apiKey, data.avatar)),
        script: data.voice,
        voice_id: data.selectedVoice,
        // HeyGen asks for the engine on every request, or it picks one at
        // render time and the video can fail after it was created. HeyGen
        // Voice takes every kind of voice, and is the only engine a
        // professional voice clone accepts.
        voice_settings: { engine_settings: { engine_type: 'heygen_voice' } },
        aspect_ratio: data.aspect_ratio === 'story' ? '9:16' : '16:9',
        resolution: '720p',
        // A subtitle file always comes back; a style burns the captions into
        // captioned_video_url as well.
        ...(captions ? { caption: { style: 'default' } } : {}),
      }),
      headers: {
        ...heygenHeaders(apiKey),
        'content-type': 'application/json',
        // 1 to 255 of [A-Za-z0-9_:.-]; anything else is not sent.
        ...(idempotencyKey && HEYGEN_IDEMPOTENCY_KEY.test(idempotencyKey)
          ? { 'Idempotency-Key': idempotencyKey }
          : {}),
      },
    });
    const createdBody = await created.json().catch(() => ({}));
    const videoId = createdBody?.data?.video_id;
    if (!created.ok || !videoId) {
      throw new Error(heygenError(createdBody, 'Video generation failed'));
    }

    // The captions choice travels with the id: the finished video is the
    // captioned file when they were asked for.
    return { jobId: `${videoId}${captions ? CAPTIONED : ''}` };
  }

  // One read of a video sendData started: its file once HeyGen has finished
  // it, its reason when HeyGen failed it, and nothing while it is still being
  // made or when the read itself failed (a network error, a 5xx), so the
  // browser asks again. A video HeyGen does not know (404), a key it no
  // longer takes (401) or a finished video without a file will not get
  // better by asking again, so those are failures
  // (https://developers.heygen.com/docs/reference/get-video.md).
  async checkData(
    apiKey: string,
    jobId: string
  ): Promise<{ url?: string; error?: string }> {
    const captions = jobId.endsWith(CAPTIONED);
    const videoId = captions ? jobId.slice(0, -CAPTIONED.length) : jobId;
    const res = await fetch(
      `${HEYGEN_API}/v3/videos/${encodeURIComponent(videoId)}`,
      { headers: heygenHeaders(apiKey) }
    ).catch((): undefined => undefined);
    if (res?.status === 404) {
      return { error: 'HeyGen no longer has this video.' };
    }
    if (res?.status === 401) {
      return {
        error:
          'HeyGen refused the API key. Connect HeyGen again with a current key.',
      };
    }
    const body = res?.ok ? await res.json().catch(() => ({})) : {};
    const video = body?.data || {};

    if (video.status === 'completed') {
      const url = (captions && video.captioned_video_url) || video.video_url;
      return url
        ? { url }
        : { error: 'HeyGen finished the video but sent no file for it.' };
    }
    if (video.status === 'failed') {
      return {
        error: video.failure_message
          ? `Video generation failed: ${String(video.failure_message).slice(
              0,
              280
            )}`
          : 'Video generation failed',
      };
    }
    return {};
  }
}
