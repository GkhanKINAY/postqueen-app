import { Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { trackCookieOptions } from '@gitroom/nestjs-libraries/track/track.cookies';
import {
  PixelEvent,
  PixelOutcome,
  PixelProvider,
  PixelProviderAbstract,
} from '@gitroom/nestjs-libraries/track/pixel.provider.interface';

// X (Twitter) Conversions API, authenticated with the access token X Events
// Manager generates for the pixel (Install Pixel > Manual > Conversion API),
// sent raw in X-Pixel-Token like X's official server-side tag does. It needs
// no developer app, so the OAuth 1.0a retirement doesn't affect it.
// https://docs.x.com/x-ads-api/measurement/web-conversions
// https://docs.x.com/x-ads-api/measurement/gtm-server-side
//
// X has no fixed event names: every conversion type is an event created in
// Events Manager with its own id. NEXT_PUBLIC_X_PIXEL_EVENTS maps the app's
// events to them ("CompleteRegistration:o8z2x,Purchase:o8z31"), an event
// that isn't mapped isn't sent to X.
@PixelProvider({ provider: 'x' })
export class XPixelProvider extends PixelProviderAbstract {
  isEnabled() {
    return (
      !!process.env.X_PIXEL_ACCESS_TOKEN && !!process.env.NEXT_PUBLIC_X_PIXEL
    );
  }

  readonly cookies = ['_twclid'];

  // The X pixel keeps the ad click in the _twclid cookie of the root domain,
  // as URL encoded JSON ({"twclid": ...}). The server writes it in the same
  // format when the website passes a new click on, so the click survives an
  // adblocker and the pixel (when it loads) reuses it.
  identify(req: Request, res: Response, body: Record<string, any>) {
    const currentTwclid = XPixelProvider.twclidFromCookie(
      req?.cookies?._twclid
    );
    const twclid =
      typeof body.twclid === 'string' && body.twclid.length <= 500
        ? body.twclid
        : '';

    if (twclid && twclid !== currentTwclid) {
      res.cookie(
        '_twclid',
        JSON.stringify({
          timestamp: Date.now().toString(),
          twclid,
          // the click came in the url
          source: 1,
        }),
        trackCookieOptions(390, false)
      );
    }

    return { twclid: twclid || currentTwclid };
  }

  async track(event: PixelEvent): Promise<PixelOutcome> {
    const eventId = XPixelProvider.eventId(event.event);
    if (!eventId) {
      return 'skipped';
    }

    try {
      const twclid = event.identifiers?.twclid;
      const user = event.user;
      const email = user?.email?.includes('@') ? user.email : '';
      const ip = this.ipv4(event.ip || user?.ip);
      const userAgent = event.userAgent || user?.agent;
      // X matches a conversion by the ad click, the email, or the ip and the
      // user agent together
      if (!twclid && !email && !(ip && userAgent)) {
        return 'skipped';
      }

      const response = await fetch(
        `https://ads-api.x.com/12/measurement/conversions/${process.env.NEXT_PUBLIC_X_PIXEL}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Pixel-Token': process.env.X_PIXEL_ACCESS_TOKEN!,
          },
          body: JSON.stringify({
            conversions: [
              {
                conversion_time: new Date(
                  this.eventTime(event) * 1000
                ).toISOString(),
                event_id: eventId,
                conversion_id: event.eventId || user?.id,
                identifiers: [
                  ...(twclid ? [{ twclid }] : []),
                  ...(email ? [{ hashed_email: this.hashValue(email) }] : []),
                  ...(ip || userAgent
                    ? [
                        {
                          ...(ip ? { ip_address: ip } : {}),
                          ...(userAgent ? { user_agent: userAgent } : {}),
                        },
                      ]
                    : []),
                ],
                ...(Number(event.value) > 0
                  ? {
                      value: Number(event.value).toFixed(2),
                      price_currency: (event.currency || 'USD').toUpperCase(),
                    }
                  : {}),
              },
            ],
          }),
          signal: AbortSignal.timeout(10000),
        }
      );

      if (!response.ok) {
        // Only X's error codes: its messages can quote the request, and error
        // lines go to Sentry.
        const { errors } = await response.json().catch(() => ({}) as any);
        Logger.warn(
          `[pixel] X refused ${TrackEnum[event.event]}: ${
            response.status
          } ${JSON.stringify(
            Array.isArray(errors) ? errors.map((e: any) => e?.code) : []
          )}`
        );
        return this.outcomeOf(response.status);
      }

      // a 200 can still drop the conversion, X support asks for the debug_id
      const result = await response.json().catch(() => ({}) as any);
      if (!result?.data?.conversions_processed) {
        Logger.warn(
          `[pixel] X did not process ${TrackEnum[event.event]}: debug_id ${String(
            result?.data?.debug_id || 'none'
          ).slice(0, 100)}`
        );
        return 'refused';
      }
      return 'sent';
    } catch (err: any) {
      Logger.warn(
        `[pixel] could not send ${TrackEnum[event.event]} to X: ${String(
          err?.name || err
        )}`
      );
      return 'unavailable';
    }
  }

  // The event's code as Events Manager shows it (tw-<pixel id>-<event id>),
  // the env can hold the code or only the event id
  private static eventId(event: TrackEnum) {
    const pair = (process.env.NEXT_PUBLIC_X_PIXEL_EVENTS || '')
      .split(',')
      .map((p) => p.split(':').map((s) => s.trim()))
      .find(([name]) => name === TrackEnum[event]);

    const id = pair?.[1]?.split('-').pop();
    return id ? `tw-${process.env.NEXT_PUBLIC_X_PIXEL}-${id}` : '';
  }

  private static twclidFromCookie(value?: string) {
    try {
      const twclid = JSON.parse(value || '{}')?.twclid;
      return typeof twclid === 'string' ? twclid : '';
    } catch (err) {
      return '';
    }
  }
}
