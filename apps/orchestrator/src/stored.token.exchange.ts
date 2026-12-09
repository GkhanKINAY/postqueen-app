import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';

/**
 * Starts the exchange of stored channel tokens a platform retires (X ends
 * OAuth 1.0a on 2027-03-31; see IntegrationService.exchangeStoredTokens) when
 * the orchestrator boots. Only here: the backend and the command line load
 * the same service, and one process asking is enough. It waits for the
 * application to bootstrap, as removeRetiredChannels does, because a channel
 * that needs a reconnect is told so by a notice. Not awaited, so boot never
 * waits on it.
 */
@Injectable()
export class StoredTokenExchange implements OnApplicationBootstrap {
  constructor(private _integrationService: IntegrationService) {}

  onApplicationBootstrap() {
    this._integrationService.exchangeStoredTokens().catch((err) =>
      Logger.error(
        `Could not exchange stored channel tokens: ${err?.message}`,
        'StoredTokenExchange'
      )
    );
  }
}
