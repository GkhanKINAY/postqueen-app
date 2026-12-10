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

// TikTok answers a token it does not take with one of these codes, under a
// 200 like every other answer of its Business API
const TOKEN_REFUSED = [40104, 40105];

// TikTok Events API 2.0, authenticated with the access token Events Manager
// generates for the pixel (Assets > Events > Web Events > the pixel >
// Settings > Generate Access Token), no developer app needed.
// https://business-api.tiktok.com/portal/docs (Events API 2.0, web events)
// https://github.com/tiktok/gtm-template-eapi (TikTok's own server tag)
// https://ads.tiktok.com/help/article/supported-standard-events
// https://ads.tiktok.com/help/article/event-deduplication
//
// TikTok's standard events have the app's names (CompleteRegistration,
// InitiateCheckout, StartTrial, Subscribe, Purchase), so like Meta every
// event is sent under its own name. The id is the one /t and the sign-up
// routes hand the app, for TikTok's browser pixel on the same TIKTOK_PIXEL_ID
// to send with its copy.
@PixelProvider({ provider: 'tiktok' })
export class TikTokPixelProvider extends PixelProviderAbstract {
  isEnabled() {
    return (
      !!process.env.TIKTOK_PIXEL_ACCESS_TOKEN && !!process.env.TIKTOK_PIXEL_ID
    );
  }

  // _ttp is the browser pixel's own
  readonly cookies = ['ttclid'];

  // TikTok keeps the ad click in the ttclid cookie of the root domain for 30
  // days (as its own server tag does), and its browser pixel keeps a browser
  // id in _ttp. The server writes the click when the website or the app
  // passes a new one on, so it survives an adblocker. _ttp is read only:
  // its format is the pixel's own.
  identify(req: Request, res: Response, body: Record<string, any>) {
    const currentTtclid =
      typeof req?.cookies?.ttclid === 'string' ? req.cookies.ttclid : '';
    const ttclid =
      typeof body.ttclid === 'string' && body.ttclid.length <= 500
        ? body.ttclid
        : '';

    if (ttclid && ttclid !== currentTtclid) {
      res.cookie('ttclid', ttclid, trackCookieOptions(30, false));
    }

    const ttp =
      typeof req?.cookies?._ttp === 'string' && req.cookies._ttp.length <= 500
        ? req.cookies._ttp
        : '';

    return { ttclid: ttclid || currentTtclid, ttp };
  }

  async track(event: PixelEvent): Promise<PixelOutcome> {
    try {
      const { ttclid, ttp } = event.identifiers || {};
      const user = event.user;
      const email = user?.email?.includes('@') ? user.email : '';
      const ip = event.ip || user?.ip;
      const userAgent = event.userAgent || user?.agent;
      // TikTok matches an event by the ad click, its browser id, the email or
      // the account id, or the ip and the user agent together
      if (!ttclid && !ttp && !email && !user?.id && !(ip && userAgent)) {
        return 'skipped';
      }

      const response = await fetch(
        'https://business-api.tiktok.com/open_api/v1.3/event/track/',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Access-Token': process.env.TIKTOK_PIXEL_ACCESS_TOKEN!,
          },
          body: JSON.stringify({
            event_source: 'web',
            event_source_id: process.env.TIKTOK_PIXEL_ID,
            // Events sent with the code show in Events Manager > Test Events
            // (TIKTOK_PIXEL_TEST_EVENT_CODE)
            ...(process.env.TIKTOK_PIXEL_TEST_EVENT_CODE
              ? { test_event_code: process.env.TIKTOK_PIXEL_TEST_EVENT_CODE }
              : {}),
            data: [
              {
                event: TrackEnum[event.event],
                event_time: this.eventTime(event),
                event_id: event.eventId || user?.id,
                // the email and the account id hashed, the ad click, the
                // browser id, the ip and the user agent as they are
                user: {
                  ...(email ? { email: this.hashValue(email) } : {}),
                  ...(user?.id ? { external_id: this.hashValue(user.id) } : {}),
                  ...(ttclid ? { ttclid } : {}),
                  ...(ttp ? { ttp } : {}),
                  ...(ip ? { ip } : {}),
                  ...(userAgent ? { user_agent: userAgent } : {}),
                },
                page: { url: process.env.FRONTEND_URL },
                // as TikTok's own server tag builds them: the content type on
                // each content, and no order id
                properties: {
                  ...(Number(event.value) > 0
                    ? {
                        value: Number(event.value),
                        currency: (event.currency || 'USD').toUpperCase(),
                      }
                    : {}),
                  ...(event.contentId
                    ? {
                        contents: [
                          {
                            content_id: event.contentId,
                            content_type: 'product',
                            quantity: 1,
                            ...(Number(event.value) > 0
                              ? { price: Number(event.value) }
                              : {}),
                          },
                        ],
                      }
                    : {}),
                },
              },
            ],
          }),
          signal: AbortSignal.timeout(10000),
        },
      );

      if (!response.ok) {
        Logger.warn(
          `[pixel] TikTok refused ${TrackEnum[event.event]}: ${response.status}`,
        );
        return this.outcomeOf(response.status);
      }

      // Only TikTok's code and request id: its message can quote the
      // request, and error lines go to Sentry.
      const answer = await response.json().catch(() => ({}) as any);
      if (answer?.code !== 0) {
        Logger.warn(
          `[pixel] TikTok refused ${TrackEnum[event.event]}: ${JSON.stringify({
            code: answer?.code,
            request_id: String(answer?.request_id || '').slice(0, 100),
          })}`,
        );
        if (TOKEN_REFUSED.includes(answer?.code)) {
          return 'unauthorized';
        }
        // 5xxxx is TikTok's own failure
        return Number(answer?.code) >= 50000 ? 'unavailable' : 'refused';
      }
      return 'sent';
    } catch (err: any) {
      Logger.warn(
        `[pixel] could not send ${TrackEnum[event.event]} to TikTok: ${String(
          err?.name || err,
        )}`,
      );
      return 'unavailable';
    }
  }
}
