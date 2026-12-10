import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ThrottlerRealIpGuard } from '@gitroom/nestjs-libraries/throttler/throttler.provider';
import { Response, Request } from 'express';

import { CreateOrgUserDto } from '@gitroom/nestjs-libraries/dtos/auth/create.org.user.dto';
import { LoginUserDto } from '@gitroom/nestjs-libraries/dtos/auth/login.user.dto';
import { AuthService } from '@gitroom/backend/services/auth/auth.service';
import { ForgotReturnPasswordDto } from '@gitroom/nestjs-libraries/dtos/auth/forgot-return.password.dto';
import { ForgotPasswordDto } from '@gitroom/nestjs-libraries/dtos/auth/forgot.password.dto';
import { ResendActivationDto } from '@gitroom/nestjs-libraries/dtos/auth/resend-activation.dto';
import { OtpRequestDto } from '@gitroom/nestjs-libraries/dtos/auth/otp.request.dto';
import { OtpVerifyDto } from '@gitroom/nestjs-libraries/dtos/auth/otp.verify.dto';
import { ApiTags } from '@nestjs/swagger';
import { getCookieUrlFromDomain } from '@gitroom/helpers/subdomain/subdomain.management';
import { EmailService } from '@gitroom/nestjs-libraries/services/email.service';
import { ClientIp } from '@gitroom/nestjs-libraries/user/client.ip';
import { UserAgent } from '@gitroom/nestjs-libraries/user/user.agent';
import { Provider } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import * as Sentry from '@sentry/nestjs';
import { areCookiesSecured } from '@gitroom/helpers/utils/cookies.secured';
import { isEmailActivationRequired } from '@gitroom/helpers/utils/activation.required';
import { AbuseGuardService } from '@gitroom/nestjs-libraries/services/abuse-guard.service';
import { isWalletLoginEnabled } from '@gitroom/helpers/utils/wallet.login';
import { FarcasterProvider } from '@gitroom/nestjs-libraries/integrations/social/farcaster.provider';
import { TrackService } from '@gitroom/nestjs-libraries/track/track.service';
import { adsConsent } from '@gitroom/nestjs-libraries/track/track.cookies';

@ApiTags('Auth')
@Controller('/auth')
export class AuthController {
  constructor(
    private _authService: AuthService,
    private _emailService: EmailService,
    private _abuseGuardService: AbuseGuardService,
    private _trackService: TrackService,
  ) {}

  /**
   * These routes are unauthenticated and were entirely unthrottled: the global
   * throttler short-circuits everything except the public posts endpoint. That
   * left credential stuffing on /login and mail bombing through /register and
   * /forgot with no ceiling at all.
   */
  private async isAbusive(
    action: 'login' | 'register' | 'forgot' | 'resend_activation',
    email: string,
    ip: string,
  ) {
    const decision = await this._abuseGuardService.challenge({
      action,
      email,
      ip,
    });

    return !decision.allow;
  }

  @Get('/can-register')
  async canRegister() {
    return {
      register: await this._authService.canRegister(Provider.LOCAL as string),
    };
  }

  @Post('/register')
  async register(
    @Req() req: Request,
    @Body() body: CreateOrgUserDto,
    @Res({ passthrough: false }) response: Response,
    @ClientIp() ip: string,
    @UserAgent() userAgent: string,
  ) {
    // JSON only, as on /oauth/:provider/exists: a form on another site
    // cannot send a JSON body, and every client of ours does. `req.is` reads
    // the media type itself (as copilot.json.middleware.ts does), so
    // `text/plain;application/json` is not JSON.
    if (!req.is('application/json')) {
      response.status(400).send('Invalid request');
      return;
    }

    if (await this.isAbusive('register', body.email, ip)) {
      response.status(429).send('Too many requests, please try again later');
      return;
    }

    try {
      const getOrgFromCookie = this._authService.getOrgFromCookie(
        req?.cookies?.org,
      );

      // the web app runs the ads pixels: the visitor and ad click ids of the
      // sign-up, its event id goes back to the browser pixels. Only with the
      // visitor's yes to ads measurement (adsConsent): without it nothing of
      // the sign-up reaches the platforms and no ads cookie is set.
      const pixel =
        body.trackSignup && adsConsent(req, body) === '1'
          ? this._trackService.identify(req, response, body)
          : undefined;
      const track = pixel ? { track: pixel.eventId } : {};

      const { jwt, addedOrg } = await this._authService.routeAuth(
        body.provider,
        body,
        ip,
        userAgent,
        getOrgFromCookie,
        pixel,
      );

      // A provider round-trip already proves the address, so only LOCAL
      // sign-ups can need this. The provider check stays: requiring activation
      // with nothing able to deliver the link would lock the account out.
      const activationRequired =
        body.provider === 'LOCAL' &&
        isEmailActivationRequired() &&
        this._emailService.hasProvider();

      if (activationRequired) {
        this.setInvitedOrg(req, response, addedOrg);
        response.header('activate', 'true');
        response.status(200).json({ activate: true, ...track });
        return;
      }

      response.cookie('auth', jwt, {
        domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        ...(areCookiesSecured()
          ? {
              secure: true,
              httpOnly: true,
              sameSite: 'none',
            }
          : {}),
        expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
      });

      if (!areCookiesSecured()) {
        response.header('auth', jwt);
      }

      this.setInvitedOrg(req, response, addedOrg);

      Sentry.metrics.count('new_user', 1);
      response.header('onboarding', 'true');
      response.status(200).json({
        register: true,
        ...track,
      });
    } catch (e: any) {
      response.status(400).type('text/plain').send(e.message);
    }
  }

  @Post('/login')
  async login(
    @Req() req: Request,
    @Body() body: LoginUserDto,
    @Res({ passthrough: false }) response: Response,
    @ClientIp() ip: string,
    @UserAgent() userAgent: string,
  ) {
    // JSON only, as on /register.
    if (!req.is('application/json')) {
      response.status(400).send('Invalid request');
      return;
    }

    if (await this.isAbusive('login', body.email, ip)) {
      response.status(429).send('Too many requests, please try again later');
      return;
    }

    try {
      const getOrgFromCookie = this._authService.getOrgFromCookie(
        req?.cookies?.org,
      );

      const { jwt, addedOrg } = await this._authService.routeAuth(
        body.provider,
        body,
        ip,
        userAgent,
        getOrgFromCookie,
      );

      response.cookie('auth', jwt, {
        domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        ...(areCookiesSecured()
          ? {
              secure: true,
              httpOnly: true,
              sameSite: 'none',
            }
          : {}),
        expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
      });

      if (!areCookiesSecured()) {
        response.header('auth', jwt);
      }

      this.setInvitedOrg(req, response, addedOrg);

      response.header('reload', 'true');
      response.status(200).json({
        login: true,
      });
    } catch (e: any) {
      response.status(400).type('text/plain').send(e.message);
    }
  }

  @Post('/forgot')
  async forgot(@Body() body: ForgotPasswordDto, @ClientIp() ip: string) {
    try {
      if (!(await this.isAbusive('forgot', body.email, ip))) {
        await this._authService.forgot(body.email);
      }
      return {
        forgot: true,
      };
    } catch (e) {
      return {
        forgot: false,
      };
    }
  }

  // Unauthenticated, and each request checks a reset link: capped per client
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 30, ttl: 3600000 } })
  @Post('/forgot-return')
  async forgotReturn(@Body() body: ForgotReturnPasswordDto) {
    const reset = await this._authService.forgotReturn(body);
    return {
      reset: !!reset,
    };
  }

  @Get('/oauth-mobile-callback')
  mobileCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Res({ passthrough: false }) response: Response,
  ) {
    const scheme = process.env.MOBILE_APP_SCHEME || 'postqueen://auth/callback';
    const params = new URLSearchParams();
    if (code) params.set('code', code);
    if (state) params.set('state', state);
    return response.redirect(302, `${scheme}?${params.toString()}`);
  }

  @Get('/oauth/:provider')
  async oauthLink(
    @Param('provider') provider: string,
    @Query() query: any,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (provider.toUpperCase() === 'WALLET' && !isWalletLoginEnabled()) {
      return response.status(404).send('Wallet login is disabled');
    }

    const state = `login-${makeId(16)}`;
    response.cookie('oauth_state', state, {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      expires: new Date(Date.now() + 1000 * 60 * 10),
    });

    return this._authService.oauthLink(provider, { ...query, state });
  }

  // Unauthenticated, and each request checks an activation link: capped per
  // client
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 30, ttl: 3600000 } })
  @Post('/activate')
  async activate(
    @Req() req: Request,
    @Body('code') code: string,
    @Body('datafast_visitor_id') datafast_visitor_id: string,
    @Res({ passthrough: false }) response: Response,
  ) {
    // JSON only, as on /register: this route signs the browser in.
    if (!req.is('application/json')) {
      response.status(400).send('Invalid request');
      return;
    }

    const activate = await this._authService.activate(
      code,
      datafast_visitor_id,
    );
    if (!activate) {
      return response.status(200).json({ can: false });
    }

    response.cookie('auth', activate, {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
    });

    if (!areCookiesSecured()) {
      response.header('auth', activate);
    }

    // A sign-up that waited on this link is counted here: /auth/register
    // answers it before it is usable.
    Sentry.metrics.count('new_user', 1);
    response.header('onboarding', 'true');

    return response.status(200).json({ can: true });
  }

  @Post('/resend-activation')
  async resendActivation(
    @Body() body: ResendActivationDto,
    @ClientIp() ip: string,
  ) {
    try {
      // Capped like /auth/forgot, and answered the same either way: every
      // sign-up waits on this email now, so it must not become a way to
      // flood an inbox.
      if (!(await this.isAbusive('resend_activation', body.email, ip))) {
        await this._authService.resendActivationEmail(body.email);
      }
    } catch (e) {
      // Swallowed on purpose. Reporting "user not found" versus "already
      // activated" versus success turned this route into a three-way oracle on
      // whether an address has an account and whether it is active. /auth/forgot
      // already answers uniformly; this now matches it.
    }

    return {
      success: true,
    };
  }

  // public and creates a signer at Neynar per call, so cap it per client
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 30, ttl: 3600000 } })
  @Post('/farcaster/signer')
  async farcasterSigner() {
    try {
      return await new FarcasterProvider().createSigner();
    } catch (err: any) {
      return { error: err.message || 'Failed to create signer' };
    }
  }

  // the modal polls every 2s for up to 10 minutes, so leave room for that
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 1000, ttl: 3600000 } })
  @Get('/farcaster/signer')
  async farcasterSignerStatus(@Query('signerUuid') signerUuid: string) {
    try {
      return await new FarcasterProvider().signerStatus(signerUuid);
    } catch (err: any) {
      return { error: err.message || 'Failed to check signer' };
    }
  }

  @Post('/oauth/:provider/redirect')
  oauthRedirect(
    @Param('provider') provider: string,
    @Body('code') code: string,
    @Body('state') state: string,
    @Res({ passthrough: false }) response: Response,
  ) {
    if (!code) {
      return response.redirect(303, `${process.env.FRONTEND_URL}/auth/login`);
    }

    const params = new URLSearchParams();
    params.set('code', code);
    if (state) params.set('state', state);
    params.set('provider', provider.toUpperCase());
    return response.redirect(
      303,
      `${process.env.FRONTEND_URL}/auth?${params.toString()}`,
    );
  }

  // Unauthenticated, and each request asks the provider to exchange a code.
  // Every sign-in with a provider comes here once, so the cap leaves room for
  // an office behind one address.
  @UseGuards(ThrottlerRealIpGuard)
  @Throttle({ default: { limit: 120, ttl: 3600000 } })
  @Post('/oauth/:provider/exists')
  async oauthExists(
    @Req() req: Request,
    @Body('code') code: string,
    @Body('redirect_uri') redirect_uri: string,
    @Body('state') state: string,
    @Param('provider') provider: string,
    @ClientIp() ip: string,
    @UserAgent() userAgent: string,
    @Res({ passthrough: false }) response: Response,
  ) {
    // a cross-site form post can spoof any body field, a json body cannot
    if (!req.is('application/json')) {
      return response.status(400).send('Invalid request');
    }

    if (provider.toUpperCase() === 'WALLET' && !isWalletLoginEnabled()) {
      return response.status(404).send('Wallet login is disabled');
    }

    try {
      // Google and Apple open the account here, with no sign-up form to ask
      // for the visitor's ids: read while an ads platform is configured and
      // the visitor said yes to ads measurement, for the sign-up's
      // CompleteRegistration.
      const pixel =
        this._trackService.isEnabled() && adsConsent(req) === '1'
          ? this._trackService.identify(req, response, {})
          : undefined;
      const { jwt, token, isNew, linked, stepUp, addedOrg } =
        await this._authService.checkExists(
          provider,
          code,
          redirect_uri,
          state,
          req?.cookies?.oauth_state,
          ip,
          userAgent,
          req?.cookies?.oauth_link_user,
          // A sign-in here does not run routeAuth, so the invite of a
          // logged-out invite link is read here too.
          this._authService.getOrgFromCookie(req?.cookies?.org),
          pixel,
        );

      if (token) {
        return response.json({ token });
      }

      if (!jwt) {
        return response.status(400).send('Invalid user');
      }

      this.setAuthCookie(response, jwt);
      if (stepUp) {
        this.setStepUpCookie(response, stepUp);
      }

      if (linked) {
        response.cookie('oauth_link_user', '', {
          domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
          ...(areCookiesSecured()
            ? {
                secure: true,
                httpOnly: true,
                sameSite: 'none',
              }
            : {}),
          maxAge: -1,
          expires: new Date(0),
        });
        return response.status(200).json({
          login: true,
          linked: true,
        });
      }

      this.setInvitedOrg(req, response, addedOrg);

      if (isNew) {
        Sentry.metrics.count('new_user', 1);
        response.header('onboarding', 'true');
      }
      response.header('reload', 'true');

      return response.status(200).json({
        login: true,
        isNew: !!isNew,
        // the new account's CompleteRegistration id, for the browser pixels
        ...(isNew && pixel ? { track: pixel.eventId } : {}),
      });
    } catch (e: any) {
      const status = typeof e?.status === 'number' ? e.status : 400;
      return response.status(status).type('text/plain').send(e.message);
    }
  }

  private setStepUpCookie(response: Response, token: string) {
    response.cookie('stepup', token, {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      expires: new Date(Date.now() + 1000 * 60 * 20),
    });

    if (!areCookiesSecured()) {
      response.header('stepup', token);
    }
  }

  private setAuthCookie(response: Response, jwt: string) {
    response.cookie('auth', jwt, {
      domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
      ...(areCookiesSecured()
        ? {
            secure: true,
            httpOnly: true,
            sameSite: 'none',
          }
        : {}),
      expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
    });

    if (!areCookiesSecured()) {
      response.header('auth', jwt);
    }
  }

  /**
   * After a sign-in that read a logged-out invite (the `org` cookie): open the
   * workspace it joined, and drop the cookie, which would otherwise ride along
   * on every sign-in in this browser for the two days the proxy gives it.
   * A copied link joined nothing and keeps its cookie: the first page after
   * the sign-in hands it to the app, which asks first (isLinkInvite).
   */
  private setInvitedOrg(
    req: Request,
    response: Response,
    addedOrg?: boolean | { organizationId?: string },
  ) {
    if (typeof addedOrg !== 'boolean' && addedOrg?.organizationId) {
      response.cookie('showorg', addedOrg.organizationId, {
        domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
        ...(areCookiesSecured()
          ? {
              secure: true,
              httpOnly: true,
              sameSite: 'none',
            }
          : {}),
        expires: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365),
      });

      if (!areCookiesSecured()) {
        response.header('showorg', addedOrg.organizationId);
      }
    }

    if (
      req?.cookies?.org &&
      !this._authService.isLinkInvite(
        this._authService.getOrgFromCookie(req.cookies.org),
      )
    ) {
      // The proxy sets it with the domain only when cookies are secured.
      response.cookie('org', '', {
        ...(areCookiesSecured()
          ? {
              domain: getCookieUrlFromDomain(process.env.FRONTEND_URL!),
              secure: true,
              httpOnly: true,
              sameSite: 'none',
            }
          : {}),
        path: '/',
        expires: new Date(0),
      });
    }
  }

  @Post('/otp/request')
  async otpRequest(
    @Body() body: OtpRequestDto,
    @ClientIp() ip: string,
    @Res({ passthrough: false }) response: Response,
  ) {
    if (process.env.PASSWORDLESS_LOGIN !== 'true') {
      return response.status(400).send('Passwordless login is disabled');
    }

    try {
      await this._authService.requestOtp(body.email, ip, body.captchaToken);
      return response.status(200).json({ sent: true });
    } catch (e: any) {
      return response.status(400).type('text/plain').send(e.message);
    }
  }

  @Post('/otp/verify')
  async otpVerify(
    @Req() req: Request,
    @Body() body: OtpVerifyDto,
    @ClientIp() ip: string,
    @UserAgent() userAgent: string,
    @Res({ passthrough: false }) response: Response,
  ) {
    if (process.env.PASSWORDLESS_LOGIN !== 'true') {
      return response.status(400).send('Passwordless login is disabled');
    }

    // JSON only, as on /login: this route signs the browser in.
    if (!req.is('application/json')) {
      return response.status(400).send('Invalid request');
    }

    try {
      // As on /oauth/:provider/exists: the code can open the account
      const pixel =
        this._trackService.isEnabled() && adsConsent(req) === '1'
          ? this._trackService.identify(req, response, {})
          : undefined;
      const { jwt, isNew, addedOrg } = await this._authService.verifyOtp(
        body.email,
        body.code,
        ip,
        userAgent,
        this._authService.getOrgFromCookie(req?.cookies?.org),
        pixel,
      );

      this.setAuthCookie(response, jwt);
      this.setInvitedOrg(req, response, addedOrg);

      if (isNew) {
        response.header('onboarding', 'true');
      }
      response.header('reload', 'true');

      return response.status(200).json({
        login: true,
        isNew,
        // as on /oauth/:provider/exists
        ...(isNew && pixel ? { track: pixel.eventId } : {}),
      });
    } catch (e: any) {
      return response.status(400).type('text/plain').send(e.message);
    }
  }
}
