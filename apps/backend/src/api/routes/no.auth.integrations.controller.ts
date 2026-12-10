import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Post,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { ConnectIntegrationDto } from '@gitroom/nestjs-libraries/dtos/integrations/connect.integration.dto';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import {
  CHANNEL_LIMIT_REACHED,
  IntegrationService,
} from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import { ApiTags } from '@nestjs/swagger';
import { NotEnoughScopesFilter } from '@gitroom/nestjs-libraries/integrations/integration.missing.scopes';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { AuthTokenDetails } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { NotEnoughScopes } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import {
  effectiveIsTrailing,
  pricing,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { PlatformCallbackDto } from '@gitroom/nestjs-libraries/dtos/integrations/platform.callback.dto';
import { PlatformCallbacksService } from '@gitroom/nestjs-libraries/database/prisma/platform-callbacks/platform-callbacks.service';
import { ThrottlerRealIpGuard } from '@gitroom/nestjs-libraries/throttler/throttler.provider';
import { PermissionsService } from '@gitroom/backend/services/auth/permissions/permissions.service';
import { AutomationService } from '@gitroom/nestjs-libraries/database/prisma/automations/automation.service';

@ApiTags('Integrations')
@Controller('/integrations')
export class NoAuthIntegrationsController {
  constructor(
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService,
    private _refreshIntegrationService: RefreshIntegrationService,
    private _organizationService: OrganizationService,
    private _platformCallbacksService: PlatformCallbacksService,
    private _permissionsService: PermissionsService,
    private _automationService: AutomationService
  ) {}

  @Get('/')
  getIntegrations() {
    return this._integrationManager.getAllIntegrations();
  }

  @Post('/social-connect/:integration')
  @CheckPolicies([AuthorizationActions.Create, Sections.CHANNEL])
  @UseFilters(new NotEnoughScopesFilter())
  async connectSocialMedia(
    @Param('integration') integration: string,
    @Body() body: ConnectIntegrationDto
  ) {
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration)
    ) {
      throw new Error('Integration not allowed');
    }

    const integrationProvider =
      this._integrationManager.getSocialIntegration(integration);

    // Every connect starts from an auth URL, which stored a code verifier and
    // the provider under the state, so a state connects only that provider.
    // Credential providers do not use the verifier, but it still says the
    // state is live, and the connect that saved a channel spends it. A state
    // issued before the provider was stored has none and keeps working for
    // the hour it lives.
    const storedVerifier = await ioRedis.get(`login:${body.state}`);
    const stateProvider = await ioRedis.get(`provider:${body.state}`);
    const getCodeVerifier = integrationProvider.customFields
      ? 'none'
      : storedVerifier;
    // Read first, so a refused link is logged with its workspace.
    const organization = await ioRedis.get(`organization:${body.state}`);
    // The state lives in Redis for an hour and is spent on use. A plain
    // Error here was a 500, "Internal server error", for what is an expired
    // or reused link. The wording must not match the two 400 messages the
    // frontend retries on (continue.integration.tsx).
    if (!storedVerifier || (stateProvider && stateProvider !== integration)) {
      console.log(
        `Connect link expired or already used for ${integration} in organization ${organization}`
      );
      throw new HttpException(
        'This connection link has expired or was already used. Start again from Add Channel.',
        HttpStatus.BAD_REQUEST
      );
    }

    if (!organization) {
      throw new Error('Organization not found');
    }

    // With its subscription: a Stripe trial is the flag the webhook keeps,
    // while an organization read alone fell back to the seven days from
    // signup, so a trial started at checkout weeks later read as over here
    // and running everywhere else (effectiveIsTrailing).
    const org = await this._organizationService.getOrgByIdWithSubscription(
      organization
    );
    if (!org) {
      throw new Error('Organization not found');
    }

    if (!integrationProvider.customFields) {
      await ioRedis.del(`login:${body.state}`);
      await ioRedis.del(`provider:${body.state}`);
    }

    const details = integrationProvider.externalUrl
      ? await ioRedis.get(`external:${body.state}`)
      : undefined;

    if (details) {
      await ioRedis.del(`external:${body.state}`);
    }

    const refresh = await ioRedis.get(`refresh:${body.state}`);
    if (refresh) {
      await ioRedis.del(`refresh:${body.state}`);
    }

    // The route above turns a locked provider away before the consent screen;
    // this is the one that actually creates the channel, so it checks too. A
    // state issued before the trial started must not still buy a connection.
    this._integrationService.assertConnectAllowed(
      integrationProvider,
      org,
      refresh || undefined
    );

    const onboarding = await ioRedis.get(`onboarding:${body.state}`);
    if (onboarding) {
      await ioRedis.del(`onboarding:${body.state}`);
    }

    // The login that did a reconnect: the channel's root moves to it.
    let reconnectedBy: string | undefined;

    const {
      error,
      accessToken,
      expiresIn,
      refreshToken,
      id,
      name,
      picture,
      username,
      additionalSettings,
      platformUserId,
      scopes,
      // eslint-disable-next-line no-async-promise-executor
    } = await new Promise<AuthTokenDetails>(async (res) => {
      try {
        const auth = await integrationProvider.authenticate(
          {
            code: body.code,
            codeVerifier: getCodeVerifier,
            refresh: body.refresh,
          },
          details ? JSON.parse(details) : undefined
        );

        if (typeof auth === 'string') {
          return res({
            error: auth,
            accessToken: '',
            id: '',
            name: '',
            picture: '',
            username: '',
            additionalSettings: [],
          });
        }

        if (refresh && integrationProvider.reConnect) {
          console.log('reconnect');
          try {
            const newAuth = await integrationProvider.reConnect(
              auth.id,
              refresh,
              auth.accessToken
            );
            reconnectedBy = auth.id ? String(auth.id) : undefined;
            // reConnect answers for the page; the person is still the one
            // who just logged in. The refresh token and its expiry come from
            // this new authentication: body.refresh is empty on the OAuth
            // callback, and storing it wiped the refresh token, so the
            // channel broke again as soon as the access token ran out.
            return res({
              ...newAuth,
              platformUserId: auth.platformUserId,
              refreshToken: auth.refreshToken,
              expiresIn: auth.expiresIn,
              // and so are the permissions that login granted
              scopes: auth.scopes,
            });
          } catch (err: any) {
            return res({
              error: err.message,
              accessToken: '',
              id: '',
              name: '',
              picture: '',
              username: '',
              additionalSettings: [],
            });
          }
        }

        return res(auth);
      } catch (err) {
        if (err instanceof NotEnoughScopes) {
          return res({
            error: err.message,
            accessToken: '',
            id: '',
            name: '',
            picture: '',
            username: '',
            additionalSettings: [],
          });
        }

        // The message and the provider's error code only: the error object of
        // a failed token exchange can carry the request, code and secrets
        // included.
        const failure = err as any;
        console.error(
          `Authentication failed for ${integration}:`,
          [
            failure?.name,
            failure?.message,
            failure?.response?.data?.error,
            failure?.response?.data?.error_description,
          ]
            .filter((p) => typeof p === 'string' && p)
            .join(' | ') || String(err)
        );
        return res({
          error: 'Authentication failed',
          accessToken: '',
          id: '',
          name: '',
          picture: '',
          username: '',
          additionalSettings: [],
        });
      }
    });

    if (error) {
      console.log(
        `Connect rejected for ${integration} in organization ${org.id}${
          refresh ? `, reconnect of channel ${refresh}` : ''
        }: ${error}`
      );
      throw new NotEnoughScopes(error);
    }

    if (!id) {
      throw new NotEnoughScopes('Invalid API key');
    }

    let validName = name;
    if (!validName) {
      if (username) {
        validName = username.split('.')[0] ?? username;
      } else {
        validName = `Channel_${String(id).slice(0, 8)}`;
      }
    }

    // One trial per channel, as in Postiz: a channel another workspace has
    // already connected cannot be brought into a trial. Not a feature lock,
    // so TRIAL_FEATURE_LOCKS leaves it on either way.
    if (
      effectiveIsTrailing(org) &&
      (await this._integrationService.checkPreviousConnections(
        org.id,
        String(id)
      ))
    ) {
      throw new HttpException('', 412);
    }

    // Fetch pages if this is a two-step provider and not a refresh. Runs before
    // the channel is saved, so a failed fetch never leaves a channel behind
    let pages: any[] = [];
    if (integrationProvider.isBetweenSteps && !refresh) {
      try {
        // Check which method the provider uses (pages or companies)
        const fetchMethod =
          'pages' in integrationProvider
            ? 'pages'
            : 'companies' in integrationProvider
            ? 'companies'
            : null;

        if (fetchMethod) {
          // @ts-ignore - dynamic method call
          pages = await integrationProvider[fetchMethod](accessToken);
        }
      } catch (err) {
        // The message only: a failed request's error can carry its headers,
        // the access token included.
        console.log(
          'Failed to fetch pages:',
          (err as { message?: string })?.message || String(err)
        );
        throw new NotEnoughScopes(
          err instanceof NotEnoughScopes
            ? err.message
            : 'We could not load the pages or accounts of this channel right now, please try connecting it again in a few minutes'
        );
      }
    }

    // The save matches a channel by its id alone, so an id the workspace
    // already has on another provider would take that channel over.
    // Credential, web3 and custom-instance providers get the id from what the
    // person typed or from a server they chose, not from the platform, so
    // they never replace another provider's channel. Before any write.
    if (
      integrationProvider.customFields ||
      integrationProvider.isWeb3 ||
      integrationProvider.externalUrl
    ) {
      const existing =
        await this._integrationService.getIntegrationByInternalId(
          org.id,
          String(id)
        );
      if (existing && existing.providerIdentifier !== integration) {
        throw new NotEnoughScopes(
          'This account is already connected to this workspace as another channel'
        );
      }
    }

    if (refresh && String(id) !== String(refresh)) {
      // A reconnect that returns a different id is either the wrong account or
      // a channel migrating to another provider (MIGRATE_PROVIDERS) - the two
      // apps return different app-scoped ids, so the channel is matched by
      // profile and moved in place. Throws for anything else. Runs after every
      // check that can reject the connect, so a rejection can never leave a
      // half-migrated channel behind. The channel limit below comes after it
      // and refuses only a connect that migrated nothing.
      try {
        await this._integrationService.migrateIntegration(
          org.id,
          refresh,
          integration,
          { id: String(id), username }
        );
      } catch (err) {
        // The message only, and without the handle one of them names: our
        // logs name a channel by its id. Not the id of the account that
        // logged in either, which is not a channel of this workspace.
        console.log(
          `Reconnect rejected for ${integration} channel ${refresh} in organization ${org.id}:`,
          String((err as { message?: string })?.message || err).replace(
            /@[^\s)]+/g,
            '@[hidden]'
          )
        );
        throw err;
      }
    } else if (!refresh) {
      // A fresh connect of a migration target for an account the org already
      // has on the source provider adopts that channel instead of creating a
      // duplicate. No-op for everything else.
      await this._integrationService.migrateIntegrationOnConnect(
        org.id,
        integration,
        { id: String(id), username }
      );
    }

    // The guard skips this route (no org on the request), and the plan was
    // checked when the auth URL or connect link was made, up to an hour ago,
    // or never for an enterprise one. A channel the workspace has already (a
    // reconnect, or one the migration above moved to this id) takes no new
    // slot, a disconnected one included: a workspace past its limit (a
    // downgrade keeps its channels) must still be able to repair the channels
    // it has. ?refresh= is only the caller's word, so it exempts nothing. For a
    // new channel the count and the save take one turn, so two connects
    // finished together cannot both take the last slot. A reconnect takes no
    // slot and saves at once, without waiting behind a long page save.
    const isNewChannel = async () =>
      !(await this._integrationService.getIntegrationByInternalId(
        org.id,
        String(id)
      ));
    const save = () =>
      this._integrationService.createOrUpdateIntegration(
        additionalSettings,
        !!integrationProvider.oneTimeToken,
        org.id,
        validName.trim(),
        picture,
        'social',
        String(id),
        integration,
        accessToken,
        refreshToken,
        expiresIn,
        username,
        refresh ? false : integrationProvider.isBetweenSteps,
        body.refresh,
        +body.timezone,
        details
          ? AuthService.fixedEncryption(details)
          : integrationProvider.customFields
          ? AuthService.fixedEncryption(
              Buffer.from(body.code, 'base64').toString()
            )
          : integrationProvider.isChromeExtension
          ? AuthService.fixedEncryption(
              Buffer.from(body.code, 'base64').toString()
            )
          : undefined,
        platformUserId,
        // A oneTimeToken provider shares its tokens by root, so every
        // connect states it: the login that reconnected, or the id it
        // connected with (its login) when there was no page to reconnect.
        reconnectedBy ||
          (integrationProvider.oneTimeToken &&
          !(refresh && integrationProvider.reConnect)
          ? String(id)
          : undefined),
        // not a token renewal
        undefined,
        scopes
      );
    const createUpdate = (await isNewChannel())
      ? await this._integrationService.withChannelSlots(
          org.id,
          async () => {
            // Asked again in the turn: a connect of the same account that
            // held it may have saved the channel meanwhile.
            if (await isNewChannel()) {
              const ability = await this._permissionsService.check(
                org.id,
                org.createdAt,
                'USER',
                [[AuthorizationActions.Create, Sections.CHANNEL]]
              );
              if (!ability.can(AuthorizationActions.Create, Sections.CHANNEL)) {
                throw new NotEnoughScopes(CHANNEL_LIMIT_REACHED);
              }
            }
            return save();
          },
          // An OAuth connect's state is spent by now, so it cannot be sent
          // again (a credential connect could be, and Add Channel works too)
          'Another channel is being added to this workspace right now. Wait a moment, then start again from Add Channel.'
        )
      : await save();

    // A credential provider's state stays usable while the typed details are
    // wrong, and is spent by the connect that saved a channel
    if (integrationProvider.customFields) {
      await ioRedis.del(`login:${body.state}`);
      await ioRedis.del(`provider:${body.state}`);
    }

    // A reconnect of a channel connected before its provider kept facts
    // about it (YouTube's made-for-kids answer) fills the missing ones.
    if (refresh) {
      await this._refreshIntegrationService.addMissingSettings(
        createUpdate,
        integrationProvider,
        accessToken
      );
    }

    this._refreshIntegrationService
      .startRefreshWorkflow(org.id, createUpdate.id, integrationProvider)
      .catch((err) => {
        console.log(err);
      });

    // A channel connected or reconnected here gets its automations' comments
    // now, not at the daily subscription. A page still to be picked waits for
    // the pick. Nothing happens unless comment automations are on.
    this._automationService
      .subscribeIntegration(org.id, createUpdate.id)
      .catch(() => {});

    const webhookUrl = await ioRedis.get(`webhookUrl:${body.state}`);
    if (webhookUrl) {
      try {
        await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            params: AuthService.signJWT({
              apiKey: org.apiKey,
            }),
          }),
          // @ts-ignore — undici option, not in lib.dom fetch types
          dispatcher: getSsrfSafeDispatcher(),
        });
      } catch (err) {}

      await ioRedis.del(`webhookUrl:${body.state}`);
    }

    const returnURL = await ioRedis.get(`redirect:${body.state}`);
    if (returnURL) {
      await ioRedis.del(`redirect:${body.state}`);
    }

    // A connect link's address: shown as a button on the confirmation, never
    // followed on its own, since whoever made the link chose it
    const continueURL = await ioRedis.get(`continue:${body.state}`);
    if (continueURL) {
      await ioRedis.del(`continue:${body.state}`);
    }

    // A connect link is good for one sign-in that connects a channel: the
    // channel is saved, so it is spent (the page pick after it goes by the state)
    await this._integrationService.spendConnectLink(body.state);

    // The page picker marks the pages that are channels of this workspace
    // already (picking one reconnects it) and caps the others at the room the
    // plan has, as the save counts them. The workspace is the state's, never
    // a session's, and the answer is ids of the person's own pages and a
    // count. A connect link made without allowMultiple picks one page.
    const pagePicker = pages.length
      ? {
          // The save counts the pages again, so a picker without the limits
          // still saves only what the plan takes: never fail a connect that
          // saved its channel over them
          ...(await this._integrationService
            .pagePickerLimits(
              org.id,
              createUpdate.id,
              pages.map((page) => String(page?.id)),
              () => this._permissionsService.channelsLeft(org.id)
            )
            .catch((err: unknown) => {
              console.log(
                'Could not count the page picker limits:',
                (err as Error)?.message || String(err)
              );
              return {};
            })),
          ...((await ioRedis.get(`singlePage:${body.state}`))
            ? { singlePage: true }
            : {}),
        }
      : {};

    const extensionToken = integrationProvider.isChromeExtension
      ? AuthService.signJWT({
          integrationId: createUpdate.id,
          organizationId: org.id,
          internalId: String(id),
          provider: integration,
        })
      : undefined;

    // Never leak stored credentials (signed/encrypted secrets) back to the
    // caller. These columns hold the integration access token, refresh token
    // and encrypted custom instance details and must stay server-side.
    const {
      token: _token,
      refreshToken: _refreshToken,
      customInstanceDetails: _customInstanceDetails,
      ...safeIntegration
    } = createUpdate as any;

    return {
      ...safeIntegration,
      onboarding: onboarding === 'true',
      pages,
      ...pagePicker,
      ...(returnURL ? { returnURL } : {}),
      ...(continueURL ? { continueURL } : {}),
      ...(extensionToken ? { extensionToken } : {}),
    };
  }

  // Capped per IP, since a save can ask the platform about many pages
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 30, ttl: 3600000 } })
  @Post('/public/provider/:id/connect')
  async saveProviderPage(@Param('id') id: string, @Body() body: any) {
    if (!body.state) {
      throw new HttpException('Invalid state', HttpStatus.BAD_REQUEST);
    }

    const organization = await ioRedis.get(`organization:${body.state}`);
    if (!organization) {
      throw new HttpException('Organization not found', HttpStatus.NOT_FOUND);
    }

    // A connect link made without allowMultiple adds one page
    if (
      Array.isArray(body.pages) &&
      body.pages.length > 1 &&
      (await ioRedis.get(`singlePage:${body.state}`))
    ) {
      throw new HttpException(
        'This connection link adds one page or account. Pick one, or ask for a link that allows several.',
        HttpStatus.BAD_REQUEST
      );
    }

    const org = await this._organizationService.getOrgByIdWithSubscription(
      organization
    );
    if (!org) {
      throw new HttpException('Organization not found', HttpStatus.NOT_FOUND);
    }

    // As on the signed-in route: every page past the first is counted
    const saved = await this._integrationService.saveProviderPage(
      org.id,
      id,
      body,
      () => this._permissionsService.channelsLeft(org.id),
      org.subscription?.totalChannels || pricing.FREE.channel
    );

    // As on the signed-in route: the picked pages get their automations'
    // comments now
    for (const channelId of saved.ids) {
      this._automationService
        .subscribeIntegration(org.id, channelId)
        .catch(() => {});
    }

    return saved;
  }

  // The page of a connect link (POST /public/v1/integrations/connect or the
  // integrationConnectTool of the MCP): the person who opens it may have no
  // PostQueen account
  @Get('/public/connect/:token')
  getConnectLink(@Param('token') token: string) {
    return this._integrationService.getConnectLink(token);
  }

  // Capped per IP, since every attempt asks the platform for a new auth URL
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 30, ttl: 3600000 } })
  @Post('/public/connect/:token')
  async startConnectLink(@Param('token') token: string) {
    // There is no org on the request for @CheckPolicies, and the link can be
    // older than the last channel the plan allows (or come from the MCP)
    const org = await this._organizationService.getOrgById(
      await this._integrationService.getConnectLinkOrganization(token)
    );
    if (!org || org.deletedAt) {
      throw new HttpException(
        'This connection link expired, please ask for a new one',
        HttpStatus.NOT_FOUND
      );
    }

    const ability = await this._permissionsService.check(
      org.id,
      org.createdAt,
      'USER',
      [[AuthorizationActions.Create, Sections.CHANNEL]]
    );
    if (!ability.can(AuthorizationActions.Create, Sections.CHANNEL)) {
      throw new HttpException(CHANNEL_LIMIT_REACHED, HttpStatus.BAD_REQUEST);
    }

    return this._integrationService.startConnectLink(token);
  }

  @Post('/extension-refresh')
  async extensionRefreshCookies(
    @Body() body: { jwt: string; cookies: string }
  ) {
    let payload: any;
    try {
      payload = AuthService.verifyJWT(body.jwt);
    } catch {
      throw new HttpException('Invalid token', 401);
    }

    const { integrationId, organizationId, internalId, provider } = payload;
    if (
      [integrationId, organizationId, internalId, provider].some(
        (value) => !value || typeof value !== 'string'
      )
    ) {
      throw new HttpException('Invalid token payload', 400);
    }

    const integration = await this._integrationService.getIntegrationById(
      organizationId,
      integrationId
    );
    // A removed channel stays removed: refreshing it would store fresh
    // cookies and bring it back through createOrUpdateIntegration.
    if (
      !integration ||
      integration.deletedAt ||
      integration.internalId !== internalId ||
      integration.providerIdentifier !== provider
    ) {
      throw new HttpException('Integration not found', 404);
    }

    const integrationProvider =
      this._integrationManager.getSocialIntegration(provider);
    if (!integrationProvider?.isChromeExtension) {
      throw new HttpException('Not a Chrome extension integration', 400);
    }

    const authResult = await integrationProvider.authenticate({
      code: body.cookies,
      codeVerifier: '',
    });

    if (typeof authResult === 'string') {
      throw new HttpException(authResult, 400);
    }

    if (String(authResult.id) !== String(integration.internalId)) {
      await this._integrationService.refreshNeeded(
        organizationId,
        integrationId
      );
      return { success: false, reason: 'account_mismatch' };
    }

    await this._integrationService.createOrUpdateIntegration(
      undefined,
      false,
      organizationId,
      integration.name,
      undefined,
      'social',
      integration.internalId,
      integration.providerIdentifier,
      authResult.accessToken,
      '',
      authResult.expiresIn,
      undefined,
      false,
      undefined,
      undefined,
      // Encrypt, do not sign. A JWT payload is base64, not encryption, so every
      // channel that had ever refreshed kept its provider session cookies
      // readable in `customInstanceDetails` — a DB dump, replica or backup
      // handed over working credentials. The connect path above (`:240-246`)
      // already uses `fixedEncryption`; this is the same data.
      //
      // Backward compatible: `skool.provider.ts:37-51` tries `fixedDecryption`
      // first and falls back to `verifyJWT`, so rows written the old way keep
      // working and nobody has to reconnect.
      AuthService.fixedEncryption(
        Buffer.from(body.cookies, 'base64').toString()
      )
    );

    return { success: true };
  }

  // Called by the platform itself, with no session: the request carries its
  // own signature, which the provider checks against its app secret. These
  // are the URLs set in the platform's app dashboard, one pair per app.
  @Post('/:integration/platform-deletion')
  @HttpCode(200)
  platformDeletion(
    @Param('integration') integration: string,
    @Body() body: PlatformCallbackDto
  ) {
    return this._platformCallbacksService.deletion(
      integration,
      body.signed_request
    );
  }

  @Post('/:integration/platform-deauthorize')
  @HttpCode(200)
  platformDeauthorize(
    @Param('integration') integration: string,
    @Body() body: PlatformCallbackDto
  ) {
    return this._platformCallbacksService.deauthorize(
      integration,
      body.signed_request
    );
  }
}
