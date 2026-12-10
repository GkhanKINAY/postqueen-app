import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { withChannelDisplayName } from '@gitroom/nestjs-libraries/database/prisma/integrations/channel.display.name';
import { Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import dayjs from 'dayjs';
import {
  Integration,
  Prisma,
} from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { chunk } from 'lodash';
import { IntegrationTimeDto } from '@gitroom/nestjs-libraries/dtos/integrations/integration.time.dto';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { PlugDto } from '@gitroom/nestjs-libraries/dtos/plugs/plug.dto';
import { FetchPageInformationResult } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { INTEGRATION_TOKEN_PREFIX } from '@gitroom/helpers/auth/auth.service';

// What a channel signs in with. Rows these methods return go straight back
// to the browser as the response, which has no use for them.
const CREDENTIALS = {
  token: true,
  refreshToken: true,
  customInstanceDetails: true,
} as const;

@Injectable()
export class IntegrationRepository {
  private storage = UploadFactory.createStorage();
  constructor(
    private _integration: PrismaRepository<'integration'>,
    private _posts: PrismaRepository<'post'>,
    private _plugs: PrismaRepository<'plugs'>,
    private _exisingPlugData: PrismaRepository<'exisingPlugData'>,
    private _customers: PrismaRepository<'customer'>,
    private _mentions: PrismaRepository<'mentions'>,
    private _errors: PrismaRepository<'errors'>,
    private _notifications: PrismaRepository<'notifications'>,
    private _postMetricSnapshot: PrismaRepository<'postMetricSnapshot'>,
    private _media: PrismaRepository<'media'>
  ) {}

  getMentions(platform: string, q: string) {
    return this._mentions.model.mentions.findMany({
      where: {
        platform,
        OR: [
          {
            name: {
              contains: q,
              mode: 'insensitive',
            },
          },
          {
            username: {
              contains: q,
              mode: 'insensitive',
            },
          },
        ],
      },
      orderBy: {
        name: 'asc',
      },
      take: 100,
      select: {
        name: true,
        username: true,
        image: true,
      },
    });
  }

  insertMentions(
    platform: string,
    mentions: { name: string; username: string; image: string }[]
  ) {
    if (mentions.length === 0) {
      return [] as any[];
    }
    return this._mentions.model.mentions.createMany({
      data: mentions.map((mention) => ({
        platform,
        name: mention.name,
        username: mention.username,
        image: mention.image,
      })),
      skipDuplicates: true,
    });
  }

  async checkPreviousConnections(org: string, id: string) {
    // Deleted accounts keep their integrations with an md5 hashed
    // rootInternalId, so match both the raw id and its hash to still catch
    // channels that were connected by a deleted account.
    const findIt = await this._integration.model.integration.findMany({
      where: {
        rootInternalId: {
          in: [id, this.hashValue(id)],
        },
      },
      select: {
        organizationId: true,
        id: true,
      },
    });

    if (findIt.some((f) => f.organizationId === org)) {
      return false;
    }

    return findIt.length > 0;
  }

  // Entries of a title the channel has none of, added to its
  // additionalSettings; an entry it has, edited or not, stays as it is.
  async addMissingProviderSettings(
    org: string,
    id: string,
    entries: { title: string }[]
  ) {
    const row = await this._integration.model.integration.findFirst({
      where: { id, organizationId: org, deletedAt: null },
      select: { additionalSettings: true },
    });
    if (!row) {
      return;
    }

    let current: { title?: string }[] = [];
    try {
      const parsed = JSON.parse(row.additionalSettings || '[]');
      current = Array.isArray(parsed) ? parsed : [];
    } catch (err) {}
    const missing = entries.filter(
      (entry) => !current.some((setting) => setting?.title === entry.title)
    );
    if (!missing.length) {
      return;
    }

    await this.updateProviderSettings(
      org,
      id,
      JSON.stringify([...current, ...missing])
    );
  }

  updateProviderSettings(org: string, id: string, settings: string) {
    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        additionalSettings: settings,
      },
    });
  }

  // `updateMany` so a deleted or unknown channel is a 404 rather than
  // Prisma's P2025 as a 500, and only the id comes back: the row carries the
  // channel's tokens.
  async updateCustomName(org: string, id: string, name: string) {
    const { count } = await this._integration.model.integration.updateMany({
      where: {
        id,
        organizationId: org,
        deletedAt: null,
      },
      data: {
        customName: name.trim() || null,
      },
    });
    if (!count) {
      throw new NotFoundException('Channel not found');
    }
    return { id };
  }

  // The permissions read from the platform for a channel connected before
  // they were saved: only while it still has none saved, so a reconnect in
  // the meantime keeps the newer ones (upstream 6b1c05cf6)
  fillScopes(org: string, id: string, scopes: string[]) {
    return this._integration.model.integration.updateMany({
      where: {
        id,
        organizationId: org,
        scopes: null,
        deletedAt: null,
      },
      data: {
        scopes: JSON.stringify(scopes),
      },
    });
  }

  async setTimes(org: string, id: string, times: IntegrationTimeDto) {
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        postingTimes: JSON.stringify(times.time),
      },
    });
  }

  getPlug(plugId: string) {
    return this._plugs.model.plugs.findFirst({
      where: {
        id: plugId,
      },
      include: {
        integration: true,
      },
    });
  }

  async getPlugs(orgId: string, integrationId: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        integrationId,
        organizationId: orgId,
        activated: true,
      },
      include: {
        integration: {
          select: {
            id: true,
            providerIdentifier: true,
          },
        },
      },
    });
  }

  // `read` is the channel as it was when the page was picked: the page lookup
  // runs in between, and a channel that became another one meanwhile (another
  // provider, another id) must not get the picked page and its token. Answers
  // null when nothing was written.
  // A channel that was switched off stays off when a page pick takes it
  // over, as it does on a reconnect (createOrUpdateIntegration never touches
  // it): one switched off by hand always, one a downgrade switched off
  // unless the caller found the plan lets it back on (`mayEnable`, the check
  // of IntegrationService.enableChannel). Any other row is switched on.
  private switchedOn(
    row: Partial<Pick<Integration, 'disabled' | 'autoDisabledAt'>>,
    mayEnable: boolean
  ) {
    return row.disabled && (!row.autoDisabledAt || !mayEnable)
      ? {}
      : { disabled: false, autoDisabledAt: null };
  }

  async updateIntegration(
    id: string,
    params: Partial<Integration>,
    read: Pick<Integration, 'providerIdentifier' | 'internalId'> &
      Partial<Pick<Integration, 'inBetweenSteps'>>,
    mayEnable = false
  ) {
    if (
      params.picture &&
      (params.picture.indexOf(process.env.CLOUDFLARE_BUCKET_URL!) === -1 ||
        params.picture.indexOf(process.env.FRONTEND_URL!) === -1)
    ) {
      // Same catch as createOrUpdateIntegration: a YouTube thumbnail that
      // fails the SSRF/mime check used to 500 the whole Save, leaving the
      // row stuck in inBetweenSteps with no message on the picker. The
      // channel keeps the stored picture it has: the platform's address
      // expires, and the stored copy would be removed below for it.
      try {
        params.picture = await this.storage.uploadSimple(params.picture);
      } catch (err) {
        console.log('Failed to upload profile picture:', params.picture, err);
        params.picture = undefined;
      }
    }

    // Still waiting for its page and not removed meanwhile either: a channel
    // removed in another tab must not come back with the page's token.
    // Waiting is the flag, as it was read; a channel read without it (a token
    // renewal turned it off, IntegrationService.needsPageSelection let it
    // through) must still hold its login's id in place of a page's.
    const stillPicked = {
      id,
      providerIdentifier: read.providerIdentifier,
      internalId: read.internalId,
      ...(read.inBetweenSteps === false
        ? { rootInternalId: read.internalId }
        : { inBetweenSteps: true }),
      deletedAt: null,
    };

    const picked = await this._integration.model.integration.findFirst({
      where: stillPicked,
      select: {
        providerIdentifier: true,
        picture: true,
        disabled: true,
        autoDisabledAt: true,
      },
    });

    if (!picked) {
      return null;
    }

    // Only a channel of the same provider is taken over. Another provider's
    // row with this id (whose id can be anything its server answers) would
    // keep its provider and get this login's tokens and identity; it is left
    // alone, and the update below then fails on the unique id instead.
    const existing = await this._integration.model.integration.findFirst({
      where: {
        // The channel itself, put back between steps, picking its own page
        // again is not an earlier channel to take over.
        NOT: { id },
        organizationId: params.organizationId!,
        internalId: params.internalId,
        providerIdentifier: picked.providerIdentifier,
      },
      select: { id: true, picture: true, disabled: true, autoDisabledAt: true },
    });
    const current = existing ? existing : picked;

    if (existing) {
      const { count } = await this._integration.model.integration.updateMany({
        where: stillPicked,
        data: {
          internalId: `deleted_${params.internalId}_${makeId(10)}`,
          deletedAt: new Date(),
        },
      });

      if (!count) {
        return null;
      }

      await this._posts.model.post.updateMany({
        where: {
          integrationId: id,
        },
        data: {
          deletedAt: new Date(),
        },
      });
    }

    const target = existing ? existing.id : id;
    const { count } = await this._integration.model.integration.updateMany({
      where: existing
        ? { id: existing.id, providerIdentifier: picked.providerIdentifier }
        : stillPicked,
      data: {
        ...params,
        // Switched on with its stamp cleared, unless it stays off (above).
        // A live row must not keep a mark that says "the system switched
        // this off" once it is on again.
        ...this.switchedOn(current, mayEnable),
        deletedAt: null,
        // The page was just picked with fresh credentials, so the channel no
        // longer waits for its person, and the hourly run must not erase it.
        refreshNeeded: false,
        disconnectedAt: null,
        dataErasedAt: null,
      },
    });

    if (!count) {
      return null;
    }

    const updated = await this._integration.model.integration.findUnique({
      where: { id: target },
      select: { id: true, picture: true },
    });

    // The picture it had (the account's own, from the first step, or the
    // page's earlier one) is no longer shown anywhere.
    if (current?.picture && current.picture !== updated?.picture) {
      await this.removeOwnPicture(current.picture);
    }

    return { id: target };
  }

  // Extra pages from a two-step picker (Facebook, Instagram, …). The first
  // selected page reuses the inBetweenSteps row; each extra page needs its own
  // row with that page's token, grouped under the original account
  // (`rootInternalId`). createOrUpdateIntegration would set rootInternalId to
  // the page id, and refresh would then skip reConnect and store the user
  // token as if it were the page token.
  async createExtraProviderPage(
    template: Integration,
    page: {
      name: string;
      picture?: string;
      internalId: string;
      token: string;
      username?: string;
      // What the platform says about the page (FetchPageInformationResult)
      additionalSettings?: FetchPageInformationResult['additionalSettings'];
    },
    // A row a downgrade switched off may be switched back on (switchedOn)
    mayEnable = false
  ) {
    const params: Partial<Integration> = {
      picture: page.picture,
    };
    if (
      params.picture &&
      (params.picture.indexOf(process.env.CLOUDFLARE_BUCKET_URL!) === -1 ||
        params.picture.indexOf(process.env.FRONTEND_URL!) === -1)
    ) {
      try {
        params.picture = await this.storage.uploadSimple(params.picture);
      } catch (err) {
        console.log('Failed to upload profile picture:', params.picture, err);
        params.picture = undefined;
      }
    }

    const rootInternalId = template.rootInternalId || template.internalId;
    // Only a row of the same provider is taken over, as in updateIntegration:
    // another provider's row with this id is left alone, and the create below
    // then fails on the unique id instead. A disconnected or removed row
    // taken over here comes back to life, which the caller counted as a new
    // channel against the plan (IntegrationService.savePickedPages).
    const existing = await this._integration.model.integration.findFirst({
      where: {
        organizationId: template.organizationId,
        internalId: page.internalId,
        providerIdentifier: template.providerIdentifier,
      },
      select: { id: true, disabled: true, autoDisabledAt: true },
    });

    const shared = {
      name: page.name,
      ...(params.picture ? { picture: params.picture } : {}),
      token: page.token,
      refreshToken: template.refreshToken || template.token,
      tokenExpiration: template.tokenExpiration,
      profile: page.username,
      ...(template.platformUserId
        ? { platformUserId: template.platformUserId }
        : {}),
      // the permissions of the login that picked the page
      ...(template.scopes ? { scopes: template.scopes } : {}),
      ...(page.additionalSettings
        ? { additionalSettings: JSON.stringify(page.additionalSettings) }
        : {}),
      inBetweenSteps: false,
      refreshNeeded: false,
      disconnectedAt: null,
      dataErasedAt: null,
      deletedAt: null,
    };

    if (existing) {
      return this._integration.model.integration.update({
        where: {
          id: existing.id,
        },
        data: {
          ...shared,
          ...this.switchedOn(existing, mayEnable),
          internalId: page.internalId,
          providerIdentifier: template.providerIdentifier,
          type: template.type,
          // A live row takes this login's tokens above, so it takes the
          // login too: refresh reconnects as `rootInternalId`.
          rootInternalId,
        },
      });
    }

    return this._integration.model.integration.create({
      data: {
        ...shared,
        disabled: false,
        organizationId: template.organizationId,
        type: template.type,
        providerIdentifier: template.providerIdentifier,
        internalId: page.internalId,
        rootInternalId,
        additionalSettings: page.additionalSettings
          ? JSON.stringify(page.additionalSettings)
          : template.additionalSettings ?? '[]',
        customInstanceDetails: template.customInstanceDetails,
        postingTimes: template.postingTimes,
      },
    });
  }

  getIntegrationByInternalId(org: string, internalId: string) {
    return this._integration.model.integration.findFirst({
      where: {
        organizationId: org,
        internalId,
        deletedAt: null,
      },
    });
  }

  // Moves a channel to another provider in place (MIGRATE_PROVIDERS): only the
  // provider and the app-scoped ids change, so the integration id - and with it
  // scheduled posts, settings and customers - survives the migration. The
  // follow-up createOrUpdateIntegration upsert matches the new internalId and
  // stores the fresh tokens.
  async migrateIntegration(
    org: string,
    id: string,
    internalId: string,
    providerIdentifier: string,
    rootInternalId: string
  ) {
    // A soft-deleted channel can still hold the target internalId
    // (deleteChannel keeps it): rename it out of the way like updateIntegration
    // does, otherwise the organizationId_internalId unique constraint rejects
    // the migration. Live channels are rejected by the service before this.
    const existing = await this._integration.model.integration.findUnique({
      where: {
        organizationId_internalId: {
          organizationId: org,
          internalId,
        },
      },
    });

    if (existing && existing.deletedAt) {
      await this._integration.model.integration.update({
        where: {
          id: existing.id,
        },
        data: {
          internalId: `deleted_${internalId}_${makeId(10)}`,
        },
      });
    }

    return this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        internalId,
        providerIdentifier,
        rootInternalId,
      },
    });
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
    expiresIn = 999999999,
    username?: string,
    isBetweenSteps = false,
    refresh?: string,
    timezone?: number,
    customInstanceDetails?: string,
    platformUserId?: string,
    // The login the channel belongs to from now on. A oneTimeToken provider
    // shares its tokens by root, so its connects always state it.
    rootInternalId?: string,
    // Set by a token renewal: the root the channel was read with. The
    // renewal is stored only while the channel still has it.
    expectedRootInternalId?: string | null,
    // The permissions the login granted, as the platform reported them
    scopes?: string[]
  ) {
    // An offset of 0 (UTC, or London in winter) is a real offset. Tested
    // for truthiness it fell through to the column default, 02:00, 06:40 and
    // 11:40 UTC. Unknown (undefined, or NaN from `+undefined`) keeps it.
    const postTimes = Number.isFinite(timezone)
      ? {
          postingTimes: JSON.stringify([
            { time: 560 - timezone },
            { time: 850 - timezone },
            { time: 1140 - timezone },
          ]),
        }
      : {};
    const renewal = expectedRootInternalId !== undefined;
    // A new picture replaces the stored one, whose copy is then deleted. A
    // connect that lands on another provider's channel with the same id
    // replaces it: it starts from its own id as root, and keeps no refresh
    // token or person of the previous provider's login.
    const previous =
      picture || !renewal
        ? await this._integration.model.integration.findUnique({
            where: {
              organizationId_internalId: {
                internalId,
                organizationId: org,
              },
            },
            select: {
              picture: true,
              providerIdentifier: true,
              rootInternalId: true,
            },
          })
        : null;
    const providerChanges =
      !renewal && !!previous && previous.providerIdentifier !== provider;
    const movesTo =
      rootInternalId || (providerChanges ? internalId : undefined);
    const rootChanges =
      !!previous && !!movesTo && previous.rootInternalId !== movesTo;

    const update: Prisma.IntegrationUncheckedUpdateInput = {
      ...(additionalSettings
        ? { additionalSettings: JSON.stringify(additionalSettings) }
        : {}),
      ...(customInstanceDetails ? { customInstanceDetails } : {}),
      // A refresh does not send it, and must not clear it.
      ...(platformUserId
        ? { platformUserId }
        : providerChanges
        ? { platformUserId: null }
        : {}),
      // Neither do the permissions, which another provider's login never
      // granted to this one.
      ...(scopes
        ? { scopes: JSON.stringify(scopes) }
        : providerChanges
        ? { scopes: null }
        : {}),
      type: type as any,
      ...(!refresh
        ? {
            inBetweenSteps: isBetweenSteps,
          }
        : {}),
      ...(picture ? { picture } : {}),
      profile: username,
      providerIdentifier: provider,
      token,
      // Never wipe a stored refresh token with an empty one, unless the
      // channel moves to another login: the previous login's refresh token
      // would keep renewing its tokens under the new login's root.
      ...(refreshToken || rootChanges || providerChanges
        ? { refreshToken }
        : {}),
      ...(expiresIn
        ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
        : {}),
      internalId,
      organizationId: org,
      deletedAt: null,
      refreshNeeded: false,
      // Fresh credentials: the clock of a channel waiting for its person
      // starts again, and one whose data was erased fills up again.
      disconnectedAt: null,
      dataErasedAt: null,
      // A reconnect can be done with another login: the channel moves to
      // it, otherwise the oneTimeToken copy below would hand the new tokens
      // to every channel of the previous login, in any organization.
      ...(movesTo ? { rootInternalId: movesTo } : {}),
    };

    const copyToSameLogin = async (
      rootId: string | null,
      except: Prisma.IntegrationWhereInput
    ) => {
      // A channel without a root does not say which login it is; falling
      // back to its own id would match other logins' channels that use it
      // as their root.
      if (!rootId) {
        return;
      }

      await this._integration.model.integration.updateMany({
        where: {
          NOT: except,
          rootInternalId: rootId,
          // Only the same provider's ids come from the same login: another
          // provider's id can be anything its server answers, and would get
          // these tokens just by matching the string.
          providerIdentifier: provider,
          // A deleted channel must not keep receiving the login's tokens.
          deletedAt: null,
        },
        data: {
          token,
          refreshToken,
          refreshNeeded: false,
          disconnectedAt: null,
          dataErasedAt: null,
          ...(expiresIn
            ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
            : {}),
        },
      });
    };

    // A token renewal is only stored while the channel still has the root it
    // was read with. A reconnect in between moved it to another login, whose
    // tokens must not be overwritten, nor copied over with the previous ones.
    // A renewal never brings a deleted channel back, nor creates one.
    if (renewal) {
      const { count } = await this._integration.model.integration.updateMany({
        where: {
          organizationId: org,
          internalId,
          rootInternalId: expectedRootInternalId,
          deletedAt: null,
        },
        data: update,
      });

      if (count && picture && previous?.picture && previous.picture !== picture) {
        await this.removeOwnPicture(previous.picture);
      }

      if (count && oneTimeToken) {
        await copyToSameLogin(expectedRootInternalId, {
          organizationId: org,
          internalId,
        });
      }

      return this._integration.model.integration.findFirst({
        where: { organizationId: org, internalId },
      });
    }

    const upsert = await this._integration.model.integration.upsert({
      where: {
        organizationId_internalId: {
          internalId,
          organizationId: org,
        },
      },
      create: {
        type: type as any,
        name,
        providerIdentifier: provider,
        token,
        profile: username,
        ...(picture ? { picture } : {}),
        inBetweenSteps: isBetweenSteps,
        refreshToken,
        ...(expiresIn
          ? { tokenExpiration: new Date(Date.now() + expiresIn * 1000) }
          : {}),
        internalId,
        ...postTimes,
        organizationId: org,
        refreshNeeded: false,
        // A reconnect of a channel the org does not have yet belongs to the
        // login, never to the page id that other organizations may share.
        rootInternalId: rootInternalId || internalId,
        ...(customInstanceDetails ? { customInstanceDetails } : {}),
        ...(platformUserId ? { platformUserId } : {}),
        ...(scopes ? { scopes: JSON.stringify(scopes) } : {}),
        additionalSettings: additionalSettings
          ? JSON.stringify(additionalSettings)
          : '[]',
      },
      update,
    });

    if (picture && previous?.picture && previous.picture !== upsert.picture) {
      await this.removeOwnPicture(previous.picture);
    }

    if (oneTimeToken) {
      // The root of the row just written: reading it back in a second query
      // could see a root a concurrent reconnect moved in between.
      await copyToSameLogin(upsert.rootInternalId, { id: upsert.id });
    }

    return upsert;
  }

  needsToBeRefreshed() {
    return this._integration.model.integration.findMany({
      where: {
        tokenExpiration: {
          lte: dayjs().add(1, 'day').toDate(),
        },
        inBetweenSteps: false,
        deletedAt: null,
        refreshNeeded: false,
      },
    });
  }

  // Like `refreshNeeded`: whether this call put the channel between steps, so
  // only that one tells the team.
  async setBetweenRefreshSteps(id: string) {
    const { count } = await this._integration.model.integration.updateMany({
      where: {
        id,
        inBetweenSteps: false,
      },
      data: {
        inBetweenSteps: true,
      },
    });

    return count === 1;
  }
  // Only the attempt that flips the flag reports it, so parallel failed
  // refreshes of an already flagged channel do not notify again
  async refreshNeeded(org: string, id: string) {
    const { count } = await this._integration.model.integration.updateMany({
      where: {
        id,
        organizationId: org,
        refreshNeeded: false,
      },
      data: {
        refreshNeeded: true,
      },
    });

    return count === 1;
  }

  // The connected channels of a provider whose name and picture are read
  // again on a schedule, with their credentials, for the read itself. A
  // disabled channel's token still works, so it is read too; one that needs
  // reconnecting or is still being set up cannot be.
  listProfileRefreshCandidates(providerIdentifier: string) {
    return this._integration.model.integration.findMany({
      where: {
        providerIdentifier,
        deletedAt: null,
        refreshNeeded: false,
        inBetweenSteps: false,
      },
      orderBy: { updatedAt: 'asc' },
    });
  }

  // The channels of a provider whose tokens a workflow renews (refreshCron)
  // that should have that workflow running: not removed, not waiting for
  // their person, with an expiry to renew by, in a workspace that is not
  // deleted (the account purge ends a deleted workspace's workflows, and
  // nothing may start them again). Only what starting the workflow takes.
  listRefreshWorkflowChannels(providerIdentifier: string) {
    return this._integration.model.integration.findMany({
      where: {
        providerIdentifier,
        deletedAt: null,
        refreshNeeded: false,
        inBetweenSteps: false,
        tokenExpiration: { not: null },
        organization: { deletedAt: null },
      },
      select: { id: true, organizationId: true },
    });
  }

  // The name, picture and public name a channel's network reports today. The
  // picture is copied to our storage, as when the channel was connected, and
  // the copy it replaces is deleted. Without a fresh copy (the network sent
  // none, or copying it failed) the channel shows no picture, so an old one
  // is never kept past the network's limit. Says whether a picture the
  // network sent could not be copied, so the caller tries again soon.
  async refreshProfile(
    id: string,
    profile: { name: string; picture?: string; profile?: string }
  ) {
    const current = await this._integration.model.integration.findUnique({
      where: { id },
      select: { picture: true },
    });

    let picture: string | null = null;
    let copyFailed = false;
    if (profile.picture) {
      try {
        picture = await this.storage.uploadSimple(profile.picture);
      } catch (err) {
        copyFailed = true;
        console.log('Failed to upload profile picture:', profile.picture, err);
      }
    }

    await this._integration.model.integration.update({
      omit: CREDENTIALS,
      where: { id },
      data: {
        name: profile.name,
        picture,
        profile: profile.profile || null,
      },
    });

    if (current?.picture && current.picture !== picture) {
      await this.removeOwnPicture(current.picture);
    }

    return { copyFailed };
  }

  // Removed channels of a provider, removed before the cutoff, lose the name,
  // picture and public name their network gave them, and show the network's
  // own name instead; their pictures are deleted from our storage. Rows
  // already cleared are left alone.
  async clearRemovedProfiles(
    providerIdentifier: string,
    label: string,
    before: Date
  ) {
    const rows = await this._integration.model.integration.findMany({
      where: {
        providerIdentifier,
        deletedAt: { lt: before },
        OR: [
          { name: { not: label } },
          { picture: { not: null } },
          { profile: { not: null } },
        ],
      },
      select: { id: true, picture: true },
      take: 500,
    });
    if (!rows.length) {
      return { count: 0 };
    }

    await this._integration.model.integration.updateMany({
      where: { id: { in: rows.map((row) => row.id) } },
      data: { name: label, picture: null, profile: null },
    });
    for (const row of rows) {
      if (row.picture) {
        await this.removeOwnPicture(row.picture);
      }
    }

    return { count: rows.length };
  }

  // How many of a provider's channels published, or tried to, since a date:
  // what a platform counts against its daily cap on accounts posting through
  // PostQueen (see the provider's dailyPostingAccountCap). A failed post
  // counts, since the platform may have counted the attempt, and so does a
  // post deleted afterwards, which was still posted. Erring high is the safe
  // side for a warning.
  async countPostingChannels(providerIdentifier: string, since: Date) {
    const channels = await this._posts.model.post.groupBy({
      by: ['integrationId'],
      where: {
        integration: { providerIdentifier },
        state: { in: ['PUBLISHED', 'ERROR'] },
        publishDate: { gte: since, lte: new Date() },
      },
    });
    return channels.length;
  }

  // A provider's channels that started waiting for their person (a
  // reconnect, or a setup never finished) get the time it was first seen. A
  // repeat keeps it; fresh credentials clear it.
  markDisconnectedChannels(providerIdentifier: string) {
    return this._integration.model.integration.updateMany({
      where: {
        providerIdentifier,
        deletedAt: null,
        disconnectedAt: null,
        OR: [{ refreshNeeded: true }, { inBetweenSteps: true }],
      },
      data: {
        disconnectedAt: new Date(),
      },
    });
  }

  // A provider's channels whose network data is due to go: removed before
  // removedBefore (a removed workspace's are the account purge's), or waiting
  // for their person since before disconnectedBefore. With the credentials,
  // for the revoke, and the number of posts.
  listChannelsToErase(
    providerIdentifier: string,
    removedBefore: Date | undefined,
    disconnectedBefore: Date | undefined,
    take: number
  ) {
    const due: Prisma.IntegrationWhereInput[] = [
      ...(removedBefore
        ? [
            {
              deletedAt: { lt: removedBefore },
              organization: { deletedAt: null },
            },
          ]
        : []),
      ...(disconnectedBefore
        ? [
            {
              deletedAt: null,
              disconnectedAt: { lt: disconnectedBefore },
              OR: [{ refreshNeeded: true }, { inBetweenSteps: true }],
            },
          ]
        : []),
    ];

    return this._integration.model.integration.findMany({
      where: {
        providerIdentifier,
        dataErasedAt: null,
        OR: due,
      },
      include: {
        _count: {
          select: { posts: true },
        },
      },
      orderBy: { createdAt: 'asc' },
      take,
    });
  }

  // Whether another live channel, of one of the providers that share the
  // grant, may sign in through the same person, whose access a revoke would
  // end too: extra pages share one grant, and an account can be connected in
  // two workspaces. Broader than getIntegrationsByPlatformUser on purpose: a
  // revoke left out costs nothing, and a wrong one breaks a channel that works.
  async sharesAccessWithLiveChannel(
    integration: Integration,
    providerIdentifiers: string[],
    otherOrganizationsOnly = false
  ) {
    const people = [
      ...new Set(
        [
          integration.platformUserId,
          integration.rootInternalId,
          integration.internalId,
        ].filter((id): id is string => !!id)
      ),
    ];

    const other = await this._integration.model.integration.findFirst({
      where: {
        id: { not: integration.id },
        providerIdentifier: { in: providerIdentifiers },
        deletedAt: null,
        ...(otherOrganizationsOnly
          ? { organizationId: { not: integration.organizationId } }
          : {}),
        OR: [
          { platformUserId: { in: people } },
          { rootInternalId: { in: people } },
        ],
      },
      select: { id: true },
    });

    return !!other;
  }

  // Deletes what a channel's network gave PostQueen (see the provider's
  // removedDataRetentionDays). A removed channel also loses its ids, as in
  // eraseChannelData, so a later connect starts a fresh row; one waiting for
  // a reconnect keeps them and its posts, so Reconnect fills the same row.
  // The row is written last, and only while it is still as it was listed;
  // everything before it is safe to repeat. The picture file goes after it.
  async eraseNetworkData(integration: Integration, label: string) {
    const removed = !!integration.deletedAt;
    const { id, organizationId } = integration;

    const releaseURLs = (
      await this._posts.model.post.findMany({
        where: { integrationId: id, releaseURL: { not: null } },
        select: { releaseURL: true },
      })
    ).map((post) => post.releaseURL!);
    // Notices about the channel link to /channels?channel=…&focus=<id>, and
    // a published post's notice to the post itself.
    await this._notifications.model.notifications.deleteMany({
      where: { organizationId, link: { endsWith: `focus=${id}` } },
    });
    for (const batch of chunk(releaseURLs, 500)) {
      await this._notifications.model.notifications.deleteMany({
        where: { organizationId, link: { in: batch } },
      });
    }

    await this._postMetricSnapshot.model.postMetricSnapshot.deleteMany({
      where: { integrationId: id },
    });
    await this._errors.model.errors.deleteMany({
      where: { post: { integrationId: id } },
    });
    // 'missing' is PostQueen's own mark for a post the platform no longer
    // has, not the platform's id, so it stays.
    await this._posts.model.post.updateMany({
      where: { integrationId: id, releaseId: { not: 'missing' } },
      data: { releaseId: null },
    });
    await this._posts.model.post.updateMany({
      where: {
        integrationId: id,
        OR: [{ releaseURL: { not: null } }, { error: { not: null } }],
      },
      data: { releaseURL: null, error: null },
    });

    const { count } = await this._integration.model.integration.updateMany({
      where: removed
        ? { id, deletedAt: { not: null }, dataErasedAt: null }
        : {
            id,
            deletedAt: null,
            dataErasedAt: null,
            OR: [{ refreshNeeded: true }, { inBetweenSteps: true }],
          },
      data: {
        name: label,
        picture: null,
        profile: null,
        platformUserId: null,
        token: this.hashValue(integration.token),
        refreshToken: integration.refreshToken
          ? this.hashValue(integration.refreshToken)
          : null,
        ...(removed
          ? {
              internalId: `deleted_${this.hashValue(
                integration.internalId
              )}_${makeId(10)}`,
              rootInternalId: integration.rootInternalId
                ? this.hashValue(integration.rootInternalId)
                : null,
              customInstanceDetails: integration.customInstanceDetails
                ? this.hashValue(integration.customInstanceDetails)
                : null,
            }
          : {}),
        dataErasedAt: new Date(),
      },
    });

    if (count && integration.picture) {
      await this.removeOwnPicture(integration.picture);
    }

    return { erased: count > 0 };
  }

  // Only a copy in our own storage that nothing else shows is deleted: a
  // picture picked from the media library (a Slack bot's) stays there. A
  // failed delete leaves the file, never the row.
  private async removeOwnPicture(url: string) {
    if (!this.storage.isOwnFile(url)) {
      return;
    }
    const [media, channel] = await Promise.all([
      this._media.model.media.findFirst({
        where: { OR: [{ path: url }, { thumbnail: url }] },
        select: { id: true },
      }),
      this._integration.model.integration.findFirst({
        where: { picture: url },
        select: { id: true },
      }),
    ]);
    if (media || channel) {
      return;
    }
    try {
      await this.storage.removeFile(url);
    } catch (err) {
      console.log('Failed to remove profile picture:', url, err);
    }
  }

  updateNameAndUrl(id: string, name: string, url: string) {
    return this._integration.model.integration.update({
      omit: CREDENTIALS,
      where: {
        id,
      },
      data: {
        ...(name ? { name } : {}),
        ...(url ? { picture: url } : {}),
      },
    });
  }

  getIntegrationById(org: string, id: string) {
    return this._integration.model.integration.findFirst({
      where: {
        organizationId: org,
        id,
      },
    });
  }

  // Deleting a channel keeps its row, with the credentials hashed: its history
  // and running workflows still read it through the lookup above, and the few
  // callers that must tell a removed channel apart (analytics, the internal
  // plugs) check `deletedAt` themselves. Anything that would post to a channel
  // or act on it reads this one, so a removed channel answers "not found"
  // instead of taking the request.
  getIntegrationByIdNotDeleted(org: string, id: string) {
    return this._integration.model.integration.findFirst({
      where: {
        organizationId: org,
        id,
        deletedAt: null,
      },
    });
  }

  async getIntegrationForOrder(
    id: string,
    order: string,
    user: string,
    org: string
  ) {
    const integration = await this._posts.model.post.findFirst({
      where: {
        integrationId: id,
        submittedForOrder: {
          id: order,
          messageGroup: {
            OR: [
              { sellerId: user },
              { buyerId: user },
              { buyerOrganizationId: org },
            ],
          },
        },
      },
      select: {
        integration: {
          select: {
            id: true,
            name: true,
            picture: true,
            inBetweenSteps: true,
            providerIdentifier: true,
          },
        },
      },
    });

    return integration?.integration;
  }

  async updateOnCustomerName(org: string, id: string, name: string) {
    const customer = !name
      ? undefined
      : (await this._customers.model.customer.findFirst({
          where: {
            orgId: org,
            name,
          },
        })) ||
        (await this._customers.model.customer.create({
          data: {
            name,
            orgId: org,
          },
        }));

    return this._integration.model.integration.update({
      omit: CREDENTIALS,
      where: {
        id,
        organizationId: org,
      },
      data: {
        customer: !customer
          ? { disconnect: true }
          : {
              connect: {
                id: customer.id,
              },
            },
      },
    });
  }

  async updateIntegrationGroup(org: string, id: string, group: string) {
    // The integration side is org-scoped, but `group` comes straight from the
    // request body and used to be connected unchecked. Another org's Customer
    // id therefore linked their row into this org — leaking its name back
    // through `/integrations/list` and putting a foreign channel inside their
    // customer grouping. `updateOnCustomerName` above resolves the customer
    // with `orgId` for exactly this reason; do the same here.
    const customer = !group
      ? undefined
      : await this._customers.model.customer.findFirst({
          where: {
            id: group,
            orgId: org,
            deletedAt: null,
          },
        });

    if (group && !customer) {
      throw new Error('Customer not found');
    }

    return this._integration.model.integration.update({
      omit: CREDENTIALS,
      where: {
        id,
        organizationId: org,
      },
      data: !customer
        ? {
            customer: {
              disconnect: true,
            },
          }
        : {
            customer: {
              connect: {
                id: customer.id,
              },
            },
          },
    });
  }

  getCustomerByName(orgId: string, name: string) {
    return this._customers.model.customer.findFirst({
      where: {
        orgId,
        name,
        deletedAt: null,
      },
    });
  }

  // Same shape as `updateCustomName`: a deleted or unknown group is a 404.
  async updateCustomerName(orgId: string, id: string, name: string) {
    const { count } = await this._customers.model.customer.updateMany({
      where: {
        id,
        orgId,
        deletedAt: null,
      },
      data: {
        name,
      },
    });
    if (!count) {
      throw new NotFoundException('Group not found');
    }
    return { id, name };
  }

  customers(orgId: string) {
    return this._customers.model.customer.findMany({
      where: {
        orgId,
        deletedAt: null,
      },
    });
  }

  // One order, so callers that do not sort (the public API, MCP) get the
  // same list every time: enabled first, as the app lists them, then by
  // network identifier (alphabetical; the app's own network order is
  // applied in the browser by sortIntegrationsByProviderImportance) and
  // name, the id last so that no two rows tie. Without an ORDER BY the rows
  // came in whatever order PostgreSQL read them, which moves after an update.
  getIntegrationsList(org: string) {
    return this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
      },
      include: {
        customer: true,
      },
      orderBy: [
        { disabled: 'asc' },
        { providerIdentifier: 'asc' },
        { name: 'asc' },
        { id: 'asc' },
      ],
    });
  }

  private async latestPostsFor(
    org: string,
    state: 'PUBLISHED' | 'ERROR',
    field: 'publishDate' | 'updatedAt',
    topLevelOnly: boolean,
    groups: { integrationId: string; date: Date | null }[]
  ) {
    const matches = groups.filter((group) => group.date);

    if (!matches.length) {
      return [];
    }

    return this._posts.model.post.findMany({
      where: {
        organizationId: org,
        state,
        deletedAt: null,
        ...(topLevelOnly ? { parentPostId: null } : {}),
        OR: matches.map(
          (group) =>
            ({
              integrationId: group.integrationId,
              [field]: group.date,
            } as Prisma.PostWhereInput)
        ),
      },
      orderBy: {
        id: 'asc',
      },
      select: {
        id: true,
        integrationId: true,
        publishDate: true,
        updatedAt: true,
        releaseURL: true,
        error: true,
      },
    });
  }

  private firstPerIntegration<T extends { integrationId: string }>(posts: T[]) {
    const byIntegration = new Map<string, T>();

    for (const post of posts) {
      if (!byIntegration.has(post.integrationId)) {
        byIntegration.set(post.integrationId, post);
      }
    }

    return byIntegration;
  }

  async getChannelHealth(org: string) {
    const [integrations, lastPublished, lastErrored] = await Promise.all([
      this._integration.model.integration.findMany({
        where: {
          organizationId: org,
        },
        orderBy: {
          createdAt: 'asc',
        },
        select: {
          id: true,
          internalId: true,
          name: true,
          customName: true,
          providerIdentifier: true,
          type: true,
          disabled: true,
          refreshNeeded: true,
          inBetweenSteps: true,
          tokenExpiration: true,
          deletedAt: true,
          createdAt: true,
          updatedAt: true,
          customer: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      }),
      this._posts.model.post.groupBy({
        by: ['integrationId'],
        where: {
          organizationId: org,
          state: 'PUBLISHED',
          deletedAt: null,
          parentPostId: null,
        },
        _max: { publishDate: true },
      }),
      this._posts.model.post.groupBy({
        by: ['integrationId'],
        where: {
          organizationId: org,
          state: 'ERROR',
          deletedAt: null,
        },
        _max: { updatedAt: true },
      }),
    ]);

    const [publishedPosts, erroredPosts] = await Promise.all([
      this.latestPostsFor(
        org,
        'PUBLISHED',
        'publishDate',
        true,
        lastPublished.map((group) => ({
          integrationId: group.integrationId,
          date: group._max.publishDate,
        }))
      ),
      this.latestPostsFor(
        org,
        'ERROR',
        'updatedAt',
        false,
        lastErrored.map((group) => ({
          integrationId: group.integrationId,
          date: group._max.updatedAt,
        }))
      ),
    ]);

    const publishedByIntegration = this.firstPerIntegration(publishedPosts);
    const erroredByIntegration = this.firstPerIntegration(erroredPosts);

    return integrations.map((integration) => {
      const published = publishedByIntegration.get(integration.id);
      const errored = erroredByIntegration.get(integration.id);

      return {
        ...withChannelDisplayName(integration),
        lastPublishedAt: published?.publishDate || null,
        lastPublishedPostId: published?.id || null,
        lastPublishedUrl: published?.releaseURL || null,
        lastErrorAt: errored?.updatedAt || null,
        lastErrorPostId: errored?.id || null,
        lastError: errored?.error || null,
      };
    });
  }

  // Both of these clear `autoDisabledAt`: the user touching the toggle is the
  // signal that this row's state is now their decision, so a later upgrade
  // must leave it alone. Clearing it on *disable* is the important half — that
  // is someone switching a channel off on purpose, and it must not come back.
  async disableChannel(org: string, id: string) {
    await this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        disabled: true,
        autoDisabledAt: null,
      },
    });
  }

  async enableChannel(org: string, id: string) {
    await this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        disabled: false,
        autoDisabledAt: null,
      },
    });
  }

  getPostsForChannel(org: string, id: string) {
    return this._posts.model.post.groupBy({
      by: ['group'],
      where: {
        organizationId: org,
        integrationId: id,
        deletedAt: null,
      },
    });
  }

  // Removing a channel keeps the row (post history and a later reconnect both
  // find it by internalId), but not what it signed in with. The token, refresh
  // token and custom instance details are replaced the same way account
  // deletion does it, so a removed channel holds no working credentials. A
  // reconnect writes fresh ones through createOrUpdateIntegration. Removing it
  // again keeps the first date, which is what the hourly erase counts from.
  async deleteChannel(org: string, id: string) {
    const integration = await this._integration.model.integration.findFirst({
      where: {
        id,
        organizationId: org,
      },
    });

    // Only the id goes back: the delete routes return this row as it is, and
    // the whole row carried the channel's (hashed) tokens.
    return this._integration.model.integration.update({
      select: {
        id: true,
      },
      where: {
        id,
        organizationId: org,
      },
      data: {
        deletedAt: integration?.deletedAt || new Date(),
        // A live channel erased while it waited for a reconnect still has its
        // ids; the removed channels' erase takes those too.
        ...(integration && !integration.deletedAt ? { dataErasedAt: null } : {}),
        ...(integration
          ? {
              token: this.hashValue(integration.token),
              refreshToken: integration.refreshToken
                ? this.hashValue(integration.refreshToken)
                : null,
              customInstanceDetails: integration.customInstanceDetails
                ? this.hashValue(integration.customInstanceDetails)
                : null,
            }
          : {}),
      },
    });
  }

  // A channel removed before deleteChannel replaced its credentials still
  // holds them (scripts/hash-removed-channel-tokens.cjs). They are replaced
  // the way deleteChannel replaces them, and only while the row is still
  // removed: a reconnect in between brings it back (deletedAt null) with
  // fresh credentials, which stay. False when nothing was written.
  async hashRemovedChannelCredentials(org: string, id: string) {
    const integration = await this._integration.model.integration.findFirst({
      where: {
        id,
        organizationId: org,
        deletedAt: { not: null },
      },
    });
    if (!integration) {
      return false;
    }

    const { count } = await this._integration.model.integration.updateMany({
      where: {
        id,
        organizationId: org,
        deletedAt: { not: null },
      },
      data: {
        token: this.hashValue(integration.token),
        refreshToken: integration.refreshToken
          ? this.hashValue(integration.refreshToken)
          : null,
        customInstanceDetails: integration.customInstanceDetails
          ? this.hashValue(integration.customInstanceDetails)
          : null,
      },
    });
    return count > 0;
  }

  // The channels, in every organization, that a platform callback about one
  // of its users can mean. New rows carry platformUserId. A personal account
  // is its own internalId, whoever connected it. A page or business account
  // connected before platformUserId existed keeps the person only in
  // rootInternalId. A reconnect moves it to the login that reconnected, as
  // picking the page again in Configure Channel does. It is read only while
  // platformUserId is empty.
  // Soft-deleted rows are included, since they still hold the profile.
  getIntegrationsByPlatformUser(providers: string[], platformUserId: string) {
    return this._integration.model.integration.findMany({
      where: {
        providerIdentifier: {
          in: providers,
        },
        OR: [
          { platformUserId },
          { internalId: platformUserId },
          { platformUserId: null, rootInternalId: platformUserId },
        ],
      },
    });
  }

  // A platform asked for what it sent about one of its users to be deleted.
  // Takes what the channel arrived with, the way deleteIntegrationsForAccount
  // does. The credentials are replaced here too, because a channel removed
  // before deleteChannel started replacing them still holds them.
  // rootInternalId stays matchable by checkPreviousConnections through its
  // md5, and internalId is renamed out of the way like updateIntegration
  // does, so a later connect starts a fresh row instead of reviving this one.
  async eraseChannelData(org: string, id: string) {
    const integration = await this._integration.model.integration.findFirst({
      where: {
        id,
        organizationId: org,
      },
    });

    if (!integration) {
      return;
    }

    const erased = await this._integration.model.integration.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        name: this.hashValue(integration.name),
        internalId: `deleted_${this.hashValue(integration.internalId)}_${makeId(
          10
        )}`,
        rootInternalId: integration.rootInternalId
          ? this.hashValue(integration.rootInternalId)
          : null,
        profile: integration.profile ? this.hashValue(integration.profile) : null,
        picture: null,
        platformUserId: null,
        token: this.hashValue(integration.token),
        refreshToken: integration.refreshToken
          ? this.hashValue(integration.refreshToken)
          : null,
        customInstanceDetails: integration.customInstanceDetails
          ? this.hashValue(integration.customInstanceDetails)
          : null,
        deletedAt: integration.deletedAt || new Date(),
        dataErasedAt: new Date(),
      },
    });

    // The copy of the picture in our storage goes with the row's link to it.
    if (integration.picture) {
      await this.removeOwnPicture(integration.picture);
    }

    return erased;
  }

  private hashValue(value: string) {
    return createHash('md5').update(value).digest('hex');
  }

  /** The channels of the given providers a workspace has not removed, on or off. */
  getLiveChannelsOfProviders(providers: string[]) {
    return this._integration.model.integration.findMany({
      where: {
        providerIdentifier: { in: providers },
        deletedAt: null,
      },
      select: {
        id: true,
        organizationId: true,
      },
    });
  }

  /**
   * A provider's channels with their tokens, for the exchange of a kind of
   * token the platform retires: every channel a workspace has not removed,
   * on or off, flagged or not, but none whose tokens were erased (they hold
   * a hash, not a token). Those of one account when `internalId` is given.
   */
  getChannelsForTokenExchange(provider: string, internalId?: string) {
    return this._integration.model.integration.findMany({
      where: {
        providerIdentifier: provider,
        ...(internalId ? { internalId } : {}),
        deletedAt: null,
        dataErasedAt: null,
      },
      select: {
        id: true,
        organizationId: true,
        internalId: true,
        rootInternalId: true,
        providerIdentifier: true,
        name: true,
        token: true,
        refreshToken: true,
        tokenExpiration: true,
        refreshNeeded: true,
        scopes: true,
        updatedAt: true,
      },
    });
  }

  /** The channels of a login in every workspace, as copyToSameLogin reaches them. */
  getLoginChannelIds(provider: string, rootInternalId: string) {
    return this._integration.model.integration.findMany({
      where: {
        providerIdentifier: provider,
        rootInternalId,
        deletedAt: null,
      },
      select: { id: true },
    });
  }

  /**
   * The tokens of a login, exchanged or taken from another of its channels,
   * written to one of its channels. Only lands if the channel is unchanged
   * since it was read (`updatedAt`), as in syncStoredTokenEncryption: a
   * reconnect in between keeps its own tokens, and a channel left out is
   * given its login's tokens by the next pass. The root names the login, so
   * later renewals reach every channel of it (oneTimeToken).
   */
  async storeExchangedTokens(
    channel: { id: string; updatedAt: Date | null },
    rootInternalId: string,
    tokens: {
      accessToken: string;
      refreshToken: string;
      expiresIn: number;
      // The permissions the token carries, as a connect stores them
      scopes?: string[];
    }
  ) {
    const { count } = await this._integration.model.integration.updateMany({
      where: {
        id: channel.id,
        updatedAt: channel.updatedAt,
        deletedAt: null,
      },
      data: {
        token: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        tokenExpiration: new Date(Date.now() + tokens.expiresIn * 1000),
        rootInternalId,
        refreshNeeded: false,
        disconnectedAt: null,
        ...(tokens.scopes ? { scopes: JSON.stringify(tokens.scopes) } : {}),
      },
    });

    return count;
  }

  /**
   * Rewrites the stored tokens that are not in the form asked for: the plain
   * ones while encryption is on (every row written before it existed), the
   * encrypted ones while ENCRYPT_INTEGRATION_TOKENS=false. The rewrite itself
   * is an ordinary update, so the client extension in prisma.service.ts does
   * the encrypting, or leaves them plain.
   *
   * Each update only lands if the row is unchanged since it was read
   * (`updatedAt`), so a token refreshed in between is never replaced by the
   * one read before it. That row is simply left for the next boot.
   */
  async syncStoredTokenEncryption(encrypt: boolean) {
    const encrypted = { startsWith: INTEGRATION_TOKEN_PREFIX };
    const [tokens, refreshTokens] = await Promise.all([
      this._integration.model.integration.findMany({
        where: encrypt
          ? { token: { not: '' }, NOT: { token: encrypted } }
          : { token: encrypted },
        select: { id: true },
      }),
      this._integration.model.integration.findMany({
        where: encrypt
          ? { refreshToken: { not: '' }, NOT: { refreshToken: encrypted } }
          : { refreshToken: encrypted },
        select: { id: true },
      }),
    ]);

    const rewriteToken = new Set(tokens.map((p) => p.id));
    const rewriteRefreshToken = new Set(refreshTokens.map((p) => p.id));
    let rewritten = 0;
    for (const id of new Set([...rewriteToken, ...rewriteRefreshToken])) {
      const row = await this._integration.model.integration.findUnique({
        where: { id },
        select: { token: true, refreshToken: true, updatedAt: true },
      });

      // Only the fields in the wrong form are written, so a field that is
      // already right, and possibly encrypted under a key no longer set, is
      // never read back and written out as empty.
      const data = {
        ...(rewriteToken.has(id) ? { token: row?.token } : {}),
        ...(rewriteRefreshToken.has(id)
          ? { refreshToken: row?.refreshToken }
          : {}),
      };

      // Read back empty means no configured key could decrypt it. Writing
      // that out would lose a value the right key may still open.
      if (!row || Object.values(data).some((value) => !value)) {
        continue;
      }

      const { count } = await this._integration.model.integration.updateMany({
        where: { id, updatedAt: row.updatedAt },
        data,
      });
      rewritten += count;
    }

    return rewritten;
  }

  async deleteIntegrationsForAccount(org: string) {

    await this._posts.model.post.updateMany({
      where: {
        organizationId: org,
        deletedAt: null,
      },
      data: {
        deletedAt: new Date(),
      },
    });

    const integrations = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
      },
    });

    // md5 is deterministic, so a hashed rootInternalId can still be matched
    // by checkPreviousConnections when the same channel is connected again
    // from a new account.
    for (const integration of integrations) {
      await this._integration.model.integration.update({
        where: {
          id: integration.id,
        },
        data: {
          name: this.hashValue(integration.name),
          internalId: this.hashValue(integration.internalId),
          rootInternalId: integration.rootInternalId
            ? this.hashValue(integration.rootInternalId)
            : null,
          token: this.hashValue(integration.token),
          refreshToken: integration.refreshToken
            ? this.hashValue(integration.refreshToken)
            : null,
          profile: integration.profile ? this.hashValue(integration.profile) : null,
          customInstanceDetails: integration.customInstanceDetails
            ? this.hashValue(integration.customInstanceDetails)
            : null,
          picture: null,
          platformUserId: null,
          deletedAt: integration.deletedAt || new Date(),
        },
      });
    }
  }

  async checkForDeletedOnceAndUpdate(org: string, page: string) {
    return this._integration.model.integration.updateMany({
      where: {
        organizationId: org,
        internalId: page,
        deletedAt: {
          not: null,
        },
      },
      data: {
        internalId: makeId(10),
      },
    });
  }

  // `totalChannels` is the EXCESS to switch off, not the cap (see the caller in
  // subscription.service). Returns what it disabled so the caller can tell the
  // user which channels went quiet.
  async disableIntegrations(org: string, totalChannels: number) {
    const getChannels = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        disabled: false,
        deletedAt: null,
      },
      // Without an order this was whatever Postgres felt like returning, so a
      // downgrade could switch off someone's oldest, most-used channel and
      // keep one they connected yesterday. Newest first is the predictable,
      // least-surprising rule.
      orderBy: { createdAt: 'desc' },
      take: totalChannels,
      select: {
        id: true,
        name: true,
        customName: true,
        providerIdentifier: true,
      },
    });

    for (const channel of getChannels) {
      await this._integration.model.integration.update({
        where: {
          id: channel.id,
        },
        data: {
          disabled: true,
          // Stamped so an upgrade can tell these apart from the channels the
          // user switched off deliberately, and give back only these.
          autoDisabledAt: new Date(),
        },
      });
    }

    // Named in the notification the user gets about it.
    return getChannels.map(withChannelDisplayName);
  }

  // The other half of `disableIntegrations`. `headroom` is how many channels
  // the new plan has spare, not the cap. Oldest-disabled first, so the order
  // channels come back in is the reverse of the order they went away — a
  // downgrade takes the newest, an upgrade returns the ones lost longest ago.
  async enableAutoDisabledIntegrations(org: string, headroom: number) {
    if (headroom <= 0) {
      return [];
    }

    const getChannels = await this._integration.model.integration.findMany({
      where: {
        organizationId: org,
        disabled: true,
        autoDisabledAt: { not: null },
        deletedAt: null,
        // A channel that needs reconnecting cannot publish anyway, and
        // switching it on would only put a broken row in front of the user.
        refreshNeeded: false,
      },
      orderBy: { autoDisabledAt: 'asc' },
      take: headroom,
      select: {
        id: true,
        name: true,
        customName: true,
        providerIdentifier: true,
      },
    });

    for (const channel of getChannels) {
      await this._integration.model.integration.update({
        where: {
          id: channel.id,
        },
        data: {
          disabled: false,
          autoDisabledAt: null,
        },
      });
    }

    // Named in the notification the user gets about it.
    return getChannels.map(withChannelDisplayName);
  }

  getPlugsByIntegrationId(org: string, id: string) {
    return this._plugs.model.plugs.findMany({
      where: {
        organizationId: org,
        integrationId: id,
      },
    });
  }

  createOrUpdatePlug(org: string, integrationId: string, body: PlugDto) {
    return this._plugs.model.plugs.upsert({
      where: {
        organizationId: org,
        plugFunction_integrationId: {
          integrationId,
          plugFunction: body.func,
        },
      },
      create: {
        integrationId,
        organizationId: org,
        plugFunction: body.func,
        data: JSON.stringify(body.fields),
        activated: true,
      },
      update: {
        data: JSON.stringify(body.fields),
      },
      select: {
        activated: true,
      },
    });
  }

  changePlugActivation(orgId: string, plugId: string, status: boolean) {
    return this._plugs.model.plugs.update({
      where: {
        organizationId: orgId,
        id: plugId,
      },
      data: {
        activated: !!status,
      },
    });
  }

  async loadExisingData(
    methodName: string,
    integrationId: string,
    id: string[]
  ) {
    return this._exisingPlugData.model.exisingPlugData.findMany({
      where: {
        integrationId,
        methodName,
        value: {
          in: id,
        },
      },
    });
  }

  async saveExisingData(
    methodName: string,
    integrationId: string,
    value: string[]
  ) {
    return this._exisingPlugData.model.exisingPlugData.createMany({
      data: value.map((p) => ({
        integrationId,
        methodName,
        value: p,
      })),
    });
  }

  async getPostingTimes(orgId: string, integrationsId?: string) {
    return this._integration.model.integration.findMany({
      where: {
        ...(integrationsId ? { id: integrationsId } : {}),
        organizationId: orgId,
        disabled: false,
        deletedAt: null,
      },
      select: {
        postingTimes: true,
      },
    });
  }
}
