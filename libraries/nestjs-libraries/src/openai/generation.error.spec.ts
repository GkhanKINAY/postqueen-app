import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import OpenAI from 'openai';
import {
  AiVendorError,
  aiVendorOutage,
  generationError,
} from './generation.error.ts';

const openAiError = (status: number, error: Record<string, unknown>) =>
  OpenAI.APIError.generate(status, { error }, undefined, new Headers());

// Only PostQueen's own account failing at a vendor reaches the alerts
// channel: a refusal of the person's request stays theirs.
describe('aiVendorOutage', () => {
  it("knows OpenAI's billing codes and a key it does not take", () => {
    assert.equal(
      aiVendorOutage(
        openAiError(429, {
          message: 'Credit balance exhausted',
          type: 'insufficient_quota',
          code: 'credit_balance_exhausted',
        })
      )?.key,
      'ai-vendor:openai:credit_balance_exhausted'
    );
    assert.equal(
      aiVendorOutage(
        openAiError(429, {
          message: 'You exceeded your current quota',
          type: 'insufficient_quota',
          code: 'insufficient_quota',
        })
      )?.key,
      'ai-vendor:openai:insufficient_quota'
    );
    assert.equal(
      aiVendorOutage(
        openAiError(401, {
          message: 'Incorrect API key provided',
          code: 'invalid_api_key',
        })
      )?.key,
      'ai-vendor:openai:invalid_api_key'
    );
  });

  it('knows an OpenAI error @langchain/openai rethrew from its own SDK', () => {
    const rethrown = Object.assign(new Error('Incorrect API key provided'), {
      status: 401,
      lc_error_code: 'MODEL_AUTHENTICATION',
    });
    assert.equal(aiVendorOutage(rethrown)?.key, 'ai-vendor:openai:401');
  });

  it("never reads LangChain's own failures as a vendor's answer", () => {
    // Its message carries the model's output, which may say anything.
    const parsing = Object.assign(
      new Error('Failed to parse: "Payment required for insufficient_quota"'),
      { lc_error_code: 'OUTPUT_PARSING_FAILURE' }
    );
    assert.equal(aiVendorOutage(parsing), undefined);
    assert.equal(
      aiVendorOutage(
        Object.assign(new Error('insufficient_quota'), {
          lc_error_code: 'MODEL_RATE_LIMIT',
        })
      ),
      undefined
    );
  });

  it('leaves a rate limit, a safety refusal and a bad request alone', () => {
    assert.equal(
      aiVendorOutage(
        openAiError(429, {
          message: 'Rate limit reached for requests',
          type: 'requests',
          code: 'rate_limit_exceeded',
        })
      ),
      undefined
    );
    assert.equal(
      aiVendorOutage(
        openAiError(400, {
          message: 'Your request was rejected by the safety system',
          code: 'moderation_blocked',
        })
      ),
      undefined
    );
    assert.equal(aiVendorOutage(new Error('No slides')), undefined);
  });

  it('knows the plain-HTTP vendors by their status and reason', () => {
    assert.equal(
      aiVendorOutage(
        new AiVendorError('ElevenLabs', 401, 'ElevenLabs 401: quota', 'quota_exceeded')
      )?.key,
      'ai-vendor:elevenlabs:quota_exceeded'
    );
    assert.equal(
      aiVendorOutage(
        new AiVendorError(
          'fal',
          403,
          'fal 403: {"detail":"User is locked. Reason: Exhausted balance."}'
        )
      )?.key,
      'ai-vendor:fal:exhausted_balance'
    );
    assert.equal(
      aiVendorOutage(new AiVendorError('EvoLink', 402, 'payment'))?.key,
      'ai-vendor:evolink:402'
    );
    assert.equal(
      aiVendorOutage(new AiVendorError('fal', 422, 'fal 422: bad prompt')),
      undefined
    );
  });

  it('finds the vendor error behind the error that wraps it', () => {
    const wrapped = new Error('Video failed', {
      cause: new AiVendorError('EvoLink', 401, 'invalid key'),
    });
    assert.match(String(aiVendorOutage(wrapped)?.text), /^EvoLink refused/);
  });

  it('still answers the person with the same failure', () => {
    const err = generationError(
      new AiVendorError('EvoLink', 402, 'insufficient balance')
    );
    assert.equal(err.getStatus(), 500);
    assert.match(String(err.message), /try again later/);
  });
});
