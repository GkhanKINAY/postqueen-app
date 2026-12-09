import { HttpException, HttpStatus } from '@nestjs/common';

export enum Sections {
  CHANNEL = 'channel',
  POSTS_PER_MONTH = 'posts_per_month',
  VIDEOS_PER_MONTH = 'videos_per_month',
  CLIPPING_MINUTES = 'clipping_minutes',
  TEAM_MEMBERS = 'team_members',
  COMMUNITY_FEATURES = 'community_features',
  FEATURED = 'featured',
  AI = 'ai',
  IMPORT_FROM_CHANNELS = 'import_from_channels',
  ADMIN = 'admin',
  WEBHOOKS = 'webhooks',
  AUTOPOST = 'autopost',
  AUTOMATIONS = 'automations',
}

export enum AuthorizationActions {
  Create = 'create',
  Read = 'read',
  Update = 'update',
  Delete = 'delete',
}

export class SubscriptionException extends HttpException {
  constructor(message: { section: Sections; action: AuthorizationActions }) {
    // ADMIN is the member's role, not the plan: nothing paying would change,
    // so it is a 403, and the app does not open its Payment Required dialog.
    super(
      message,
      message.section === Sections.ADMIN
        ? HttpStatus.FORBIDDEN
        : HttpStatus.PAYMENT_REQUIRED
    );
  }
}
