import { Injectable, Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { timer } from '@gitroom/helpers/utils/timer';
import {
  expiredTrackCookieOptions,
  trackCookieOptions,
} from '@gitroom/nestjs-libraries/track/track.cookies';
import { PixelProviderManager } from '@gitroom/nestjs-libraries/track/pixel.provider.manager';
import {
  PixelEvent,
  PixelProviderAbstract,
} from '@gitroom/nestjs-libraries/track/pixel.provider.interface';
import { OpsAlertService } from '@gitroom/nestjs-libraries/track/ops.alert.service';

// What a browser may report through /t. StartTrial, Subscribe and Purchase are
// sent only by the Stripe webhooks, so a request cannot invent a sale, and
// CompleteRegistration only where the account is created (AuthService), so a
// request cannot invent a sign-up.
const BROWSER_EVENTS = [TrackEnum.ViewContent, TrackEnum.InitiateCheckout];

// How long an event waits before its one more try, after an outage
const RETRY_AFTER_MS = 1000;

// The most a browser may say a checkout is worth: above every plan's yearly
// price, far below a value that would distort the ads platforms' reports.
const MAX_BROWSER_VALUE = 100000;

// The value a browser reported, when it is a plausible amount
const browserValue = (value: unknown) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 && amount <= MAX_BROWSER_VALUE
    ? amount
    : undefined;
};

// The currency a browser reported, when it is an ISO 4217 code
const browserCurrency = (currency: unknown) =>
  typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency)
    ? currency
    : undefined;

@Injectable()
export class TrackService {
  constructor(
    private _pixelProviderManager: PixelProviderManager,
    private _opsAlertService: OpsAlertService
  ) {}

  // At least one ads platform is configured on this instance. Without one
  // nothing is tracked, and callers skip the lookups they would do for it.
  isEnabled() {
    return this._pixelProviderManager.getProviders().length > 0;
  }

  // Sets the visitor cookies and returns the ids the server events are
  // matched with: the visitor id, an id for this one event (the browser
  // pixels get it too, so the platforms keep one copy, and no two events of
  // a visitor share it) and the ad click / browser ids of every configured
  // platform. Never throws: a cookie or provider failure costs the ids, not
  // the request.
  identify(req: Request, res: Response, body: Record<string, any>) {
    const uniqueId: string = req?.cookies?.track || makeId(10);
    const eventId = `${uniqueId}-${makeId(8)}`;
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

      return { uniqueId, eventId, identifiers };
    } catch (err: any) {
      Logger.warn(
        `[pixel] could not read the visitor: ${String(err?.name || err)}`
      );
      return {
        uniqueId,
        eventId,
        identifiers: {} as Record<string, string | undefined>,
      };
    }
  }

  // A no to ads measurement: removes the visitor id and the ids every
  // platform of this build keeps in its cookies (`PixelProviderAbstract`
  // `cookies`), configured on this instance or not, the ones the request
  // carries. The visitor id is httpOnly, out of the page's reach. Never
  // throws: a cookie failure costs the clearing, not the request.
  forget(req: Request, res: Response) {
    try {
      const written = [
        { name: 'track', httpOnly: true },
        ...this._pixelProviderManager
          .getAllProviders()
          .flatMap(({ provider }) =>
            provider.cookies.map((name) => ({ name, httpOnly: false }))
          ),
      ];
      for (const { name, httpOnly } of written) {
        if (req?.cookies?.[name] !== undefined) {
          res.cookie(name, '', expiredTrackCookieOptions(httpOnly));
        }
      }
    } catch (err: any) {
      Logger.warn(
        `[pixel] could not forget the visitor: ${String(err?.name || err)}`
      );
    }
  }

  // An event the browser reports, through /t: only the ones a browser sees.
  // A value or a currency out of bounds is dropped, the event still goes.
  trackBrowserEvent(event: PixelEvent) {
    const tt = Number(event?.event);
    if (!BROWSER_EVENTS.includes(tt)) {
      return Promise.resolve();
    }
    return this.track({
      ...event,
      event: tt,
      value: browserValue(event.value),
      currency: browserCurrency(event.currency),
    });
  }

  // Sends the event to every configured platform. Never throws and never
  // rejects: a pixel failure (bad token, outage, timeout) must not break the
  // request or the webhook that fired it, so callers fire it in the background.
  // An outage (a 5xx, no answer) gets one more try with the same event id, so
  // a platform that did get the first keeps one copy; a token the platform no
  // longer takes is said in the alerts channel, once a day per platform.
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
              await this.send(name, provider, event);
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

  private async send(
    name: string,
    provider: PixelProviderAbstract,
    event: PixelEvent
  ) {
    let outcome = await provider.track(event);
    if (outcome === 'unavailable') {
      await timer(RETRY_AFTER_MS);
      outcome = await provider.track(event);
    }
    if (outcome === 'unauthorized') {
      this._opsAlertService
        .alertOnce(
          `pixel-auth-${name}`,
          24 * 60 * 60,
          `The ${name} ads pixel refused its access token. Its server events (sign-ups, trials, subscriptions, purchases) are not counted until the token in the environment is replaced.`
        )
        .catch(() => false);
    }
  }
}
