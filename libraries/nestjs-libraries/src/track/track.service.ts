import { Injectable, Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { trackCookieOptions } from '@gitroom/nestjs-libraries/track/track.cookies';
import { PixelProviderManager } from '@gitroom/nestjs-libraries/track/pixel.provider.manager';
import { PixelEvent } from '@gitroom/nestjs-libraries/track/pixel.provider.interface';

// What a browser may report through /t. StartTrial and Purchase are sent only
// by the Stripe webhooks, so a request cannot invent a sale.
const BROWSER_EVENTS = [
  TrackEnum.ViewContent,
  TrackEnum.CompleteRegistration,
  TrackEnum.InitiateCheckout,
];

@Injectable()
export class TrackService {
  constructor(private _pixelProviderManager: PixelProviderManager) {}

  // At least one ads platform is configured on this instance. Without one
  // nothing is tracked, and callers skip the lookups they would do for it.
  isEnabled() {
    return this._pixelProviderManager.getProviders().length > 0;
  }

  // Sets the visitor cookies and returns the ids the server events are
  // matched with: the visitor id (also the event id the browser pixels get,
  // so the platforms keep one copy) and the ad click / browser ids of every
  // configured platform. Never throws: a cookie or provider failure costs the
  // ids, not the request.
  identify(req: Request, res: Response, body: Record<string, any>) {
    const uniqueId: string = req?.cookies?.track || makeId(10);
    try {
      if (!req?.cookies?.track) {
        res.cookie('track', uniqueId, trackCookieOptions(365, true));
      }

      const identifiers = this._pixelProviderManager
        .getProviders()
        .reduce((all, { name, provider }) => {
          try {
            return { ...all, ...provider.identify(req, res, body || {}) };
          } catch (err: any) {
            Logger.warn(
              `[pixel] ${name} could not read the visitor: ${String(
                err?.name || err
              )}`
            );
            return all;
          }
        }, {} as Record<string, string | undefined>);

      return { uniqueId, identifiers };
    } catch (err: any) {
      Logger.warn(
        `[pixel] could not read the visitor: ${String(err?.name || err)}`
      );
      return {
        uniqueId,
        identifiers: {} as Record<string, string | undefined>,
      };
    }
  }

  // An event the browser reports, through /t: only the ones a browser sees,
  // with a value and a currency only of the types the platforms take.
  trackBrowserEvent(event: PixelEvent) {
    const tt = Number(event?.event);
    if (!BROWSER_EVENTS.includes(tt)) {
      return Promise.resolve();
    }
    return this.track({
      ...event,
      event: tt,
      value: Number.isFinite(Number(event.value))
        ? Number(event.value)
        : undefined,
      currency:
        typeof event.currency === 'string' ? event.currency : undefined,
    });
  }

  // Sends the event to every configured platform. Never throws and never
  // rejects: a pixel failure (bad token, outage, timeout) must not break the
  // request or the webhook that fired it, so callers fire it in the background.
  async track(event: PixelEvent) {
    // a call without an event the app knows has nothing to send
    if (typeof TrackEnum[event?.event] !== 'string') {
      return;
    }

    try {
      await Promise.all(
        this._pixelProviderManager
          .getProviders()
          .map(async ({ name, provider }) => {
            try {
              await provider.track(event);
            } catch (err: any) {
              Logger.warn(
                `[pixel] ${name} could not send ${
                  TrackEnum[event.event]
                }: ${String(err?.name || err)}`
              );
            }
          })
      );
    } catch (err: any) {
      Logger.warn(
        `[pixel] could not send ${TrackEnum[event.event]}: ${String(
          err?.name || err
        )}`
      );
    }
  }
}
