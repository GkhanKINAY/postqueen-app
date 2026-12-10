import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { Organization, User } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { IntegrationFunctionDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.function.dto';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import { pricing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { ApiTags } from '@nestjs/swagger';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { IntegrationTimeDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.time.dto';
import { CustomerNameDto } from '@gitroom/nestjs-libraries/dtos/integrations/customer.name.dto';
import { IntegrationNameDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.name.dto';
import { PlugDto } from '@gitroom/nestjs-libraries/dtos/plugs/plug.dto';
import {
  Disconnect,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';

import { timer } from '@gitroom/helpers/utils/timer';
import { isAppRedirectTarget } from '@gitroom/helpers/auth/same-origin';
import { TelegramProvider } from '@gitroom/nestjs-libraries/integrations/social/telegram.provider';
import { MoltbookProvider } from '@gitroom/nestjs-libraries/integrations/social/moltbook.provider';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { uniqBy } from 'lodash';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { PermissionsService } from '@gitroom/backend/services/auth/permissions/permissions.service';
import { AutomationService } from '@gitroom/nestjs-libraries/database/prisma/automations/automation.service';

@ApiTags('Integrations')
@Controller('/integrations')
export class IntegrationsController {
  constructor(
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _postService: PostsService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _permissionsService: PermissionsService,
    private _automationService: AutomationService
  ) {}

  // The guard skips this route (permissions.guard.ts): the first page takes
  // the slot the login's row holds already, and every page past it is counted
  // by the save itself.
  @Post('/provider/:id/connect')
  @CheckPolicies([AuthorizationActions.Create, Sections.CHANNEL])
  async saveProviderPage(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: any
  ) {
    const saved = await this._integrationService.saveProviderPage(
      org.id,
      id,
      body,
      () => this._permissionsService.channelsLeft(org.id),
      // As /enable reads it
      // @ts-ignore
      org?.subscription?.totalChannels || pricing.FREE.channel
    );

    // A picked page gets its automations' comments now, not at the daily
    // subscription. Nothing happens unless comment automations are on.
    for (const channelId of saved.ids) {
      this._automationService
        .subscribeIntegration(org.id, channelId)
        .catch(() => {});
    }

    return saved;
  }

  // What the save above takes: how many pages that are not channels yet
  // (`maxNew`, left out without a limit), counted as the save counts them,
  // for the Configure Channel dialog's picker
  @Get('/provider/:id/limits')
  getProviderPageLimits(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._integrationService.pagePickerLimits(
      org.id,
      id,
      undefined,
      () => this._permissionsService.channelsLeft(org.id)
    );
  }

  @Get('/:identifier/internal-plugs')
  getInternalPlugs(
    @GetOrgFromRequest() org: Organization,
    @Param('identifier') identifier: string
  ) {
    return this._integrationService.getInternalPlugs(org.id, identifier);
  }

  @Get('/customers')
  getCustomers(@GetOrgFromRequest() org: Organization) {
    return this._integrationService.customers(org.id);
  }

  @Put('/customers/:id')
  async updateCustomerName(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: CustomerNameDto
  ) {
    return this._integrationService.updateCustomerName(org.id, id, body.name);
  }

  @Put('/:id/group')
  async updateIntegrationGroup(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { group: string }
  ) {
    return this._integrationService.updateIntegrationGroup(
      org.id,
      id,
      body.group
    );
  }

  @Put('/:id/customer-name')
  async updateOnCustomerName(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { name: string }
  ) {
    return this._integrationService.updateOnCustomerName(org.id, id, body.name);
  }

  @Put('/:id/custom-name')
  async updateCustomName(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: IntegrationNameDto
  ) {
    return this._integrationService.updateCustomName(org.id, id, body.name);
  }

  @Get('/list')
  async getIntegrationList(@GetOrgFromRequest() org: Organization) {
    const list = await this._integrationService.getIntegrationsList(org.id);

    // The permissions of channels connected before they were saved, read in
    // the background: the next load has them
    this._automationService.fillMissingScopes(org.id, list).catch(() => {});

    return {
      integrations: await Promise.all(
        list.map(async (p) => {
          const findIntegration = this._integrationManager.getSocialIntegration(
            p.providerIdentifier
          );
          return {
            // A name the user gave the channel here wins; the provider's own
            // name stays in `name` so a refresh never overwrites the rename.
            name: p.customName || p.name,
            originalName: p.name,
            id: p.id,
            internalId: p.internalId,
            disabled: p.disabled,
            editor: findIntegration.editor,
            // The settings key of the platform's "Made with AI" label, which
            // the composer ticks when media our generators made is attached.
            aiLabelSetting: findIntegration?.aiLabelSetting || null,
            stripLinks: !!findIntegration?.stripLinks?.(),
            // Whether this channel can publish a comment at all, derived from
            // the provider exactly as the post workflow's `isCommentable`
            // activity derives it. The composer used to decide this from a
            // `comments` argument hand-written in each provider's own .tsx, and
            // the two sets had drifted: devto, dribbble, gmb, hashnode,
            // listmonk and wordpress implement no `comment()` yet never
            // declared it, so the composer offered extra parts that the
            // workflow then dropped.
            canComment: !!findIntegration?.comment,
            picture: p.picture || '/no-picture.jpg',
            identifier: p.providerIdentifier,
            inBetweenSteps: this._integrationService.needsPageSelection(
              p,
              findIntegration
            ),
            refreshNeeded: p.refreshNeeded,
            isCustomFields: !!findIntegration.customFields,
            isChromeExtension: !!findIntegration.isChromeExtension,
            ...(findIntegration.customFields
              ? { customFields: await findIntegration.customFields() }
              : {}),
            display: p.profile,
            type: p.type,
            time: JSON.parse(p.postingTimes),
            changeProfilePicture: !!findIntegration?.changeProfilePicture,
            changeNickName: !!findIntegration?.changeNickname,
            analytics:
              !!findIntegration?.analytics &&
              !findIntegration.analyticsDisabled?.(),
            analyticsIntervals: findIntegration?.analyticsIntervals || [],
            postAnalytics:
              !!findIntegration?.postsAnalytics &&
              !findIntegration.analyticsDisabled?.(),
            // Whether a published post's Statistics can show the network's
            // own numbers for it (postAnalytics), not only short link clicks.
            postStatistics:
              !!findIntegration?.postAnalytics &&
              !findIntegration.analyticsDisabled?.(),
            analyticsManualOnly:
              !!findIntegration?.analyticsManualOnly &&
              !!findIntegration?.postsAnalytics &&
              !findIntegration.analyticsDisabled?.(),
            customer: p.customer,
            additionalSettings: p.additionalSettings || '[]',
            // the comment automation actions this channel's permissions
            // allow, none while comment automations are off
            automations: this._automationService.channelActions(p),
          };
        })
      ),
    };
  }

  @Post('/:id/settings')
  async updateProviderSettings(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body('additionalSettings') body: string
  ) {
    if (typeof body !== 'string') {
      throw new Error('Invalid body');
    }

    await this._integrationService.updateProviderSettings(org.id, id, body);
  }
  @Post('/:id/nickname')
  async setNickname(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { name: string; picture: string }
  ) {
    const integration =
      await this._integrationService.getIntegrationByIdNotDeleted(org.id, id);
    if (!integration) {
      throw new Error('Invalid integration');
    }

    const manager = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (!manager.changeProfilePicture && !manager.changeNickname) {
      throw new Error('Invalid integration');
    }

    const { url } = manager.changeProfilePicture
      ? await manager.changeProfilePicture(
          integration.internalId,
          integration.token,
          body.picture
        )
      : { url: '' };

    const { name } = manager.changeNickname
      ? await manager.changeNickname(
          integration.internalId,
          integration.token,
          body.name
        )
      : { name: '' };

    return this._integrationService.updateNameAndUrl(id, name, url);
  }

  @Get('/:id')
  getSingleIntegration(
    @Param('id') id: string,
    @Query('order') order: string,
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization
  ) {
    return this._integrationService.getIntegrationForOrder(
      id,
      order,
      user.id,
      org.id
    );
  }

  @Get('/social/:integration')
  @CheckPolicies([AuthorizationActions.Create, Sections.CHANNEL])
  async getIntegrationUrl(
    @Param('integration') integration: string,
    @Query('refresh') refresh: string,
    @Query('externalUrl') externalUrl: string,
    @Query('redirectUrl') redirectUrl: string,
    @Query('onboarding') onboarding: string,
    @GetOrgFromRequest() org: Organization
  ) {
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration)
    ) {
      throw new Error('Integration not allowed');
    }

    // A provider migrated via MIGRATE_PROVIDERS reconnects through its target
    // provider's OAuth: the callback lands on the target and the channel is
    // migrated in place (see migrateIntegration).
    const migrateTo = refresh
      ? this._integrationManager.getMigrationTarget(integration)
      : undefined;

    const integrationProvider = this._integrationManager.getSocialIntegration(
      migrateTo || integration
    );

    // Before the OAuth URL is even issued, so a locked provider says why here
    // rather than sending someone to a consent screen that leads nowhere.
    this._integrationService.assertConnectAllowed(
      integrationProvider,
      org,
      refresh
    );

    if (integrationProvider.externalUrl && !externalUrl) {
      throw new Error('Missing external url');
    }

    try {
      const getExternalUrl = integrationProvider.externalUrl
        ? {
            ...(await integrationProvider.externalUrl(externalUrl)),
            instanceUrl: externalUrl,
          }
        : undefined;

      const { codeVerifier, state, url } =
        await integrationProvider.generateAuthUrl(getExternalUrl);

      if (refresh) {
        await ioRedis.set(`refresh:${state}`, refresh, 'EX', 3600);
      }

      if (onboarding === 'true') {
        await ioRedis.set(`onboarding:${state}`, 'true', 'EX', 3600);
      }

      // The callback page follows it on its own, so only a page of this app
      // or the mobile app's deep link: any other address is left out, and the
      // connect ends on the app's own page as it does without one.
      if (isAppRedirectTarget(redirectUrl)) {
        await ioRedis.set(`redirect:${state}`, redirectUrl, 'EX', 3600);
      }

      await ioRedis.set(`organization:${state}`, org.id, 'EX', 3600);
      await ioRedis.set(`login:${state}`, codeVerifier, 'EX', 3600);
      // The only provider this state may connect: the callback's (on a
      // migrating reconnect, the migration target)
      await ioRedis.set(
        `provider:${state}`,
        integrationProvider.identifier,
        'EX',
        3600
      );
      await ioRedis.set(
        `external:${state}`,
        JSON.stringify(getExternalUrl),
        'EX',
        3600
      );

      return { url };
    } catch (err) {
      return { err: true };
    }
  }

  @Post('/:id/time')
  async setTime(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: IntegrationTimeDto
  ) {
    return this._integrationService.setTimes(org.id, id, body);
  }

  @Post('/mentions')
  async mentions(
    @GetOrgFromRequest() org: Organization,
    @Body() body: IntegrationFunctionDto
  ) {
    const getIntegration =
      await this._integrationService.getIntegrationByIdNotDeleted(
        org.id,
        body.id
      );
    if (!getIntegration) {
      throw new Error('Invalid integration');
    }

    let newList: any[] | { none: true } = [];
    try {
      // Always the mention lookup: what comes back is cached for every
      // organization on that platform, so no other allowed method may fill it
      newList =
        (await this.functionIntegration(org, { ...body, name: 'mention' })) ||
        [];
    } catch (err) {
      console.log(err);
    }

    if (!Array.isArray(newList) && newList?.none) {
      return newList;
    }

    const list = await this._integrationService.getMentions(
      getIntegration.providerIdentifier,
      body?.data?.query
    );

    if (Array.isArray(newList) && newList.length) {
      await this._integrationService.insertMentions(
        getIntegration.providerIdentifier,
        newList
          .map((p: any) => ({
            name: p.label || '',
            username: p.id || '',
            image: p.image || '',
            doNotCache: p.doNotCache || false,
          }))
          .filter((f: any) => f.name && !f.doNotCache)
      );
    }

    return uniqBy(
      [
        ...list.map((p) => ({
          id: p.username,
          image: p.image,
          label: p.name,
        })),
        ...(newList as any[]),
      ],
      (p) => p.id
    ).filter((f) => f.label && f.id);
  }

  @Post('/function')
  async functionIntegration(
    @GetOrgFromRequest() org: Organization,
    @Body() body: IntegrationFunctionDto,
    // Set on the one call again after a renewal: a token refused right after
    // it was renewed is not renewed a second time, or it would never end.
    renewed = false
  ): Promise<any> {
    const getIntegration =
      await this._integrationService.getIntegrationByIdNotDeleted(
        org.id,
        body.id
      );
    if (!getIntegration) {
      throw new Error('Invalid integration');
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );
    if (!integrationProvider) {
      throw new Error('Invalid provider');
    }

    if (
      !this._integrationService.isCallableFunction(
        getIntegration.providerIdentifier,
        body.name
      )
    ) {
      throw new BadRequestException('This function cannot be called');
    }

    // As checkAnalytics does: a token past its stored expiry is refreshed
    // first, or the page listing fails on it and the picker shows nothing.
    // Only for a channel that still has to select its page: other channels
    // post fine past the stored expiration, a failed refresh would flag them.
    // And only when it still has to once the renewal has written
    // inBetweenSteps: false (the login's id in place of a page's): a channel
    // that has only the flag would come out of it looking finished, its
    // page never picked. Not for a provider that cannot renew a token: its
    // refresh only fails, flags the channel and emails a reconnect request.
    if (
      !integrationProvider.cannotRefreshToken &&
      this._integrationService.needsPageSelection(
        { ...getIntegration, inBetweenSteps: false },
        integrationProvider
      ) &&
      this._refreshIntegrationService.isExpired(getIntegration)
    ) {
      const data = await this._refreshIntegrationService.refresh(
        getIntegration
      );

      if (!data) {
        return false;
      }

      getIntegration.token = data.accessToken;
      getIntegration.refreshToken = data.refreshToken;

      if (integrationProvider.refreshWait) {
        await timer(10000);
      }
    }

    // @ts-ignore
    if (integrationProvider[body.name]) {
      try {
        const load = await this._integrationService.withFunctionCredits(
          org.id,
          getIntegration,
          body.name,
          body.data,
          () =>
            // @ts-ignore
            integrationProvider[body.name](
              getIntegration.token,
              body.data,
              getIntegration.internalId,
              getIntegration
            )
        );

        return load;
      } catch (err) {
        // The platform will keep rejecting this channel until the user
        // re-connects it: mark it as needing a refresh instead of retrying.
        if (err instanceof Disconnect) {
          await this._integrationService.disconnectChannel(
            org.id,
            getIntegration
          );
          return false;
        }

        // Renewed once, and not for a provider with nothing to renew with:
        // its refresh could only flag the channel. A renewal that failed,
        // refused or not answered, answers false as the other failures do.
        if (err instanceof RefreshToken) {
          if (renewed || integrationProvider.cannotRefreshToken) {
            return false;
          }

          const data = await this._refreshIntegrationService.refresh(
            getIntegration
          );

          if (!data) {
            return false;
          }

          const { accessToken } = data;

          if (accessToken) {
            if (integrationProvider.refreshWait) {
              await timer(10000);
            }
            return this.functionIntegration(org, body, true);
          }

          return false;
        }

        return false;
      }
    }
    throw new Error('Function not found');
  }

  @Post('/disable')
  disableChannel(
    @GetOrgFromRequest() org: Organization,
    @Body('id') id: string
  ) {
    return this._integrationService.disableChannel(org.id, id);
  }

  @Post('/enable')
  async enableChannel(
    @GetOrgFromRequest() org: Organization,
    @Body('id') id: string
  ) {
    const enabled = await this._integrationService.enableChannel(
      org.id,
      // @ts-ignore
      org?.subscription?.totalChannels || pricing.FREE.channel,
      id
    );

    // A channel switched back on gets its automations' comments now, not at
    // the daily subscription. Nothing happens unless comment automations are
    // on.
    this._automationService.subscribeIntegration(org.id, id).catch(() => {});

    return enabled;
  }

  @Delete('/')
  async deleteChannel(
    @GetOrgFromRequest() org: Organization,
    @Body('id') id: string
  ) {
    const isTherePosts = await this._integrationService.getPostsForChannel(
      org.id,
      id
    );
    if (isTherePosts.length) {
      // Wait for these. Fired without await, deleteChannel returned first and
      // the posts were deleted afterwards or not at all — deletePost is also
      // what terminates their Temporal workflows, so a straggler could still
      // publish to a channel the user believes is gone.
      await this._postService.deletePostsByGroups(
        org.id,
        isTherePosts.map((post) => post.group)
      );
    }

    return this._integrationService.deleteChannel(org.id, id);
  }

  @Get('/plug/list')
  async getPlugList(@GetOrgFromRequest() org: Organization) {
    return { plugs: await this._integrationService.getAllPlugs(org.id) };
  }

  @Get('/:id/plugs')
  async getPlugsByIntegrationId(
    @Param('id') id: string,
    @GetOrgFromRequest() org: Organization
  ) {
    return this._integrationService.getPlugsByIntegrationId(org.id, id);
  }

  @Post('/:id/plugs')
  async postPlugsByIntegrationId(
    @Param('id') id: string,
    @GetOrgFromRequest() org: Organization,
    @Body() body: PlugDto
  ) {
    return this._integrationService.createOrUpdatePlug(org.id, id, body);
  }

  @Put('/plugs/:id/activate')
  async changePlugActivation(
    @Param('id') id: string,
    @GetOrgFromRequest() org: Organization,
    @Body('status') status: boolean
  ) {
    return this._integrationService.changePlugActivation(org.id, id, status);
  }

  @Get('/telegram/links')
  async getTelegramLinks() {
    return new TelegramProvider().getBotLinks();
  }

  @Get('/telegram/updates')
  async getUpdates(@Query() query: { word: string; id?: number }) {
    return new TelegramProvider().getBotId(query);
  }

  @Post('/moltbook/register')
  async moltbookRegister(@Body() body: { name: string; description: string }) {
    try {
      const provider = new MoltbookProvider();
      const result = await provider.registerAgent(body.name, body.description);
      return {
        apiKey: result.api_key,
        claimUrl: result.claim_url,
        verificationCode: result.verification_code,
      };
    } catch (err: any) {
      return { error: err.message || 'Registration failed' };
    }
  }

  @Get('/moltbook/status')
  async moltbookStatus(@Query('apiKey') apiKey: string) {
    try {
      const provider = new MoltbookProvider();
      const result = await provider.checkAgentStatus(apiKey);
      return { claimed: result?.status === 'claimed' };
    } catch (err) {
      return { claimed: false };
    }
  }
}
