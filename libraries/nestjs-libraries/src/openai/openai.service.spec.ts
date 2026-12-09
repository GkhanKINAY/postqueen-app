import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import OpenAI from 'openai';
import { OpenaiService } from './openai.service.ts';

// Image Text Slides: the slides come from one structured call. A refused
// request is not asked again, and its reason reaches the person instead of
// "no slides could be generated".
describe('generateSlidesFromText', () => {
  const completions = (OpenAI as any).Chat.Completions.prototype;
  const realParse = completions.parse;
  afterEach(() => {
    completions.parse = realParse;
  });
  const answering = (...answers: (() => unknown)[]) => {
    let calls = 0;
    completions.parse = async () => answers[Math.min(calls++, answers.length - 1)]();
    return () => calls;
  };
  const service = () => new OpenaiService();
  const slides = [{ imagePrompt: 'a harbour', voiceText: 'Dawn.' }];
  const parsed = () => ({
    choices: [{ message: { parsed: { slides }, refusal: null } }],
  });

  it('answers the slides', async () => {
    const calls = answering(parsed);
    assert.deepEqual(await service().generateSlidesFromText('dawn'), slides);
    assert.equal(calls(), 1);
  });

  it('does not ask again after a 4xx, and throws what OpenAI said', async () => {
    const calls = answering(() => {
      throw new OpenAI.BadRequestError(
        400,
        {
          message:
            'Your request was rejected by the safety system. safety_violations=[violence]',
        },
        undefined,
        new Headers()
      );
    });
    await assert.rejects(
      service().generateSlidesFromText('dawn'),
      /safety_violations=\[violence\]/
    );
    assert.equal(calls(), 1);
  });

  it('does not ask again when the model refuses, and says so as a content policy refusal', async () => {
    const calls = answering(() => ({
      choices: [{ message: { parsed: null, refusal: "I can't help with that." } }],
    }));
    await assert.rejects(
      service().generateSlidesFromText('dawn'),
      /content policy: I can't help with that\./
    );
    assert.equal(calls(), 1);
  });

  it('tries three times on anything else, then throws the last error', async () => {
    const calls = answering(
      () => {
        throw new Error('stream cut');
      },
      () => {
        throw new Error('still cut');
      }
    );
    await assert.rejects(service().generateSlidesFromText('dawn'), /still cut/);
    assert.equal(calls(), 3);
  });

  it('answers after a failure another try fixed', async () => {
    const calls = answering(() => {
      throw new Error('stream cut');
    }, parsed);
    assert.deepEqual(await service().generateSlidesFromText('dawn'), slides);
    assert.equal(calls(), 2);
  });
});
