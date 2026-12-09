import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { CreditsService } from '@gitroom/nestjs-libraries/database/prisma/credits/credits.service';
import type { AgentMemoryOption } from '@mastra/core/agent';
import { getAuth } from '@gitroom/nestjs-libraries/chat/async.storage';
import {
  COPILOT_MESSAGE_MAX_CHARS,
  COPILOT_MESSAGE_WIRE_MAX_CHARS,
} from '@gitroom/helpers/utils/copilot.context';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import { safetyIdentifier } from '@gitroom/nestjs-libraries/openai/openai.service';
import {
  CreditPricing,
  llmCreditCost,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';

type RequestContextReader = { get: (key: never) => unknown };

/** The parts of a finished model call the charge reads. */
type ModelStep = {
  // `inputTokens` is the whole prompt; `cachedInputTokens` the part of it the
  // provider served from its cache.
  usage?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
  };
  response?: { id?: string; modelId?: string };
  model?: { modelId?: string };
};

// The CopilotKit runtime methods that run a model. `info`, `agent/connect`
// (a thread's history replayed) and `agent/stop` cost nothing.
const MODEL_METHODS = ['agent/run', 'agent/suggest', 'transcribe'];

/** The text of a message as AG-UI sends it: a string, or parts with text. */
const messageText = (content: unknown): number =>
  typeof content === 'string'
    ? content.length
    : Array.isArray(content)
    ? content.reduce(
        (sum, part) =>
          sum + (typeof part?.text === 'string' ? part.text.length : 0),
        0
      )
    : 0;

/**
 * Copilot and the MCP agent on the credits balance: who a run is charged to,
 * whether it may start, and the charge for every model call it makes.
 */
@Injectable()
export class CopilotCreditsService {
  private readonly logger = new Logger(CopilotCreditsService.name);

  constructor(private _creditsService: CreditsService) {}

  /**
   * What a CopilotKit runtime request asks of the balance: nothing, a turn the
   * person started, or the rest of one. CopilotKit runs the agent again after
   * every frontend tool (a Post Preview card) to finish the turn, and that run
   * carries the tool's result as its newest message.
   */
  runKind(body: any): 'free' | 'turn' | 'continuation' {
    if (!MODEL_METHODS.includes(body?.method)) {
      return 'free';
    }
    const messages = body?.body?.messages;
    const newest = Array.isArray(messages)
      ? messages[messages.length - 1]
      : undefined;
    return newest?.role === 'tool' ? 'continuation' : 'turn';
  }

  /**
   * Refused before the runtime starts, so the answer is a 402 and never an
   * error inside a stream. Only what runs a model is checked: a thread's
   * history keeps loading at zero.
   */
  async assertRun(organizationId: string, body: any) {
    const kind = this.runKind(body);
    if (kind === 'free') {
      return;
    }
    // The turn's own messages: the person's after the last answer. The client
    // sends the whole thread, but what came before that answer was read on
    // an earlier turn (and a thread from before this limit keeps working);
    // several new messages at once are all read now. The rest of a turn,
    // after a frontend tool, adds no message of the person's.
    const messages = Array.isArray(body?.body?.messages)
      ? body.body.messages
      : [];
    const lastAnswer = messages
      .map((message: any) => message?.role)
      .lastIndexOf('assistant');
    if (
      messages.some(
        (message: any, index: number) =>
          index > lastAnswer &&
          message?.role === 'user' &&
          messageText(message?.content) > COPILOT_MESSAGE_WIRE_MAX_CHARS
      )
    ) {
      throw new HttpException(
        `This message is too long for the AI assistant. Keep it under ${COPILOT_MESSAGE_MAX_CHARS.toLocaleString(
          'en-US'
        )} characters.`,
        HttpStatus.PAYLOAD_TOO_LARGE
      );
    }
    await this._creditsService.assertLlmTurn(
      organizationId,
      kind === 'continuation'
    );
  }

  /**
   * Who a run is for. The app's Copilot puts the organization in the request
   * context; MCP carries it in the request's async context (`runWithContext`
   * in start.mcp.ts), which a run started from there inherits.
   */
  organizationId(requestContext: RequestContextReader) {
    try {
      const raw = requestContext.get('organization' as never);
      const id = typeof raw === 'string' ? JSON.parse(raw)?.id : undefined;
      if (typeof id === 'string') {
        return id;
      }
    } catch {
      /** falls through to MCP's **/
    }
    const auth = getAuth<{ id?: string }>();
    return typeof auth?.id === 'string' ? auth.id : undefined;
  }

  /**
   * The options of one Copilot run: the agent's `defaultOptions`. Every model
   * call is charged when it finishes, by the tokens it used and keyed by the
   * provider's response id, so a callback that fires twice charges once.
   * Charged per call rather than once at the end: a run stopped by the person
   * ends without its usage, and one that fails ends without the end callback
   * at all, and the calls before either are paid for all the same. The title
   * Mastra generates afterwards does not go through here and is not charged;
   * a composer thread makes none (see `memory` below).
   *
   * An empty balance is refused before the run. The app's Copilot is refused
   * by its controller before the stream starts, so this is for MCP, where the
   * refusal is the tool's error, and where a run nobody can be charged for is
   * refused as well.
   *
   * A call still in flight when a run is stopped, or when its call fails, has
   * no usage to charge; only finished calls are charged.
   */
  async runOptions(requestContext: RequestContextReader) {
    const organizationId = this.organizationId(requestContext);
    const ui = requestContext.get('ui' as never) === 'true';
    if (!ui) {
      if (organizationId) {
        await this._creditsService.assertLlmTurn(organizationId);
      } else if (isBillingEnabled()) {
        throw new Error('This run has no organization to be charged to.');
      }
    }

    // Read once for the run, so every step's check prices on the same list.
    const creditPricing: CreditPricing | undefined = organizationId
      ? await this._creditsService.creditPricing(organizationId)
      : undefined;

    return {
      // A thread's title is one more model call after the first reply,
      // which nothing charges. The Copilot page lists its chats by title;
      // nothing shows a composer thread's, so the composer makes none.
      // Mastra deep-merges these options into the run's own: the thread and
      // resource come from the CopilotKit bridge, so only `options` is set
      // here, which the type, written for a whole memory option, does not see.
      ...(requestContext.get('surface' as never) === 'composer'
        ? {
            memory: {
              options: { generateTitle: false },
            } as unknown as AgentMemoryOption,
          }
        : {}),
      // Without a cap Mastra's loop runs until the model stops calling
      // tools, which a model retrying a failing draft never does. A normal
      // turn is three or four steps; image and analytics flows a few more.
      maxSteps: 12,
      // gpt-6.2-sol reasons by default, where gpt-5.2 before it did not.
      // Low is the lowest effort we ask for. At low effort a turn of up to twelve steps stays
      // about as quick as it was, and its reasoning, charged as output,
      // stays small. No summary: given an effort, @ai-sdk/openai asks for a
      // detailed reasoning summary unless told not to, and the Copilot
      // never asked for one before.
      // safetyIdentifier: which organization the run is for, hashed, as
      // OpenAI asks of every request (see safetyIdentifier); @ai-sdk/openai
      // sends it as safety_identifier.
      providerOptions: {
        openai: {
          reasoningEffort: 'low',
          reasoningSummary: null,
          ...(organizationId
            ? { safetyIdentifier: safetyIdentifier(organizationId) }
            : {}),
        },
      },
      // Checked before every further step: a run that took the balance past
      // the floor stops there, however it started. Runs started together,
      // or a client that sends every run as the rest of a turn, each go one
      // call past it at most. Mastra asks before the step that just finished
      // is charged, so its cost is counted here.
      stopWhen: async ({ steps }: { steps: ModelStep[] }) => {
        if (!organizationId || !creditPricing) {
          return false;
        }
        const last = steps[steps.length - 1];
        try {
          await this._creditsService.assertLlmTurn(
            organizationId,
            true,
            llmCreditCost(
              creditPricing,
              last?.model?.modelId || last?.response?.modelId,
              last?.usage?.inputTokens || 0,
              last?.usage?.outputTokens || 0,
              last?.usage?.cachedInputTokens || 0
            )
          );
          return false;
        } catch (err) {
          return err instanceof HttpException && err.getStatus() === 402;
        }
      },
      onStepFinish: async (step: ModelStep) => {
        if (!organizationId) {
          this.logger.warn('A Copilot run has no organization to charge');
          return;
        }
        // Mastra gives every call an id, the provider's or its own.
        const key = step.response?.id || makeId(20);
        try {
          await this._creditsService.chargeLlm(organizationId, {
            key: `llm:${key}`,
            model: step.model?.modelId || step.response?.modelId,
            inputTokens: step.usage?.inputTokens || 0,
            cachedInputTokens: step.usage?.cachedInputTokens || 0,
            outputTokens: step.usage?.outputTokens || 0,
            action: ui ? 'copilot' : 'copilot_mcp',
          });
        } catch (err) {
          // The reply is already on its way; a charge that failed must not
          // take it down.
          this.logger.error(
            `Could not charge ${key} to ${organizationId}: ${err}`
          );
        }
      },
    };
  }
}
