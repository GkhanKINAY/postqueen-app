import { Injectable } from '@nestjs/common';
import {
  ThirdPartyAbstract,
  ThirdPartyParams,
} from '@gitroom/nestjs-libraries/3rdparties/thirdparty.interface';
import { ModuleRef } from '@nestjs/core';
import { ThirdPartyService } from '@gitroom/nestjs-libraries/database/prisma/third-party/third-party.service';
import { CreditsService } from '@gitroom/nestjs-libraries/database/prisma/credits/credits.service';
import { getDashboardFunction } from '@gitroom/nestjs-libraries/integrations/dashboard.function.decorator';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';

@Injectable()
export class ThirdPartyManager {
  constructor(
    private _moduleRef: ModuleRef,
    private _thirdPartyService: ThirdPartyService,
    private _creditsService: CreditsService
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
