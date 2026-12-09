import { HttpException, Injectable } from '@nestjs/common';
import {
  ThirdPartyAbstract,
  ThirdPartyParams,
} from '@gitroom/nestjs-libraries/3rdparties/thirdparty.interface';
import { ModuleRef } from '@nestjs/core';
import { ThirdPartyService } from '@gitroom/nestjs-libraries/database/prisma/third-party/third-party.service';
import { CreditsService } from '@gitroom/nestjs-libraries/database/prisma/credits/credits.service';
import { getDashboardFunction } from '@gitroom/nestjs-libraries/integrations/dashboard.function.decorator';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';

// A job id as a provider's checkData reads it, safe in the path it came in.
const JOB_ID = /^[A-Za-z0-9_:.-]{1,200}$/;
// How long a finished job answers with the file it saved, and how long one
// reader may take to save it before another may try.
const JOB_RESULT_SECONDS = 24 * 60 * 60;
const JOB_SAVING_SECONDS = 10 * 60;
const JOB_SAVING = 'saving';

@Injectable()
export class ThirdPartyManager {
  constructor(
    private _moduleRef: ModuleRef,
    private _thirdPartyService: ThirdPartyService,
    private _creditsService: CreditsService,
    private _mediaService: MediaService
  ) {}

  getAllThirdParties(): any[] {
    return (Reflect.getMetadata('third:party', ThirdPartyAbstract) || [])
      .filter((p: any) => !p.installUrl || p.installUrl())
      .map((p: any) => ({
        identifier: p.identifier,
        title: p.title,
        description: p.description,
        fields: p.fields || [],
        installUrl: p.installUrl?.(),
      }));
  }

  getThirdPartyByName(
    identifier: string
  ): (ThirdPartyParams & { instance: ThirdPartyAbstract }) | undefined {
    const thirdParty = (
      Reflect.getMetadata('third:party', ThirdPartyAbstract) || []
    ).find((p: any) => p.identifier === identifier);

    // An unknown identifier used to spread `undefined` and then read
    // `thirdParty.target` off it — a bare TypeError, so every downstream
    // `if (!thirdParty) throw new HttpException('Invalid identifier', 400)`
    // was dead code and the caller got a 500 instead. Same fix as
    // `video.manager.ts:getVideoByName`.
    if (!thirdParty) {
      return undefined;
    }

    return { ...thirdParty, instance: this._moduleRef.get(thirdParty.target) };
  }

  // POST /third-party/function runs a provider method by name with the
  // decrypted API key as its first argument, so only the methods marked
  // @DashboardFunction may be run that way: not checkConnection, sendData,
  // checkData or importMedia, which have routes of their own.
  isDashboardCallable(instance: ThirdPartyAbstract, methodName: string) {
    return !!getDashboardFunction(instance, methodName);
  }

  /**
   * Runs a method the dashboard may call. One that spends PostQueen's money
   * (its `creditCost`) is paid from the credits balance first and handed
   * back if it fails, as `separatePosts` is.
   */
  async callFunction(
    orgId: string,
    instance: ThirdPartyAbstract,
    methodName: string,
    apiKey: string,
    data: unknown
  ) {
    const run = () =>
      (instance[methodName] as (key: string, data: unknown) => Promise<any>)(
        apiKey,
        data
      );
    const creditCost = getDashboardFunction(instance, methodName)?.creditCost;
    if (!creditCost) {
      return run();
    }

    return this._creditsService.withCredits(
      orgId,
      {
        key: `third_party:${makeId(20)}`,
        amount: creditCost(await this._creditsService.creditPricing(orgId)),
        action: 'third_party_function',
        meta: { name: methodName },
      },
      run
    );
  }

  /**
   * What a provider made from the composer's form: the saved file when the
   * provider has it at once, or the job it started (a video rendering for
   * minutes), which the browser asks `jobStatus` about until it is done. A
   * request held open that long was cut by proxies, and a retry rendered the
   * video twice. A refusal answers with the provider's own reason (HeyGen
   * refusing the video on the account's own key), not a bare 500.
   */
  async submit(
    orgId: string,
    instance: ThirdPartyAbstract,
    apiKey: string,
    data: unknown,
    idempotencyKey?: string
  ) {
    let made: string | { jobId: string };
    try {
      made = await instance.sendData(
        apiKey,
        data,
        typeof idempotencyKey === 'string'
          ? idempotencyKey.trim() || undefined
          : undefined
      );
    } catch (err) {
      throw new HttpException(
        (err as Error)?.message || 'Generation failed',
        400
      );
    }

    if (typeof made !== 'string') {
      return { jobId: made.jobId };
    }
    return this._mediaService.saveGeneratedFromUrl(orgId, made);
  }

  /**
   * A job `submit` started: pending while the provider makes it, then the
   * saved file. The first reader to see it finished saves it; any other, or
   * a later read, answers with that same file, so it is never saved twice.
   */
  async jobStatus(
    orgId: string,
    thirdPartyId: string,
    instance: ThirdPartyAbstract,
    apiKey: string,
    jobId: string
  ) {
    if (!JOB_ID.test(jobId)) {
      throw new HttpException('Job not found', 404);
    }
    if (!instance.checkData) {
      throw new HttpException('Invalid identifier', 400);
    }

    const slot = `third-party-job:${orgId}:${thirdPartyId}:${jobId}`;
    const stored = await ioRedis.get(slot);
    if (stored) {
      return stored === JOB_SAVING ? { status: 'pending' } : JSON.parse(stored);
    }

    const { url, error } = await instance.checkData(apiKey, jobId);
    if (error) {
      return { status: 'failed', error };
    }
    if (!url) {
      return { status: 'pending' };
    }

    if (
      !(await ioRedis.set(slot, JOB_SAVING, 'EX', JOB_SAVING_SECONDS, 'NX'))
    ) {
      return { status: 'pending' };
    }
    try {
      const answer = {
        status: 'completed',
        media: await this._mediaService.saveGeneratedFromUrl(orgId, url),
      };
      await ioRedis.set(slot, JSON.stringify(answer), 'EX', JOB_RESULT_SECONDS);
      return answer;
    } catch (err) {
      await ioRedis.del(slot);
      throw err;
    }
  }

  deleteIntegration(org: string, id: string) {
    return this._thirdPartyService.deleteIntegration(org, id);
  }

  getIntegrationById(org: string, id: string) {
    return this._thirdPartyService.getIntegrationById(org, id);
  }

  getAllThirdPartiesByOrganization(org: string) {
    return this._thirdPartyService.getAllThirdPartiesByOrganization(org);
  }

  saveIntegration(
    org: string,
    identifier: string,
    apiKey: string,
    data: { name: string; username: string; id: string }
  ) {
    return this._thirdPartyService.saveIntegration(
      org,
      identifier,
      apiKey,
      data
    );
  }
}
