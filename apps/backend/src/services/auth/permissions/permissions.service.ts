import { Ability, AbilityBuilder, AbilityClass } from '@casl/ability';
import { Injectable } from '@nestjs/common';
import { pricing } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import dayjs from 'dayjs';
import { WebhooksService } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { AuthorizationActions, Sections } from './permission.exception.class';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';

export type AppAbility = Ability<[AuthorizationActions, Sections]>;

@Injectable()
export class PermissionsService {
  constructor(
    private _subscriptionService: SubscriptionService,
    private _postsService: PostsService,
    private _integrationService: IntegrationService,
    private _webhooksService: WebhooksService
  ) {}
  async getPackageOptions(orgId: string) {
    const subscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(orgId);

    // Billing off: the top tier, whatever row is left (same rule as /user/self).
    // A founding row whose deferred fee is overdue grants nothing until it is
    // paid; it used to be locked in the app only, while the API still acted.
    const tier = !isBillingEnabled()
      ? 'ULTIMATE'
      : subscription?.isLifetime &&
        (await this._subscriptionService.isFoundingFeeOverdue(orgId))
      ? 'FREE'
      : subscription?.subscriptionTier || 'FREE';

    const { channel, ...all } = pricing[tier];
    return {
      subscription,
      options: {
        ...all,
        ...{ channel: tier === 'FREE' ? channel : -10 },
      },
    };
  }

  // How many more channels the plan takes, counted like the CHANNEL check
  // below (which allows one more while this is above 0); undefined when there
  // is no limit
  async channelsLeft(orgId: string) {
    if (!isBillingEnabled()) {
      return undefined;
    }
    const { subscription, options } = await this.getPackageOptions(orgId);
    const used = (
      await this._integrationService.getIntegrationsList(orgId)
    ).filter((f) => !f.refreshNeeded).length;
    return (
      Math.max(options.channel || 0, subscription?.totalChannels || 0) - used
    );
  }

  async check(
    orgId: string,
    created_at: Date,
    permission: 'USER' | 'ADMIN' | 'SUPERADMIN',
    requestedPermission: Array<[AuthorizationActions, Sections]>,
    refreshChannelId?: string
  ) {
    const { can, build } = new AbilityBuilder<
      Ability<[AuthorizationActions, Sections]>
    >(Ability as AbilityClass<AppAbility>);
    const isAdmin = ['ADMIN', 'SUPERADMIN'].includes(permission);

    // Billing off lifts the plan's limits, not the roles: ADMIN is who may
    // act, and with every section granted a plain member could rotate and
    // read the API key, run the OAuth app or invite an admin.
    if (
      requestedPermission.length === 0 ||
      !isBillingEnabled()
    ) {
      for (const [action, section] of requestedPermission) {
        if (section === Sections.ADMIN && !isAdmin) {
          continue;
        }
        can(action, section);
      }
      return build({
        detectSubjectType: (item) =>
          // eslint-disable-next-line @typescript-eslint/ban-ts-comment
          // @ts-ignore
          item.constructor,
      });
    }

    const { subscription, options } = await this.getPackageOptions(orgId);
    for (const [action, section] of requestedPermission) {
      // check for the amount of channels
      if (section === Sections.CHANNEL) {
        // Refreshing an existing channel doesn't add a new one, so skip the limit check
        // but only if the channel actually belongs to this org and is still
        // connected. A removed channel comes back through Add Channel, which
        // counts against the limit; naming it here must not skip that count.
        // ?refresh= carries the provider-side internalId on Reconnect in the
        // Channels page, and the row id on the public API
        // (GET /public/v1/social/:integration), so both are looked up. Either
        // way it is the caller's own word: the OAuth callback counts the
        // channel again when it is saved.
        if (refreshChannelId) {
          const existingIntegration =
            (await this._integrationService.getIntegrationByInternalId(
              orgId,
              refreshChannelId
            )) ||
            (await this._integrationService.getIntegrationByIdNotDeleted(
              orgId,
              refreshChannelId
            ));
          if (existingIntegration) {
            can(action, section);
            continue;
          }
        }

        const totalChannels = (
          await this._integrationService.getIntegrationsList(orgId)
        ).filter((f) => !f.refreshNeeded).length;

        if (
          (options.channel && options.channel > totalChannels) ||
          (subscription?.totalChannels || 0) > totalChannels
        ) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.WEBHOOKS) {
        const totalWebhooks = await this._webhooksService.getTotal(orgId);
        if (totalWebhooks < options.webhooks) {
          can(AuthorizationActions.Create, section);
          continue;
        }
      }

      // check for posts per month
      if (section === Sections.POSTS_PER_MONTH) {
        const createdAt =
          (await this._subscriptionService.getSubscription(orgId))?.createdAt ||
          created_at;
        const totalMonthPast = Math.abs(
          dayjs(createdAt).diff(dayjs(), 'month')
        );
        const checkFrom = dayjs(createdAt).add(totalMonthPast, 'month');
        const count = await this._postsService.countPostsFromDay(
          orgId,
          checkFrom.toDate()
        );

        if (count < options.posts_per_month) {
          can(action, section);
          continue;
        }
      }

      if (section === Sections.TEAM_MEMBERS && options.team_members) {
        can(action, section);
        continue;
      }

      if (section === Sections.ADMIN && isAdmin) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.COMMUNITY_FEATURES &&
        options.community_features
      ) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.FEATURED &&
        options.featured
      ) {
        can(action, section);
        continue;
      }

      if (section === Sections.AI && options.ai) {
        can(action, section);
        continue;
      }

      if (section === Sections.AUTOPOST && options.autoPost) {
        can(action, section);
        continue;
      }

      if (
        section === Sections.IMPORT_FROM_CHANNELS &&
        options.import_from_channels
      ) {
        can(action, section);
      }
    }

    return build({
      detectSubjectType: (item) =>
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        item.constructor,
    });
  }
}
