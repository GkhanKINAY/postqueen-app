import { Injectable } from '@nestjs/common';
import { AiVendorError } from '@gitroom/nestjs-libraries/openai/generation.error';

import pLimit from 'p-limit';
const limit = pLimit(10);

@Injectable()
export class FalService {
  async generateImageFromText(
    model: string,
    text: string,
    isVertical: boolean = false
  ): Promise<string> {
    const response = await limit(() =>
      fetch(`https://fal.run/fal-ai/${model}`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${process.env.FAL_KEY}`,
          'Content-Type': 'application/json',
        },
        // Only what ideogram/v2, the one model asked for, documents
        // (https://fal.ai/models/fal-ai/ideogram/v2/api): it expands the
        // prompt by default (enable_prompt_expansion) and answers one image.
        body: JSON.stringify({
          prompt: text,
          aspect_ratio: isVertical ? '9:16' : '16:9',
        }),
        signal: AbortSignal.timeout(300000),
      })
    );

    if (!response.ok) {
      throw new AiVendorError(
        'fal',
        response.status,
        `fal ${response.status}: ${(await response.text()).slice(0, 500)}`
      );
    }

    const { images, video } = await response.json();

    if (video) {
      return video.url;
    }

    return images[0].url as string;
  }
}
