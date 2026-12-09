import { HttpException, Injectable, Logger } from '@nestjs/common';
import {
  BaseMessage,
  HumanMessage,
  ToolMessage,
} from '@langchain/core/messages';
import { END, START, StateGraph } from '@langchain/langgraph';
import { ChatOpenAI } from '@langchain/openai';
import { TavilySearch } from '@langchain/tavily';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import { ChatPromptTemplate } from '@langchain/core/prompts';
import dayjs from 'dayjs';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { z } from 'zod';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { GeneratorDto } from '@gitroom/nestjs-libraries/dtos/generator/generator.dto';
import {
  aiVendorOutage,
  generationError,
} from '@gitroom/nestjs-libraries/openai/generation.error';
import { OpsAlertService } from '@gitroom/nestjs-libraries/track/ops.alert.service';
import { CreditsService } from '@gitroom/nestjs-libraries/database/prisma/credits/credits.service';
import {
  OpenaiService,
  safetyIdentifier,
} from '@gitroom/nestjs-libraries/openai/openai.service';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import { AI_FIXED_CREDIT_COSTS_PROPOSAL } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';

const tools = !process.env.TAVILY_API_KEY
  ? []
  : [new TavilySearch({ maxResults: 3 })];
const toolNode = new ToolNode(tools);

// One model per organization, which OpenAI is told the run is for
// (`safetyIdentifier`): @langchain/openai sends that field only as a model
// kwarg.
const model = (organizationId: string) =>
  new ChatOpenAI({
    apiKey: process.env.OPENAI_API_KEY || 'sk-proj-',
    model: 'gpt-6.2-sol',
    // gpt-6 models only call tools (the research step) through the Responses API
    useResponsesApi: true,
    // A fixed price pays for the run (`generator`), so its reasoning is kept
    // low. Sent as a model kwarg: @langchain/openai only sends its own
    // `reasoning` option to the o-series and gpt-5 models it knows by name.
    modelKwargs: {
      reasoning: { effort: 'low' },
      safety_identifier: safetyIdentifier(organizationId),
    },
  });

interface WorkflowChannelsState {
  messages: BaseMessage[];
  orgId: string;
  /** The run's charge; its pictures are charged under it with `:pictures`. */
  creditKey: string;
  question: string;
  hook?: string;
  fresearch?: string;
  category?: string;
  topic?: string;
  date?: string;
  format: 'one_short' | 'one_long' | 'thread_short' | 'thread_long';
  tone: 'personal' | 'company';
  content?: {
    content: string;
    website?: string | null;
    prompt?: string;
    image?: string;
  }[];
  isPicture?: boolean;
  popularPosts?: { content: string; hook: string }[];
}

// Sent as strict structured outputs, which refuse a property left out of
// `required`: a field the model may leave empty is nullable, never optional.
export const category = z.object({
  category: z.string().describe('The category for the post'),
});

export const topic = z.object({
  topic: z.string().describe('The topic for the post'),
});

export const hook = z.object({
  hook: z
    .string()
    .describe(
      'Hook for the new post, don\'t take it from "the request of the user"'
    ),
});

export const contentZod = (
  isPicture: boolean,
  format: 'one_short' | 'one_long' | 'thread_short' | 'thread_long'
) => {
  const content = z.object({
    content: z.string().describe('Content for the new post'),
    website: z
      .string()
      .nullable()
      .describe(
        "Website for the new post if exists, If one of the post present a brand, website link must be to the root domain of the brand or don't include it, website url should contain the brand name"
      ),
    ...(isPicture
      ? {
          prompt: z
            .string()
            .describe(
              "Prompt to generate a picture for this post later, make sure it doesn't contain brand names and make it very descriptive in terms of style"
            ),
        }
      : {}),
  });

  return z.object({
    content:
      format === 'one_short' || format === 'one_long'
        ? content
        : z.array(content).min(2).describe(`Content for the new post`),
  });
};

@Injectable()
export class AgentGraphService {
  private readonly logger = new Logger(AgentGraphService.name);
  private storage = UploadFactory.createStorage();
  constructor(
    private _postsService: PostsService,
    private _mediaService: MediaService,
    private _creditsService: CreditsService,
    private _openaiService: OpenaiService,
    private _opsAlertService: OpsAlertService
  ) {}

  // A run that failed because OpenAI refused PostQueen's own account
  // (aiVendorOutage): the alerts channel hears of it, the same warning at
  // most once an hour. Never holds up or fails the answer.
  private alertVendorOutage(err: unknown) {
    const outage = aiVendorOutage(err);
    if (outage) {
      this._opsAlertService
        .alertOnce(outage.key, 60 * 60, outage.text)
        .catch(() => false);
    }
  }
  static state = () =>
    new StateGraph<WorkflowChannelsState>({
      channels: {
        messages: {
          reducer: (currentState, updateValue) =>
            currentState.concat(updateValue),
          default: () => [],
        },
        fresearch: null,
        format: null,
        tone: null,
        question: null,
        orgId: null,
        creditKey: null,
        hook: null,
        content: null,
        date: null,
        category: null,
        popularPosts: null,
        topic: null,
        isPicture: null,
      },
    });

  async startCall(state: WorkflowChannelsState) {
    const runTools = model(state.orgId).bindTools(tools);
    const response = await ChatPromptTemplate.fromTemplate(
      `
    Today is ${dayjs().format()}, You are an assistant that gets a social media post or requests for a social media post.
    You research should be on the most possible recent data.
    You concat the text of the request together with an internet research based on the text.
    {text}
    `
    )
      .pipe(runTools)
      .invoke({
        text: state.messages[state.messages.length - 1].content,
      });

    return { messages: [response] };
  }

  async saveResearch(state: WorkflowChannelsState) {
    const content = state.messages.filter((f) => f instanceof ToolMessage);
    return { fresearch: content };
  }

  // The categories, topics and hooks come from the popular posts table. With
  // nothing in it there is nothing to classify into, and asking the model to
  // pick one of no categories was a paid call that answered nothing.
  async findCategories(state: WorkflowChannelsState) {
    const allCategories = await this._postsService.findAllExistingCategories();
    if (allCategories.length === 0) {
      return { category: null };
    }
    const structuredOutput = model(state.orgId).withStructuredOutput(category);
    const { category: outputCategory } = await ChatPromptTemplate.fromTemplate(
      `
        You are an assistant that gets a text that will be later summarized into a social media post
        and classify it to one of the following categories: {categories}
        text: {text}
      `
    )
      .pipe(structuredOutput)
      .invoke({
        categories: allCategories.map((p) => p.category).join(', '),
        text: state.fresearch,
      });

    return {
      category: outputCategory,
    };
  }

  async findTopic(state: WorkflowChannelsState) {
    if (!state.category) {
      return { topic: null };
    }
    const allTopics = await this._postsService.findAllExistingTopicsOfCategory(
      state?.category!
    );
    if (allTopics.length === 0) {
      return { topic: null };
    }

    const structuredOutput = model(state.orgId).withStructuredOutput(topic);
    const { topic: outputTopic } = await ChatPromptTemplate.fromTemplate(
      `
        You are an assistant that gets a text that will be later summarized into a social media post
        and classify it to one of the following topics: {topics}
        text: {text}
      `
    )
      .pipe(structuredOutput)
      .invoke({
        topics: allTopics.map((p) => p.topic).join(', '),
        text: state.fresearch,
      });

    return {
      topic: outputTopic,
    };
  }

  async findPopularPosts(state: WorkflowChannelsState) {
    if (!state.category) {
      return { popularPosts: [] };
    }
    const popularPosts = await this._postsService.findPopularPosts(
      state.category!,
      state.topic
    );
    return { popularPosts };
  }

  async generateHook(state: WorkflowChannelsState) {
    const structuredOutput = model(state.orgId).withStructuredOutput(hook);
    const { hook: outputHook } = await ChatPromptTemplate.fromTemplate(
      `
        You are an assistant that gets content for a social media post, and generate only the hook.
        The hook is the 1-2 sentences of the post that will be used to grab the attention of the reader.
        You will be provided existing hooks you should use as inspiration.
        - Avoid weird hook that starts with "Discover the secret...", "The best...", "The most...", "The top..."
        - Make sure it sounds ${state.tone}
        - Use ${state.tone === 'personal' ? '1st' : '3rd'} person mode
        - Make sure it's engaging
        - Don't be cringy
        - Use simple english
        - Make sure you add "\n" between the lines
        - Don't take the hook from "request of the user"

        <!-- BEGIN request of the user -->
        {request}
        <!-- END request of the user -->
        
        <!-- BEGIN existing hooks -->
        {hooks}
        <!-- END existing hooks -->
        
        <!-- BEGIN current content -->
        {text}
        <!-- END current content -->
       
      `
    )
      .pipe(structuredOutput)
      .invoke({
        request: state.messages[0].content,
        hooks: state.popularPosts!.map((p) => p.hook).join('\n'),
        text: state.fresearch,
      });

    return {
      hook: outputHook,
    };
  }

  async generateContent(state: WorkflowChannelsState) {
    const structuredOutput = model(state.orgId).withStructuredOutput(
      contentZod(!!state.isPicture, state.format)
    );
    const { content: outputContent } = await ChatPromptTemplate.fromTemplate(
      `
        You are an assistant that gets existing hook of a social media, content and generate only the content.
        - Don't add any hashtags
        - Make sure it sounds ${state.tone}
        - Use ${state.tone === 'personal' ? '1st' : '3rd'} person mode
        - ${
          state.format === 'one_short' || state.format === 'thread_short'
            ? 'Post should be maximum 200 chars to fit twitter'
            : 'Post should be long'
        }
        - ${
          state.format === 'one_short' || state.format === 'one_long'
            ? 'Post should have only 1 item'
            : 'Post should have minimum 2 items'
        }
        - Use the hook as inspiration
        - Make sure it's engaging
        - Don't be cringy
        - Use simple english
        - The Content should not contain the hook
        - Try to put some call to action at the end of the post
        - Make sure you add "\n" between the lines
        - Add "\n" after every "."
        
        Hook:
        {hook}
        
        User request:
        {request}
        
        current content information:
        {information}
      `
    )
      .pipe(structuredOutput)
      .invoke({
        hook: state.hook,
        request: state.messages[0].content,
        information: state.fresearch,
      });

    return {
      content: outputContent,
    };
  }

  async fixArray(state: WorkflowChannelsState) {
    if (state.format === 'one_short' || state.format === 'one_long') {
      return {
        content: [state.content],
      };
    }

    return {};
  }

  // One picture per post of the thread, known only now, so they are charged
  // here and handed back if they cannot be made. A balance that cannot pay
  // for them all leaves the posts without pictures rather than failing a run
  // whose text is already written.
  async generatePictures(state: WorkflowChannelsState) {
    if (!state.isPicture) {
      return {};
    }

    const content = state.content || [];
    try {
      const creditPricing = await this._creditsService.creditPricing(
        state.orgId
      );
      const newContent = await this._creditsService.withCredits(
        state.orgId,
        {
          key: `${state.creditKey}:pictures`,
          amount:
            content.length *
            AI_FIXED_CREDIT_COSTS_PROPOSAL[creditPricing].generatorPicture,
          action: 'generator_image',
          meta: { count: content.length },
        },
        () =>
          Promise.all(
            content.map(async (p) => {
              // Priced as a medium square image (`generatorPicture`), so
              // made as one. Stored here, inside the charge: the route
              // streams the run's state to the browser, which must carry an
              // address and not megabytes of base64, and an upload that
              // fails hands the charge back.
              const image = await this._openaiService.generateImage(
                p.prompt!,
                'square',
                isBillingEnabled() ? 'medium' : undefined,
                undefined,
                state.orgId
              );
              return {
                ...p,
                image: await this.storage.uploadSimple(
                  'data:image/png;base64,' + image
                ),
              };
            })
          )
      );

      return {
        content: newContent,
      };
    } catch (err) {
      if (err instanceof HttpException && err.getStatus() === 402) {
        return {};
      }
      this.alertVendorOutage(err);
      throw generationError(err);
    }
  }

  async uploadPictures(state: WorkflowChannelsState) {
    try {
      return await this.savePictures(state);
    } catch (err) {
      // Made and paid for, but they did not all reach the library, and the
      // run fails with them.
      await this._creditsService.refund(
        state.orgId,
        `${state.creditKey}:pictures`
      );
      throw err;
    }
  }

  private async savePictures(state: WorkflowChannelsState) {
    const all = await Promise.all(
      (state.content || []).map(async (p) => {
        if (p.image) {
          // Already in storage (see `generatePictures`); only the library
          // row is missing.
          const name = p.image.split('/').pop()!;
          const uploadWithId = await this._mediaService.saveGeneratedFile(
            state.orgId,
            name,
            p.image
          );

          return {
            ...p,
            image: uploadWithId,
          };
        }

        return p;
      })
    );

    return { content: all };
  }

  async isGeneratePicture(state: WorkflowChannelsState) {
    if (state.isPicture) {
      return 'generate-picture';
    }

    return 'post-time';
  }

  async postDateTime(state: WorkflowChannelsState) {
    return { date: await this._postsService.findFreeDateTime(state.orgId) };
  }

  /**
   * Refused before anything starts: the route has no close handler, so a
   * request that is cancelled still runs to the end. The text and the fewest
   * pictures the format can have (a thread has at least two posts).
   */
  async assertCredits(orgId: string, body: GeneratorDto) {
    const pictures = !body.isPicture
      ? 0
      : body.format === 'one_short' || body.format === 'one_long'
      ? 1
      : 2;
    const costs =
      AI_FIXED_CREDIT_COSTS_PROPOSAL[
        await this._creditsService.creditPricing(orgId)
      ];
    return this._creditsService.assertAvailable(
      orgId,
      costs.generator + pictures * costs.generatorPicture
    );
  }

  /**
   * The run, paid for from the credits balance: the text first, then the
   * pictures once their number is known. The text streams as it is written,
   * but the app opens only a finished run, so a run that fails is handed
   * back whole, pictures included: a step after them can still fail it.
   */
  async *start(orgId: string, body: GeneratorDto) {
    const creditKey = `generator:${makeId(20)}`;
    await this._creditsService.spend(orgId, {
      key: creditKey,
      amount:
        AI_FIXED_CREDIT_COSTS_PROPOSAL[
          await this._creditsService.creditPricing(orgId)
        ].generator,
      action: 'generator',
      meta: { format: body.format, isPicture: body.isPicture },
    });
    try {
      yield* this.run(orgId, creditKey, body);
    } catch (err) {
      this.alertVendorOutage(err);
      // A key that was never charged hands back nothing. A refund that
      // cannot be written is logged, and the run's own error is the answer.
      for (const key of [creditKey, `${creditKey}:pictures`]) {
        await this._creditsService
          .refund(orgId, key)
          .catch((refundErr) =>
            this.logger.error(`Could not refund ${key}: ${refundErr}`)
          );
      }
      throw err;
    }
  }

  private run(orgId: string, creditKey: string, body: GeneratorDto) {
    const state = AgentGraphService.state();
    const workflow = state
      .addNode('agent', this.startCall.bind(this))
      .addNode('research', toolNode)
      .addNode('save-research', this.saveResearch.bind(this))
      .addNode('find-category', this.findCategories.bind(this))
      .addNode('find-topic', this.findTopic.bind(this))
      .addNode('find-popular-posts', this.findPopularPosts.bind(this))
      .addNode('generate-hook', this.generateHook.bind(this))
      .addNode('generate-content', this.generateContent.bind(this))
      .addNode('generate-content-fix', this.fixArray.bind(this))
      .addNode('generate-picture', this.generatePictures.bind(this))
      .addNode('upload-pictures', this.uploadPictures.bind(this))
      .addNode('post-time', this.postDateTime.bind(this))
      .addEdge(START, 'agent')
      .addEdge('agent', 'research')
      .addEdge('research', 'save-research')
      .addEdge('save-research', 'find-category')
      .addEdge('find-category', 'find-topic')
      .addEdge('find-topic', 'find-popular-posts')
      .addEdge('find-popular-posts', 'generate-hook')
      .addEdge('generate-hook', 'generate-content')
      .addEdge('generate-content', 'generate-content-fix')
      .addConditionalEdges(
        'generate-content-fix',
        this.isGeneratePicture.bind(this)
      )
      .addEdge('generate-picture', 'upload-pictures')
      .addEdge('upload-pictures', 'post-time')
      .addEdge('post-time', END);

    const app = workflow.compile();

    return app.streamEvents(
      {
        messages: [new HumanMessage(body.research)],
        isPicture: body.isPicture,
        format: body.format,
        tone: body.tone,
        orgId,
        creditKey,
      },
      {
        streamMode: 'values',
        version: 'v2',
      }
    );
  }
}
