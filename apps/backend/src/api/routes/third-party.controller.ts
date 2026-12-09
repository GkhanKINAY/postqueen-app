import {
  Body,
  Controller,
  Get,
  HttpException,
  Param,
  Post,
  Query,
  Delete,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ThirdPartyManager } from '@gitroom/nestjs-libraries/3rdparties/thirdparty.manager';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { Organization } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { ImportMediaDto } from '@gitroom/nestjs-libraries/dtos/third-party/import-media.dto';
import { ThirdPartyFunctionDto } from '@gitroom/nestjs-libraries/dtos/third-party/third-party.function.dto';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';

// A job id as a provider's checkData reads it, safe in the path it came in.
const JOB_ID = /^[A-Za-z0-9_:.-]{1,200}$/;
// How long a finished job answers with the file it saved, and how long one
// reader may take to save it before another may try.
const JOB_RESULT_SECONDS = 24 * 60 * 60;
const JOB_SAVING_SECONDS = 10 * 60;
const JOB_SAVING = 'saving';

@ApiTags('Third Party')
@Controller('/third-party')
export class ThirdPartyController {
  private storage = UploadFactory.createStorage();

  constructor(
    private _thirdPartyManager: ThirdPartyManager,
    private _mediaService: MediaService
  ) {}

  @Get('/list')
  async getThirdPartyList() {
    return this._thirdPartyManager.getAllThirdParties();
  }

  @Get('/')
  async getSavedThirdParty(@GetOrgFromRequest() organization: Organization) {
    const saved =
      await this._thirdPartyManager.getAllThirdPartiesByOrganization(
        organization.id
      );

    // A saved row whose provider is no longer in the build has no metadata to
    // decorate with. Skip it rather than let one orphan take down the whole
    // Settings → Integrations list.
    return saved.flatMap((thirdParty) => {
      const provider = this._thirdPartyManager.getThirdPartyByName(
        thirdParty.identifier
      );

      if (!provider) {
        return [];
      }

      const { description, fields, position, title } = provider;
      return [
        {
          ...thirdParty,
          title,
          position,
          fields,
          description,
        },
      ];
    });
  }

  // Adding, replacing and removing an account's API key is for admins; any
  // member may use a connected one from the composer and Media.
  @Delete('/:id')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  deleteById(
    @GetOrgFromRequest() organization: Organization,
    @Param('id') id: string
  ) {
    return this._thirdPartyManager.deleteIntegration(organization.id, id);
  }

  // Answers the saved file when the provider has it at once, or the job it
  // started (a video rendering for minutes), which the browser asks about
  // on the route below until it is done: a request held open that long was
  // cut by proxies, and a retry rendered the video twice.
  @Post('/:id/submit')
  async generate(
    @GetOrgFromRequest() organization: Organization,
    @Param('id') id: string,
    @Body() data: any,
    // A query parameter rather than the Idempotency-Key header, which a
    // browser on another origin may not send without a CORS change.
    @Query('idempotencyKey') idempotencyKey?: string
  ) {
    const thirdParty = await this._thirdPartyManager.getIntegrationById(
      organization.id,
      id
    );

    if (!thirdParty) {
      throw new HttpException('Integration not found', 404);
    }

    const thirdPartyInstance = this._thirdPartyManager.getThirdPartyByName(
      thirdParty.identifier
    );

    if (!thirdPartyInstance) {
      throw new HttpException('Invalid identifier', 400);
    }

    let loadedData: string | { jobId: string };
    try {
      loadedData = await thirdPartyInstance.instance.sendData(
        AuthService.fixedDecryption(thirdParty.apiKey),
        data,
        typeof idempotencyKey === 'string'
          ? idempotencyKey.trim() || undefined
          : undefined
      );
    } catch (err) {
      // The provider's own reason (HeyGen refusing the video on the
      // account's own key), not a bare 500.
      throw new HttpException(
        (err as Error)?.message || 'Generation failed',
        400
      );
    }

    if (typeof loadedData !== 'string') {
      return { jobId: loadedData.jobId };
    }

    return this.saveGenerated(organization.id, loadedData);
  }

  // A job the route above started: pending while the provider makes it, then
  // the saved file. The first reader to see it finished saves it; any other,
  // or a later read, answers with that same file, so it is never saved twice.
  @Get('/:id/submit/:jobId')
  async generateStatus(
    @GetOrgFromRequest() organization: Organization,
    @Param('id') id: string,
    @Param('jobId') jobId: string
  ) {
    if (!JOB_ID.test(jobId)) {
      throw new HttpException('Job not found', 404);
    }

    const thirdParty = await this._thirdPartyManager.getIntegrationById(
      organization.id,
      id
    );

    if (!thirdParty) {
      throw new HttpException('Integration not found', 404);
    }

    const instance = this._thirdPartyManager.getThirdPartyByName(
      thirdParty.identifier
    )?.instance;

    if (!instance?.checkData) {
      throw new HttpException('Invalid identifier', 400);
    }

    const slot = `third-party-job:${organization.id}:${id}:${jobId}`;
    const stored = await ioRedis.get(slot);
    if (stored) {
      return stored === JOB_SAVING ? { status: 'pending' } : JSON.parse(stored);
    }

    const { url, error } = await instance.checkData(
      AuthService.fixedDecryption(thirdParty.apiKey),
      jobId
    );
    if (error) {
      return { status: 'failed', error };
    }
    if (!url) {
      return { status: 'pending' };
    }

    if (!(await ioRedis.set(slot, JOB_SAVING, 'EX', JOB_SAVING_SECONDS, 'NX'))) {
      return { status: 'pending' };
    }
    try {
      const answer = {
        status: 'completed',
        media: await this.saveGenerated(organization.id, url),
      };
      await ioRedis.set(slot, JSON.stringify(answer), 'EX', JOB_RESULT_SECONDS);
      return answer;
    } catch (err) {
      await ioRedis.del(slot);
      throw err;
    }
  }

  // What a provider made, copied to storage and saved as made with AI, so a
  // post it goes on can carry the platform's "Made with AI" label.
  private async saveGenerated(org: string, url: string) {
    const file = await this.storage.uploadSimple(url);
    return this._mediaService.saveUploadedFile(
      org,
      file.split('/').pop()!,
      file,
      undefined,
      undefined,
      true
    );
  }

  @Post('/function/:id/:functionName')
  async callFunction(
    @GetOrgFromRequest() organization: Organization,
    @Param('id') id: string,
    @Param('functionName') functionName: string,
    @Body() data: ThirdPartyFunctionDto
  ) {
    const thirdParty = await this._thirdPartyManager.getIntegrationById(
      organization.id,
      id
    );

    if (!thirdParty) {
      throw new HttpException('Integration not found', 404);
    }

    const thirdPartyInstance = this._thirdPartyManager.getThirdPartyByName(
      thirdParty.identifier
    );

    if (!thirdPartyInstance) {
      throw new HttpException('Invalid identifier', 400);
    }

    // `functionName` comes straight off the URL and is run with the
    // decrypted API key as its first argument, so only the methods a
    // provider marks @DashboardFunction are reachable here. Resolving any
    // method of the provider's own prototype still let checkConnection,
    // sendData and importMedia through, past their own routes and checks.
    if (
      !this._thirdPartyManager.isDashboardCallable(
        thirdPartyInstance.instance,
        functionName
      )
    ) {
      throw new HttpException('Unknown function', 400);
    }

    return this._thirdPartyManager.callFunction(
      organization.id,
      thirdPartyInstance.instance,
      functionName,
      AuthService.fixedDecryption(thirdParty.apiKey),
      data
    );
  }

  @Post('/:id/import')
  async importMedia(
    @GetOrgFromRequest() organization: Organization,
    @Param('id') id: string,
    @Body() body: ImportMediaDto
  ) {
    const thirdParty = await this._thirdPartyManager.getIntegrationById(
      organization.id,
      id
    );

    if (!thirdParty) {
      throw new HttpException('Integration not found', 404);
    }

    const thirdPartyInstance = this._thirdPartyManager.getThirdPartyByName(
      thirdParty.identifier
    );

    if (!thirdPartyInstance) {
      throw new HttpException('Invalid identifier', 400);
    }

    const downloadUrls = await thirdPartyInstance?.instance?.['importMedia']?.(
      AuthService.fixedDecryption(thirdParty.apiKey),
      body.items
    );

    if (!downloadUrls || !Array.isArray(downloadUrls)) {
      throw new HttpException('Import not supported', 400);
    }

    const results = [];
    for (const item of downloadUrls) {
      const file = await this.storage.uploadSimple(item.url);
      const saved = await this._mediaService.saveUploadedFile(
        organization.id,
        file.split('/').pop(),
        file,
        item.name || undefined
      );
      results.push(saved);
    }

    return results;
  }

  @Post('/:identifier')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async addApiKey(
    @GetOrgFromRequest() organization: Organization,
    @Param('identifier') identifier: string,
    @Body('api') api: string
  ) {
    const thirdParty = this._thirdPartyManager.getThirdPartyByName(identifier);
    if (!thirdParty) {
      throw new HttpException('Invalid identifier', 400);
    }

    const connect = await thirdParty.instance.checkConnection(api);
    if (!connect) {
      throw new HttpException('Invalid API key', 400);
    }

    try {
      const save = await this._thirdPartyManager.saveIntegration(
        organization.id,
        identifier,
        api,
        {
          name: connect.name,
          username: connect.username,
          id: connect.id,
        }
      );

      return {
        id: save.id,
      };
    } catch (e) {
      console.log(e);
      throw new HttpException('Integration Already Exists', 400);
    }
  }
}
