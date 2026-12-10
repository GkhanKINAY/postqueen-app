import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import {
  AuthTokenDetails,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  Disconnect,
  RefreshUnavailable,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { TemporalService } from 'nestjs-temporal-core';
import dayjs from 'dayjs';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { timer } from '@gitroom/helpers/utils/timer';

const DAY_SECONDS = 24 * 60 * 60;
// Channels whose name and picture are read again in one hourly run, so a
// backlog (a new provider setting, a cleared Redis) spreads over a few hours,
// and the time those reads may take, well inside the listing activity's
// 10-minute limit. A read that hangs is given up after 20 seconds.
const PROFILE_READS_PER_RUN = 25;
const PROFILE_RUN_BUDGET_MS = 3 * 60 * 1000;
const PROFILE_READ_TIMEOUT_MS = 20 * 1000;

@Injectable()
export class RefreshIntegrationService {
  constructor(
    private _integrationManager: IntegrationManager,
    @Inject(forwardRef(() => IntegrationService))
    private _integrationService: IntegrationService,
    private _temporalService: TemporalService
  ) {}
  async refresh(integration: Integration, cause = ''): Promise<false | AuthTokenDetails> {
    // A removed channel stays removed: the write below would bring the row
    // back, and a failure would ask the person to reconnect it.
    if (integration.deletedAt) {
      return false as const;
    }

    // The renewal is stored only under the root the channel was read with. A
    // caller holding a partial row, without that key, gets the row read
    // again: with no root the write would be a connect's, which checks none.
    if (integration.rootInternalId === undefined) {
      const row = await this._integrationService.getIntegrationById(
        integration.organizationId,
        integration.id
      );
      if (!row || row.deletedAt) {
        return false as const;
      }
      integration = { ...integration, rootInternalId: row.rootInternalId };
    }

    const socialProvider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );

    const renewal = await this.refreshProcess(
      integration,
      socialProvider,
      cause
    );

    if (!renewal) {
      return false as const;
    }

    // Tokens another flow stored are on the row already. Written again they
    // could replace newer ones stored since, with a refresh token that is
    // spent by then.
    const { alreadyStored, ...refresh } = renewal;
    if (!alreadyStored) {
      await this._integrationService.createOrUpdateIntegration(
        undefined,
        // A root that is a page id (older channels) names no login: other
        // organizations' channels of that page can belong to other logins.
        !!socialProvider.oneTimeToken &&
          !socialProvider.isPageId?.(integration.rootInternalId || ''),
        integration.organizationId,
        integration.name,
        // The stored picture stays as it is: the copy this caller holds may be
        // older than the row's, whose file a profile read has replaced.
        undefined,
        'social',
        integration.internalId,
        integration.providerIdentifier,
        refresh.accessToken,
        refresh.refreshToken,
        refresh.expiresIn,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        // Stored only if no reconnect moved the channel meanwhile.
        integration.rootInternalId
      );
    }

    await this.addMissingSettings(
      integration,
      socialProvider,
      refresh.accessToken
    );

    return refresh;
  }

  // What the provider keeps about a channel when its page is picked, for a
  // channel that has not got it (connected before the provider kept it, as
  // YouTube's made-for-kids answer was), read with a fresh token, after a
  // refresh or a reconnect, and added. An entry the channel has is never
  // replaced. Only from a whole row, whose settings say what is missing; a
  // failed read is logged and what asked for it goes on.
  public async addMissingSettings(
    integration: Integration,
    socialProvider: SocialProvider,
    accessToken: string
  ) {
    if (
      !socialProvider.missingAdditionalSettings ||
      typeof integration.additionalSettings !== 'string'
    ) {
      return;
    }

    try {
      let current: { title?: string }[] = [];
      try {
        const parsed = JSON.parse(integration.additionalSettings || '[]');
        current = Array.isArray(parsed) ? parsed : [];
      } catch (err) {}

      const missing = await socialProvider.missingAdditionalSettings(
        accessToken,
        integration.internalId,
        current
      );
      if (missing?.length) {
        await this._integrationService.addMissingProviderSettings(
          integration.organizationId,
          integration.id,
          missing
        );
      }
    } catch (err: any) {
      console.error(
        `Could not read the missing settings of ${integration.providerIdentifier} integration ${integration.id}`,
        err?.message || String(err)
      );
    }
  }

  // Whether a channel's token is past the expiry stored with it and has to be
  // refreshed before it is used. A provider whose token never expires is
  // never due, whatever date its rows carry from before it said so.
  isExpired(integration: Integration) {
    const socialProvider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (socialProvider?.tokenNeverExpires) {
      return false;
    }

    return dayjs(integration.tokenExpiration).isBefore(dayjs());
  }

  // Only the call that puts the channel between steps tells the team: a
  // refresh that keeps failing on every post in flight sent the alert again
  // each time.
  public async setBetweenSteps(integration: Integration, cause = '') {
    if (await this._integrationService.setBetweenRefreshSteps(integration.id)) {
      await this._integrationService.informAboutRefreshError(
        integration.organizationId,
        integration,
        cause
      );
    }
  }

  // A provider with profileRetentionDays may keep a connected channel's name
  // and picture only that long, so the hourly run reads them again once that
  // much time has passed, a few channels per run and within a time budget, so
  // the analytics listing that runs it is never held up. A channel whose read
  // fails, or whose picture could not be copied, is tried again a day later.
  async refreshDueProfiles() {
    const stopAt = Date.now() + PROFILE_RUN_BUDGET_MS;
    let reads = 0;
    for (const identifier of this._integrationManager.getAllowedSocialsIntegrations()) {
      const provider = this._integrationManager.getSocialIntegration(identifier);
      const days = provider?.profileRetentionDays;
      if (!days || !provider.fetchPageInformation) {
        continue;
      }

      const channels =
        await this._integrationService.listProfileRefreshCandidates(identifier);
      for (const channel of channels) {
        if (reads >= PROFILE_READS_PER_RUN || Date.now() > stopAt) {
          return;
        }
        const key = `integration:profile-read:${channel.id}`;
        if (await ioRedis.get(key)) {
          continue;
        }
        reads++;

        let ok = false;
        try {
          let token = channel.token;
          if (this.isExpired(channel)) {
            // A Disconnect from the refresh means the token works but the
            // channel is gone from the account: it then waits for its person,
            // as when a post finds it so. Any other failure is read again a
            // day later.
            const refreshed = await this.refresh(channel).catch(
              async (err: Error) => {
                if (!(err instanceof Disconnect)) {
                  throw err;
                }
                await this.setBetweenSteps(channel, err.message || '');
                return false as const;
              }
            );
            token = refreshed ? refreshed.accessToken : '';
            if (token && provider.refreshWait) {
              await timer(10000);
            }
          }
          const page = token
            ? await Promise.race([
                provider.fetchPageInformation(token, {
                  page: channel.internalId,
                }),
                timer(PROFILE_READ_TIMEOUT_MS).then(() => undefined),
              ])
            : undefined;
          if (page?.name && String(page.id) === channel.internalId) {
            const { copyFailed } =
              await this._integrationService.refreshProfile(channel.id, {
                name: page.name,
                picture: page.picture,
                profile: page.username,
              });
            ok = !copyFailed;
          }
        } catch {
          // tried again below, a day later
        }

        // Read again a day before the limit, so the stored copy is never older
        await ioRedis.set(
          key,
          '1',
          'EX',
          ok ? (days - 1) * DAY_SECONDS : DAY_SECONDS
        );
      }
    }
  }

  // A connect or reconnect hands the channel fresh tokens, so the renewal
  // that was running is ended and one starts from them.
  public async startRefreshWorkflow(orgId: string, id: string, integration: SocialProvider) {
    if (!integration.refreshCron) {
      return false;
    }

    return this.startRenewal(orgId, id, 'TERMINATE_EXISTING');
  }

  // The renewal workflow a provider with refreshCron keeps for each channel
  // can end while the channel still needs it: v1 returned after a renewal
  // the platform did not answer, v2 after its grace, and a run can fail.
  // Every six hours (refreshTokenSweepWorkflowV1) each live channel of such
  // a provider gets refreshTokenWorkflowV2 under the same id, started only
  // where none is running: a running v1 or v2 goes on as it is. A start that
  // fails is logged and the others go on.
  async resumeRefreshWorkflows() {
    for (const identifier of this._integrationManager.getAllowedSocialsIntegrations()) {
      if (!this._integrationManager.getSocialIntegration(identifier)?.refreshCron) {
        continue;
      }

      const channels =
        await this._integrationService.listRefreshWorkflowChannels(identifier);
      let failed = 0;
      for (const channel of channels) {
        try {
          await this.startRenewal(
            channel.organizationId,
            channel.id,
            'USE_EXISTING'
          );
        } catch (err: any) {
          failed++;
          console.error(
            `Could not start the token renewal of ${identifier} integration ${channel.id}`,
            err?.message || String(err)
          );
        }
      }
      Logger.log(
        `[refresh-sweep] provider=${identifier} channels=${channels.length} failed=${failed}`
      );
    }
  }

  private startRenewal(
    orgId: string,
    id: string,
    workflowIdConflictPolicy: 'TERMINATE_EXISTING' | 'USE_EXISTING'
  ) {
    return this._temporalService.client
      .getRawClient()
      ?.workflow.start(`refreshTokenWorkflowV2`, {
        workflowId: `refresh_${id}`,
        args: [{ integrationId: id, organizationId: orgId }],
        taskQueue: 'main',
        workflowIdConflictPolicy,
      });
  }

  /**
   * After a refresh the platform refused: the tokens another flow stored for
   * this channel meanwhile, or false. A provider that replaces the refresh
   * token on every refresh rejects the second of two refreshes running at
   * once (two posts, a post and analytics) while the first is still storing
   * its tokens, so the row is read up to three times (now, after 1 s and
   * after 3 s). Only tokens that differ from the ones that failed, on the
   * same account and provider, unexpired, on a channel neither flagged,
   * removed nor between steps, count.
   *
   * Both rows compared here come from Prisma reads, whose extension
   * decrypts the tokens (prisma.service.ts): every caller of refresh() hands
   * over such a row, directly or through an activity. Stored ciphertext has
   * a random IV, so it would always read as changed.
   */
  async renewedMeanwhile(
    integration: Integration
  ): Promise<AuthTokenDetails | false> {
    const stored = await this.storedMeanwhile(integration);
    return stored && 'renewed' in stored ? stored.renewed : false;
  }

  /**
   * renewedMeanwhile, and one case it leaves out: the row holds another
   * refresh token, but its access token has run out as well. That is a copy
   * held for longer than the tokens last (a thread's reply sent hours after
   * its post, an OAuth 2.0 X token lasting two hours) after another flow
   * replaced the refresh token: the row's refresh token is the one to renew
   * with.
   */
  private async storedMeanwhile(
    integration: Integration
  ): Promise<
    | { renewed: AuthTokenDetails }
    | { replaced: Pick<Integration, 'token' | 'refreshToken'> }
    | false
  > {
    let replaced: Pick<Integration, 'token' | 'refreshToken'> | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      const stored = await this._integrationService.getIntegrationById(
        integration.organizationId,
        integration.id
      );
      if (
        !stored ||
        stored.refreshNeeded ||
        stored.inBetweenSteps ||
        stored.deletedAt
      ) {
        return false;
      }
      // The workflows keep only the access token of a renewal, so a copy
      // they hold can pair the row's access token with an older refresh
      // token: a newer refresh token alone says another flow renewed.
      const newerRefresh =
        stored.internalId === integration.internalId &&
        stored.providerIdentifier === integration.providerIdentifier &&
        !!stored.refreshToken &&
        stored.refreshToken !== integration.refreshToken;
      if (
        newerRefresh &&
        stored.token !== integration.token &&
        stored.tokenExpiration &&
        stored.tokenExpiration.getTime() > Date.now()
      ) {
        return {
          renewed: {
            id: stored.internalId,
            name: stored.name,
            username: stored.profile || '',
            picture: stored.picture || '',
            accessToken: stored.token,
            refreshToken: stored.refreshToken!,
            expiresIn: Math.floor(
              (stored.tokenExpiration.getTime() - Date.now()) / 1000
            ),
          },
        };
      }
      // Still waited for: a flow renewing from it right now stores fresh
      // tokens, which the next read finds.
      replaced = newerRefresh
        ? { token: stored.token, refreshToken: stored.refreshToken }
        : undefined;
      if (attempt < 2) {
        await timer(1000 * (attempt + 1));
      }
    }

    return replaced ? { replaced } : false;
  }

  private async refreshProcess(
    integration: Integration,
    socialProvider: SocialProvider,
    cause = ''
  ): Promise<(AuthTokenDetails & { alreadyStored?: boolean }) | false> {
    let refreshError: any = undefined;
    const renew = (refreshToken: string) =>
      socialProvider.refreshToken(refreshToken).catch((err) => {
        refreshError = err;
        return false as const;
      });
    let refresh: false | AuthTokenDetails = await renew(
      integration.refreshToken
    );

    if (!refresh || !refresh.accessToken) {
      // Two flows can refresh the same channel at once (two posts, a post and
      // analytics): use what the other one stored instead of flagging.
      const stored = await this.storedMeanwhile(integration);
      if (stored && 'renewed' in stored) {
        return { ...stored.renewed, alreadyStored: true };
      }
      // Or renew from the refresh token the other one stored, when what it
      // got has run out since. Another flow holding the same old copy may
      // renew from it at the same moment and win: its tokens are used then.
      if (stored && 'replaced' in stored) {
        refresh = await renew(stored.replaced.refreshToken!);
        if (!refresh || !refresh.accessToken) {
          const after = await this.storedMeanwhile({
            ...integration,
            ...stored.replaced,
          });
          if (after && 'renewed' in after) {
            return { ...after.renewed, alreadyStored: true };
          }
        }
      }
    }

    if (!refresh || !refresh.accessToken) {
      console.error(
        `Could not refresh ${integration.providerIdentifier} integration ${integration.id}`,
        refreshError
          ? [
              refreshError?.response?.data?.error,
              refreshError?.response?.data?.error_description,
            ]
              .filter((p) => typeof p === 'string')
              .join(' ') ||
              refreshError?.message ||
              String(refreshError)
          : 'no access token returned'
      );

      // The platform did not answer this time: the token is not known to be
      // gone, so the channel stays as it is and the next attempt renews. The
      // alerts channel hears of it, at most once an hour per network.
      if (refreshError instanceof RefreshUnavailable) {
        await this._integrationService.alertRenewalUnanswered(
          integration,
          refreshError.message
        );
        return false;
      }

      // A channel that is already flagged keeps failing on every later
      // refresh attempt (e.g. hourly analytics polling of an expired token),
      // so only the attempt that flagged it notifies.
      const flagged = await this._integrationService.refreshNeeded(
        integration.organizationId,
        integration.id
      );

      // No disconnectChannel call here: it only writes the refreshNeeded flag
      // set on the line above, and it notifies again — with an empty cause —
      // so one failure produced two identical notifications and two emails.
      if (flagged) {
        await this._integrationService.informAboutRefreshError(
          integration.organizationId,
          integration,
          cause,
          socialProvider.refreshErrorMessage?.(refreshError)
        );
      }

      return false;
    }

    if (
      !socialProvider.reConnect ||
      integration.rootInternalId === integration.internalId
    ) {
      return refresh;
    }

    let reConnect;
    try {
      reConnect = await socialProvider.reConnect(
        integration.rootInternalId,
        integration.internalId,
        refresh.accessToken
      );
    } catch (err: any) {
      console.error(
        `Could not reconnect ${integration.providerIdentifier} integration ${integration.id} after a successful token refresh`,
        err?.message || String(err)
      );
      throw err;
    }

    return {
      ...refresh,
      ...reConnect,
    };
  }
}
