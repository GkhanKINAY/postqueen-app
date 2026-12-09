import { HttpException } from '@nestjs/common';
import OpenAI from 'openai';

// e.g. "400 Your request was rejected by the safety system, safety_violations=[sexual]"
const SAFETY_VIOLATIONS_REGEX = /safety_violations=\[([^\]]*)\]/i;

// Match genuine content-safety rejections by message, NOT by a bare 400 status:
// a 400 can just as easily be an invalid-parameter error, which must not be
// reported to the user as a safety violation.
const SAFETY_MESSAGE_REGEX =
  /safety system|safety_violations|content[ _]policy|rejected as a result of our safety|moderation/i;

/**
 * Normalizes errors thrown by AI generation providers (OpenAI image/chat,
 * LangChain DALL-E, Fal, Seedance, HeyGen, ElevenLabs, ...) into a clean
 * HttpException so a provider rejection (most notably an OpenAI safety
 * violation) returns a proper response instead of crashing the backend.
 *
 * When the provider reports a content-safety rejection, the flagged
 * category/categories are surfaced back to the user.
 */
export function generationError(err: any): HttpException {
  // Preserve errors we already raised intentionally (e.g. SubscriptionException).
  if (err instanceof HttpException) {
    return err;
  }

  // Capped before the patterns below run: a provider's error text is not ours to
  // size, and matching is not free on a very long string.
  const message: string = String(
    err?.error?.message || err?.message || String(err || '')
  ).slice(0, 4096);

  if (SAFETY_MESSAGE_REGEX.test(message)) {
    const categories = message.match(SAFETY_VIOLATIONS_REGEX)?.[1]?.trim();
    const detail = categories ? ` Flagged categories: ${categories}.` : '';
    return new HttpException(
      `Your request was rejected by the AI safety system.${detail} Please adjust your prompt and try again.`,
      422
    );
  }

  // Not a recognized safety rejection (e.g. an invalid-parameter 400) — return
  // a generic message rather than mislabeling it as a content-safety issue.
  // The real reason (a quota, a bad key, ...) is only useful to the operator, so log it
  console.error('AI generation failed:', message);
  return new HttpException('AI generation failed, please try again later.', 500);
}

/**
 * A refusal from an AI vendor PostQueen pays for, called over plain HTTP
 * (fal, ElevenLabs, EvoLink), thrown where the status is known so
 * `aiVendorOutage` can tell PostQueen's own account failing from a refusal
 * of the request. Not for a vendor called with the customer's own key
 * (HeyGen): its balance is theirs.
 * The message stays what it was, for the logs and the person.
 */
export class AiVendorError extends Error {
  constructor(
    public readonly vendor: string,
    public readonly status: number,
    message: string,
    public readonly code?: string
  ) {
    super(message);
    this.name = 'AiVendorError';
  }
}

// What PostQueen's own account with a vendor answers when it cannot be used:
// OpenAI's billing codes (credit_balance_exhausted, the spend and usage
// limits, all 429s of type insufficient_quota,
// https://developers.openai.com/api/docs/guides/error-codes), ElevenLabs'
// quota_exceeded, fal's "Exhausted balance" (a 403), and a key the vendor
// does not take. A 401 or 402 from any of them is the key or the balance.
const OUTAGE_REASON =
  /insufficient_quota|credit_balance_exhausted|\w+_(?:spend|usage)_limit_exceeded|billing_hard_limit|quota_exceeded|exhausted balance|insufficient[ _](?:balance|credit|funds)|invalid[ _]api[ _]key|payment[ _]required/i;

const vendorRefusal = (
  err: any
):
  | { vendor: string; status?: number; code?: string; type?: string }
  | undefined => {
  if (err instanceof AiVendorError) {
    return { vendor: err.vendor, status: err.status, code: err.code };
  }
  // The OpenAI SDK's errors, and the ones @langchain/openai rethrows from its
  // own copy of the SDK, which it marks with lc_error_code and which keep the
  // HTTP status. LangChain marks its own failures too, with no status:
  // OUTPUT_PARSING_FAILURE carries the model's words in its message, which
  // may say anything, so it is never read as a vendor's answer.
  if (
    err instanceof OpenAI.APIError ||
    (typeof err?.lc_error_code === 'string' &&
      err.lc_error_code !== 'OUTPUT_PARSING_FAILURE' &&
      typeof err.status === 'number')
  ) {
    return {
      vendor: 'OpenAI',
      status: typeof err.status === 'number' ? err.status : undefined,
      code: err.code || err.error?.code || undefined,
      type: err.type || err.error?.type || undefined,
    };
  }
  return undefined;
};

/**
 * When a generation failed because an AI vendor refused PostQueen's own
 * account (no balance left, a key it no longer takes), the alerts channel's
 * key and text for it. The person only reads "try again later" and gets the
 * credits back, so without the alert nobody would know every generation on
 * that vendor fails. Undefined for anything else, a refusal of the request
 * included. Follows `cause`, as an error a wrapper rethrows keeps it.
 */
export function aiVendorOutage(
  err: unknown
): { key: string; text: string } | undefined {
  for (
    let cause: any = err, depth = 0;
    cause && depth < 5;
    cause = cause.cause, depth++
  ) {
    const refusal = vendorRefusal(cause);
    if (!refusal) {
      continue;
    }
    const message = String(cause.message || '').slice(0, 1000);
    const matched = [refusal.code, refusal.type, message]
      .filter(Boolean)
      .join(' ')
      .match(OUTAGE_REASON)?.[0];
    if (refusal.status !== 401 && refusal.status !== 402 && !matched) {
      return undefined;
    }
    const reason = (matched || refusal.code || String(refusal.status))
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_');
    return {
      key: `ai-vendor:${refusal.vendor.toLowerCase()}:${reason}`,
      text: `${refusal.vendor} refused PostQueen's own account (${reason}, HTTP ${
        refusal.status ?? 'unknown'
      }). Every AI generation that needs ${
        refusal.vendor
      } fails until the balance or the API key is fixed; people get their credits back.`,
    };
  }
  return undefined;
}
