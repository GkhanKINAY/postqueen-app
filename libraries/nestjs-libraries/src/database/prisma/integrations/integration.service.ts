import { EmailRow } from '@gitroom/nestjs-libraries/emails/email.content';
import {
  forwardRef,
  HttpException,
  Logger,
  HttpStatus,
  Inject,
  Injectable,
  OnModuleInit,
} from '@nestjs/common';
import { withChannelDisplayName } from '@gitroom/nestjs-libraries/database/prisma/integrations/channel.display.name';
import { IntegrationRepository } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.repository';
import { isIntegrationTokenEncryptionEnabled } from '@gitroom/helpers/utils/integration.token.encryption.enabled';
import {
  IntegrationManager,
  RETIRED_PROVIDERS,
} from '@gitroom/nestjs-libraries/integrations/integration.manager';
import {
  AnalyticsData,
  AuthTokenDetails,
  FetchPageInformationResult,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { Integration, Organization } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { CreditsService } from '@gitroom/nestjs-libraries/database/prisma/credits/credits.service';
import { OpsAlertService } from '@gitroom/nestjs-libraries/track/ops.alert.service';
import dayjs from 'dayjs';
import { createHash, randomBytes } from 'crypto';
import { timer } from '@gitroom/helpers/utils/timer';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import {
  Disconnect,
  NotEnoughScopes,
  platformMessage,
  RefreshToken,
  RefreshUnavailable,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { IntegrationTimeDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.time.dto';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import {
  MAX_PLUG_FIELD_LENGTH,
  PlugDto,
} from '@gitroom/nestjs-libraries/dtos/plugs/plug.dto';
import { difference, groupBy, maxBy, uniq } from 'lodash';
import utc from 'dayjs/plugin/utc';
import { AutopostRepository } from '@gitroom/nestjs-libraries/database/prisma/autopost/autopost.repository';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { TemporalService } from 'nestjs-temporal-core';
import { TypedSearchAttributes } from '@temporalio/common';
import { organizationId } from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import { effectiveIsTrailing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { isTrialFeatureLocksEnabled } from '@gitroom/helpers/utils/trial.feature.locks';
import { providerPageSelections } from '@gitroom/nestjs-libraries/integrations/provider-page-selections';
import {
  AuthorizationActions,
  Sections,
  SubscriptionException,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';

dayjs.extend(utc);

// How long the channel overview of a manual-only provider stays after its
// last Refresh. Long, because nothing else ever writes it.
const MANUAL_ANALYTICS_TTL_SECONDS = 90 * 24 * 60 * 60;

// Channels whose network data one hourly run erases, and the time that may
// take beside the profile reads, well inside the listing activity's 10-minute
// limit, so a backlog spreads over a few hours. A revoke that hangs is given
// up after 10 seconds; what asked for it goes on either way.
const ERASE_PER_RUN = 50;
const ERASE_RUN_BUDGET_MS = 2 * 60 * 1000;
const REVOKE_TIMEOUT_MS = 10 * 1000;
// The time one hourly run may spend checking channel tokens
// (validateChannelSessions) beside the reads and erases, well inside the
// listing activity's 10-minute limit.
const VALIDATE_RUN_BUDGET_MS = 90 * 1000;

// What a workspace at its plan's channel limit is told, wherever a channel is
// added.
export const CHANNEL_LIMIT_REACHED =
  'This PostQueen workspace reached the channel limit of its plan. It has to be upgraded before another channel can be added.';

// The most pages one picker save takes. Each is looked up on the platform
// with the login's token before anything is saved, also on the connect
// link's route, which needs no sign-in.
const MAX_PAGES_PER_SAVE = 100;

// One save at a time adds channels to a workspace (withChannelSlots): how
// long a save may hold its turn (a save gives it back itself; this is for one
// that crashed, and must outlast 100 pages with their pictures), and how long
// the next one waits for it.
const CHANNEL_SLOTS_HOLD_SECONDS = 600;
const CHANNEL_SLOTS_WAIT_MS = 30 * 1000;
const CHANNEL_SLOTS_POLL_MS = 200;

// How long the id of a channel's connection is kept without a billed lookup
// (functionConnection): longer than the day its answers last.
const FUNCTION_CONNECTION_SECONDS = 2 * 24 * 60 * 60;

// The exchange of stored tokens a platform retires (exchangeStoredTokens):
// one process at a time, and a few passes half an hour apart while channels
// are left for later; every boot starts again. A pass asks nothing new once
// its budget is spent and leaves the rest for the next one, so the turn it
// holds (which must outlast the pass, or a second process could exchange
// the same account again) does.
const TOKEN_EXCHANGE_BUDGET_MS = 15 * 60 * 1000;
const TOKEN_EXCHANGE_HOLD_SECONDS = 30 * 60;
const TOKEN_EXCHANGE_PASSES = 4;
const TOKEN_EXCHANGE_RETRY_MS = 30 * 60 * 1000;
// Accounts in a row that may answer 'stop' (keys that look wrong) before a
// provider is left alone for the pass: one odd account must not stop it.
const TOKEN_EXCHANGE_STOP_AFTER = 3;

@Injectable()
export class IntegrationService implements OnModuleInit {
  private storage = UploadFactory.createStorage();
  constructor(
    private _integrationRepository: IntegrationRepository,
    private _autopostsRepository: AutopostRepository,
    private _integrationManager: IntegrationManager,
    private _notificationService: NotificationService,
    @Inject(forwardRef(() => RefreshIntegrationService))
    private _refreshIntegrationService: RefreshIntegrationService,
    private _temporalService: TemporalService,
    private _creditsService: CreditsService,
    private _opsAlertService: OpsAlertService
  ) {}

  /**
   * Brings the stored channel tokens to the form ENCRYPT_INTEGRATION_TOKENS
   * asks for: encrypts the ones written before encryption existed, or writes
   * them back plain before a rollback to an older image. Not awaited, so boot
   * never waits on it; a failure is logged and the next boot tries again.
   */
  onModuleInit() {
    const encrypt = isIntegrationTokenEncryptionEnabled();
    this._integrationRepository
      .syncStoredTokenEncryption(encrypt)
      .then((count) => {
        if (count) {
          Logger.log(
            `${encrypt ? 'Encrypted' : 'Decrypted'} ${count} stored channel token row(s)`,
            'IntegrationService'
          );
        }
      })
      .catch((err) =>
        Logger.error(
          `Could not sync stored channel token encryption: ${err?.message}`,
          'IntegrationService'
        )
      );
  }

  /**
   * Exchanges the stored tokens of a kind a platform retires (X ends OAuth
   * 1.0a on 2027-03-31) for their replacement, for every provider that can
   * (`exchangeableToken`, which stays off until the instance has the keys
   * for it). A pass that left channels for later runs again half an hour
   * later, a few times, and every boot starts again. A channel that holds
   * the new kind is never asked about again, so it is safe to run on every
   * boot.
   */
  async exchangeStoredTokens() {
    for (let pass = 0; pass < TOKEN_EXCHANGE_PASSES; pass++) {
      if (pass) {
        await timer(TOKEN_EXCHANGE_RETRY_MS);
      }
      if (!(await this.exchangeStoredTokensOnce())) {
        return;
      }
    }
  }

  /**
   * One pass, in one process at a time: the orchestrator starts it at boot
   * (StoredTokenExchange), and two of them (a deploy overlapping the old
   * one) exchanging one account at once would end the pair the first
   * exchange stored. Answers whether channels were left for later; a turn
   * another process holds counts as that, so a pass it was killed in is run
   * again.
   */
  async exchangeStoredTokensOnce() {
    const key = 'tokenExchange';
    const holder = randomBytes(16).toString('hex');
    if (
      !(await ioRedis.set(key, holder, 'EX', TOKEN_EXCHANGE_HOLD_SECONDS, 'NX'))
    ) {
      return true;
    }

    const stopAt = Date.now() + TOKEN_EXCHANGE_BUDGET_MS;
    try {
      let later = false;
      for (const identifier of this._integrationManager.getAllowedSocialsIntegrations()) {
        const provider = this._integrationManager.getSocialIntegration(identifier);
        if (!provider?.exchangeToken || !provider.exchangeableToken) {
          continue;
        }

        const counts = await this.exchangeProviderTokens(provider, stopAt);
        if (counts === 'stop') {
          Logger.error(
            `${provider.name}: stopped exchanging stored tokens, the platform's answers looked wrong for ${TOKEN_EXCHANGE_STOP_AFTER} accounts before any was exchanged (tokens refused although they still work, or pairs without the scopes asked for). Check that the keys belong to the app the channels connected with. Nothing more was asked.`,
            'IntegrationService'
          );
          continue;
        }

        // Counts only, never a token
        if (Object.values(counts).some((count) => count)) {
          Logger.log(
            `${provider.name} token exchange: ${counts.exchanged} channel(s) exchanged, ${counts.copied} took their account's new token, ${counts.refused} need a reconnect, ${counts.later} left for later`,
            'IntegrationService'
          );
        }
        later = later || counts.later > 0;
      }
      return later;
    } finally {
      // Its own turn only. A failure here must not fail a pass that is
      // done; the turn expires.
      try {
        if ((await ioRedis.get(key)) === holder) {
          await ioRedis.del(key);
        }
      } catch (err) {
        Logger.warn(
          `Could not give back the turn to exchange stored tokens: ${
            (err as Error)?.message || String(err)
          }`,
          'IntegrationService'
        );
      }
    }
  }

  /**
   * One provider's channels, account by account: every channel of one
   * account, in every workspace, shares its tokens (oneTimeToken), so each
   * account is asked once and its answer goes to all of them. Never two at
   * once. 'stop' when the provider's keys look wrong: a few accounts in a row
   * answered so before any was exchanged, which would prove them. Until then,
   * and after, such an account is only left for later.
   */
  private async exchangeProviderTokens(
    provider: SocialProvider,
    stopAt: number
  ) {
    const counts = { exchanged: 0, copied: 0, refused: 0, later: 0 };
    let proven = false;
    let stops = 0;
    const channels =
      await this._integrationRepository.getChannelsForTokenExchange(
        provider.identifier
      );
    const exchangeable = (channel: { token: string }) =>
      !!channel.token && provider.exchangeableToken!(channel.token);

    const accounts = groupBy(channels, (channel) => channel.internalId);
    for (const [account, rows] of Object.entries(accounts)) {
      const old = rows.filter(exchangeable);
      // An account whose channels all wait for a reconnect has been asked
      // for one already, which brings the new kind of token.
      if (!old.some((channel) => !channel.refreshNeeded)) {
        continue;
      }

      if (Date.now() >= stopAt) {
        counts.later += old.length;
        continue;
      }

      // One account that fails must not stop the ones after it: it is left
      // for the next pass.
      try {
        const done = await this.exchangeAccountTokens(
          provider,
          account,
          counts
        );
        if (done === 'exchanged') {
          proven = true;
        }
        if (done === 'stop') {
          if (!proven && ++stops >= TOKEN_EXCHANGE_STOP_AFTER) {
            return 'stop' as const;
          }
          // One odd account, or keys that work for the others: asked again
          // later
          counts.later += old.length;
          Logger.warn(
            `${provider.name}: ${old.length} channel(s) of one account kept their old token, the platform's answer looked wrong (a token refused although it still works, or a pair without the scopes asked for). Asked again later.`,
            'IntegrationService'
          );
        }
      } catch (err) {
        counts.later += old.length;
        Logger.warn(
          `Could not exchange the tokens of channel(s) ${old
            .map((channel) => channel.id)
            .join(', ')}: ${(err as Error)?.message || String(err)}`,
          'IntegrationService'
        );
      }
    }

    return counts;
  }

  /**
   * One account of exchangeProviderTokens: its channels take the token one
   * of them has already, or the answer to its one exchange. They are read
   * again right before X is asked: a reconnect since the pass began brought
   * the new kind of token, which an exchange would end.
   */
  private async exchangeAccountTokens(
    provider: SocialProvider,
    account: string,
    counts: { exchanged: number; copied: number; refused: number; later: number }
  ) {
    const rows = await this._integrationRepository.getChannelsForTokenExchange(
      provider.identifier,
      account
    );
    const exchangeable = (channel: { token: string }) =>
      !!channel.token && provider.exchangeableToken!(channel.token);
    const old = rows.filter(exchangeable);
    const working = old.filter((channel) => !channel.refreshNeeded);
    if (!working.length) {
      return;
    }

    const store = async (tokens: {
      accessToken: string;
      refreshToken: string;
      expiresIn: number;
      scopes?: string[];
    }) => {
      let stored = 0;
      for (const channel of old) {
        stored += await this._integrationRepository.storeExchangedTokens(
          channel,
          account,
          tokens
        );
      }
      // A channel changed in between keeps what it had (its old token still
      // works) and takes the new one on the next pass.
      counts.later += old.length - stored;
      return stored;
    };

    // An account with the new kind of token on one of its channels already
    // (a reconnect, an earlier pass) is never exchanged again, which would
    // end that token. Its other channels take it, when it works; when it
    // waits for a reconnect too, so do they.
    const current = rows.filter((channel) => !exchangeable(channel));
    if (current.length) {
      const live = maxBy(
        current.filter(
          (channel) => !channel.refreshNeeded && !!channel.refreshToken
        ),
        (channel) => channel.tokenExpiration?.getTime() || 0
      );
      if (live) {
        // Scopes stored unreadable are left out, never a reason to stop
        let scopes: string[] | undefined;
        try {
          const parsed = JSON.parse(live.scopes || 'null');
          scopes = Array.isArray(parsed) ? parsed : undefined;
        } catch (err) {}
        counts.copied += await store({
          accessToken: live.token,
          refreshToken: live.refreshToken!,
          expiresIn: Math.floor(
            ((live.tokenExpiration?.getTime() || Date.now()) - Date.now()) /
              1000
          ),
          ...(scopes ? { scopes } : {}),
        });
      }
      return;
    }

    // Each distinct token once, until one is taken
    let answer: AuthTokenDetails | 'refused' | 'later' | 'stop' = 'refused';
    for (const token of uniq(working.map((channel) => channel.token))) {
      answer = await provider.exchangeToken!(token).catch(
        () => 'later' as const
      );
      if (answer !== 'refused') {
        break;
      }
    }

    if (answer === 'stop') {
      return 'stop' as const;
    }

    if (answer === 'later') {
      counts.later += old.length;
      return;
    }

    if (answer === 'refused') {
      // As a failed refresh does: flagged, and told once
      for (const channel of working) {
        counts.refused++;
        if (
          await this._integrationRepository.refreshNeeded(
            channel.organizationId,
            channel.id
          )
        ) {
          await this.informAboutRefreshError(
            channel.organizationId,
            channel as Integration
          );
        }
      }
      return;
    }

    counts.exchanged += await store({
      accessToken: answer.accessToken,
      refreshToken: answer.refreshToken || '',
      expiresIn: answer.expiresIn || 0,
      ...(answer.scopes ? { scopes: answer.scopes } : {}),
    });
    return 'exchanged' as const;
  }

  /**
   * Stop every autopost rule for an organization that has lost the capability.
   *
   * Writes the row, not just the workflow. Terminating the execution alone left
   * `active: true` in the database, so Settings kept drawing the rule as On with
   * nothing behind it — and if the organization ever came back to a paid tier,
   * nothing restarted it, because as far as the row was concerned it had never
   * stopped.
   *
   * The terminate is still allowed to fail — a rule whose workflow is already
   * gone is the normal case, not an error — but the row is written either way,
   * and a genuine Temporal outage is now logged rather than swallowed whole.
   *
   * Written with `autoDisableAutopost`, not `changeActive`, so the rule is
   * stamped as switched off by the plan and `restoreAutoDisabledAutoposts` can
   * give it back.
   */
  async changeActiveCron(orgId: string) {
    const data = await this._autopostsRepository.getAutoposts(orgId);

    for (const item of data.filter((f) => f.active)) {
      try {
        await this._temporalService.terminateWorkflow(`autopost-${item.id}`);
      } catch (err) {
        Logger.warn(
          `Could not terminate autopost-${item.id}: ${
            (err as Error)?.message || err
          }`
        );
      }
      await this._autopostsRepository.autoDisableAutopost(orgId, item.id);
    }

    return true;
  }

  /**
   * The other half of `changeActiveCron`, for an organization coming back to a
   * plan with autopost. Only rules the downgrade switched off come back; a rule
   * the user stopped themselves has no `autoDisabledAt` and stays off.
   *
   * Lives here rather than in AutopostService because neither caller can
   * reach that one: it depends on this service, and through PostsService on
   * SubscriptionService. The workflow start is the same call
   * AutopostService.processCron makes, and a failure is logged rather than
   * thrown for the same reason: this runs inside the Stripe webhook, and the
   * row is already back on.
   */
  async restoreAutoDisabledAutoposts(orgId: string) {
    const data = await this._autopostsRepository.getAutoDisabledAutoposts(
      orgId
    );

    for (const item of data) {
      await this._autopostsRepository.enableAutoDisabledAutopost(
        orgId,
        item.id
      );
      try {
        await this._temporalService.client
          .getRawClient()
          ?.workflow.start('autoPostWorkflowV2', {
            workflowId: `autopost-${item.id}`,
            taskQueue: 'main',
            workflowIdConflictPolicy: 'TERMINATE_EXISTING',
            args: [{ id: item.id, immediately: true }],
            typedSearchAttributes: new TypedSearchAttributes([
              {
                key: organizationId,
                value: orgId,
              },
            ]),
          });
      } catch (err) {
        console.error(
          `[autopost] could not start workflow for ${item.id}`,
          err
        );
      }
    }

    // Same wrapping rationale as the channel notices below.
    if (data.length) {
      try {
        await this._notificationService.inAppNotification(
          orgId,
          `${data.length} Auto Post rule${
            data.length > 1 ? 's are' : ' is'
          } back on`,
          `Your plan includes Auto Post again, so ${
            data.length > 1 ? `your ${data.length} rules are` : 'your rule is'
          } running again.`,
          'admins',
          false,
          'info',
          '/settings?tab=autopost',
          {
            stream: 'notifications',
            category: 'Plan change',
            preheader: 'Your plan includes Auto Post again.',
            tone: 'ok',
            icon: 'rss',
            title: 'Auto Post is',
            accent: 'back on.',
            lead: `Your plan includes Auto Post again, so ${
              data.length > 1 ? `your ${data.length} rules are` : 'your rule is'
            } running again.`,
            blocks: [
              {
                type: 'rows',
                rows: data.map((rule) => ({
                  title: rule.title || 'Auto Post rule',
                  chip: { label: 'Running', tone: 'ok' as const },
                })),
              },
              {
                type: 'button',
                link: {
                  label: 'Open Auto Post',
                  url: '/settings?tab=autopost',
                },
              },
            ],
            footer: 'billing',
          },
        );
      } catch (err) {
        console.error(`[autopost] restore notice failed for ${orgId}`, err);
      }
    }

    return data;
  }

  getMentions(platform: string, q: string) {
    return this._integrationRepository.getMentions(platform, q);
  }

  insertMentions(
    platform: string,
    mentions: { name: string; username: string; image: string }[]
  ) {
    return this._integrationRepository.insertMentions(platform, mentions);
  }

  async setTimes(
    orgId: string,
    integrationId: string,
    times: IntegrationTimeDto
  ) {
    return this._integrationRepository.setTimes(orgId, integrationId, times);
  }

  updateProviderSettings(org: string, id: string, additionalSettings: string) {
    return this._integrationRepository.updateProviderSettings(
      org,
      id,
      additionalSettings
    );
  }

  addMissingProviderSettings(
    org: string,
    id: string,
    entries: { title: string }[]
  ) {
    return this._integrationRepository.addMissingProviderSettings(
      org,
      id,
      entries
    );
  }

  checkPreviousConnections(org: string, id: string) {
    return this._integrationRepository.checkPreviousConnections(org, id);
  }

  async createOrUpdateIntegration(
    additionalSettings:
      | {
          title: string;
          description: string;
          type: 'checkbox' | 'text' | 'textarea';
          value: any;
          regex?: string;
        }[]
      | undefined,
    oneTimeToken: boolean,
    org: string,
    name: string,
    picture: string | undefined,
    type: 'article' | 'social',
    internalId: string,
    provider: string,
    token: string,
    refreshToken = '',
    expiresIn?: number,
    username?: string,
    isBetweenSteps = false,
    refresh?: string,
    timezone?: number,
    customInstanceDetails?: string,
    platformUserId?: string,
    rootInternalId?: string,
    expectedRootInternalId?: string | null,
    scopes?: string[]
  ) {
    // Pictures already on Cloudflare Images are kept as they are. The host is
    // compared as a hostname: a URL that merely contains the name somewhere is
    // re-hosted like any other.
    const onCloudflareImages = (() => {
      try {
        const host = new URL(picture || '').hostname;
        return host === 'imagedelivery.net' || host.endsWith('.imagedelivery.net');
      } catch {
        return false;
      }
    })();

    // A copy already in our storage is kept too: a token refresh passes the
    // stored picture back, and copying it again left the old file behind on
    // every refresh, where nothing could find it to delete it.
    const uploadedPicture = picture
      ? onCloudflareImages || this.storage.isOwnFile(picture)
        ? picture
        : await this.storage.uploadSimple(picture).catch((err) => {
            console.log('Failed to upload profile picture:', picture, err);
            return undefined;
          })
      : undefined;

    const saved = await this._integrationRepository.createOrUpdateIntegration(
      additionalSettings,
      oneTimeToken,
      org,
      name,
      uploadedPicture,
      type,
      internalId,
      provider,
      token,
      refreshToken,
      expiresIn,
      username,
      isBetweenSteps,
      refresh,
      timezone,
      customInstanceDetails,
      platformUserId,
      rootInternalId,
      expectedRootInternalId,
      scopes
    );

    // A connect, not a renewal: the lookups of the channel start afresh, and
    // of every channel a oneTimeToken connect gave its tokens to
    if (expectedRootInternalId === undefined && saved?.id) {
      await this.forgetFunctionAnswers(saved, provider, oneTimeToken);
    }

    return saved;
  }

  // The day's answers of a channel's billed lookups (withFunctionCredits)
  // are kept under the id of its connection, a random one a connect
  // replaces: a reconnect, after the account moved to X Premium say, asks
  // again. One that is missing (two quiet days, or evicted) is a new
  // connection, so an answer from before a reconnect is never served.
  private functionConnectionKey(integrationId: string) {
    return `function:${integrationId}:connection`;
  }

  private async functionConnection(integrationId: string) {
    const key = this.functionConnectionKey(integrationId);
    const current = await ioRedis.get(key);
    if (current) {
      await ioRedis.expire(key, FUNCTION_CONNECTION_SECONDS);
      return current;
    }
    await ioRedis.set(
      key,
      randomBytes(8).toString('hex'),
      'EX',
      FUNCTION_CONNECTION_SECONDS,
      'NX'
    );
    return (await ioRedis.get(key)) || '';
  }

  // The channel saved first, then the others of its login. The connect is
  // done by now: a failure here is logged, never the connect's.
  async forgetFunctionAnswers(
    channel: { id: string; rootInternalId: string | null },
    provider: string,
    oneTimeToken: boolean
  ) {
    const startAfresh = (id: string) =>
      ioRedis.set(
        this.functionConnectionKey(id),
        randomBytes(8).toString('hex'),
        'EX',
        FUNCTION_CONNECTION_SECONDS
      );
    try {
      await startAfresh(channel.id);
      if (oneTimeToken && channel.rootInternalId) {
        const login = await this._integrationRepository.getLoginChannelIds(
          provider,
          channel.rootInternalId
        );
        for (const { id } of login) {
          if (id !== channel.id) {
            await startAfresh(id);
          }
        }
      }
    } catch (err) {
      Logger.warn(
        `Could not start the lookups of channel ${channel.id} and its login afresh: ${
          (err as Error)?.message || String(err)
        }`,
        'IntegrationService'
      );
    }
  }

  // The permissions a channel has: the ones it was connected with, or for
  // channels connected before they were saved, the provider's required ones
  // (a connect without them fails)
  getGrantedScopes(
    integration: Pick<Integration, 'scopes' | 'providerIdentifier'>
  ) {
    try {
      const scopes = JSON.parse(integration.scopes || 'null');
      if (Array.isArray(scopes)) {
        return scopes as string[];
      }
    } catch (err) {
      /** not a list **/
    }

    return (
      this._integrationManager.getSocialIntegration(
        integration.providerIdentifier
      )?.scopes || []
    );
  }

  fillScopes(org: string, id: string, scopes: string[]) {
    return this._integrationRepository.fillScopes(org, id, scopes);
  }

  updateIntegrationGroup(org: string, id: string, group: string) {
    return this._integrationRepository.updateIntegrationGroup(org, id, group);
  }

  updateOnCustomerName(org: string, id: string, name: string) {
    return this._integrationRepository.updateOnCustomerName(org, id, name);
  }

  updateCustomName(org: string, id: string, name: string) {
    return this._integrationRepository.updateCustomName(org, id, name);
  }

  /**
   * The workspace's channels, without those of a provider this build no longer
   * has. Every caller looks the provider up (the channel list reads its editor,
   * the agent's list its settings, autopost and drafts publish through it), so
   * one such row used to take the whole Channels page down with a 500.
   */
  async getIntegrationsList(org: string) {
    const registered = this._integrationManager.getAllowedSocialsIntegrations();
    return (await this._integrationRepository.getIntegrationsList(org)).filter(
      (p) => registered.includes(p.providerIdentifier)
    );
  }

  getChannelHealth(org: string) {
    return this._integrationRepository.getChannelHealth(org);
  }

  // The channel is still in between steps, which the post workflows fail a
  // post on whatever the provider, or, only for providers that cannot post
  // without a selected page, its internalId still equals the account id
  // because a token refresh flipped inBetweenSteps off
  needsPageSelection(
    integration: Pick<
      Integration,
      'inBetweenSteps' | 'internalId' | 'rootInternalId'
    >,
    provider: SocialProvider
  ) {
    return (
      integration.inBetweenSteps ||
      (!!provider?.pageRequiredToPost &&
        !!integration.rootInternalId &&
        integration.internalId === integration.rootInternalId &&
        !provider.isPageId?.(integration.internalId))
    );
  }

  getIntegrationForOrder(id: string, order: string, user: string, org: string) {
    return this._integrationRepository.getIntegrationForOrder(
      id,
      order,
      user,
      org
    );
  }

  updateNameAndUrl(id: string, name: string, url: string) {
    return this._integrationRepository.updateNameAndUrl(id, name, url);
  }

  listProfileRefreshCandidates(providerIdentifier: string) {
    return this._integrationRepository.listProfileRefreshCandidates(
      providerIdentifier
    );
  }

  listRefreshWorkflowChannels(providerIdentifier: string) {
    return this._integrationRepository.listRefreshWorkflowChannels(
      providerIdentifier
    );
  }

  refreshProfile(
    id: string,
    profile: { name: string; picture?: string; profile?: string }
  ): Promise<{ copyFailed: boolean }> {
    return this._integrationRepository.refreshProfile(id, profile);
  }

  // A provider with profileRetentionDays may keep a removed channel's name
  // and picture only that long. After that the channel shows the network's
  // name, so its posts stay in the history without the Page's own details.
  async clearExpiredProfiles() {
    for (const identifier of this._integrationManager.getAllowedSocialsIntegrations()) {
      const days =
        this._integrationManager.getSocialIntegration(identifier)
          ?.profileRetentionDays;
      if (!days) {
        continue;
      }
      await this._integrationRepository.clearRemovedProfiles(
        identifier,
        this._integrationManager.getSocialIntegrationName(identifier),
        dayjs().subtract(days, 'day').toDate()
      );
    }
  }

  // A provider with removedDataRetentionDays or disconnectedDataRetentionDays
  // may keep what its network gave PostQueen only that long after a channel
  // is removed, or after it started waiting for its person. The hourly run
  // stamps the channels that started waiting and erases the due ones, a few
  // per run and within a time budget. A removed channel's access is revoked
  // first, for rows removed before removing did it. A setup never finished,
  // with no posts, is removed instead, and erased once that is due.
  async eraseExpiredChannelData() {
    const stopAt = Date.now() + ERASE_RUN_BUDGET_MS;
    let handled = 0;
    for (const identifier of this._integrationManager.getAllowedSocialsIntegrations()) {
      const provider = this._integrationManager.getSocialIntegration(identifier);
      const removedDays = provider?.removedDataRetentionDays;
      const disconnectedDays = provider?.disconnectedDataRetentionDays;
      if (!removedDays && !disconnectedDays) {
        continue;
      }

      if (disconnectedDays) {
        await this._integrationRepository.markDisconnectedChannels(identifier);
      }
      const channels = await this._integrationRepository.listChannelsToErase(
        identifier,
        removedDays ? dayjs().subtract(removedDays, 'day').toDate() : undefined,
        disconnectedDays
          ? dayjs().subtract(disconnectedDays, 'day').toDate()
          : undefined,
        ERASE_PER_RUN
      );
      const label = this._integrationManager.getSocialIntegrationName(identifier);
      const counts = { removed: 0, disconnected: 0, unfinished: 0 };
      for (const channel of channels) {
        if (handled >= ERASE_PER_RUN || Date.now() > stopAt) {
          break;
        }
        handled++;

        try {
          if (channel.deletedAt) {
            await this.revokeChannelAccess(channel);
            await this._integrationRepository.eraseNetworkData(channel, label);
            counts.removed++;
          } else if (
            channel.inBetweenSteps &&
            channel.internalId === channel.rootInternalId &&
            !channel._count.posts
          ) {
            // Read again, so a setup finished a moment ago is left alone.
            const current = await this.getIntegrationById(
              channel.organizationId,
              channel.id
            );
            if (
              current?.inBetweenSteps &&
              !current.deletedAt &&
              current.internalId === current.rootInternalId
            ) {
              await this.deleteChannel(channel.organizationId, channel.id);
              counts.unfinished++;
            }
          } else {
            await this._integrationRepository.eraseNetworkData(channel, label);
            counts.disconnected++;
          }
        } catch (err) {
          Logger.warn(
            `[erase] channel=${channel.id} failed: ${(err as Error).message}`
          );
        }
      }

      if (counts.removed || counts.disconnected || counts.unfinished) {
        Logger.log(
          `[erase] provider=${identifier} removed=${counts.removed} disconnected=${counts.disconnected} unfinished=${counts.unfinished}`
        );
      }
    }
  }

  // A provider with validateSession asks for the tokens PostQueen keeps to be
  // checked every hour. The hourly run asks for each live channel whose token
  // has not expired (an expired one is renewed when it is next used); one the
  // platform no longer accepts goes through the usual refresh, which renews
  // it or flags the channel and asks its person to reconnect. A channel whose
  // check throws is left for the next run.
  async validateChannelSessions() {
    const stopAt = Date.now() + VALIDATE_RUN_BUDGET_MS;
    for (const identifier of this._integrationManager.getAllowedSocialsIntegrations()) {
      const provider = this._integrationManager.getSocialIntegration(identifier);
      if (!provider?.validateSession) {
        continue;
      }

      const channels =
        await this._integrationRepository.listProfileRefreshCandidates(identifier);
      let refused = 0;
      for (const channel of channels) {
        if (Date.now() > stopAt) {
          return;
        }
        if (this._refreshIntegrationService.isExpired(channel)) {
          continue;
        }
        try {
          if (await provider.validateSession(channel.token, channel)) {
            continue;
          }
          refused++;
          await this._refreshIntegrationService.refresh(channel);
        } catch (err) {
          Logger.warn(
            `[validate] channel=${channel.id} failed: ${(err as Error).message}`
          );
        }
      }

      if (refused) {
        Logger.log(`[validate] provider=${identifier} refused=${refused}`);
      }
    }
  }

  // A provider with dailyPostingAccountCap lets only that many of its
  // accounts post through PostQueen in any 24 hours, and refuses the next one
  // at publish time. The daily run counts each such provider's channels that
  // posted in the last 24 hours and, from half the cap, warns the alerts
  // channel, so the cap is raised before a customer's post is refused. Every
  // count is logged, under the cap or not.
  async warnNearPostingAccountCaps() {
    // 24 hours, not a calendar day, whatever the server's timezone.
    const since = dayjs().subtract(24, 'hour').toDate();
    const usage: { identifier: string; accounts: number; cap: number }[] = [];
    for (const identifier of this._integrationManager.getAllowedSocialsIntegrations()) {
      const cap =
        this._integrationManager.getSocialIntegration(identifier)
          ?.dailyPostingAccountCap;
      if (!cap) {
        continue;
      }

      const accounts = await this._integrationRepository.countPostingChannels(
        identifier,
        since
      );
      usage.push({ identifier, accounts, cap });
      Logger.log(
        `[posting-cap] provider=${identifier} accounts=${accounts} cap=${cap}`
      );

      if (accounts * 2 < cap) {
        continue;
      }

      const name = this._integrationManager.getSocialIntegrationName(identifier);
      await this._opsAlertService.alert(
        `${name}: ${accounts} accounts posted through PostQueen in the last 24 hours, ${Math.round(
          (accounts * 100) / cap
        )}% of the ${cap} a day ${name} allows. Ask ${name} for a higher limit before it fills up.`
      );
    }
    return usage;
  }

  // A publish the platform refused for a reason only PostQueen can fix (the
  // provider's ownerAlert, such as its own API balance running out): the
  // alerts channel hears of it, the same warning at most once an hour.
  // Never fails what asked.
  async alertOwner(identifier: string, body: string) {
    const alert = this._integrationManager
      .getSocialIntegration(identifier)
      ?.ownerAlert?.(body);
    if (!alert) {
      return;
    }
    await this._opsAlertService
      .alertOnce(
        `owner:${identifier}:${createHash('sha256').update(alert).digest('hex').slice(0, 16)}`,
        60 * 60,
        alert
      )
      .catch(() => false);
  }

  // A provider with dailyPublishCap lets PostQueen's app publish only that
  // many posts in the platform's day. Each publish is counted as it starts,
  // and a retried one again: a warning that errs high is the safe side. The
  // alerts channel hears once at half the cap and once at 80%, the moment
  // the count reaches each. Never fails the publish it counts.
  async countDailyPublish(identifier: string) {
    const provider = this._integrationManager.getSocialIntegration(identifier);
    const cap = provider?.dailyPublishCap;
    if (!cap) {
      return;
    }

    try {
      const timeZone = provider.dailyPublishCapTimezone || 'UTC';
      // en-CA writes the date as YYYY-MM-DD
      const day = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
      const key = `publish-cap:${identifier}:${day}`;
      const used = await ioRedis.incr(key);
      if (used === 1) {
        await ioRedis.expire(key, 2 * 24 * 60 * 60);
      }

      const percent = [50, 80].find(
        (share) => used === Math.ceil((cap * share) / 100)
      );
      if (!percent) {
        return;
      }

      Logger.log(
        `[publish-cap] provider=${identifier} day=${day} publishes=${used} cap=${cap}`
      );
      const name = this._integrationManager.getSocialIntegrationName(identifier);
      await this._opsAlertService.alert(
        `${name}: PostQueen published ${used} posts on ${name} today, ${percent}% of the ${cap} a day ${name} allows its app. The count starts again at midnight ${timeZone} time. Ask ${name} for a higher limit before it fills up.`
      );
    } catch (err) {
      Logger.warn(
        `[publish-cap] provider=${identifier} not counted: ${
          (err as Error)?.message || err
        }`
      );
    }
  }

  // Gives up PostQueen's access at the platform, for a provider that can,
  // unless another live channel may sign in through the same person. Waits
  // at most 10 seconds and never fails what asked for it: a failure or a
  // hang is only logged, by id.
  private async revokeChannelAccess(
    integration: Integration,
    otherOrganizationsOnly = false
  ) {
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    if (
      !provider?.revokeAccess ||
      (!integration.token && !integration.refreshToken)
    ) {
      return;
    }

    // Providers on the same OAuth client share the person's grant.
    const client = provider.oauthClientId?.();
    const sharing = client
      ? this._integrationManager
          .getAllowedSocialsIntegrations()
          .filter(
            (identifier) =>
              this._integrationManager
                .getSocialIntegration(identifier)
                ?.oauthClientId?.() === client
          )
      : [integration.providerIdentifier];

    try {
      if (
        await this._integrationRepository.sharesAccessWithLiveChannel(
          integration,
          sharing,
          otherOrganizationsOnly
        )
      ) {
        Logger.log(`[revoke] channel=${integration.id} shared`);
        return;
      }

      const result = await Promise.race([
        provider
          .revokeAccess(integration.token, integration.refreshToken || undefined)
          .then(
            () => 'done',
            (err: Error) => `failed: ${err?.message}`
          ),
        timer(REVOKE_TIMEOUT_MS).then(() => 'timed out'),
      ]);
      if (result === 'done') {
        Logger.log(`[revoke] channel=${integration.id} done`);
      } else {
        Logger.warn(`[revoke] channel=${integration.id} ${result}`);
      }
    } catch (err) {
      Logger.warn(
        `[revoke] channel=${integration.id} failed: ${(err as Error).message}`
      );
    }
  }

  // Deleting an account takes every channel of the workspace at once, so only
  // a live channel in another workspace keeps a shared access from going.
  async revokeAccessForAccount(org: string) {
    const integrations = await this._integrationRepository.getIntegrationsList(
      org
    );
    for (const integration of integrations) {
      await this.revokeChannelAccess(integration, true);
    }
  }

  getIntegrationById(org: string, id: string) {
    return this._integrationRepository.getIntegrationById(org, id);
  }

  getIntegrationByIdNotDeleted(org: string, id: string) {
    return this._integrationRepository.getIntegrationByIdNotDeleted(org, id);
  }

  // Not deleted: the repository lookup skips removed channels.
  getIntegrationByInternalId(org: string, internalId: string) {
    return this._integrationRepository.getIntegrationByInternalId(
      org,
      internalId
    );
  }

  async refreshToken(
    provider: SocialProvider,
    refresh: string,
    // the channel renewed, named in the alert when the network does not answer
    channel?: Pick<Integration, 'id'>
  ) {
    try {
      const { refreshToken, accessToken, expiresIn } =
        await provider.refreshToken(refresh);

      if (!refreshToken || !accessToken || !expiresIn) {
        return false;
      }

      return { refreshToken, accessToken, expiresIn };
    } catch (e) {
      // Not answered this time: the token is not known to be gone
      if (e instanceof RefreshUnavailable) {
        await this.alertRenewalUnanswered(
          { id: channel?.id || '', providerIdentifier: provider.identifier },
          e.message
        );
        return 'later' as const;
      }
      return false;
    }
  }

  // Only the call that flags the channel tells the team, as a failed renewal
  // does (`refreshNeeded`). A Disconnect on every post in flight on the same
  // broken channel sent everyone the alert again each time, and Postiz has
  // the same gap.
  async disconnectChannel(orgId: string, integration: Integration, err = '') {
    if (await this._integrationRepository.refreshNeeded(orgId, integration.id)) {
      await this.informAboutRefreshError(orgId, integration, err);
    }
  }

  // A reconnect that came back from a different provider (MIGRATE_PROVIDERS):
  // match the disconnected channel by profile and move it to the new provider
  // in place, so scheduled posts, settings and customers survive. Throws the
  // same error as a mismatched reconnect when the migration is not configured
  // or the user connected a different account.
  async migrateIntegration(
    org: string,
    oldInternalId: string,
    newProvider: string,
    auth: { id: string; username: string }
  ) {
    const existing = await this._integrationRepository.getIntegrationByInternalId(
      org,
      oldInternalId
    );

    if (
      !existing ||
      this._integrationManager.getMigrationTarget(
        existing.providerIdentifier
      ) !== newProvider
    ) {
      throw new NotEnoughScopes(
        'Please refresh the channel that needs to be refreshed'
      );
    }

    const oldProvider = this._integrationManager.getSocialIntegration(
      existing.providerIdentifier
    );

    if (!oldProvider.migrationMatch(auth, existing)) {
      throw new NotEnoughScopes(
        `Please connect the same account (@${existing.profile}) that needs to be refreshed`
      );
    }

    if (
      await this._integrationRepository.getIntegrationByInternalId(org, auth.id)
    ) {
      throw new NotEnoughScopes(
        'This account is already connected as another channel, please delete one of them first'
      );
    }

    return this._integrationRepository.migrateIntegration(
      org,
      existing.id,
      auth.id,
      newProvider,
      existing.rootInternalId === existing.internalId
        ? auth.id
        : existing.rootInternalId
    );
  }

  // A fresh connect of a migration target (MIGRATE_PROVIDERS) for an account
  // the org already has on the source provider: adopt that channel instead of
  // creating a confusing duplicate - the channel is migrated in place exactly
  // like a reconnect, and the follow-up upsert stores the fresh tokens. A no-op
  // when nothing matches, so a genuinely new account still creates a channel.
  async migrateIntegrationOnConnect(
    org: string,
    newProvider: string,
    auth: { id: string; username: string }
  ) {
    const sources = this._integrationManager.getMigrationSources(newProvider);
    if (
      !sources.length ||
      this._integrationManager.getSocialIntegration(newProvider).isBetweenSteps
    ) {
      return;
    }

    // the account already exists on the new provider: the normal upsert
    // updates it, nothing to adopt
    if (
      await this._integrationRepository.getIntegrationByInternalId(org, auth.id)
    ) {
      return;
    }

    const existing = (
      await this._integrationRepository.getIntegrationsList(org)
    ).find(
      (p) =>
        sources.includes(p.providerIdentifier) &&
        this._integrationManager
          .getSocialIntegration(p.providerIdentifier)
          .migrationMatch(auth, p)
    );

    if (!existing) {
      return;
    }

    return this._integrationRepository.migrateIntegration(
      org,
      existing.id,
      auth.id,
      newProvider,
      existing.rootInternalId === existing.internalId
        ? auth.id
        : existing.rootInternalId
    );
  }

  /** A channel as one line of an email: its network icon, name and state. */
  private channelRow(
    channel: { name: string; providerIdentifier: string },
    label: string,
    tone: 'ok' | 'warn',
  ): EmailRow {
    return {
      platform: channel.providerIdentifier,
      meta: this._integrationManager.getSocialIntegrationName(
        channel.providerIdentifier
      ),
      title: channel.name,
      chip: { label, tone },
    };
  }

  async informAboutRefreshError(
    orgId: string,
    integration: Integration,
    err = '',
    // Shown to the person, from the provider's refreshErrorMessage.
    reason?: string
  ) {
    const providerName = this._integrationManager.getSocialIntegrationName(
      integration.providerIdentifier
    );
    const account = integration.name?.trim();
    const who =
      account && account.toLowerCase() !== providerName.toLowerCase()
        ? ` (${account})`
        : '';
    const message = `Could not refresh your ${providerName} channel${who}. ${
      reason ? `${reason} ` : ''
    }Reconnect it to keep publishing.`;
    const params = new URLSearchParams();
    params.set('channel', integration.providerIdentifier);
    params.set('focus', integration.id);
    const link = `/channels?${params.toString()}`;
    await this._notificationService.inAppNotification(
      orgId,
      `Reconnect your ${providerName} channel`,
      message,
      true,
      false,
      'info',
      link,
      {
        stream: 'notifications',
        category: 'Channel alert',
        preheader: `PostQueen lost access to ${
          account || providerName
        } on ${providerName}. Posts to it won’t go out until you reconnect.`,
        tone: 'warn',
        icon: 'plug',
        title: `Reconnect ${providerName}`,
        lead: `PostQueen could not refresh its access to ${
          account || 'your channel'
        } on ${providerName}. This usually happens after a password change, or when the access runs out.`,
        blocks: [
          {
            type: 'rows',
            rows: [
              {
                platform: integration.providerIdentifier,
                meta: providerName,
                title: account || providerName,
                chip: { label: 'Needs reconnect', tone: 'warn' },
              },
            ],
          },
          ...(reason ? [{ type: 'text' as const, text: reason }] : []),
          {
            type: 'text',
            text: 'Posts to this channel won’t go out until you reconnect it.',
          },
          {
            type: 'button',
            link: { label: `Reconnect ${providerName}`, url: link },
          },
        ],
        // A channel status email: members who turned those off skip it
        footer: 'channel',
      },
    );
    if (err?.trim()) {
      console.error(
        `[integrations] refresh failed for ${integration.providerIdentifier} ${integration.id}: ${err.trim()}`
      );
    }
    this.alertChannelWaits(integration, reason || err);
  }

  // Every caller above has just flagged the channel or put it between steps
  // (the compare-and-set refreshNeeded and setBetweenRefreshSteps), so the
  // alerts channel hears of each change once, as the person does: the
  // network, the channel id and why, cleaned as a platform's reason is (no
  // query string, nothing token-shaped). Never an account name or a post.
  // Off without SLACK_ALERT_WEBHOOK_URL, and never fails or holds up what
  // flagged it.
  private alertChannelWaits(integration: Integration, why = '') {
    const providerName = this._integrationManager.getSocialIntegrationName(
      integration.providerIdentifier
    );
    const cause =
      platformMessage({ message: why }) ||
      'The network did not renew its sign-in.';
    // Not awaited: a burst of flags must not each wait on Slack
    this._opsAlertService
      .alert(
        `${providerName} channel ${integration.id} now waits for a reconnect. ${cause}`
      )
      .catch(() => false);
  }

  // A renewal the network did not answer flags nothing (RefreshUnavailable),
  // so one that is never answered would go unseen: a token endpoint that
  // moved, or PostQueen's own app keys refused. The alerts channel hears of
  // it at most once an hour per network, naming the channel that met it and
  // the reason (with the network's error code), cleaned as the flag alert's
  // is. Off without SLACK_ALERT_WEBHOOK_URL, and never fails the renewal it
  // is called from.
  async alertRenewalUnanswered(
    integration: Pick<Integration, 'id' | 'providerIdentifier'>,
    reason = ''
  ) {
    const providerName = this._integrationManager.getSocialIntegrationName(
      integration.providerIdentifier
    );
    const cause = platformMessage({ message: reason });
    await this._opsAlertService
      .alertOnce(
        `renewal-unanswered:${integration.providerIdentifier}`,
        60 * 60,
        `${providerName} did not answer the sign-in renewal of channel ${
          integration.id || 'unknown'
        }, so the channel was not flagged.${
          cause ? ` ${cause}` : ''
        } If this repeats, check ${providerName}'s status and PostQueen's app keys for it.`
      )
      .catch(() => false);
  }

  async refreshNeeded(org: string, id: string) {
    return this._integrationRepository.refreshNeeded(org, id);
  }

  // After a renewal that failed: whether the channel now waits for its
  // person (flagged, between steps, or gone), as a refused renewal leaves it,
  // or not, as one the network did not answer (RefreshUnavailable) does.
  async waitsForReconnect(org: string, id: string) {
    const stored = await this._integrationRepository.getIntegrationById(
      org,
      id
    );
    return (
      !stored ||
      !!stored.deletedAt ||
      !!stored.refreshNeeded ||
      !!stored.inBetweenSteps
    );
  }

  async setBetweenRefreshSteps(id: string) {
    return this._integrationRepository.setBetweenRefreshSteps(id);
  }

  async refreshTokens() {
    const integrations = await this._integrationRepository.needsToBeRefreshed();
    for (let integration of integrations) {
      const provider = this._integrationManager.getSocialIntegration(
        integration.providerIdentifier
      );
      if (provider?.tokenNeverExpires) {
        continue;
      }

      // Stored only under the root the channel was read with: a row without
      // that key is read again, as in RefreshIntegrationService.refresh.
      if (integration.rootInternalId === undefined) {
        const row = await this._integrationRepository.getIntegrationById(
          integration.organizationId,
          integration.id
        );
        if (!row || row.deletedAt) {
          continue;
        }
        integration = { ...integration, rootInternalId: row.rootInternalId };
      }

      const data = await this.refreshToken(
        provider,
        integration.refreshToken!,
        integration
      );
      if (data === 'later') {
        continue;
      }

      if (!data) {
        // Another flow renewed it meanwhile and stored its tokens: nothing to
        // write, and nothing to flag.
        if (await this._refreshIntegrationService.renewedMeanwhile(integration)) {
          continue;
        }
        const flagged = await this._integrationRepository.refreshNeeded(
          integration.organizationId,
          integration.id
        );
        if (flagged) {
          await this.informAboutRefreshError(
            integration.organizationId,
            integration
          );
        }
        // One channel that cannot refresh must not stop the ones after it.
        // This was a `return`, so a single revoked token ended the whole pass
        // and every channel behind it was left to expire.
        continue;
      }

      const { refreshToken, accessToken, expiresIn } = data;

      await this.createOrUpdateIntegration(
        undefined,
        // A root that is a page id (older channels) names no login: other
        // organizations' channels of that page can belong to other logins.
        !!provider.oneTimeToken &&
          !provider.isPageId?.(integration.rootInternalId || ''),
        integration.organizationId,
        integration.name,
        undefined,
        'social',
        integration.internalId,
        integration.providerIdentifier,
        accessToken,
        refreshToken,
        expiresIn,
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
  }

  /**
   * Providers a trialing organization cannot connect yet.
   *
   * Reads `trialLocked` off the provider rather than testing an identifier, so
   * a second provider joining the rule is one field on that provider and no
   * change here — the same reason `category` lives there.
   *
   * Four ways out, all deliberate: with TRIAL_FEATURE_LOCKS off (the default)
   * the trial is the whole product and nothing is held back; billing off means
   * self-hosted, where every gate is open; an organization that is not
   * trialing was never locked; and a refresh is an *existing* channel
   * reconnecting, which must keep working — cutting off a channel someone
   * already publishes through would punish the wrong person.
   *
   * 406 is the status the rest of the app already uses for "this is blocked
   * *because* you are on trial" — `media.service.ts` throws it for
   * trial-locked video. The frontend has a handler for exactly that code
   * (`layout.context.tsx`, its 406 branch): it opens a dialog offering to finish the trial
   * and charge now, which is the way out this lock is supposed to point at.
   * Thrown as a plain Error it became a 500 and the message never arrived.
   */
  assertConnectAllowed(
    provider: { trialLocked?: boolean; name: string },
    org: {
      isTrailing?: boolean;
      createdAt?: Date | string;
      subscription?: { isLifetime?: boolean | null } | null;
    },
    refresh?: string
  ) {
    // Derived, not the stored flag (billing off included): the OAuth callback
    // passes the row as it is in the database, while the route that sent the
    // user to the platform passed the app's derived `req.org`, so a flag nobody
    // cleared let the one through and refused the other.
    if (
      !provider.trialLocked ||
      !isTrialFeatureLocksEnabled() ||
      !effectiveIsTrailing(org) ||
      refresh
    ) {
      return;
    }

    throw new HttpException(
      `${provider.name} unlocks when your free trial ends. End the trial to connect it now.`,
      406
    );
  }

  async disableChannel(org: string, id: string) {
    return this._integrationRepository.disableChannel(org, id);
  }

  // How many more channels the plan lets be switched on: with billing, the
  // channels that are on stay below its channel count. Without, any number.
  private async channelsToSwitchOn(org: string, totalChannels: number) {
    if (!isBillingEnabled()) {
      return Infinity;
    }
    const integrations = (
      await this._integrationRepository.getIntegrationsList(org)
    ).filter((f) => !f.disabled);
    return totalChannels - integrations.length;
  }

  async enableChannel(org: string, totalChannels: number, id: string) {
    if ((await this.channelsToSwitchOn(org, totalChannels)) <= 0) {
      // The same answer the connect flow gets from the channel policy, so the
      // dashboard shows the limit and the way to billing. A plain Error was a
      // 500 with no message.
      throw new SubscriptionException({
        action: AuthorizationActions.Create,
        section: Sections.CHANNEL,
      });
    }

    return this._integrationRepository.enableChannel(org, id);
  }

  async getPostsForChannel(org: string, id: string) {
    return this._integrationRepository.getPostsForChannel(org, id);
  }

  // The channels of networks removed from the code (RETIRED_PROVIDERS) that a
  // workspace has not removed itself.
  getRetiredChannels() {
    return this._integrationRepository.getLiveChannelsOfProviders(
      RETIRED_PROVIDERS
    );
  }

  // Removing a channel also gives up PostQueen's access at the platform, for
  // a provider that can, while the row still holds its own tokens: the
  // repository replaces them. A channel already removed has none left.
  async deleteChannel(org: string, id: string) {
    const integration = await this._integrationRepository.getIntegrationById(
      org,
      id
    );
    if (integration && !integration.deletedAt) {
      await this.revokeChannelAccess(integration);
    }

    return this._integrationRepository.deleteChannel(org, id);
  }

  getIntegrationsByPlatformUser(providers: string[], platformUserId: string) {
    return this._integrationRepository.getIntegrationsByPlatformUser(
      providers,
      platformUserId
    );
  }

  async eraseChannelData(org: string, id: string) {
    return this._integrationRepository.eraseChannelData(org, id);
  }

  async disableIntegrations(org: string, totalChannels: number) {
    const disabled = await this._integrationRepository.disableIntegrations(
      org,
      totalChannels
    );

    // A downgrade used to switch channels off in silence: the first the user
    // heard of it was their posts failing with "Channel disabled" on channels
    // they never touched. Notified here so both callers in subscription.service
    // are covered.
    // Wrapped: the non-digest notification path has no error handling of its
    // own, and both callers run inside the Stripe webhook. A throw here made
    // modifySubscription bail before the subscription row was written (the
    // customer pays, the plan never changes) and made deleteSubscription answer
    // 500. The channels are already off; the email is not worth that.
    if (disabled.length) {
      try {
        const names = disabled.map((c) => c.name).join(', ');
        await this._notificationService.inAppNotification(
          org,
          `${disabled.length} channel${
            disabled.length > 1 ? 's were' : ' was'
          } switched off`,
          `Your plan now allows fewer channels, so ${names} ${
            disabled.length > 1 ? 'were' : 'was'
          } switched off and will not publish. Upgrade, or remove another channel, to turn ${
            disabled.length > 1 ? 'them' : 'it'
          } back on.`,
          'admins',
          false,
          'info',
          '/billing',
          {
            stream: 'notifications',
            category: 'Plan change',
            preheader: `Your plan now allows fewer channels, so ${disabled.length} of them won’t publish.`,
            tone: 'warn',
            icon: 'power',
            title: `${disabled.length} channel${
              disabled.length > 1 ? 's were' : ' was'
            } switched off`,
            lead: `Your plan now allows fewer channels, so ${
              disabled.length > 1 ? 'these were' : 'this one was'
            } switched off and won’t publish:`,
            blocks: [
              {
                type: 'rows',
                rows: disabled.map((c) => this.channelRow(c, 'Off', 'warn')),
              },
              {
                type: 'text',
                text: `Upgrade, or remove another channel, to turn ${
                  disabled.length > 1 ? 'them' : 'it'
                } back on.`,
              },
              {
                type: 'button',
                link: { label: 'See plans', url: '/billing' },
                secondary: { label: 'Manage channels', url: '/channels' },
              },
            ],
            footer: 'billing',
          },
        );
      } catch (err) {
        console.error(`[integrations] downgrade notice failed for ${org}`, err);
      }
    }

    return disabled;
  }

  // Mirror of the above. `disableIntegrations` had no counterpart, so a customer
  // who downgraded and later came back found their channels still off and had to
  // switch each one on by hand — while team members, whose disable/enable pair is
  // right above the channel branch in subscription.service, came back on their
  // own. Only channels this system switched off are returned; see the comment on
  // `autoDisabledAt` in the schema.
  async enableAutoDisabledIntegrations(org: string, headroom: number) {
    const enabled =
      await this._integrationRepository.enableAutoDisabledIntegrations(
        org,
        headroom
      );

    // Same wrapping rationale as the downgrade notice: this runs inside the
    // Stripe webhook, and the channels are already back regardless.
    if (enabled.length) {
      try {
        const names = enabled.map((c) => c.name).join(', ');
        await this._notificationService.inAppNotification(
          org,
          `${enabled.length} channel${
            enabled.length > 1 ? 's are' : ' is'
          } back on`,
          `Your plan allows more channels again, so ${names} ${
            enabled.length > 1 ? 'were' : 'was'
          } switched back on and can publish.`,
          'admins',
          false,
          'info',
          '/channels',
          {
            stream: 'notifications',
            category: 'Plan change',
            preheader:
              'Your plan allows more channels again. They can publish now.',
            tone: 'ok',
            icon: 'power',
            title: `Your channel${enabled.length > 1 ? 's are' : ' is'}`,
            accent: 'back on.',
            lead: `Your plan allows more channels again, so ${
              enabled.length > 1 ? 'these were' : 'this one was'
            } switched back on and can publish:`,
            blocks: [
              {
                type: 'rows',
                rows: enabled.map((c) => this.channelRow(c, 'On', 'ok')),
              },
              {
                type: 'button',
                link: { label: 'Open channels', url: '/channels' },
              },
            ],
            footer: 'billing',
          },
        );
      } catch (err) {
        console.error(`[integrations] upgrade notice failed for ${org}`, err);
      }
    }

    return enabled;
  }

  async checkForDeletedOnceAndUpdate(org: string, page: string) {
    return this._integrationRepository.checkForDeletedOnceAndUpdate(org, page);
  }

  // Saves that add channels to a workspace run one at a time. The plan's
  // count and the write are separate steps, so two saves finished together
  // (a connect link opened twice, two tabs, a picker save sent twice) each saw
  // the last free slot and both added a channel. A Redis turn, as for
  // clippingStart, rather than a database transaction: a save uploads
  // pictures and writes through several repository calls. A turn that is never
  // given back (a crashed save) ends with its expiry. Without billing there is
  // no limit to keep. `busy` is the answer when the turn does not come.
  async withChannelSlots<T>(
    org: string,
    save: () => Promise<T>,
    busy = 'Another channel is being added to this workspace right now. Please try again in a moment.'
  ): Promise<T> {
    if (!isBillingEnabled()) {
      return save();
    }

    const key = `channelSlots:${org}`;
    const holder = randomBytes(16).toString('hex');
    const giveUpAt = Date.now() + CHANNEL_SLOTS_WAIT_MS;
    while (
      !(await ioRedis.set(key, holder, 'EX', CHANNEL_SLOTS_HOLD_SECONDS, 'NX'))
    ) {
      if (Date.now() >= giveUpAt) {
        throw new HttpException(busy, HttpStatus.CONFLICT);
      }
      await timer(CHANNEL_SLOTS_POLL_MS);
    }

    try {
      return await save();
    } finally {
      // Its own turn only: past the expiry another save may hold it. A
      // failure here must not fail a save that is done; the key expires.
      try {
        if ((await ioRedis.get(key)) === holder) {
          await ioRedis.del(key);
        }
      } catch (err) {
        console.log(
          'Could not give back the turn to add channels:',
          (err as Error)?.message || String(err)
        );
      }
    }
  }

  async saveProviderPage(
    org: string,
    id: string,
    data: any,
    // How many more channels the workspace's plan takes, undefined for no
    // limit. The plan is read by the backend's PermissionsService.
    channelsLeft: () => Promise<number | undefined>,
    // The plan's channel count, as enableChannel gets it
    totalChannels: number
  ) {
    const getIntegration =
      await this._integrationRepository.getIntegrationByIdNotDeleted(org, id);
    if (!getIntegration) {
      throw new HttpException('Integration not found', HttpStatus.NOT_FOUND);
    }
    const provider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    if (!this.needsPageSelection(getIntegration, provider)) {
      throw new HttpException('Invalid request', HttpStatus.BAD_REQUEST);
    }

    if (!provider.fetchPageInformation) {
      throw new HttpException(
        'Provider does not support page selection',
        HttpStatus.BAD_REQUEST
      );
    }

    const selections = providerPageSelections(data);
    if (!selections.length) {
      throw new HttpException(
        'Select at least one page or account to connect.',
        HttpStatus.BAD_REQUEST
      );
    }

    // Several pages at once only where the provider takes them (multiAdd),
    // as upstream allows it; everywhere else one page per save.
    if (selections.length > 1 && !provider.multiAdd) {
      throw new HttpException(
        `Select one page or account to connect. ${provider.name} adds one per sign-in.`,
        HttpStatus.BAD_REQUEST
      );
    }

    if (selections.length > MAX_PAGES_PER_SAVE) {
      throw new HttpException(
        `Select at most ${MAX_PAGES_PER_SAVE} pages or accounts at a time.`,
        HttpStatus.BAD_REQUEST
      );
    }

    // Resolve every page against the *user* token first. The first save
    // replaces that token with a page token, which cannot fetch siblings.
    const pages = [];
    for (const selection of selections) {
      let getIntegrationInformation;
      try {
        getIntegrationInformation = await provider.fetchPageInformation(
          getIntegration.token,
          selection
        );
      } catch (err) {
        if (err instanceof HttpException) {
          throw err;
        }
        throw new HttpException(
          (err as Error)?.message ||
            'Could not finish connecting this channel. Please try again.',
          HttpStatus.BAD_REQUEST
        );
      }

      if (!getIntegrationInformation?.id) {
        throw new HttpException(
          'The provider did not return a channel to connect.',
          HttpStatus.BAD_REQUEST
        );
      }
      // The same page picked twice is saved, and counted, once.
      const pageId = String(getIntegrationInformation.id);
      if (!pages.some((page) => String(page.id) === pageId)) {
        pages.push(getIntegrationInformation);
      }
    }

    return this.withChannelSlots(org, () =>
      this.savePickedPages(
        org,
        id,
        getIntegration,
        pages,
        channelsLeft,
        totalChannels
      )
    );
  }

  // The pages of saveProviderPage, looked up already, saved during the
  // workspace's turn to add channels. Everything that can refuse the save
  // runs before the first write.
  private async savePickedPages(
    org: string,
    id: string,
    getIntegration: Integration,
    pages: FetchPageInformationResult[],
    channelsLeft: () => Promise<number | undefined>,
    totalChannels: number
  ) {
    // A page that is already another provider's channel here is left alone
    // (only a channel of the same provider is taken over), so it is refused
    // rather than failing half way. Every other page takes a slot of the plan
    // unless a live channel has it already: a disconnected or removed channel
    // takes one too, since saving the page brings it back. So does a page
    // this login's own row has, which moves on to the first page.
    let newPages = 0;
    // The row each page lands on, when it lands on one that is there now
    const takenOver: Array<Integration | null> = [];
    for (const page of pages) {
      const other = await this._integrationRepository.getIntegrationByInternalId(
        org,
        String(page.id)
      );
      if (
        other &&
        other.providerIdentifier !== getIntegration.providerIdentifier
      ) {
        throw new HttpException(
          'This account is already connected as another channel, please delete one of them first',
          HttpStatus.BAD_REQUEST
        );
      }
      if (!other || other.id === id || other.refreshNeeded) {
        newPages++;
      }
      takenOver.push(other && other.id !== id ? other : null);
    }

    // The first page takes this login's own row, which holds a slot already
    // while it counts; a page that is a channel already gives that slot back.
    const login = await this._integrationRepository.getIntegrationByIdNotDeleted(
      org,
      id
    );
    const needed = newPages - (login && !login.refreshNeeded ? 1 : 0);
    if (needed > 0) {
      const left = await channelsLeft();
      if (left !== undefined && needed > left) {
        throw new HttpException(CHANNEL_LIMIT_REACHED, HttpStatus.BAD_REQUEST);
      }
    }
    // The first page lands on the login's own row unless a channel has it
    takenOver[0] = takenOver[0] || login;

    const ids: string[] = [];
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      await this.checkForDeletedOnceAndUpdate(org, String(page.id));
      // A channel a downgrade switched off comes back on only while
      // enableChannel would switch it on now; one switched off by hand stays
      // off (IntegrationRepository.switchedOn). Either way the page is saved,
      // as a reconnect saves a channel that is off, and the Channels list
      // shows it off. A first page that lands on another channel removes the
      // login's row with the same write, so a row of the login's that is on
      // leaves its room to that channel.
      const loginLeaves =
        i === 0 && !!login && takenOver[0]?.id !== login.id && !login.disabled
          ? 1
          : 0;
      const mayEnable =
        !!takenOver[i]?.disabled &&
        !!takenOver[i]?.autoDisabledAt &&
        (await this.channelsToSwitchOn(org, totalChannels)) + loginLeaves > 0;

      if (i === 0) {
        const updated = await this._integrationRepository.updateIntegration(
          id,
          {
            picture: page.picture,
            internalId: String(page.id),
            organizationId: org,
            name: page.name,
            inBetweenSteps: false,
            token: page.access_token,
            // An earlier row for the same page may hold old or erased
            // credentials, so the ones just signed in with go with it, as
            // they do to extra pages. The login they belong to goes too:
            // refresh reconnects as `rootInternalId`, and the old login may
            // not see this page. With the login, its refresh token goes even
            // when empty: the previous login's must not stay under the new
            // root.
            ...(getIntegration.refreshToken || getIntegration.rootInternalId
              ? { refreshToken: getIntegration.refreshToken }
              : {}),
            ...(getIntegration.rootInternalId
              ? { rootInternalId: getIntegration.rootInternalId }
              : {}),
            tokenExpiration: getIntegration.tokenExpiration,
            profile: page.username,
            // The page may land on a row it already had; the person who
            // picked it goes with it.
            ...(getIntegration.platformUserId
              ? { platformUserId: getIntegration.platformUserId }
              : {}),
            // and so do the permissions of the login that picked it
            ...(getIntegration.scopes
              ? { scopes: getIntegration.scopes }
              : {}),
            // what the platform says about the page, as a connect keeps it
            ...(page.additionalSettings
              ? { additionalSettings: JSON.stringify(page.additionalSettings) }
              : {}),
          },
          getIntegration,
          mayEnable
        );
        // The channel became another one while its page was looked up.
        if (!updated) {
          throw new HttpException('Invalid request', HttpStatus.BAD_REQUEST);
        }
        ids.push(updated.id);
        continue;
      }

      const extra = await this._integrationRepository.createExtraProviderPage(
        getIntegration,
        {
          name: page.name,
          picture: page.picture,
          internalId: String(page.id),
          token: page.access_token,
          username: page.username,
          additionalSettings: page.additionalSettings,
        },
        mayEnable
      );
      ids.push(extra.id);
    }

    return { success: true, id: ids[ids.length - 1], ids };
  }

  // What the page picker of the login row `id` may offer, counted as
  // savePickedPages counts a save. `connectedIds`: the pages among `pageIds`
  // that a live channel of the same provider has already, so picking one
  // reconnects it and takes no slot. `maxNew`: how many of the other pages
  // one save takes, left out when the plan has no limit. While the login's
  // row is live the first page takes over its slot, so one new page always
  // fits then. With the listed pages, `maxNew` is at most how many of them
  // are not channels: more could never be picked, and a connect link's
  // visitor, who may not belong to the workspace, learns no more of its plan
  // than that. Page ids and a count only. Without `pageIds` (the Configure
  // Channel dialog, which lists the pages itself) nothing is marked or
  // clamped.
  async pagePickerLimits(
    org: string,
    id: string,
    pageIds: string[] | undefined,
    // As for saveProviderPage: the plan is read by the backend
    channelsLeft: () => Promise<number | undefined>
  ): Promise<{ connectedIds: string[]; maxNew?: number }> {
    const login =
      await this._integrationRepository.getIntegrationByIdNotDeleted(org, id);
    if (!login) {
      throw new HttpException('Integration not found', HttpStatus.NOT_FOUND);
    }

    const listed = new Set((pageIds || []).map(String));
    const connectedIds = listed.size
      ? (await this._integrationRepository.getIntegrationsList(org))
          .filter(
            (channel) =>
              listed.has(channel.internalId) &&
              channel.id !== id &&
              !channel.refreshNeeded &&
              channel.providerIdentifier === login.providerIdentifier
          )
          .map((channel) => channel.internalId)
      : [];

    const left = await channelsLeft();
    if (left === undefined) {
      return { connectedIds };
    }
    const loginSlot = login.refreshNeeded ? 0 : 1;
    const maxNew = Math.max(loginSlot, left + loginSlot);
    return {
      connectedIds,
      maxNew: pageIds
        ? Math.min(maxNew, listed.size - connectedIds.length)
        : maxNew,
    };
  }

  // Connect links (public API and MCP): the link opens a PostQueen page that
  // explains what connecting the channel means, and only from there is the
  // person sent to the platform. Like the invite links of the add-channel
  // screen, only providers that connect with a plain redirect can be linked.
  //
  // The token is 256 random bits and lives for an hour, stored under its
  // sha256 so the Redis keys alone open nothing. It names the organization
  // server-side, so whoever opens it can add a channel to that workspace
  // only, and only while its plan has room (checked again when they
  // continue). A refused or cancelled consent can be tried again within the
  // hour; a connected channel spends the link. `allowMultiple` lets the page
  // picker that follows the sign-in take several pages; without it, one.
  async createConnectLink(
    org: Parameters<IntegrationService['assertConnectAllowed']>[1] & {
      id: string;
    },
    integration: string,
    redirectUrl?: string,
    allowMultiple?: boolean
  ) {
    if (
      !this._integrationManager
        .getAllowedSocialsIntegrations()
        .includes(integration) ||
      this._integrationManager.isHiddenProvider(integration)
    ) {
      throw new HttpException('Integration not allowed', HttpStatus.BAD_REQUEST);
    }

    if (
      !this._integrationManager
        .getLinkableSocialsIntegrations()
        .includes(integration)
    ) {
      throw new HttpException(
        'This platform cannot be connected with a link, add it from the PostQueen app instead',
        HttpStatus.BAD_REQUEST
      );
    }

    // Said now rather than on the page, to whoever asked for the link: the
    // person who opens it could not do anything about a trial
    this.assertConnectAllowed(
      this._integrationManager.getSocialIntegration(integration),
      org
    );

    const token = randomBytes(32).toString('hex');
    await ioRedis.set(
      `connectLink:${this.connectLinkKey(token)}`,
      JSON.stringify({
        org: org.id,
        integration,
        redirectUrl,
        redirectTo: redirectUrl
          ? this.connectLinkRedirectHost(redirectUrl)
          : undefined,
        allowMultiple: !!allowMultiple,
      }),
      'EX',
      3600
    );

    // A page of the app, like the post previews and the Media page the MCP
    // tools hand out
    return { url: `${process.env.FRONTEND_URL}/integrations/connect/${token}` };
  }

  // The confirmation offers this URL as a button once the channel is
  // connected, with the result added to its query string, and the page names
  // its host before the person continues: it has to be an absolute http(s)
  // URL that parses the way a browser reads it, with no fragment (the query
  // is appended) and no user name or password in front of the host
  private connectLinkRedirectHost(redirectUrl: string) {
    try {
      const { protocol, host, username, password } = new URL(redirectUrl);
      if (
        ['http:', 'https:'].includes(protocol) &&
        redirectUrl.length <= 2048 &&
        !redirectUrl.includes('#') &&
        !username &&
        !password
      ) {
        return host;
      }
    } catch (err) {}

    throw new HttpException(
      'The redirect URL must be an absolute http(s) URL without a fragment or credentials',
      HttpStatus.BAD_REQUEST
    );
  }

  private connectLinkKey(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }

  // A provider removed or hidden since the link was made reads as expired
  private async loadConnectLink(token: string) {
    const link = /^[a-f0-9]{64}$/.test(token)
      ? (JSON.parse(
          (await ioRedis.get(`connectLink:${this.connectLinkKey(token)}`)) ||
            'null'
        ) as {
          org: string;
          integration: string;
          redirectUrl?: string;
          redirectTo?: string;
          // Absent on a link made before it existed
          allowMultiple?: boolean;
        } | null)
      : null;
    if (
      !link ||
      !this._integrationManager
        .getLinkableSocialsIntegrations()
        .includes(link.integration)
    ) {
      throw new HttpException(
        'This connection link expired, please ask for a new one',
        HttpStatus.NOT_FOUND
      );
    }
    return link;
  }

  // The organization the channel is added to, the controller checks its plan
  async getConnectLinkOrganization(token: string) {
    return (await this.loadConnectLink(token)).org;
  }

  // What the page shows: the platform, and where the person ends up afterwards
  async getConnectLink(token: string) {
    const { integration, redirectTo } = await this.loadConnectLink(token);
    const provider = this._integrationManager.getSocialIntegration(integration);
    return {
      identifier: provider.identifier,
      name: provider.name,
      ...(redirectTo ? { redirectTo } : {}),
    };
  }

  // The person agreed: from here it is the same flow as connecting from the
  // dashboard, the platform sends them back to /integrations/social/:provider,
  // which adds the channel to the organization of the link whoever is signed
  // in, and checks the trial lock again. The link stays valid until it
  // expires or a channel is connected through it, so a cancelled sign-in can
  // be tried again
  async startConnectLink(token: string) {
    const { org, integration, redirectUrl, allowMultiple } =
      await this.loadConnectLink(token);
    const provider = this._integrationManager.getSocialIntegration(integration);

    try {
      const { codeVerifier, state, url } = await provider.generateAuthUrl();

      await ioRedis.set(`organization:${state}`, org, 'EX', 3600);
      await ioRedis.set(`login:${state}`, codeVerifier, 'EX', 3600);
      // A link connects the one platform it names, never another with its state
      await ioRedis.set(`provider:${state}`, provider.identifier, 'EX', 3600);
      // So the callback can spend the link once a channel is connected
      await ioRedis.set(
        `connectLinkState:${state}`,
        this.connectLinkKey(token),
        'EX',
        3600
      );
      if (redirectUrl) {
        // Not `redirect:`, which the connect callback follows on its own:
        // this one is only offered as a button on the confirmation
        await ioRedis.set(`continue:${state}`, redirectUrl, 'EX', 3600);
      }
      // The page picker after the sign-in takes one page, and so does its
      // save. A link made before allowMultiple existed has none stored and
      // keeps what every link did then: several pages.
      if (allowMultiple === false) {
        await ioRedis.set(`singlePage:${state}`, '1', 'EX', 3600);
      }

      return { url };
    } catch (err) {
      throw new HttpException(
        'Failed to generate auth URL',
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }

  // The connect callback added a channel through a link: the link is spent.
  // Only on success, so a cancelled or failed sign-in can be tried again.
  async spendConnectLink(state: string) {
    const key = await ioRedis.get(`connectLinkState:${state}`);
    if (!key) {
      return;
    }
    await ioRedis.del(`connectLink:${key}`);
    await ioRedis.del(`connectLinkState:${state}`);
  }

  async checkAnalytics(
    org: Pick<Organization, 'id'>,
    integration: string,
    date: string,
    forceRefresh = false,
    readManualOnly = false
  ): Promise<AnalyticsData[]> {
    const getIntegration = await this.getIntegrationById(org.id, integration);

    // A removed channel no longer holds working credentials, so treat it as
    // gone instead of refreshing it and telling the user to reconnect.
    if (!getIntegration || getIntegration.deletedAt) {
      throw new HttpException('Channel not found', HttpStatus.NOT_FOUND);
    }

    if (getIntegration.type !== 'social') {
      return [];
    }

    const integrationProvider = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    let days = this.analyticsDays(integrationProvider?.analyticsIntervals, date);

    // A provider that bills every read is asked only when someone presses
    // Refresh (`readManualOnly`), for its lookback window. A page view or the
    // public API gets what that last stored, or nothing yet.
    const manualKey = `integration:${org.id}:${integration}:manual`;
    if (integrationProvider?.analyticsManualOnly) {
      if (!readManualOnly) {
        const stored = await ioRedis.get(manualKey);
        return stored ? this.withPeriodTotals(JSON.parse(stored)) : [];
      }
      days = integrationProvider.analyticsLookbackDays || days;
    }

    if (
      this._refreshIntegrationService.isExpired(getIntegration) ||
      forceRefresh
    ) {
      const data = await this._refreshIntegrationService.refresh(
        getIntegration
      );
      if (!data) {
        // A renewal the network did not answer flagged nothing: a reconnect
        // would not help, asking again shortly does
        if (!(await this.waitsForReconnect(org.id, getIntegration.id))) {
          throw new HttpException(
            'The network did not answer just now. Try again shortly.',
            HttpStatus.SERVICE_UNAVAILABLE
          );
        }
        throw new HttpException(
          'This channel needs to be refreshed',
          HttpStatus.BAD_REQUEST
        );
      }

      const { accessToken } = data;

      if (accessToken) {
        getIntegration.token = accessToken;

        if (integrationProvider.refreshWait) {
          await timer(10000);
        }
      } else {
        await this.disconnectChannel(org.id, getIntegration);
        throw new HttpException(
          'This channel needs to be refreshed',
          HttpStatus.BAD_REQUEST
        );
      }
    }

    const getIntegrationData = readManualOnly
      ? null
      : await ioRedis.get(`integration:${org.id}:${integration}:${days}`);
    // An answer cached before the period totals existed gets them here
    if (getIntegrationData) {
      return this.withPeriodTotals(JSON.parse(getIntegrationData));
    }

    if (integrationProvider.analytics) {
      try {
        const loadAnalytics = await integrationProvider.analytics(
          getIntegration.internalId,
          getIntegration.token,
          days
        );
        if (readManualOnly) {
          // A provider answers [] for a rate limit or an outage too, so an
          // empty read never replaces numbers the last Refresh stored.
          const stored = loadAnalytics?.length
            ? null
            : await ioRedis.get(manualKey);
          if (stored) {
            return this.withPeriodTotals(JSON.parse(stored));
          }
          // Never a previous period here: a manual-only provider bills every
          // read, and the comparison would be a second one.
          const manualAnalytics = this.withPeriodTotals(loadAnalytics);
          await ioRedis.set(
            manualKey,
            JSON.stringify(manualAnalytics),
            'EX',
            MANUAL_ANALYTICS_TTL_SECONDS
          );
          return manualAnalytics;
        }

        // The same window one period earlier, for the comparison: only when
        // the provider can load it, for a range the app offers, and when
        // there is something to compare (a metric with a point; metrics that
        // all came back empty are nothing). Otherwise no comparison.
        const previousAnalytics =
          integrationProvider.analyticsPreviousPeriod &&
          !integrationProvider.analyticsManualOnly &&
          loadAnalytics?.some((metric) => metric?.data?.length) &&
          (integrationProvider.analyticsIntervals || []).includes(days)
            ? await integrationProvider
                .analytics(
                  getIntegration.internalId,
                  getIntegration.token,
                  days,
                  days
                )
                .catch((): AnalyticsData[] => [])
            : [];

        const analytics = this.withPeriodTotals(
          loadAnalytics,
          previousAnalytics,
          days
        );

        // A provider answers [] for a rate limit or an outage too (see the
        // manual branch above), so an answer without a single point (the
        // same "nothing" as the comparison above) is kept for five minutes,
        // not the hour: soon enough to show the numbers once they are back,
        // without asking the provider again on every view meanwhile.
        const hasPoints = !!loadAnalytics?.some(
          (metric) => metric?.data?.length
        );
        await ioRedis.set(
          `integration:${org.id}:${integration}:${days}`,
          JSON.stringify(analytics),
          'EX',
          !process.env.NODE_ENV || process.env.NODE_ENV === 'development'
            ? 1
            : hasPoints
            ? 3600
            : 300
        );
        return analytics;
      } catch (e) {
        if (e instanceof RefreshToken) {
          // A provider with nothing to renew with is not refreshed after a
          // refused read: its refresh could only flag the channel and email
          // a reconnect request, and a read refused for a missing insights
          // permission says nothing about publishing. The pane still says
          // the read needs a reconnect.
          if (forceRefresh || integrationProvider.cannotRefreshToken) {
            throw new HttpException(
              'This channel needs to be refreshed',
              HttpStatus.BAD_REQUEST
            );
          }
          return this.checkAnalytics(
            org,
            integration,
            date,
            true,
            readManualOnly
          );
        }
        if (e instanceof NotEnoughScopes || e instanceof Disconnect) {
          throw new HttpException(
            'This channel needs to be refreshed',
            HttpStatus.BAD_REQUEST
          );
        }
        if (e instanceof HttpException) {
          throw e;
        }
        // Invalid metrics, missing `values`, a quiet Graph 100, a TypeError in
        // a mapper: none of those are a revoked token. The pane used to treat
        // every leftover as "reconnect", so Instagram/Facebook looked broken
        // while X (which already returned []) looked empty. Empty series is
        // the honest answer; only RefreshToken / scopes / disconnect ask for
        // a new login.
        Logger.warn(
          `Analytics fetch failed for ${getIntegration.providerIdentifier}: ${
            (e as Error)?.message || e
          }`
        );
        return [];
      }
    }

    return [];
  }

  // The window to load: one of `windows` (a provider's analyticsIntervals,
  // or the app's 7, 30 and 90 days), the shortest that covers the days asked
  // for, or the longest. Each window is cached for an hour by its number of
  // days, so a caller sending any number could otherwise make every request
  // a live read on the platform. Missing or invalid days are 7, as in the app.
  analyticsDays(windows: readonly number[] | undefined, date: string | number) {
    const asked = Number(date) > 0 ? Number(date) : 7;
    const offered = [...(windows?.length ? windows : [7, 30, 90])].sort(
      (a, b) => a - b
    );
    return offered.find((window) => window >= asked) ?? offered[offered.length - 1];
  }

  // Each metric's value for the whole period (the sum of its points, their
  // average or the latest one, as the provider says), and the same value one
  // period earlier when it was loaded. Running it again on its own answer
  // changes nothing, so a cached answer can go through it too.
  withPeriodTotals(
    analytics: AnalyticsData[],
    previous: AnalyticsData[] = [],
    days = 0
  ): AnalyticsData[] {
    return (Array.isArray(analytics) ? analytics : []).map((metric) => {
      const total = this.periodTotal(metric);
      const earlier = previous.find((p) => p.label === metric.label);

      // Platforms that report days late (YouTube, LinkedIn followers) return
      // fewer days for the current period: compare the same number of days
      // from the start of each period, not a full period with a partial one
      const comparable =
        earlier &&
        metric.data?.length > 1 &&
        earlier.data?.length > metric.data.length
          ? { ...earlier, data: earlier.data.slice(0, metric.data.length) }
          : earlier;

      const before = days ? this.periodTotal(comparable) : undefined;
      // The days compared, as the platform dated them (a provider's window
      // can end a day early, and late days are left out above). A single
      // point is a total for the whole window (Threads likes) carrying one
      // date, so that window is the one worked out from today.
      const compared =
        comparable?.data?.length > 1 ? comparable.data : [];

      return {
        ...metric,
        ...(total !== undefined ? { total } : {}),
        ...(before !== undefined
          ? {
              previous: {
                total: before,
                from:
                  String(compared[0]?.date || '').slice(0, 10) ||
                  dayjs()
                    .subtract(days * 2, 'day')
                    .format('YYYY-MM-DD'),
                to:
                  String(compared[compared.length - 1]?.date || '').slice(
                    0,
                    10
                  ) || dayjs().subtract(days, 'day').format('YYYY-MM-DD'),
              },
            }
          : {}),
      };
    });
  }

  private periodTotal(metric?: AnalyticsData): string | undefined {
    const values = (metric?.data || [])
      .map((point) => Number(point.total))
      .filter((point) => Number.isFinite(point));

    if (!metric || !values.length) {
      return undefined;
    }

    if (metric.aggregation === 'latest') {
      return String(values[values.length - 1]);
    }

    const sum = values.reduce((all, point) => all + point, 0);
    if (metric.average) {
      return String(Math.round((sum / values.length) * 100) / 100);
    }

    return String(sum);
  }

  customers(orgId: string) {
    return this._integrationRepository.customers(orgId);
  }

  async updateCustomerName(orgId: string, id: string, rawName: string) {
    // Groups are found by exact name when a channel is moved into one, so
    // "Acme " must not slip past the duplicate check as a second "Acme".
    const name = rawName.trim();
    if (!name) {
      throw new HttpException('Group name is required', HttpStatus.BAD_REQUEST);
    }
    const exists = await this._integrationRepository.getCustomerByName(
      orgId,
      name
    );
    if (exists && exists.id !== id) {
      throw new HttpException(
        'A group with this name already exists',
        HttpStatus.BAD_REQUEST
      );
    }
    return this._integrationRepository.updateCustomerName(orgId, id, name);
  }

  getPlugsByIntegrationId(org: string, integrationId: string) {
    return this._integrationRepository.getPlugsByIntegrationId(
      org,
      integrationId
    );
  }

  async processInternalPlug(
    data: {
      post: string;
      originalIntegration: string;
      integration: string;
      plugName: string;
      orgId: string;
      delay: number;
      information: any;
    },
    forceRefresh = false
  ): Promise<any> {
    const originalIntegration =
      await this._integrationRepository.getIntegrationById(
        data.orgId,
        data.originalIntegration
      );

    const getIntegration = await this._integrationRepository.getIntegrationById(
      data.orgId,
      data.integration
    );

    if (
      !getIntegration ||
      !originalIntegration ||
      getIntegration.deletedAt ||
      originalIntegration.deletedAt
    ) {
      return;
    }

    const getAllInternalPlugs = this._integrationManager
      .getInternalPlugs(getIntegration.providerIdentifier)
      .internalPlugs.find((p: any) => p.identifier === data.plugName);

    if (!getAllInternalPlugs) {
      return;
    }

    const getSocialIntegration = this._integrationManager.getSocialIntegration(
      getIntegration.providerIdentifier
    );

    // Paid before it acts, once per channel and post. A balance that cannot
    // pay skips it and says so.
    const cost = getSocialIntegration?.creditCost?.(
      {
        type: 'plug-trigger',
        plug: getAllInternalPlugs.methodName,
        fields: {},
      },
      await this._creditsService.creditPricing(data.orgId)
    );
    const key = `plug:${getAllInternalPlugs.methodName}:${getIntegration.id}:${data.post}`;
    let charged = false;
    if (cost) {
      try {
        ({ charged } = await this._creditsService.spend(data.orgId, {
          key,
          amount: cost,
          action: 'plug',
        }));
      } catch (err) {
        if (!(err instanceof HttpException && err.getStatus() === 402)) {
          throw err;
        }
        await this.plugShortNotice(
          data.orgId,
          withChannelDisplayName(getIntegration).name
        );
        return;
      }
    }

    // @ts-ignore
    const done = await getSocialIntegration?.[getAllInternalPlugs.methodName]?.(
      getIntegration,
      originalIntegration,
      data.post,
      data.information
    );

    // A plug that answers false did nothing (the network refused it), so its
    // charge goes back. Only a charge this run made, as in `withCredits`: a
    // retry that found the key paid must not refund the attempt that paid
    // it, which may have done the work.
    if (done === false && charged) {
      await this._creditsService
        .refund(data.orgId, key)
        .catch((err) => Logger.error(`Could not refund ${key}: ${err}`));
    }

    return;
  }

  /**
   * Whether the app may call a provider method by name: only that provider's
   * @Tool and @DashboardFunction methods (`isDashboardCallable`). Everything
   * else, publishing, analytics, tokens and automations, runs from the
   * workflows and the app's own routes with their checks and charges. Plugs
   * never: a plug is paid for per run by the workflow that runs it.
   */
  isCallableFunction(providerIdentifier: string, name: string) {
    return (
      this._integrationManager.isDashboardCallable(providerIdentifier, name) &&
      !this._integrationManager
        .getPlugMethodNames(providerIdentifier)
        .includes(name)
    );
  }

  /** Every network's plugs, priced on the organization's list. */
  async getAllPlugs(orgId: string) {
    return this._integrationManager.getAllPlugs(
      await this._creditsService.creditPricing(orgId)
    );
  }

  /** A network's internal plugs, priced on the organization's list. */
  async getInternalPlugs(orgId: string, identifier: string) {
    return this._integrationManager.getInternalPlugs(
      identifier,
      await this._creditsService.creditPricing(orgId)
    );
  }

  /**
   * A provider method the app calls by name, for a network that bills the
   * call: answered from the day's copy when there is one (the network bills
   * reading the same thing once a UTC day), otherwise charged and run, and
   * handed back if it fails. A balance that cannot pay answers nothing, which
   * every caller already reads as "no answer".
   */
  async withFunctionCredits<T>(
    orgId: string,
    integration: Integration,
    name: string,
    data: unknown,
    run: () => Promise<T>
  ): Promise<T | undefined> {
    const provider = this._integrationManager.getSocialIntegration(
      integration.providerIdentifier
    );
    const cost =
      provider?.creditCost && isBillingEnabled()
        ? provider.creditCost(
            { type: 'function', name },
            await this._creditsService.creditPricing(orgId)
          )
        : 0;
    if (!cost) {
      return run();
    }

    // Per connection as well as per question: a reconnect (after the
    // account changed its subscription, say) asks again. A connection is the
    // channel, its account and its connect (forgetFunctionAnswers), never the
    // token, which a renewal replaces (an X token on OAuth 2.0 every two
    // hours): the same question would be charged again.
    const day = dayjs.utc().format('YYYY-MM-DD');
    const connection = await this.functionConnection(integration.id);
    const key = `function:${integration.id}:${name}:${createHash('sha256')
      .update(
        JSON.stringify([integration.internalId, connection, data ?? null])
      )
      .digest('hex')
      .slice(0, 24)}:${day}`;
    const cached = await ioRedis.get(key);
    if (cached) {
      return JSON.parse(cached);
    }

    try {
      const result = await this._creditsService.withCredits(
        orgId,
        { key, amount: cost, action: 'provider_function', meta: { name } },
        run
      );
      if (result) {
        await ioRedis.set(
          key,
          JSON.stringify(result),
          'EX',
          dayjs.utc().endOf('day').diff(dayjs.utc(), 'second') + 1
        );
      }
      return result;
    } catch (err) {
      if (err instanceof HttpException && err.getStatus() === 402) {
        return undefined;
      }
      throw err;
    }
  }

  private plugShortNotice(orgId: string, channel: string) {
    return this._notificationService.inAppNotification(
      orgId,
      'A plug stopped: not enough credits',
      `A plug on ${channel} stopped because the credits balance could not pay for it. Add credits to keep plugs running on new posts.`,
      false,
      false,
      'fail',
      '/billing'
    );
  }

  async processPlugs(data: {
    plugId: string;
    postId: string;
    delay: number;
    totalRuns: number;
    currentRun: number;
  }) {
    const getPlugById = await this._integrationRepository.getPlug(data.plugId);
    if (!getPlugById) {
      return true;
    }

    const integration = this._integrationManager.getSocialIntegration(
      getPlugById.integration.providerIdentifier
    );

    // A plug acts with the channel's token, so one past its stored expiry is
    // renewed first, as checkAnalytics does: an X token on OAuth 2.0 lasts
    // two hours, and a plug runs every six. One that cannot be renewed ends
    // the plug before it is charged, as the refresh asked for a reconnect;
    // one the network did not answer waits for the next run. Not for a
    // provider that has nothing to renew a token with.
    let channel = getPlugById.integration;
    if (
      !integration.cannotRefreshToken &&
      this._refreshIntegrationService.isExpired(channel)
    ) {
      const renewed = await this._refreshIntegrationService.refresh(channel);
      if (!renewed || !renewed.accessToken) {
        // A renewal the network did not answer flagged nothing: the next
        // run tries again, unless this was the last
        return (
          data.totalRuns === data.currentRun ||
          (await this.waitsForReconnect(
            getPlugById.organizationId,
            channel.id
          ))
        );
      }
      channel = {
        ...channel,
        token: renewed.accessToken,
        refreshToken: renewed.refreshToken || channel.refreshToken,
      };
      if (integration.refreshWait) {
        await timer(10000);
      }
    }

    // Cut to what a field may be saved with: a plug saved before that cap
    // runs with its text cut, not refused. The text is plain (the plug form
    // is a textarea), and each network converts it the way it posts it.
    const fields = JSON.parse(getPlugById.data).reduce(
      (all: any, current: any) => {
        all[current.name] =
          typeof current.value === 'string'
            ? current.value.slice(0, MAX_PLUG_FIELD_LENGTH)
            : current.value;
        return all;
      },
      {}
    );

    // Each run reads the post it watches, and firing acts on it. A run
    // starts only when the balance could pay for both, so a plug never
    // fires unpaid; one that cannot is ended, with a notice.
    const orgId = getPlugById.organizationId;
    const plug = getPlugById.plugFunction;
    const creditPricing = await this._creditsService.creditPricing(orgId);
    const check =
      integration.creditCost?.({ type: 'plug-check', plug }, creditPricing) ||
      0;
    const trigger =
      integration.creditCost?.(
        { type: 'plug-trigger', plug, fields },
        creditPricing
      ) || 0;
    if (check || trigger) {
      try {
        await this._creditsService.assertAvailable(orgId, check + trigger);
        // The network bills a read of the same post once a UTC day, however
        // many plugs watch it.
        await this._creditsService.spend(orgId, {
          key: `plug-check:${getPlugById.integration.id}:${
            data.postId
          }:${dayjs.utc().format('YYYY-MM-DD')}`,
          amount: check,
          action: 'plug',
        });
      } catch (err) {
        if (!(err instanceof HttpException && err.getStatus() === 402)) {
          throw err;
        }
        await this.plugShortNotice(
          orgId,
          withChannelDisplayName(getPlugById.integration).name
        );
        return true;
      }
    }

    // @ts-ignore
    const process = await integration[getPlugById.plugFunction](
      channel,
      data.postId,
      fields
    );

    if (process) {
      // Done by now, so charged whatever the balance, and never failing the
      // run: a retry would act on the post again.
      await this._creditsService
        .spend(orgId, {
          key: `plug:${getPlugById.id}:${data.postId}`,
          amount: trigger,
          action: 'plug',
          allowOverdraft: true,
        })
        .catch((err) =>
          Logger.error(
            `Could not charge plug ${getPlugById.id} on ${data.postId}: ${err}`
          )
        );
      return true;
    }

    if (data.totalRuns === data.currentRun) {
      return true;
    }

    return false;
  }

  async createOrUpdatePlug(
    orgId: string,
    integrationId: string,
    body: PlugDto
  ) {
    // The plug is written under this workspace with the channel id it was
    // sent, so the channel has to be one of this workspace's, and not removed.
    const integration =
      await this._integrationRepository.getIntegrationByIdNotDeleted(
        orgId,
        integrationId
      );
    if (!integration) {
      throw new HttpException('Integration not found', HttpStatus.NOT_FOUND);
    }

    const { activated } = await this._integrationRepository.createOrUpdatePlug(
      orgId,
      integrationId,
      body
    );

    return {
      activated,
    };
  }

  async changePlugActivation(orgId: string, plugId: string, status: boolean) {
    const { id, integrationId, plugFunction } =
      await this._integrationRepository.changePlugActivation(
        orgId,
        plugId,
        status
      );

    return { id };
  }

  async getPlugs(orgId: string, integrationId: string) {
    return this._integrationRepository.getPlugs(orgId, integrationId);
  }

  async loadExisingData(
    methodName: string,
    integrationId: string,
    id: string[]
  ) {
    const exisingData = await this._integrationRepository.loadExisingData(
      methodName,
      integrationId,
      id
    );
    const loadOnlyIds = exisingData.map((p) => p.value);
    return difference(id, loadOnlyIds);
  }

  async findFreeDateTime(
    orgId: string,
    integrationsId?: string
  ): Promise<number[]> {
    const findTimes = await this._integrationRepository.getPostingTimes(
      orgId,
      integrationsId
    );
    return uniq(
      findTimes.reduce((all: any, current: any) => {
        return [
          ...all,
          ...JSON.parse(current.postingTimes).map(
            (p: { time: number }) => p.time
          ),
        ];
      }, [] as number[])
    );
  }
}
