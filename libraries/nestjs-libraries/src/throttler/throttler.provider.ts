import {
  InjectThrottlerStorage,
  ThrottlerGuard,
  ThrottlerRequest,
} from '@nestjs/throttler';
import { ExecutionContext, Injectable } from '@nestjs/common';
import { Request } from 'express';
import { createHash } from 'crypto';
import { TakeHitsThrottlerStorage } from '@gitroom/nestjs-libraries/throttler/throttler.storage';

/**
 * Routes that accept a file. They are rate limited for a different reason than
 * the posting endpoint: not to ration a paid resource, but because each request
 * can carry up to the maximum upload size, and an authenticated account with no
 * limit at all could hold a server's worth of disk and bandwidth open.
 *
 * Matched against `req.path`, never `req.url`. `req.url` carries the query
 * string, and these were substring tests, so `POST /auth/login?x=/public/v1/posts`
 * entered the throttler — a route with no AuthMiddleware, where `getTracker`
 * below then read `.id` off an undefined `req.org` and answered 500. Anyone
 * could trigger it, unauthenticated, at will. `permissions.guard.ts` had the
 * identical bug and reads `request.path` now.
 */
const UPLOAD_ROUTES = [
  '/media/upload-server',
  '/media/upload-simple',
  // The library's uploads to the bucket (r2.uploader.ts), once per file: the
  // other steps of /media/:endpoint sign one part each, and a 1 GB video has
  // two hundred of them.
  '/media/create-multipart-upload',
  '/public/v1/upload',
  // the MCP upload widget, and uploadLinkTool's curl link to the same route
  '/media-widget/upload',
];

const isUpload = (path: string) =>
  UPLOAD_ROUTES.some((r) => path.startsWith(r));

/**
 * Hourly allowance for UPLOAD_ROUTES, per organization, kept apart from
 * API_LIMIT. API_LIMIT rations public-API posting and the shipped compose file
 * sets it to 30; the uploader has no file-count cap, so while uploads shared
 * that number, choosing 40 files in the media library failed the last ten.
 * UPLOAD_LIMIT, 300 unless set, still bounds what one account can push through
 * the upload routes in an hour.
 */
const uploadLimit = () => {
  const limit = Number(process.env.UPLOAD_LIMIT);
  return Number.isInteger(limit) && limit > 0 ? limit : 300;
};

// The window of every counter here, an hour as the module's throttler has
// it (app.module.ts).
export const THROTTLER_TTL = 3600000;

/**
 * Dynamic client registrations (POST /oauth/register) per client address an
 * hour: 60 unless OAUTH_REGISTER_LIMIT is set. Generous, because a web client
 * (Claude.ai among them) registers every one of its users from the same few
 * addresses.
 */
export const oauthRegisterLimit = () => {
  const limit = Number(process.env.OAUTH_REGISTER_LIMIT);
  return Number.isInteger(limit) && limit > 0 ? limit : 60;
};

/**
 * Code exchanges and refreshes (POST /oauth/token) per client address an
 * hour: 120 unless OAUTH_TOKEN_LIMIT is set. Twice the registrations, because
 * a web client exchanges a code for every user it registered, and the static
 * apps (ChatGPT, HubSpot) exchange theirs without registering.
 */
export const oauthTokenLimit = () => {
  const limit = Number(process.env.OAUTH_TOKEN_LIMIT);
  return Number.isInteger(limit) && limit > 0 ? limit : 120;
};

@Injectable()
export class ThrottlerBehindProxyGuard extends ThrottlerGuard {
  public override async canActivate(
    context: ExecutionContext
  ): Promise<boolean> {
    const { path, method } = context.switchToHttp().getRequest<Request>();
    if (
      method === 'POST' &&
      (path.startsWith('/public/v1/posts') || isUpload(path))
    ) {
      return super.canActivate(context);
    }

    return true;
  }

  // The module configures a single throttler, sized by API_LIMIT. Uploads
  // already count in their own bucket (getTracker below); this gives that
  // bucket its own ceiling. Every request let through is counted, whatever
  // it answers: a 400 or a 422 spends a post as a 201 does, as upstream
  // counts it, so invalid requests cannot be sent without limit (owner,
  // 2026-12-09).
  protected override async handleRequest(
    requestProps: ThrottlerRequest
  ): Promise<boolean> {
    const { req } = this.getRequestResponse(requestProps.context);
    return super.handleRequest(
      isUpload(req.path)
        ? { ...requestProps, limit: uploadLimit() }
        : requestProps
    );
  }

  protected override async getTracker(
    req: Record<string, any>
  ): Promise<string> {
    // Separate counters per concern, so a burst of uploads cannot exhaust the
    // allowance for publishing posts, or the other way round.
    const bucket = isUpload(req.path)
      ? 'uploads'
      : req.path.indexOf('/posts') > -1
      ? 'posts'
      : 'other';

    // Every route the guard above lets through sits behind AuthMiddleware (or,
    // for /media-widget/upload, the upload ticket's own middleware), so
    // `req.org` is always there today and the fallback never runs. It exists so
    // that adding an unauthenticated route to that list is a rate limit that
    // keys on something else, rather than a 500.
    //
    // `req.ip` is the client (TRUSTED_PROXIES in user/client.ip.ts): Express
    // resolves it past our own proxies only, so a header the client writes
    // does not move it.
    const org = req.org?.id;

    return (org || 'ip:' + req.ip) + '_' + bucket;
  }
}

// Route-level guard for public endpoints, keyed by the client address rather
// than the org the global guard expects.
//
// That address is `req.ip`, which Express resolves with `trust proxy` set to
// TRUSTED_PROXIES (user/client.ip.ts). Neither end of X-Forwarded-For will do
// on its own. The first entry is whatever the client sent (upstream's version
// keyed on it), so a fresh header meant a fresh bucket. The last entry is our
// own container nginx's peer, the Docker gateway, the same for every request
// in production, so keying on it made each limit one bucket for everybody.
@Injectable()
export class ThrottlerRealIpGuard extends ThrottlerGuard {
  protected override async getTracker(
    req: Record<string, any>
  ): Promise<string> {
    return req.ip;
  }
}

/**
 * Hourly allowance of posts the MCP schedule tool creates per organization,
 * apart from the REST API's: an agent planning a month at once makes many
 * in one go. 300 unless MCP_POST_LIMIT is set; 0 means no cap.
 */
export const mcpPostLimit = () => {
  const value = process.env.MCP_POST_LIMIT?.trim();
  const limit = Number(value);
  if (value === '0') {
    return Infinity;
  }
  return value && Number.isInteger(limit) && limit > 0 ? limit : 300;
};

/**
 * The hourly counters of the MCP tools, per organization. Scheduling has its
 * own (MCP_POST_LIMIT). An upload from a URL is the server downloading a
 * file, the same work as POST /public/v1/upload-from-url, so it counts in
 * that route's counter (UPLOAD_LIMIT, an upload route by its prefix), keyed
 * the way the global guard keys it, @nestjs/throttler's own generateKey:
 * controller, handler, throttler name and the tracker above
 * (`<organization>_<bucket>`). public.integrations.controller.spec.ts checks
 * that `route` against the controller.
 */
export const MCP_COUNTERS = {
  posts: {
    name: 'McpSchedulePost',
    route: undefined,
    bucket: 'posts',
    limit: mcpPostLimit,
    what: 'posts through MCP',
    nothing: 'Nothing was created.',
  },
  uploads: {
    name: 'PublicIntegrationsController-uploadsFromUrl',
    route: 'PublicIntegrationsController-uploadsFromUrl',
    bucket: 'uploads',
    limit: uploadLimit,
    what: 'uploads through the PostQueen API and MCP',
    nothing: 'Nothing was uploaded.',
  },
} as const;

// The module's one throttler has no name of its own.
const THROTTLER_NAME = 'default';

@Injectable()
export class McpAllowance {
  constructor(
    @InjectThrottlerStorage()
    private readonly _storage: TakeHitsThrottlerStorage
  ) {}

  /**
   * Counts `hits` of an organization in one of these counters, all at once
   * and only if they all fit in what is left of the hour. Answers what to
   * tell the agent when they do not: the tool then does nothing, and the
   * counter is left as it was, so a call too big for what is left neither
   * spends it nor shuts the hour, and a smaller one still fits. A counter a
   * REST call already shut (429) stays shut.
   */
  async take(
    organizationId: string,
    counter: keyof typeof MCP_COUNTERS,
    hits = 1
  ): Promise<string | undefined> {
    const { name, bucket, limit, what, nothing } = MCP_COUNTERS[counter];
    const allowed = limit();
    if (allowed === Infinity) {
      return undefined;
    }
    const key = createHash('sha256')
      .update(`${name}-${THROTTLER_NAME}-${organizationId}_${bucket}`)
      .digest('hex');

    const { taken, totalHits, timeToExpire, isBlocked } =
      await this._storage.takeHits(
        key,
        THROTTLER_TTL,
        allowed,
        hits,
        THROTTLER_NAME
      );
    if (taken) {
      return undefined;
    }

    const left = isBlocked ? 0 : Math.max(0, allowed - totalHits);
    const minutes = Math.max(1, Math.ceil(timeToExpire / 60));
    const later = `try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
    return left
      ? `This workspace has ${left} of its ${allowed} ${what} left this hour, and this call needs ${hits}. ${nothing} Send fewer at a time, or ${later}`
      : `This workspace has used its ${allowed} ${what} for this hour. ${nothing} Please ${later}`;
  }
}
