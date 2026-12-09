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

  // A provider that takes minutes answers a job, which the browser asks
  // about on the route below (ThirdPartyManager.submit).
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

    return this._thirdPartyManager.submit(
      organization.id,
      thirdPartyInstance.instance,
      AuthService.fixedDecryption(thirdParty.apiKey),
      data,
      idempotencyKey
    );
  }

  @Get('/:id/submit/:jobId')
  async generateStatus(
    @GetOrgFromRequest() organization: Organization,
    @Param('id') id: string,
    @Param('jobId') jobId: string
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

    return this._thirdPartyManager.jobStatus(
      organization.id,
      id,
      thirdPartyInstance.instance,
      AuthService.fixedDecryption(thirdParty.apiKey),
      jobId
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
      // A provider says which of its files its AI made.
      const saved = await this._mediaService.saveUploadedFile(
        organization.id,
        file.split('/').pop(),
        file,
        item.name || undefined,
        undefined,
        item.aiGenerated === true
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
