import { HttpException, Injectable } from '@nestjs/common';
import { AutopostRepository } from '@gitroom/nestjs-libraries/database/prisma/autopost/autopost.repository';
import { AutopostDto } from '@gitroom/nestjs-libraries/dtos/autopost/autopost.dto';
import dayjs from 'dayjs';
import { END, START, StateGraph } from '@langchain/langgraph';
import { AutoPost, Integration, Organization } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { BaseMessage } from '@langchain/core/messages';
import striptags from 'striptags';
import { ChatOpenAI } from '@langchain/openai';
import { JSDOM } from 'jsdom';
import { z } from 'zod';
import { ChatPromptTemplate } from '@langchain/core/prompts';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import Parser from 'rss-parser';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import {
  AI_FIXED_CREDIT_COSTS_PROPOSAL,
  pricing,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { CreditsService } from '@gitroom/nestjs-libraries/database/prisma/credits/credits.service';
import {
  OpenaiService,
  safetyIdentifier,
} from '@gitroom/nestjs-libraries/openai/openai.service';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { createHash } from 'crypto';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import { TemporalService } from 'nestjs-temporal-core';
import { TypedSearchAttributes } from '@temporalio/common';
import {
  organizationId,
} from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { getValidationSchemas } from '@gitroom/nestjs-libraries/chat/validation.schemas.helper';
const parser = new Parser();

// The most one fetch below reads, a feed or the page an item links to. A
// body was read whole before, however long it ran.
export const MAX_FETCH_BYTES = 10 * 1024 * 1024;

interface WorkflowChannelsState {
  messages: BaseMessage[];
  integrations: Integration[];
  body: AutoPost;
  description: string;
  image: string;
  id: string;
  /** This item's charges; `:text` and `:picture` are added to it. */
  creditKey: string;
  /** The balance could not pay for the rule's AI: a draft with the feed's text. */
  short: boolean;
  load: {
    date: string;
    url: string;
    description: string;
  };
}

// One model per organization, which OpenAI is told the call is for
// (`safetyIdentifier`): @langchain/openai sends that field only as a model
// kwarg.
const model = (organizationId: string) =>
  new ChatOpenAI({
    apiKey: process.env.OPENAI_API_KEY || 'sk-proj-',
    model: 'gpt-6.2-sol',
    // A fixed price pays for these calls (`autopostText`, `autopostPicture`),
    // so their reasoning is kept low. Sent as a model kwarg: @langchain/openai
    // only sends its own `reasoning` option to the o-series and gpt-5 models it
    // knows by name.
    modelKwargs: {
      reasoning_effort: 'low',
      safety_identifier: safetyIdentifier(organizationId),
    },
  });

// Sent as strict structured outputs (see agent.graph.service.ts).
export const generateContent = z.object({
  socialMediaPostContent: z
    .string()
    .describe('Content for social media posts max 120 chars'),
});

// A feed item, or the page it links to, is read up to here. Plenty for a
// 100-character post or a picture prompt, and it keeps what the model reads,
// and the fixed price of the call, within bounds.
const MAX_SOURCE_TEXT = 8000;

export const dallePrompt = z.object({
  generatedTextToBeSentToDallE: z
    .string()
    .describe('Generated prompt from description to be sent to DallE'),
});

@Injectable()
export class AutopostService {
  private storage = UploadFactory.createStorage();
  constructor(
    private _autopostsRepository: AutopostRepository,
    private _temporalService: TemporalService,
    private _integrationService: IntegrationService,
    private _postsService: PostsService,
    private _notificationService: NotificationService,
    private _creditsService: CreditsService,
    private _openaiService: OpenaiService,
    private _integrationManager: IntegrationManager,
    private _mediaService: MediaService
  ) {}

  async stopAll(org: string) {
    const getAll = (await this.getAutoposts(org)).filter((f) => f.active);
    for (const autopost of getAll) {
      // Straight to setActive: this only ever switches rules off, and off is
      // exactly the direction that must never require a subscription.
      await this.setActive(org, autopost.id, false);
    }
  }

  getAutoposts(orgId: string) {
    return this._autopostsRepository.getAutoposts(orgId);
  }

  async createAutopost(orgId: string, body: AutopostDto, id?: string) {
    const data = await this._autopostsRepository.createAutopost(
      orgId,
      body,
      id
    );

    await this.processCron(body.active, orgId, data.id);

    return data;
  }

  async changeActive(org: Organization, id: string, active: boolean) {
    // Switching a rule *off* must never need a subscription — that is the whole
    // reason the route carries no policy decorator. Switching one *on* is a
    // different act: it starts an hourly Temporal workflow. The route was left
    // open on the reasoning that only a paid tier could have created the rule
    // and a lapsed org "cannot reach Settings", but the endpoint is reachable
    // with nothing more than a session, so a lapsed org could keep an hourly
    // workflow running on a free account. Guarded here rather than by decorator
    // because the decorator cannot see which direction is being asked for.
    if (active) {
      // Self-host without Stripe: every feature via the top sellable tier,
      // whatever Subscription row is left. Same test as the rest of billing.
      const tier = !isBillingEnabled()
        ? 'ULTIMATE'
        : // @ts-ignore
          org?.subscription?.subscriptionTier || 'FREE';

      if (!pricing[tier].autoPost) {
        throw new HttpException(
          'The organization plan does not include autopost',
          400
        );
      }
    }

    return this.setActive(org.id, id, active);
  }

  private async setActive(orgId: string, id: string, active: boolean) {
    const data = await this._autopostsRepository.changeActive(
      orgId,
      id,
      active
    );
    await this.processCron(active, orgId, id);
    return data;
  }

  async processCron(active: boolean, orgId: string, id: string) {
    if (active) {
      try {
        // await, not a bare return: without it the rejection escapes the catch
        // below and surfaces as a 500 at the caller, after the row was already
        // written. TERMINATE_EXISTING because an active rule always has a
        // running `autopost-${id}` — re-saving one used to fail every time with
        // WorkflowExecutionAlreadyStarted. Every other workflow.start in this
        // repo sets a conflict policy.
        return await this._temporalService.client
          .getRawClient()
          ?.workflow.start('autoPostWorkflowV2', {
            workflowId: `autopost-${id}`,
            taskQueue: 'main',
            workflowIdConflictPolicy: 'TERMINATE_EXISTING',
            args: [{ id, immediately: true }],
            typedSearchAttributes: new TypedSearchAttributes([
              {
                key: organizationId,
                value: orgId,
              },
            ]),
          });
      } catch (err) {
        // Starting failed; do NOT fall through to the terminate branch below —
        // that would take down the workflow this call was trying to bring up.
        // The row is already written as active, so the rule looks on while
        // nothing polls it; leave a trace rather than failing the request or
        // switching the rule off behind the user's back on a Temporal blip.
        console.error(`[autopost] could not start workflow for ${id}`, err);
        return false;
      }
    }

    try {
      return await this._temporalService.terminateWorkflow(`autopost-${id}`);
    } catch (err) {
      return false;
    }
  }

  // PUT goes through here so an id that does not resolve 404s instead of
  // upserting a new rule past the quota policy POST carries.
  async updateAutopost(orgId: string, body: AutopostDto, id: string) {
    await this._autopostsRepository.assertAutopostExists(orgId, id);
    return this.createAutopost(orgId, body, id);
  }

  async deleteAutopost(orgId: string, id: string) {
    const data = await this._autopostsRepository.deleteAutopost(orgId, id);
    await this.processCron(false, orgId, id);
    return data;
  }

  // Every autopost fetch goes through the SSRF-safe dispatcher, which checks
  // the address of each connection, redirects included. rss-parser's own
  // client followed a redirect wherever it pointed, and the feed item's link
  // was fetched with no check at all, so a feed could hand the AI the reply of
  // a container on this host's network to publish.
  private async fetchPublicText(url: string, headers?: Record<string, string>) {
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('Only http(s) URLs are fetched');
    }
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(60000),
      // @ts-ignore — undici option, not in lib.dom fetch types
      dispatcher: getSsrfSafeDispatcher(),
    });
    if (!response.ok) {
      throw new Error(`Status code ${response.status}`);
    }
    // Decode with the charset the server names, as rss-parser did; a feed in
    // ISO-8859-1 read as UTF-8 turns every accented letter into U+FFFD.
    const charset = response.headers
      .get('content-type')
      ?.match(/charset=["']?([\w-]+)/i)?.[1];
    const bytes = await this.readCapped(response);
    try {
      return new TextDecoder(charset || 'utf-8').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }

  // The body up to MAX_FETCH_BYTES, refused past it whether the server said
  // so up front or not, as downloadToFile does for an upload.
  private async readCapped(response: Response) {
    const declared = Number(response.headers.get('content-length'));
    if (declared > MAX_FETCH_BYTES) {
      // Let go of the connection instead of leaving the body unread
      await response.body?.cancel().catch(() => undefined);
      throw new Error('The response is larger than an autopost reads');
    }
    if (!response.body) {
      return new Uint8Array();
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return Buffer.concat(chunks);
      }
      received += value.byteLength;
      if (received > MAX_FETCH_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('The response is larger than an autopost reads');
      }
      chunks.push(value);
    }
  }

  async loadXML(url: string) {
    try {
      const { items } = await parser.parseString(
        await this.fetchPublicText(url, {
          'User-Agent': 'rss-parser',
          Accept: 'application/rss+xml',
        })
      );
      const findLast = items.reduce(
        (all: any, current: any) => {
          if (dayjs(current.pubDate).isAfter(all.pubDate)) {
            return current;
          }
          return all;
        },
        { pubDate: dayjs().subtract(100, 'years') }
      );

      // The reduce seed carries no `link`, so an empty feed — or a newest item
      // with no <link> — used to answer success with `url: undefined`. That
      // slipped past the `load.url === lastUrl` gate, published a post whose
      // body was the literal "undefined", and then never advanced lastUrl
      // (Prisma reads undefined as "leave this column alone"), so it republished
      // the same garbage every hour.
      if (!findLast?.link) {
        return { success: false };
      }

      return {
        success: true,
        date: findLast.pubDate,
        url: findLast.link,
        description: striptags(
          findLast?.['content:encoded'] ||
            findLast?.content ||
            findLast?.description ||
            ''
        )
          .replace(/\n/g, ' ')
          .trim(),
      };
    } catch (err) {
      /** sent **/
    }

    return { success: false };
  }

  static state = () =>
    new StateGraph<WorkflowChannelsState>({
      channels: {
        messages: {
          reducer: (currentState, updateValue) =>
            currentState.concat(updateValue),
          default: () => [],
        },
        body: null,
        description: null,
        load: null,
        image: null,
        integrations: null,
        id: null,
        creditKey: null,
        short: null,
      },
    });

  private isShort(err: unknown) {
    return err instanceof HttpException && err.getStatus() === 402;
  }

  // The defaults a provider's settings DTO declares in its schema, the one an
  // agent is shown, where it declares any: X's "Who can reply" is everyone,
  // as the composer's form starts it. A post built here never goes through
  // the form, so a required setting left out failed validation.
  private settingsDefaults(
    schemas: ReturnType<typeof getValidationSchemas>,
    identifier: string
  ): Record<string, unknown> {
    const dto = this._integrationManager.getSocialIntegration(identifier)?.dto;
    const properties: Record<string, any> =
      (dto && (schemas[dto.name] as any)?.properties) || {};
    return Object.fromEntries(
      Object.entries(properties)
        .filter(([, property]) => property && 'default' in property)
        .map(([key, property]) => [key, property.default])
    );
  }

  // Hands back what one claim of an item paid for its AI. A refund that
  // cannot be written is logged: the item goes on either way.
  private async refundClaim(organizationId: string, creditKey: string) {
    for (const part of ['text', 'picture']) {
      await this._creditsService
        .refund(organizationId, `${creditKey}:${part}`)
        .catch((err) =>
          console.error(
            `[autopost] could not refund ${creditKey}:${part}`,
            err
          )
        );
    }
  }

  /**
   * Whether the balance cannot pay for what the rule asks of the AI for one
   * item, checked before anything is made so a short balance spends nothing.
   */
  private async creditsShort(autopost: AutoPost) {
    const costs =
      AI_FIXED_CREDIT_COSTS_PROPOSAL[
        await this._creditsService.creditPricing(autopost.organizationId)
      ];
    const amount =
      (autopost.generateContent ? costs.autopostText : 0) +
      (autopost.addPicture ? costs.autopostPicture : 0);
    if (!amount) {
      return false;
    }
    try {
      await this._creditsService.assertAvailable(
        autopost.organizationId,
        amount
      );
      return false;
    } catch (err) {
      if (this.isShort(err)) {
        return true;
      }
      throw err;
    }
  }

  async loadUrl(url: string) {
    try {
      const loadDom = new JSDOM(await this.fetchPublicText(url));
      loadDom.window.document
        .querySelectorAll('script')
        .forEach((s) => s.remove());
      loadDom.window.document
        .querySelectorAll('style')
        .forEach((s) => s.remove());
      // remove all html, script and styles
      return striptags(loadDom.window.document.body.innerHTML);
    } catch (err) {
      return '';
    }
  }

  async generateDescription(state: WorkflowChannelsState) {
    if (!state.body.generateContent) {
      // `content` is nullable in the schema and @IsOptional in the DTO, so an
      // API-created rule can hold null — schedulePost then does .replace() on it.
      return { ...state, description: state.body.content || '' };
    }

    const description = (
      state.load.description || (await this.loadUrl(state.load.url))
    ).slice(0, MAX_SOURCE_TEXT);
    if (!description) {
      return {
        ...state,
        description: '',
      };
    }
    if (state.short) {
      return { ...state, description };
    }

    try {
      const socialMediaPostContent = await this._creditsService.withCredits(
        state.body.organizationId,
        {
          key: `${state.creditKey}:text`,
          amount:
            AI_FIXED_CREDIT_COSTS_PROPOSAL[
              await this._creditsService.creditPricing(
                state.body.organizationId
              )
            ].autopostText,
          action: 'autopost',
        },
        () => this.writeDescription(description, state.body.organizationId)
      );

      return {
        ...state,
        description: socialMediaPostContent,
      };
    } catch (err) {
      // No API key, rate limit, model error — fall back to the feed's own text
      // rather than throwing. A throw here skips update-url, so lastUrl never
      // advances and the same item is retried every hour forever. The charge
      // went back with the failure; a balance that ran short on the way makes
      // the post a draft.
      return { ...state, description, short: this.isShort(err) };
    }
  }

  private async writeDescription(description: string, organizationId: string) {
    const structuredOutput =
      model(organizationId).withStructuredOutput(generateContent);
    const { socialMediaPostContent } = await ChatPromptTemplate.fromTemplate(
      `
        You are an assistant that gets raw 'description' of a content and generate a social media post content.
        Rules:
        - Maximum 100 chars
        - Try to make it a short as possible to fit any social media
        - Add line breaks between sentences (\\n)
        - Don't add hashtags
        - Add emojis when needed

        'description':
        {content}
      `
    )
      .pipe(structuredOutput)
      .invoke({
        content: description,
      });
    return socialMediaPostContent;
  }

  async generatePicture(state: WorkflowChannelsState) {
    if (state.short) {
      return { ...state, image: undefined };
    }
    try {
      const { image, fileSize } = await this._creditsService.withCredits(
        state.body.organizationId,
        {
          key: `${state.creditKey}:picture`,
          amount:
            AI_FIXED_CREDIT_COSTS_PROPOSAL[
              await this._creditsService.creditPricing(
                state.body.organizationId
              )
            ].autopostPicture,
          action: 'autopost_image',
        },
        async () => {
          const structuredOutput = model(
            state.body.organizationId
          ).withStructuredOutput(dallePrompt);
          const { generatedTextToBeSentToDallE } =
            await ChatPromptTemplate.fromTemplate(
              `
        You are an assistant that gets description and generate a prompt that will be sent to DallE to generate pictures.

        content:
        {content}
      `
            )
              .pipe(structuredOutput)
              .invoke({
                content: (state.load.description || state.description).slice(
                  0,
                  MAX_SOURCE_TEXT
                ),
              });

          // dall-e-3, which this used, was shut down on 2026-05-12. A gpt-image
          // model answers with base64 only, so the picture is stored here and
          // the post carries its address. Priced as a medium square image.
          // Bounded well inside the activity's ten minutes: an attempt given
          // up on must not still be running, and claiming the item, when its
          // retry gets there, or the item goes out twice.
          const generated = await this._openaiService.generateImage(
            generatedTextToBeSentToDallE,
            'square',
            isBillingEnabled() ? 'medium' : undefined,
            { timeout: 3 * 60 * 1000, maxRetries: 0 },
            state.body.organizationId
          );
          return {
            image: await this.storage.uploadSimple(
              'data:image/png;base64,' + generated
            ),
            // Stored as the model's bytes, so their count is the file's size.
            fileSize: Buffer.byteLength(generated, 'base64'),
          };
        }
      );

      // In the media library, marked as made with AI, as the generator's
      // pictures are: the post then names a media row (createPost matches it
      // by path), and a network that takes the label on the server
      // (`aiLabelAutoApply`) gets it. A row that cannot be written costs the
      // label, never the picture.
      await this._mediaService
        .saveGeneratedFile(
          state.body.organizationId,
          image.split('/').pop()!,
          image,
          fileSize
        )
        .catch((err) =>
          console.error(
            `[autopost] could not add the picture to the media library`,
            err
          )
        );

      return { ...state, image };
    } catch (err) {
      // A picture is a nice-to-have; losing it must not cost the post. Throwing
      // here skips update-url, so lastUrl never advances and the same item is
      // retried every hour forever. A balance that ran short on the way is no
      // different: the text is written and paid for, so the post goes out
      // without a picture.
      return { ...state, image: undefined };
    }
  }

  async schedulePost(state: WorkflowChannelsState) {
    const orgId = state.integrations[0].organizationId;
    // A post whose AI the balance could not pay for is kept for the person
    // to finish, never published.
    const autoPublish = state.body.autoPublish && !state.short;

    const content =
      (state.description || '').replace(/\n/g, '\n\n') + '\n\n' + state.load.url;
    const image = !state.image
      ? []
      : [
          {
            id: makeId(10),
            name: makeId(10),
            path: state.image,
            organizationId: orgId,
          },
        ];

    const schemas = getValidationSchemas();
    const posts = state.integrations.map((i) => ({
      settings: {
        ...this.settingsDefaults(schemas, i.providerIdentifier),
        __type: i.providerIdentifier as any,
        title: '',
        tags: [],
        subreddit: [],
      },
      group: makeId(10),
      integration: { id: i.id },
      value: [{ id: makeId(10), delay: 0, content, image }],
    }));

    // The composer never reaches createPost without validatePosts first
    // (posts.controller.ts refuses anything non-draft that fails), but this
    // path calls createPost directly. The settings above are the draft stub
    // and the defaults the form fills in by itself, never what a person picks:
    // lemmy wants a community, youtube a title and privacy, pinterest a board.
    // Publishing that unattended fails at the provider, so only channels that
    // actually validate get queued; the rest still become drafts the user can
    // finish by hand.
    // Validated one channel at a time. validatePosts is a Promise.all that
    // throws on the first integration it cannot load, so a single bad channel
    // used to take every healthy one down to draft with it. Per-channel, a
    // failure costs only that channel.
    //
    // Draft mode never publishes, so nothing here applies to it — and some
    // providers do media I/O inside checkValidity, so running it for a result
    // that is thrown away costs a request per channel every hour.
    const validate = async (p: (typeof posts)[number]) => {
      try {
        return await this._postsService.validatePosts(orgId, [p] as any);
      } catch (err) {
        return [];
      }
    };
    const passes = (v: Awaited<ReturnType<typeof validate>>[number]) =>
      v.valid && v.errors === true && !v.tooLong && !v.emptyContent;
    // The picture is a nice-to-have here as well: a channel that refuses it
    // (a network that publishes text only) is checked once more without it,
    // and publishes the text alone when that passes.
    const verdicts = !autoPublish
      ? []
      : (
          await Promise.all(
            posts.map(async (p, index) => {
              const verdict = await validate(p);
              if (!image.length || verdict.some(passes)) {
                return verdict;
              }
              const withoutPicture = {
                ...p,
                value: p.value.map((v) => ({ ...v, image: [] })),
              };
              const second = await validate(withoutPicture);
              if (second.some(passes)) {
                posts[index] = withoutPicture;
                return second;
              }
              return verdict;
            })
          )
        ).flat();
    const publishable = new Set(verdicts.filter(passes).map((v) => v.id));

    // The same text goes to every channel, which a network that forbids the
    // same text on two of its accounts (X) refuses: the first of them still
    // publishes, the others are saved as drafts to rewrite by hand.
    const passing = posts.filter((p) => publishable.has(p.integration.id));
    const repeated = this._postsService.repeatedTextChannels(
      passing.map((p) => ({
        id: p.integration.id,
        identifier: p.settings.__type,
        settings: p.settings,
        value: p.value,
      }))
    );
    const toPublish = autoPublish
      ? passing.filter((p) => !repeated.has(p.integration.id))
      : [];
    const toDraft = posts.filter((p) => !toPublish.includes(p));

    // The slot is resolved per group: sharing one findFreeDateTime between the
    // scheduled and the draft group writes both to the same timestamp, which
    // is the one thing the call exists to avoid. For 'now' createPost uses the
    // current time instead.
    const send = async (
      type: 'schedule' | 'now' | 'draft',
      list: typeof posts
    ) =>
      this._postsService.createPost(
        orgId,
        {
          date: (await this._postsService.findFreeDateTime(orgId)) + 'Z',
          order: makeId(10),
          shortLink: false,
          type,
          tags: [],
          posts: list,
        } as any,
        'AUTOPOST'
      );

    // `onSlot` is the rule's "When should we post it?" answer: the next free
    // slot, or right away. A draft has no publish time to choose.
    if (toPublish.length) {
      try {
        await send(state.body.onSlot ? 'schedule' : 'now', toPublish);
      } catch (err) {
        // A network that bills per post has its cost set aside when the
        // post is scheduled. A balance that cannot cover it keeps the post
        // as a draft, to publish once there are credits.
        if (!this.isShort(err)) {
          throw err;
        }
        await send('draft', toPublish);
        await this._notificationService.inAppNotification(
          orgId,
          'Autopost saved a draft: not enough credits to publish',
          `"${state.body.title}" found a new item, but the credits balance could not cover publishing it. It was saved as a draft.`,
          false,
          false,
          'fail',
          '/billing'
        );
      }
    }
    if (toDraft.length) {
      await send('draft', toDraft);
    }

    if (state.short) {
      await this._notificationService.inAppNotification(
        orgId,
        'Autopost saved a draft: not enough credits',
        `"${state.body.title}" found a new item, but the credits balance could not pay for its AI text or picture. It was saved as a draft without them.`,
        false,
        false,
        'fail',
        '/billing'
      );
    }

    if (autoPublish && toDraft.length) {
      // Built from the channels that actually dropped, not from `verdicts`: a
      // channel whose validation threw contributes no verdict at all, so a run
      // where that was the only reason left the list empty and the notification
      // was suppressed for the one case it exists to report.
      const draftIds = new Set(toDraft.map((p) => p.integration.id));
      const names = state.integrations
        .filter((i) => draftIds.has(i.id))
        .map((i) => {
          const verdict = verdicts.find((v) => v.id === i.id);
          if (!verdict) {
            return `${i.name} (could not be checked)`;
          }
          // `errors` is `true` when validity passed — interpolating it reads
          // as "Name (true)". Only a string is a reason.
          const why =
            repeated.get(i.id) ||
            verdict.settingsError ||
            (typeof verdict.errors === 'string' ? verdict.errors : '') ||
            (verdict.tooLong ? 'content too long' : '') ||
            (verdict.emptyContent ? 'no content' : '') ||
            'invalid';
          return `${verdict.name || i.name} (${why})`;
        })
        .join(', ');
      await this._notificationService.inAppNotification(
        orgId,
        'Autopost saved drafts instead of publishing',
        `These channels could not publish automatically: ${names}`,
        false,
        false,
        'fail',
        '/launches'
      );
    }
  }

  async updateUrl(state: WorkflowChannelsState) {
    await this._autopostsRepository.updateUrl(state.id, state.load.url);
  }

  async startAutopost(id: string) {
    const getPost = await this._autopostsRepository.getAutopost(id);
    if (!getPost || !getPost.active) {
      return;
    }

    const load = await this.loadXML(getPost.url);
    if (!load.success || load.url === getPost.lastUrl) {
      return;
    }

    // Only in auto-publish mode. getIntegrationsList filters only deleted rows
    // and providers the build no longer has, so without this a broken or
    // downgraded channel gets a post every hour that can never publish — the
    // recovery sweepers in posts.repository skip exactly these. Unfinished is
    // decided as the Channels page decides it: a renewal can turn the flag
    // off on a channel that never picked its page.
    //
    // Draft mode is the opposite case: a draft on a channel that needs
    // reconnecting is precisely what the user wants waiting for them once they
    // reconnect. Filtering there — with lastUrl advancing below — would drop
    // every feed item published during a token outage, permanently.
    const allIntegrations =
      await this._integrationService.getIntegrationsList(
        getPost.organizationId
      );
    const integrations = getPost.autoPublish
      ? allIntegrations.filter(
          (f) =>
            !f.disabled &&
            !f.refreshNeeded &&
            !this._integrationService.needsPageSelection(
              f,
              this._integrationManager.getSocialIntegration(
                f.providerIdentifier
              )
            )
        )
      : allIntegrations;

    const parseIntegrations = JSON.parse(getPost.integrations || '[]') || [];
    const neededIntegrations = integrations.filter((i) =>
      parseIntegrations.some((ii: any) => ii.id === i.id)
    );

    const integrationsToSend =
      parseIntegrations.length === 0 ? integrations : neededIntegrations;
    if (integrationsToSend.length === 0) {
      // Silently returning here is how a rule whose channels were all deleted
      // or disabled became a permanent no-op with the toggle still showing on.
      // Claim the item before notifying: without it lastUrl never advances, the
      // same item looks new on the next poll, and the warning repeats every
      // hour forever — createNotification does not dedupe.
      await this._autopostsRepository.updateUrl(id, load.url);
      await this._notificationService.inAppNotification(
        getPost.organizationId,
        'Autopost has no channel to post to',
        `"${getPost.title}" found a new item but none of its channels are usable. Reconnect or pick different channels.`,
        false,
        false,
        'fail',
        '/channels'
      );
      return;
    }

    // One key per claim of a feed item: a retried activity re-enters before
    // the claim with the same key, so the item is paid for once however many
    // attempts it takes, while an item that comes back later (A, then B,
    // then A) is a new claim, because claiming B changed the rule's
    // updatedAt.
    const creditKey = `autopost:${id}:${createHash('sha256')
      .update(`${load.url}:${new Date(getPost.updatedAt).getTime()}`)
      .digest('hex')
      .slice(0, 24)}`;
    // An attempt that died before claiming the item may have paid for some
    // of its AI already. It is handed back first, so the balance is judged
    // as it was before the item, and this attempt pays as it goes.
    await this.refundClaim(getPost.organizationId, creditKey);
    const short = await this.creditsShort(getPost);

    // update-url runs BEFORE schedule-post on purpose. createPost commits and
    // starts publishing per integration inside a loop, so a throw partway
    // through leaves the earlier channels already published. With lastUrl
    // written last, the activity's 3 Temporal retries re-entered here, passed
    // the `load.url === lastUrl` gate again, and republished those channels —
    // the same post going out up to three times, every hour, because nothing
    // on this path carries an idempotency key (group and value ids are random
    // per call). Claiming the item first turns a retry into a no-op.
    //
    // Trade: if schedule-post throws, that feed item is skipped rather than
    // retried. For a publisher, skipping one item beats publishing it three
    // times, and the failure is reported below.
    const state = AutopostService.state();
    const workflow = state
      .addNode('generate-description', this.generateDescription.bind(this))
      .addNode('generate-picture', this.generatePicture.bind(this))
      .addNode('schedule-post', this.schedulePost.bind(this))
      .addNode('update-url', this.updateUrl.bind(this))
      .addEdge(START, 'generate-description')
      .addConditionalEdges(
        'generate-description',
        (state: WorkflowChannelsState) => {
          if (!state.description) {
            return 'update-url';
          }
          if (state.body.addPicture) {
            return 'generate-picture';
          }
          return 'update-url';
        }
      )
      .addEdge('generate-picture', 'update-url')
      .addEdge('update-url', 'schedule-post')
      .addEdge('schedule-post', END);

    const app = workflow.compile();
    try {
      await app.invoke({
        messages: [],
        id,
        body: getPost,
        load,
        integrations: integrationsToSend,
        creditKey,
        short,
      });
    } catch (err) {
      // The item failed, so the AI it paid for goes back (a publish that
      // failed part way through its channels included: rare, and in the
      // customer's favour). Claimed, the item is not retried; unclaimed, a
      // retry pays again under the same keys.
      await this.refundClaim(getPost.organizationId, creditKey);
      // lastUrl is already claimed, so this item will not be retried. Say so
      // rather than letting it vanish — the workflow's own catch is silent.
      await this._notificationService.inAppNotification(
        getPost.organizationId,
        'Autopost could not schedule an item',
        `"${getPost.title}" found a new item but could not schedule it: ${
          (err as Error)?.message || 'unknown error'
        }. The next item will be picked up normally.`,
        false,
        false,
        'fail',
        '/launches'
      );
      throw err;
    }
  }
}
