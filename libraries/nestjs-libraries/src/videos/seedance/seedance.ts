import {
  URL,
  Video,
  VideoAbstract,
} from '@gitroom/nestjs-libraries/videos/video.interface';
import { timer } from '@gitroom/helpers/utils/timer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { JSONSchema } from 'class-validator-jsonschema';
import { BadRequestException } from '@nestjs/common';
import { AiVendorError } from '@gitroom/nestjs-libraries/openai/generation.error';
import {
  CreditPricing,
  SEEDANCE_CREDIT_COSTS,
  SEEDANCE_MODELS,
  SEEDANCE_RESOLUTIONS,
  SeedanceModel,
  SeedanceResolution,
  seedanceCreditCost,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';

// The price a second, by model and resolution, and what a request that names
// nothing gets, are in pricing.ts (`SEEDANCE_CREDIT_COSTS`), one set per
// price list, so the form and the charge read the same numbers.
const ASPECT_RATIOS = ['9:16', '16:9', '1:1', '4:3', '3:4'] as const;

class Image {
  @IsString()
  id: string;

  @IsString()
  path: string;
}
class SeedanceParams {
  @JSONSchema({
    description:
      'One scene as a visual brief: camera, subject, motion, light, atmosphere. Plain text, no JSON, no on-screen text or logos.',
  })
  @IsString()
  prompt: string;

  @JSONSchema({
    description:
      'Up to three reference images from the media library as {id, path}; an empty array for text to video.',
  })
  @Type(() => Image)
  @ValidateNested({ each: true })
  @IsArray()
  @ArrayMaxSize(3)
  images: Image[];

  @JSONSchema({
    description:
      'mini, fast or standard (sharper, and the only one with 1080p). Mini costs the fewest credits per second, standard the most. Left out, the account default.',
  })
  @IsOptional()
  @IsIn(SEEDANCE_MODELS)
  model?: SeedanceModel;

  @JSONSchema({
    description:
      '480p, 720p (default) or 1080p (standard only). Higher costs more credits.',
  })
  @IsOptional()
  @IsIn(SEEDANCE_RESOLUTIONS)
  resolution?: SeedanceResolution;

  @JSONSchema({
    description:
      'Length in seconds, 4 to 15. Credits are per second. Left out, the account default.',
  })
  @IsOptional()
  @IsInt()
  @Min(4)
  @Max(15)
  duration?: number;

  @JSONSchema({
    description:
      'Frame shape. Left out, it follows the vertical or horizontal output.',
  })
  @IsOptional()
  @IsIn(ASPECT_RATIOS)
  aspectRatio?: (typeof ASPECT_RATIOS)[number];

  @JSONSchema({ description: 'Generate a sound track (default true, free).' })
  @IsOptional()
  @IsBoolean()
  audio?: boolean;
}

// A form or an API client can post its choices as text ("8", "false"), and
// validation does not write its conversion back, so they are converted here.
// Left out, a setting is the default of the list the video is charged on.
const settings = (
  params: SeedanceParams | undefined,
  creditPricing: CreditPricing
) => {
  const defaults = SEEDANCE_CREDIT_COSTS[creditPricing].defaults;
  return {
    model: params?.model || defaults.model,
    resolution: params?.resolution || defaults.resolution,
    duration: Number(params?.duration) || defaults.duration,
    audio: String(params?.audio ?? true) !== 'false',
  };
};

/** Status reads in a row without an answer before the wait is given up. */
const MAX_STATUS_MISSES = 5;

@Video({
  identifier: 'seedance',
  title: 'Seedance 2.0 (Audio + Video)',
  description: 'Generate videos with the most advanced video model.',
  placement: 'text-to-image',
  dto: SeedanceParams,
  tools: [],
  trial: false,
  available: !!process.env.EVOLINK_API_KEY,
})
export class Seedance extends VideoAbstract<SeedanceParams> {
  override dto = SeedanceParams;
  /** Between two reads of a task's status. */
  statusPollMs = 10000;

  override async processAndValidate(
    customParams?: SeedanceParams,
    creditPricing: CreditPricing = 'legacy'
  ) {
    await super.processAndValidate(customParams);
    const { model, resolution } = settings(customParams, creditPricing);
    if (!SEEDANCE_CREDIT_COSTS[creditPricing].perSecond[model]?.[resolution]) {
      throw new BadRequestException(
        `Seedance ${model} does not offer ${resolution}`
      );
    }
  }

  cost(
    output: 'vertical' | 'horizontal',
    customParams: SeedanceParams | undefined,
    creditPricing: CreditPricing
  ) {
    // Priced before validation too (the quote): an unknown choice prices at
    // nothing rather than failing, and the request itself is refused.
    return seedanceCreditCost(
      creditPricing,
      settings(customParams, creditPricing)
    );
  }

  async process(
    output: 'vertical' | 'horizontal',
    customParams: SeedanceParams,
    creditPricing: CreditPricing
  ): Promise<URL> {
    const imageUrls = customParams?.images?.map((p) => p.path) || [];
    const { model, resolution, duration, audio } = settings(
      customParams,
      creditPricing
    );
    // EvoLink takes no idempotency key on a create and lists no tasks; a task
    // is read only by the id the create answers
    // (https://evolink.ai/docs/en/api-manual/video-series/seedance/seedance-2.0/seedance-2.0-text-to-video,
    // https://evolink.ai/docs/en/api-manual/task-management/get-task-detail).
    // So a create that timed out cannot be looked up, and it is never sent
    // again: the job makes one attempt (generate.video.workflow), and the
    // person's credits go back with the failure.
    const created = await fetch(
      'https://api.evolink.ai/v1/videos/generations',
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env.EVOLINK_API_KEY}`,
        },
        method: 'POST',
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({
          model: `seedance-2.0-${model === 'standard' ? '' : `${model}-`}${
            imageUrls.length ? 'reference' : 'text'
          }-to-video`,
          prompt: customParams.prompt,
          ...(imageUrls.length ? { image_urls: imageUrls } : {}),
          aspect_ratio:
            customParams.aspectRatio ||
            (output === 'horizontal' ? '16:9' : '9:16'),
          duration,
          quality: resolution,
          generate_audio: audio,
        }),
      }
    );
    const value = await created.json().catch(() => undefined);

    const taskId = value?.id;
    if (!taskId) {
      throw new AiVendorError(
        'EvoLink',
        created.status,
        value?.error
          ? `${value.error.code}: ${value.error.message}`
          : `Failed to generate video`,
        value?.error?.code
      );
    }

    console.log('seedance taskId', taskId);
    let attempts = 0;
    const maxAttempts = 180; // ~30 minutes at 10s interval
    // Reads of the status in a row that got no answer. EvoLink goes on
    // rendering (and billing) the task through a dropped connection, a 5xx,
    // a throttled read or a page that is not JSON, so one of those is not
    // the video failing: only a run of them ends the wait, the way the
    // uploader's status poll does.
    let misses = 0;
    while (true) {
      if (attempts++ >= maxAttempts) {
        throw new Error('Video generation timed out');
      }

      console.log('waiting for video to be ready');
      let data: any;
      try {
        const response = await fetch(
          'https://api.evolink.ai/v1/tasks/' + taskId,
          {
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${process.env.EVOLINK_API_KEY}`,
            },
            signal: AbortSignal.timeout(30000),
          }
        );
        if (response.status >= 500 || response.status === 429) {
          throw new Error(`EvoLink answered ${response.status}`);
        }
        data = await response.json();
        misses = 0;
      } catch (err) {
        if (++misses >= MAX_STATUS_MISSES) {
          throw new Error(
            `Could not read the video's status from EvoLink ${MAX_STATUS_MISSES} times in a row: ${
              (err as Error)?.message || err
            }`
          );
        }
        await timer(this.statusPollMs);
        continue;
      }

      if (data?.status === 'completed') {
        const videoUrl = data?.results || [];
        if (videoUrl.length > 0) {
          return videoUrl[0];
        }
        throw new Error('Video generation succeeded but no video URL returned');
      }

      if (data?.status !== 'pending' && data?.status !== 'processing') {
        throw new Error(
          data?.error
            ? `${data.error.code}: ${data.error.message}`
            : `Video generation failed (status ${data?.status})`
        );
      }

      await timer(this.statusPollMs);
    }
  }
}
