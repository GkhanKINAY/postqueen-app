import { Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { randomInt } from 'crypto';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { META_GRAPH_API_VERSION } from '@gitroom/nestjs-libraries/integrations/social/facebook.provider';
import { trackCookieOptions } from '@gitroom/nestjs-libraries/track/track.cookies';
import {
  PixelEvent,
  PixelOutcome,
  PixelProvider,
  PixelProviderAbstract,
} from '@gitroom/nestjs-libraries/track/pixel.provider.interface';

// The Conversions API is called directly instead of through
// facebook-nodejs-business-sdk: the SDK registers a process wide
// uncaughtException handler on first use that re-throws every error of the
// app (killing the process before Sentry reports it), and its requests have
// no timeout.
@PixelProvider({ provider: 'facebook' })
export class FacebookPixelProvider extends PixelProviderAbstract {
  isEnabled() {
    return (
      !!process.env.FACEBOOK_PIXEL_ACCESS_TOKEN &&
      !!process.env.NEXT_PUBLIC_FACEBOOK_PIXEL
    );
  }

  // with the fbclid cookie older versions of this endpoint wrote
  readonly cookies = ['_fbc', '_fbp', 'fbclid'];

  // _fbc / _fbp are written by the server in Meta's own format instead of
  // waiting for the pixel: when an adblocker kills the pixel nothing else would
  // create them, and the server events would lose the ad click and the browser
  // id. They are not httpOnly because the pixel (when it loads) reuses them and
  // the billing page reads them for the Stripe metadata.
  identify(req: Request, res: Response, body: Record<string, any>) {
    // a value that doesn't fit the Stripe metadata (500) is not a click
    const fbclid =
      typeof body.fbclid === 'string' && body.fbclid.length <= 500
        ? body.fbclid
        : undefined;

    // a new ad click replaces the old one, the same click keeps its creation time
    const currentFbc = req?.cookies?._fbc;
    const isNewClick = !!fbclid && !currentFbc?.endsWith(`.${fbclid}`);
    const fbc = isNewClick
      ? `fb.1.${Date.now()}.${fbclid}`
      : // the fbclid cookie was set by older versions of this endpoint
        currentFbc || req?.cookies?.fbclid;
    if (isNewClick) {
      res.cookie('_fbc', fbc, trackCookieOptions(90, false));
    }

    const fbp =
      req?.cookies?._fbp || `fb.1.${Date.now()}.${randomInt(2 ** 31)}`;
    if (!req?.cookies?._fbp) {
      res.cookie('_fbp', fbp, trackCookieOptions(90, false));
    }

    return { fbc, fbp };
  }

  async track(event: PixelEvent): Promise<PixelOutcome> {
    const { fbc, fbp } = event.identifiers || {};
    const user = event.user;
    const userAgent = event.userAgent || user?.agent;
    // website events are rejected without a user agent
    if (!userAgent) {
      return 'skipped';
    }

    try {
      const clientIp = event.ip || user?.ip;
      const customer = event.customer || {};
      // Hashed as Meta asks, each one only when there is something left of
      // it. The ip, the user agent, the ad click / browser ids and the
      // subscription id are never hashed.
      const hashed = {
        em: user?.email?.includes('@') ? this.hashValue(user.email) : undefined,
        external_id: user?.id ? this.hashValue(user.id) : undefined,
        fn: this.hashText(customer.firstName),
        ln: this.hashText(customer.lastName),
        ct: this.hashText(customer.city),
        st: this.hashState(customer.state, customer.country),
        zp: this.hashPostalCode(customer.postalCode, customer.country),
        country: this.hashCountry(customer.country),
      };
      const customData = {
        ...(event.value
          ? {
              value: event.value,
              currency: (event.currency || 'USD').toUpperCase(),
            }
          : {}),
        ...(event.contentId
          ? { content_ids: [event.contentId], content_type: 'product' }
          : {}),
        ...(event.orderId ? { order_id: event.orderId } : {}),
      };

      const response = await fetch(
        `https://graph.facebook.com/${META_GRAPH_API_VERSION}/${process.env.NEXT_PUBLIC_FACEBOOK_PIXEL}/events`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            access_token: process.env.FACEBOOK_PIXEL_ACCESS_TOKEN,
            data: [
              {
                event_name: TrackEnum[event.event],
                event_time: this.eventTime(event),
                event_id: event.eventId || user?.id,
                event_source_url: process.env.FRONTEND_URL,
                action_source: 'website',
                user_data: {
                  client_user_agent: userAgent,
                  ...(clientIp ? { client_ip_address: clientIp } : {}),
                  ...Object.fromEntries(
                    Object.entries(hashed)
                      .filter(([, value]) => value)
                      .map(([key, value]) => [key, [value]])
                  ),
                  ...(fbc ? { fbc: FacebookPixelProvider.toFbc(fbc) } : {}),
                  ...(fbp ? { fbp } : {}),
                  ...(event.subscriptionId
                    ? { subscription_id: event.subscriptionId }
                    : {}),
                },
                ...(Object.keys(customData).length
                  ? { custom_data: customData }
                  : {}),
              },
            ],
            // Events sent with the code show in Events Manager > Test events
            // and are kept out of the reports (FACEBOOK_PIXEL_TEST_EVENT_CODE)
            ...(process.env.FACEBOOK_PIXEL_TEST_EVENT_CODE
              ? { test_event_code: process.env.FACEBOOK_PIXEL_TEST_EVENT_CODE }
              : {}),
          }),
          signal: AbortSignal.timeout(10000),
        }
      );

      if (!response.ok) {
        // Only Meta's error codes: its message can describe the user data it
        // refused, and error lines go to Sentry.
        const { error } = await response.json().catch(() => ({}) as any);
        Logger.warn(
          `[pixel] Meta refused ${TrackEnum[event.event]}: ${
            response.status
          } ${JSON.stringify({
            code: error?.code,
            subcode: error?.error_subcode,
            trace: error?.fbtrace_id,
          })}`
        );
        // Meta answers an expired or revoked token with code 190, mostly
        // under a 400
        return error?.code === 190
          ? 'unauthorized'
          : this.outcomeOf(response.status);
      }

      await response.body?.cancel();
      return 'sent';
    } catch (err: any) {
      Logger.warn(
        `[pixel] could not send ${TrackEnum[event.event]} to Meta: ${String(
          err?.name || err
        )}`
      );
      return 'unavailable';
    }
  }

  // A _fbc cookie is sent as is, a bare fbclid has to be wrapped as
  // fb.<subdomainIndex>.<creationTime ms>.<fbclid> (index 1 when built on a server)
  private static toFbc(fbc: string) {
    return fbc.startsWith('fb.') ? fbc : `fb.1.${Date.now()}.${fbc}`;
  }
}
