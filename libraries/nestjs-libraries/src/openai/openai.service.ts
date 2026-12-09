import { Injectable } from '@nestjs/common';
import OpenAI from 'openai';
import { shuffle } from 'lodash';
import pLimit from 'p-limit';
import { zodResponseFormat } from 'openai/helpers/zod';
import { z } from 'zod';
import { ImageQuality } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { createHash } from 'crypto';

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

/**
 * Who a request is for, as OpenAI asks every request to say so that it can
 * act on the one account misusing PostQueen rather than on PostQueen's key:
 * a stable id per end user, hashed so nothing personal is sent, at most 128
 * characters. Chat completions, Responses and Images take it as
 * `safety_identifier`
 * (https://developers.openai.com/api/docs/guides/safety-best-practices#safety-identifiers).
 * The organization stands for the user: it is the account that pays and
 * posts, and every AI call here is made for one.
 */
export const safetyIdentifier = (organizationId: string) =>
  createHash('sha256').update(organizationId).digest('hex');

const forOrganization = (organizationId?: string) =>
  organizationId ? { safety_identifier: safetyIdentifier(organizationId) } : {};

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

/**
 * One fixed price pays for a whole thread split, so the shrinking it may need
 * is held to a budget: a model that answers twenty parts too long must not
 * turn one charge into eighty calls. Parts are shrunk a few at a time, and a
 * part still too long once the budget is spent is kept as it is, as one is
 * after its own tries.
 */
const SHRINK_CALLS = 10;
const SHRINK_TRIES = 4;
const SHRINK_AT_ONCE = 3;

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

export const WordProblemAnswer = z.object({
  answer: z.number().nullable(),
});

/**
 * The number an arithmetic word problem asks for, the problem written to be
 * hard for a script to read (mixed case, stray symbols, broken words), as a
 * platform asks an automated account to answer before it shows what the
 * account posted. A few hundred tokens, so nobody is charged for it.
 * Undefined when the model finds no problem to answer.
 */
export const solveWordProblem = async (
  problem: string,
  organizationId?: string
): Promise<number | undefined> => {
  const { answer } =
    (
      await openai.chat.completions.parse(
        {
          model: 'gpt-6.2-sol',
          // A wrong answer counts against the account, so the model is given
          // room to read the problem rather than the lowest effort.
          reasoning_effort: 'medium',
          messages: [
            {
              role: 'system',
              content:
                'The text is a short arithmetic word problem with two numbers and one operation (+, -, *, /), disguised with mixed case, stray symbols and words split apart. Read it as plain words, work out the result and answer only that number. Answer null if the text holds no such problem.',
            },
            {
              role: 'user',
              content: problem.slice(0, 2000),
            },
          ],
          response_format: zodResponseFormat(
            WordProblemAnswer,
            'wordProblemAnswer'
          ),
          ...forOrganization(organizationId),
        },
        { timeout: 60 * 1000, maxRetries: 1 }
      )
    ).choices[0].message.parsed || {};
  return typeof answer === 'number' && Number.isFinite(answer)
    ? answer
    : undefined;
};

/** The three sizes gpt-image renders: square feeds, portrait stories, landscape links. */
export type ImageOrientation = 'square' | 'portrait' | 'landscape';

@Injectable()
export class OpenaiService {
  // The model answers with line numbers and not times, so a clip can only
  // start and end where the transcript really has a boundary
  async pickClips(
    title: string,
    language: string,
    segments: { start: number; end: number; text: string }[],
    maxClips: number,
    organizationId?: string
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
          ...forOrganization(organizationId),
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
    request?: { timeout: number; maxRetries: number },
    organizationId?: string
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
          // The Images API takes it as well; openai 7.4's types only know
          // the `user` it replaces.
          ...forOrganization(organizationId),
        } as OpenAI.Images.ImageGenerateParamsNonStreaming,
        request
      )
    ).data[0];

    if (!generate?.b64_json) {
      throw new Error('Image generation returned no image data');
    }

    return generate.b64_json;
  }

  async generatePromptForPicture(prompt: string, organizationId?: string) {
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
          ...forOrganization(organizationId),
        })
      ).choices[0].message.parsed?.prompt || ''
    );
  }

  async generateVoiceFromText(prompt: string, organizationId?: string) {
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
          ...forOrganization(organizationId),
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

  async separatePosts(content: string, len: number, organizationId?: string) {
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
            ...forOrganization(organizationId),
          })
        ).choices[0].message.parsed?.posts || [];
    }

    if (!posts.length) {
      throw new Error('The post could not be split into a thread');
    }

    let budget = SHRINK_CALLS;
    const shrinking = pLimit(SHRINK_AT_ONCE);
    return {
      posts: await Promise.all(
        posts.map((post: any) =>
          shrinking(async () => {
            if (post.length <= len) {
              return post;
            }

            let retries = SHRINK_TRIES;
            while (retries && budget > 0) {
              budget--;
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
                      ...forOrganization(organizationId),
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
        )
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
  async generateSlidesFromText(text: string, organizationId?: string) {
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
            ...forOrganization(organizationId),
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
