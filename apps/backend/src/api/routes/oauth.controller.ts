import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import { OAuthService } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { User, Organization } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { AuthorizeOAuthQueryDto, ApproveOAuthDto } from '@gitroom/nestjs-libraries/dtos/oauth/authorize-oauth.dto';
import { TokenExchangeDto } from '@gitroom/nestjs-libraries/dtos/oauth/token-exchange.dto';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';
import { PermissionsService } from '@gitroom/backend/services/auth/permissions/permissions.service';
import { RegisterClientDto } from '@gitroom/nestjs-libraries/dtos/oauth/register-client.dto';
import { HubspotInstallQueryDto } from '@gitroom/nestjs-libraries/dtos/oauth/hubspot-install.dto';
import {
  oauthRegisterLimit,
  oauthTokenLimit,
  THROTTLER_TTL,
  ThrottlerRealIpGuard,
} from '@gitroom/nestjs-libraries/throttler/throttler.provider';
import {
  authorizationResponseUrl,
  extractBasicCredentials,
  isFirstPartyOAuthApp,
  oauthAppIssuer,
  redirectTargetHost,
} from '@gitroom/nestjs-libraries/chat/oauth-types';

@ApiTags('OAuth')
@Controller('/oauth')
export class OAuthController {
  constructor(private _oauthService: OAuthService) {}

  // Dynamic Client Registration (RFC 7591), used by MCP clients like Claude.
  // Open to anyone, so capped per client address (OAUTH_REGISTER_LIMIT)
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: oauthRegisterLimit, ttl: THROTTLER_TTL } })
  @Post('/register')
  @HttpCode(201)
  async register(@Body() body: RegisterClientDto) {
    return this._oauthService.registerDynamicClient(body);
  }

  @Get('/authorize')
  async authorize(@Query() query: AuthorizeOAuthQueryDto) {
    const app = await this._oauthService.validateAuthorizationRequest(
      query.client_id,
      {
        redirectUri: query.redirect_uri,
        codeChallenge: query.code_challenge,
        codeChallengeMethod: query.code_challenge_method,
      }
    );

    // An app this install does not connect itself chose its own name and
    // nobody checked it, whether it registered itself or a workspace admin
    // created it in Settings: the consent screen says so, and names where
    // the answer goes, the one thing such an app cannot pretend about
    const firstParty = isFirstPartyOAuthApp(app);
    const redirectTarget = app.dynamic ? query.redirect_uri : app.redirectUrl;

    return {
      app: {
        name: app.name,
        description: app.description,
        // The consent screen shows the picture; the rest of the media row
        // (its organization) stays here
        picture: app.picture ? { path: app.picture.path } : null,
        clientId: app.clientId,
        redirectUrl: app.redirectUrl,
        dynamic: app.dynamic,
        firstParty,
        ...(!firstParty && redirectTarget
          ? { redirectHost: redirectTargetHost(redirectTarget) }
          : {}),
      },
      state: query.state,
    };
  }

  // Open to anyone, and each request checks a code or a client secret, so
  // capped per client address (OAUTH_TOKEN_LIMIT)
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: oauthTokenLimit, ttl: THROTTLER_TTL } })
  @Post('/token')
  // RFC 6749 §5.1: a successful token response is 200; strict clients
  // (Canva) reject Nest's default 201 for a POST.
  @HttpCode(200)
  async token(
    @Body() body: TokenExchangeDto,
    @Headers('authorization') authorization?: string
  ) {
    // client_secret_basic puts the credentials in the Authorization header,
    // client_secret_post and public clients put them in the body
    const basic = extractBasicCredentials(authorization);
    const clientId = basic?.clientId || body.client_id;

    if (
      body.grant_type !== 'authorization_code' &&
      body.grant_type !== 'refresh_token'
    ) {
      throw new HttpException(
        { error: 'unsupported_grant_type' },
        HttpStatus.BAD_REQUEST
      );
    }

    if (!clientId) {
      throw new HttpException(
        { error: 'invalid_client' },
        HttpStatus.UNAUTHORIZED
      );
    }

    // Only static apps get refresh tokens; the service answers a dynamically
    // registered client with unsupported_grant_type, as before
    if (body.grant_type === 'refresh_token') {
      return this._oauthService.refreshAccessToken(
        clientId,
        body.refresh_token,
        basic?.clientSecret || body.client_secret
      );
    }

    return this._oauthService.exchangeCodeForToken(
      body.code,
      clientId,
      basic?.clientSecret || body.client_secret,
      body.code_verifier,
      body.redirect_uri
    );
  }

  @Get('/userinfo')
  async userinfo(@Headers('authorization') authorization?: string) {
    return this._oauthService.getUserInfo(authorization);
  }

  @Post('/userinfo')
  async userinfoPost(@Headers('authorization') authorization?: string) {
    return this._oauthService.getUserInfo(authorization);
  }

  // Public (HubSpot sends the person here after they install the HubSpot
  // app) and capped per client address, since every attempt sends a request
  // to HubSpot with our app secret. 404 unless HUBSPOT_APP_CLIENT_ID and
  // HUBSPOT_APP_CLIENT_SECRET are set
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 30, ttl: 3600000 } })
  @Get('/hubspot/callback')
  async hubspotCallback(
    @Query() query: HubspotInstallQueryDto,
    @Res({ passthrough: false }) response: Response
  ) {
    await this._oauthService.completeHubspotInstall(query.code);

    // The calendar says what just happened (HubspotInstalled); returnUrl
    // brings someone who has to sign in first back to it. It is a path, the
    // way proxy.ts hands back the consent screen, so sameOriginUrl keeps it
    const installed = '/launches?hubspot=installed';
    return response.redirect(
      302,
      `${process.env.FRONTEND_URL}${installed}&returnUrl=${encodeURIComponent(
        installed
      )}`
    );
  }
}

@ApiTags('OAuth')
@Controller('/oauth')
export class OAuthAuthorizedController {
  constructor(
    private _oauthService: OAuthService,
    private _permissionsService: PermissionsService
  ) {}

  // Approving is admin-only, because the token it hands out is not a scoped
  // grant: `public.auth.middleware.ts` resolves a `pos_` token to the
  // organization and then synthesises `role: 'SUPERADMIN'` for it, so the
  // holder has full organization rights across the public API and MCP.
  // Without this any plain USER-role member could approve a third-party app
  // and walk out with that. The raw API key is already withheld from
  // non-admins in `users.controller.ts`; this route was the way around that
  // gate. The same policy as `@CheckPolicies([Create, ADMIN])`, asked of the
  // same service the guard asks, but for approving only: a member who cannot
  // approve can still deny, which hands out nothing, and the client that is
  // waiting hears access_denied instead of nothing at all.
  private async assertCanApprove(org: Organization) {
    const policy: [AuthorizationActions, Sections] = [
      AuthorizationActions.Create,
      Sections.ADMIN,
    ];
    const ability = await this._permissionsService.check(
      org.id,
      org.createdAt,
      // @ts-ignore
      org.users?.[0]?.role,
      [policy]
    );
    if (!ability.can(...policy)) {
      throw new SubscriptionException({
        action: policy[0],
        section: policy[1],
      });
    }
  }

  @Post('/authorize')
  async approveOrDeny(
    @Body() body: ApproveOAuthDto,
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() org: Organization
  ) {
    const app = await this._oauthService.validateAuthorizationRequest(
      body.client_id,
      {
        redirectUri: body.redirect_uri,
        codeChallenge: body.code_challenge,
        codeChallengeMethod: body.code_challenge_method,
      }
    );

    // Dynamic clients redirect to their validated redirect_uri,
    // static apps keep using the one stored on the app
    const redirectTarget = app.dynamic ? body.redirect_uri! : app.redirectUrl;
    // RFC 9207: every response names the issuer the client discovered, so a
    // client that checks it (Gemini CLI does) can tell who answered
    const iss = oauthAppIssuer(app);

    if (body.action === 'deny') {
      return {
        redirect: authorizationResponseUrl(redirectTarget, {
          error: 'access_denied',
          state: body.state,
          iss,
        }),
      };
    }

    await this.assertCanApprove(org);

    // The consent screen named a workspace; another tab may have switched
    // the active one since, and the grant would land there instead
    if (body.organization_id && body.organization_id !== org.id) {
      throw new HttpException(
        'The selected workspace changed, reload the page and try again',
        HttpStatus.CONFLICT
      );
    }

    const code = await this._oauthService.createAuthorizationCode(
      app.id,
      user.id,
      org.id,
      this._oauthService.pkceBinding(app, {
        codeChallenge: body.code_challenge,
        codeChallengeMethod: body.code_challenge_method,
        redirectUri: body.redirect_uri,
      })
    );

    return {
      redirect: authorizationResponseUrl(redirectTarget, {
        code,
        state: body.state,
        iss,
      }),
    };
  }
}
