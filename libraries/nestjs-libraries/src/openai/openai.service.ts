import { Injectable, Logger } from '@nestjs/common';
import OpenAI from 'openai';
import { shuffle } from 'lodash';
import { zodResponseFormat } from 'openai/helpers/zod';
import { z } from 'zod';
import { ImageQuality } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { CreditsService } from '@gitroom/nestjs-libraries/database/prisma/credits/credits.service';

/**
 * The model declined to write the slides. Worded so `generationError` reads
 * it as the content-policy refusal it is.
 */
class SlidesRefusal extends Error {
  constructor(refusal: string) {
    super(`The model refused this prompt under its content policy: ${refusal}`);
    this.name = 'SlidesRefusal';
  }
}

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY || 'sk-proj-',
});

// Sent as strict structured outputs (zodResponseFormat), which refuse a
// property left out of `required` and a length bound on a string
// (`maxLength`): a length is checked in code.
export const PicturePrompt = z.object({
  prompt: z.string(),
});

export const VoicePrompt = z.object({
  voice: z.string(),
});

export const ClipsPrompt = z.object({
  clips: z.array(
    z.object({
      from: z.number().describe('Number of the first line of the clip'),
      to: z.number().describe('Number of the last line of the clip'),
      title: z.string().describe('Short title of the clip'),
      content: z
        .string()
        .describe('Social media post to publish the clip with, no hashtags'),
    })
  ),
});

export const SeparatePostsPrompt = z.object({
  posts: z.array(z.string()),
});

export const SeparatePostPrompt = z.object({
  post: z.string(),
});

export const SlidesPrompt = z.object({
  slides: z
    .array(
      z.object({
        imagePrompt: z.string(),
        voiceText: z.string(),
      })
    )
    .min(3)
    .max(5)
    .describe('an array of slides'),
});

/** The three sizes gpt-image renders: square feeds, portrait stories, landscape links. */
export type ImageOrientation = 'square' | 'portrait' | 'landscape';

export interface OpenAiUsage {
  id: string;
  model?: string;
  /** The whole prompt, the cached part included. */
  inputTokens: number;
  /** The part of the prompt OpenAI served from its cache. */
  cachedInputTokens: number;
  outputTokens: number;
}

/**
 * What a finished OpenAI call used, from its body or from the stream event
 * that carries it: a Responses API `response.completed` (the usage is on
 * `response`), or the last chat completions chunk. Anything else, including
 * the Responses events sent before the end (`usage: null`), is nothing.
 */
export const openAiUsage = (payload: any): OpenAiUsage | null => {
  const body = payload?.response ?? payload;
  const usage = body?.usage;
  if (!usage || typeof body?.id !== 'string') {
    return null;
  }
  const inputTokens = usage.input_tokens ?? usage.prompt_tokens;
  const outputTokens = usage.output_tokens ?? usage.completion_tokens;
  if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number') {
    return null;
  }
  // The Responses API and chat completions name the cached part differently.
  const cached =
    usage.input_tokens_details?.cached_tokens ??
    usage.prompt_tokens_details?.cached_tokens;
  return {
    id: body.id,
    model: body.model,
    inputTokens,
    cachedInputTokens: typeof cached === 'number' ? cached : 0,
    outputTokens,
  };
};

// A streamed chat completion only reports its usage when asked to, as one
// last chunk with no choices. The Responses API always does.
const withStreamUsage = (url: string, init?: RequestInit) => {
  if (!url.endsWith('/chat/completions') || typeof init?.body !== 'string') {
    return init;
  }
  try {
    const body = JSON.parse(init.body);
    if (!body?.stream) {
      return init;
    }
    return {
      ...init,
      body: JSON.stringify({
        ...body,
        stream_options: { ...body.stream_options, include_usage: true },
      }),
    };
  } catch {
    return init;
  }
};

// Passes the stream through untouched and reads its `data:` lines on the
// side, across chunk boundaries.
const usageTap = (report: (usage: OpenAiUsage) => void) => {
  const decoder = new TextDecoder();
  let buffer = '';
  const read = (line: string) => {
    const data = line.startsWith('data:') ? line.slice(5).trim() : '';
    if (!data || data === '[DONE]') {
      return;
    }
    try {
      const usage = openAiUsage(JSON.parse(data));
      if (usage) {
        report(usage);
      }
    } catch {
      /** not JSON, not ours **/
    }
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      lines.forEach(read);
    },
    flush() {
      read(buffer + decoder.decode());
    },
  });
};

/**
 * A `fetch` for the OpenAI SDK that hands `report` the usage of every call
 * that completes, streamed or not. The answer passes through as it came; a
 * streamed chat completion only gains the usage chunk it now asks for, one
 * with no choices, which the SDK and CopilotKit's adapter both skip.
 */
export const meteredFetch =
  (
    report: (usage: OpenAiUsage) => void,
    base: typeof fetch = fetch
  ): typeof fetch =>
  async (input, init) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
        ? input.href
        : input.url;
    const response = await base(input, withStreamUsage(url, init));
    if (!response.ok || !response.body) {
      return response;
    }
    const type = response.headers.get('content-type') || '';
    if (type.includes('text/event-stream')) {
      return new Response(response.body.pipeThrough(usageTap(report)), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    if (type.includes('application/json')) {
      response
        .clone()
        .json()
        .then((payload) => {
          const usage = openAiUsage(payload);
          if (usage) {
            report(usage);
          }
        })
        .catch(() => undefined);
    }
    return response;
  };

@Injectable()
export class OpenaiService {
  private readonly logger = new Logger(OpenaiService.name);

  constructor(private _creditsService: CreditsService) {}

  /**
   * An OpenAI client whose every call is charged to the organization by the
   * tokens it used, keyed by the response id so a call is charged once. For a
   * caller that runs the SDK itself, such as a CopilotKit adapter.
   */
  meteredClient(organizationId: string, action: string) {
    return new OpenAI({
      apiKey: process.env.OPENAI_API_KEY || 'sk-proj-',
      fetch: meteredFetch((usage) => {
        this._creditsService
          .chargeLlm(organizationId, {
            key: `llm:${usage.id}`,
            model: usage.model,
            inputTokens: usage.inputTokens,
            cachedInputTokens: usage.cachedInputTokens,
            outputTokens: usage.outputTokens,
            action,
          })
          .catch((err) =>
            this.logger.error(
              `Could not charge ${usage.id} to ${organizationId}: ${err}`
            )
          );
      }),
    });
  }

  // The model answers with line numbers and not times, so a clip can only
  // start and end where the transcript really has a boundary
  async pickClips(
    title: string,
    language: string,
    segments: { start: number; end: number; text: string }[],
    maxClips: number
  ) {
    const { clips } = (
      await openai.chat.completions.parse(
        {
          model: 'gpt-6.2-sol',
          // a fixed price pays for every call in this service (clips, an
          // image, a video, a thread split), so their reasoning is low;
          // generatePosts and extractWebsiteText have no caller
          reasoning_effort: 'low',
          messages: [
            {
              role: 'system',
              content: `You are an assistant that takes the transcript of a video and picks the parts that will work best as short vertical clips for social media.
Every line of the transcript is "number [start seconds - end seconds] text".
Pick up to ${maxClips} clips, best first. A clip is a range of consecutive lines that starts with a hook, makes one complete point and is understandable without the rest of the video.
The length of a clip is the end of its last line minus the start of its first line: it must be between 20 and 90 seconds, never longer, so check the numbers before answering.
Clips must not overlap. Write the title and the post in this language, whatever the language of these instructions: ${language}.`,
            },
            {
              role: 'user',
              content: `title: ${title}\n\n${segments
                .map(
                  (p, index) =>
                    `${index} [${p.start.toFixed(1)} - ${p.end.toFixed(1)}] ${
                      p.text
                    }`
                )
                .join('\n')}`,
            },
          ],
          response_format: zodResponseFormat(ClipsPrompt, 'clipsPrompt'),
        },
        // shorter than the activity: an attempt that was given up on must not
        // still be running, and storing clips, when its retry gets there
        { timeout: 8 * 60 * 1000, maxRetries: 0 }
      )
    ).choices[0].message.parsed || { clips: [] };

    return clips;
  }

  async generateImage(
    prompt: string,
    orientation: ImageOrientation = 'square',
    quality?: ImageQuality,
    // For a caller with a deadline of its own, as `pickClips` has.
    request?: { timeout: number; maxRetries: number }
  ) {
    // gpt-image models always return base64 (b64_json) and do not accept the
    // `response_format` parameter, unlike the deprecated dall-e-3. Left out,
    // the quality is the model's own choice, which is only right where the
    // image is not charged for (see MediaService.generateImage).
    // OpenAI shuts chatgpt-image-latest down on 2026-12-01. Flare rather than
    // Sunburst: the same price and the same tokens an image, made in half the
    // time (a medium portrait took 10 s against 18 s, measured 2026-10-22),
    // and Sunburst's edge is editing, which nothing here does.
    const generate = (
      await openai.images.generate(
        {
          prompt,
          model: 'gpt-image-2.5-flare',
          ...(quality ? { quality } : {}),
          size:
            orientation === 'portrait'
              ? '1024x1536'
              : orientation === 'landscape'
              ? '1536x1024'
              : '1024x1024',
        },
        request
      )
    ).data[0];

    if (!generate?.b64_json) {
      throw new Error('Image generation returned no image data');
    }

    return generate.b64_json;
  }

  async generatePromptForPicture(prompt: string) {
    return (
      (
        await openai.chat.completions.parse({
          model: 'gpt-6.2-sol',
          reasoning_effort: 'low',
          messages: [
            {
              role: 'system',
              content: `You are an assistant that take a description and style and generate a prompt that will be used later to generate images, make it a very long and descriptive explanation, and write a lot of things for the renderer like, if it${"'"}s realistic describe the camera`,
            },
            {
              role: 'user',
              content: `prompt: ${prompt}`,
            },
          ],
          response_format: zodResponseFormat(PicturePrompt, 'picturePrompt'),
        })
      ).choices[0].message.parsed?.prompt || ''
    );
  }

  async generateVoiceFromText(prompt: string) {
    return (
      (
        await openai.chat.completions.parse({
          model: 'gpt-6.2-sol',
          reasoning_effort: 'low',
          messages: [
            {
              role: 'system',
              content: `You are an assistant that takes a social media post and convert it to a normal human voice, to be later added to a character, when a person talk they don\'t use "-", and sometimes they add pause with "..." to make it sounds more natural, make sure you use a lot of pauses and make it sound like a real person`,
            },
            {
              role: 'user',
              content: `prompt: ${prompt}`,
            },
          ],
          response_format: zodResponseFormat(VoicePrompt, 'voice'),
        })
      ).choices[0].message.parsed?.voice || ''
    );
  }

  async generatePosts(content: string) {
    // gpt-6 models do not accept the `n` parameter, so each of the 5
    // variations of a prompt is its own request
    const posts = (
      await Promise.all(
        [
          'Generate a Twitter post from the content without emojis in the following JSON format: { "post": string } put it in an array with one element',
          'Generate a thread for social media in the following JSON format: Array<{ "post": string }> without emojis',
        ].flatMap((prompt) =>
          [...new Array(5)].map(() =>
            openai.chat.completions.create({
              messages: [
                {
                  role: 'assistant',
                  content: prompt,
                },
                {
                  role: 'user',
                  content: content!,
                },
              ],
              temperature: 1,
              model: 'gpt-6.2-sol',
            })
          )
        )
      )
    ).flatMap((p) => p.choices);

    return shuffle(
      posts.map((choice) => {
        const { content } = choice.message;
        const start = content?.indexOf('[')!;
        const end = content?.lastIndexOf(']')!;
        try {
          return JSON.parse(
            '[' +
              content
                ?.slice(start + 1, end)
                .replace(/\n/g, ' ')
                .replace(/ {2,}/g, ' ') +
              ']'
          );
        } catch (e) {
          return [];
        }
      })
    );
  }
  async extractWebsiteText(content: string) {
    const websiteContent = await openai.chat.completions.create({
      messages: [
        {
          role: 'assistant',
          content:
            'You take a full website text, and extract only the article content',
        },
        {
          role: 'user',
          content,
        },
      ],
      model: 'gpt-6.2-sol',
    });

    const { content: articleContent } = websiteContent.choices[0].message;

    return this.generatePosts(articleContent!);
  }

  async separatePosts(content: string, len: number) {
    // At low effort gpt-6.2-sol now and then answers an empty list instead of
    // a thread, most often when the parts cannot all reach a minimum length,
    // so the prompt asks for parts as full as the context allows rather than
    // a minimum it cannot always meet, and an empty answer is asked once
    // more. A second empty answer throws, so the credits go back.
    let posts: string[] = [];
    for (let attempt = 0; attempt < 2 && !posts.length; attempt++) {
      posts =
        (
          await openai.chat.completions.parse({
            model: 'gpt-6.2-sol',
            // at the default effort the model spends around 40 seconds checking
            // the lengths, low keeps them right in about a third of the time
            reasoning_effort: 'low',
            messages: [
              {
                role: 'system',
                content: `You are an assistant that take a social media post and break it to a thread, each post must be maximum ${len} characters and as close to ${len} characters as the context allows, keeping the exact wording and break lines, however make sure you split posts based on context. Always return at least one post`,
              },
              {
                role: 'user',
                content: content,
              },
            ],
            response_format: zodResponseFormat(
              SeparatePostsPrompt,
              'separatePosts'
            ),
          })
        ).choices[0].message.parsed?.posts || [];
    }

    if (!posts.length) {
      throw new Error('The post could not be split into a thread');
    }

    return {
      posts: await Promise.all(
        posts.map(async (post: any) => {
          if (post.length <= len) {
            return post;
          }

          let retries = 4;
          while (retries) {
            try {
              const shrunk =
                (
                  await openai.chat.completions.parse({
                    model: 'gpt-6.2-sol',
                    reasoning_effort: 'low',
                    messages: [
                      {
                        role: 'system',
                        content: `You are an assistant that take a social media post and shrink it to be maximum ${len} characters, keeping the exact wording and break lines`,
                      },
                      {
                        role: 'user',
                        content: post,
                      },
                    ],
                    response_format: zodResponseFormat(
                      SeparatePostPrompt,
                      'separatePost'
                    ),
                  })
                ).choices[0].message.parsed?.post || '';
              // the length the schema's .max() used to check, which strict
              // structured outputs refuse: a part still too long is asked
              // again
              if (shrunk.length > len) {
                throw new Error('Still too long');
              }
              return shrunk;
            } catch (e) {
              retries--;
            }
          }

          return post;
        })
      ),
    };
  }

  /**
   * The slides of an Image Text Slides video. Tried up to three times, but
   * only for what another try can change: a request OpenAI refused (a 4xx,
   * which the SDK has already retried where that helps) or a prompt the
   * model declined is the same prompt the next time. The last error is
   * thrown, so the person reads OpenAI's reason (a safety refusal is mapped
   * by `generationError`) instead of "no slides".
   */
  async generateSlidesFromText(text: string) {
    let lastError: unknown;
    for (let i = 0; i < 3; i++) {
      try {
        const message = `You are an assistant that takes a text and break it into slides, each slide should have an image prompt and voice text to be later used to generate a video and voice, image prompt should capture the essence of the slide and also have a back dark gradient on top, image prompt should not contain text in the picture, generate between 3-5 slides maximum`;
        const answer = (
          await openai.chat.completions.parse({
            model: 'gpt-6.2-sol',
            reasoning_effort: 'low',
            messages: [
              {
                role: 'system',
                content: message,
              },
              {
                role: 'user',
                content: text,
              },
            ],
            response_format: zodResponseFormat(SlidesPrompt, 'slides'),
          })
        ).choices[0].message;
        if (answer.refusal) {
          throw new SlidesRefusal(answer.refusal);
        }

        return answer.parsed?.slides || [];
      } catch (err) {
        lastError = err;
        if (
          err instanceof SlidesRefusal ||
          (err instanceof OpenAI.APIError &&
            typeof err.status === 'number' &&
            err.status >= 400 &&
            err.status < 500)
        ) {
          break;
        }
      }
    }

    throw lastError;
  }
}
