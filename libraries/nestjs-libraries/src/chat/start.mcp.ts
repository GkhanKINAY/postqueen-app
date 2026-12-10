import { INestApplication } from '@nestjs/common';
import { Request, Response } from 'express';
import { MastraService } from '@gitroom/nestjs-libraries/chat/mastra.service';
import { LoadToolsService } from '@gitroom/nestjs-libraries/chat/load.tools.service';
import { MCPServer } from '@mastra/mcp';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { OAuthService } from '@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service';
import { runWithContext } from './async.storage';
import { createOAuthMiddleware } from './oauth-middleware';
import {
  authorizationServerIssuer,
  extractMcpToken,
  hubspotOAuthClientId,
  joinBaseUrl,
  mcpOAuthBaseUrl,
  openAiOAuthClientId,
  rootAuthorizationServerIssuer,
} from './oauth-types';
import { UPLOAD_WIDGET_URI, uploadWidgetHtml } from '@gitroom/nestjs-libraries/chat/ui/upload.widget';
import { CLIPPING_WIDGET_URI, clippingWidgetHtml } from '@gitroom/nestjs-libraries/chat/ui/clipping.widget';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import { askAgentTool } from '@gitroom/nestjs-libraries/chat/ask.agent.tool';

type AppResources = NonNullable<
  ConstructorParameters<typeof MCPServer>[0]['appResources']
>;

const fixAcceptHeader = (req: Request) => {
  const value = 'application/json, text/event-stream';
  req.headers.accept = value;
  const idx = req.rawHeaders.findIndex((h) => h.toLowerCase() === 'accept');
  if (idx !== -1) {
    req.rawHeaders[idx + 1] = value;
  } else {
    req.rawHeaders.push('Accept', value);
  }
};

// 2026-07-28 clients hold a subscriptions/listen stream open for the whole
// session, and the tool list never changes: the stream ends once the
// subscription had time to be acknowledged
const endListenStream = (req: Request, res: Response) => {
  if (req.headers['mcp-method'] !== 'subscriptions/listen') {
    return;
  }

  const timer = setTimeout(() => res.end(), 10000);
  res.on('close', () => clearTimeout(timer));
};

const enableOidcEmailClaims = Boolean(openAiOAuthClientId());
const oauthScopes = [
  ...(enableOidcEmailClaims ? ['openid', 'email'] : []),
  'mcp:read',
  'mcp:write',
];

export const startMcp = async (app: INestApplication) => {
  const mastraService = app.get(MastraService, { strict: false });
  const organizationService = app.get(OrganizationService, { strict: false });
  const oauthService = app.get(OAuthService, { strict: false });
  const loadToolsService = app.get(LoadToolsService, { strict: false });

  // The same rule as the public API (`PublicAuthMiddleware`): with billing on,
  // an organization without a plan gets nothing. It used to stop at the key,
  // so an account whose trial ended unpaid kept every MCP tool.
  const resolveAuth = async (token: string) => {
    const org = token.startsWith('pos_')
      ? (await oauthService.getOrgByOAuthToken(token))?.organization
      : await organizationService.getOrgByApiKey(token);
    if (!org || (isBillingEnabled() && !org.subscription)) {
      return null;
    }
    return org;
  };

  // What a client refused by resolveAuth is told. An OAuth token whose
  // approver is no longer a workspace admin works again once an admin
  // approves the app, so the client is told that in the public API's words
  // (`PublicAuthMiddleware`) instead of "invalid".
  const refusal = async (token: string, invalid: string) => {
    if (!token.startsWith('pos_')) {
      return invalid;
    }
    const grant = await oauthService.getOAuthGrant(token);
    return !('authorization' in grant) && grant.refused === 'not_admin'
      ? 'A workspace admin needs to approve this app again'
      : invalid;
  };

  const mastra = await mastraService.mastra();
  const agent = mastra.getAgent('postqueen');
  const tools = {
    ...(await agent.listTools()),
    // tools that only make sense inside an MCP host (ui:// widgets)
    ...(await loadToolsService.loadTools(true)),
  };

  // The Claude connector directory does not accept AI media generation tools,
  // so the directory-facing endpoint hides them. Direct connections
  // (/mcp, /mcp/:id, /sse/:id) and the ChatGPT app keep the full toolset.
  const claudeHiddenTools = [
    'generateImageTool',
    'generateVideoTool',
    'videoStatusTool',
    'generateVideoOptions',
    'videoFunctionTool',
    // clipping renders new videos (AI picked cuts, burned-in captions)
    'clippingTool',
    'clippingStatusTool',
    'clippingWidgetTicketTool',
  ];
  const claudeTools = Object.fromEntries(
    Object.entries(tools).filter(([name]) => !claudeHiddenTools.includes(name))
  ) as typeof tools;

  // Everything the OAuth discovery advertises (resources, issuers, endpoints)
  // hangs off one base, joined without dropping its path: in production
  // NEXT_PUBLIC_BACKEND_URL is https://app.postqueen.ai/api. The widgets call
  // the backend from the same base.
  const mcpBackendUrl = mcpOAuthBaseUrl();
  const widgetBackendUrl = mcpBackendUrl.trim().replace(/\/+$/, '');

  const clippingEnabled = UploadFactory.clippingEnabled();
  // this runs before the backend listens: a bucket url that doesn't parse only
  // costs the widget its thumbnails, never the boot
  let storageOrigin: string | undefined;
  try {
    if (clippingEnabled) {
      storageOrigin = new URL(UploadFactory.createStorage().publicUrl!('')).origin;
    }
  } catch (err) {}

  // MCP Apps widgets (ui:// resources). They run in the host's sandboxed iframe,
  // which can only reach the domains listed in the csp
  const appResources: AppResources = {
    [UPLOAD_WIDGET_URI]: {
      name: 'Upload Media',
      description: 'Upload an image or video from the device to the media library',
      html: uploadWidgetHtml(widgetBackendUrl),
      meta: {
        csp: { connectDomains: [new URL(mcpBackendUrl).origin] },
        // the "Copy link" button of the uploaded media
        permissions: { clipboardWrite: {} },
        prefersBorder: true,
      },
    },
    ...(clippingEnabled
      ? {
          [CLIPPING_WIDGET_URI]: {
            name: 'Video Clipping',
            description: 'Progress of a video clipping and the clips it made',
            html: clippingWidgetHtml(widgetBackendUrl),
            meta: {
              csp: {
                connectDomains: [new URL(mcpBackendUrl).origin],
                // the thumbnails of the clips live wherever the storage serves files
                ...(storageOrigin ? { resourceDomains: [storageOrigin] } : {}),
              },
              // the "Copy link" button of a clip
              permissions: { clipboardWrite: {} },
              prefersBorder: true,
            },
          },
        }
      : {}),
  };

  // a widget of a hidden tool is hidden with it
  const { [CLIPPING_WIDGET_URI]: hiddenWidget, ...claudeAppResources } =
    appResources;

  // The agent is its own tool, ask_postqueen, on the servers a key or the
  // SSE endpoint reaches. It is not MCPServer's `agents` option, whose tool
  // answers with the whole run (see ask.agent.tool.ts)
  const serverConfig = {
    name: 'PostQueen MCP',
    version: '1.0.0',
    tools: { ...tools, ask_postqueen: askAgentTool('postqueen', agent) },
    appResources,
  };

  // The streamable endpoints run in Mastra's dual-era mode: 2026-07-28
  // clients are served natively and 2025-era clients through the SDK's
  // stateless fallback on the same URL. The SSE endpoint below keeps
  // serverConfig as it is, since that transport only exists in the 2025 era
  const server = new MCPServer({
    ...serverConfig,
    protocolVersion: '2026-07-28',
  });

  // The directory-facing servers don't get the agent's tool - it is an
  // annotation-less catch-all ask_postqueen tool, which the ChatGPT and
  // Claude directory reviews reject
  const oauthServer = new MCPServer({
    name: 'PostQueen MCP',
    version: '1.0.0',
    protocolVersion: '2026-07-28',
    tools,
    appResources,
  });

  const claudeOauthServer = new MCPServer({
    name: 'PostQueen MCP',
    version: '1.0.0',
    protocolVersion: '2026-07-28',
    tools: claudeTools,
    appResources: claudeAppResources,
  });

  // Two RFC 8414 path-based issuers backed by the same endpoints and code.
  // /mcp-oauth-chatgpt is what the ChatGPT app submission points at: it does
  // not advertise a registration_endpoint, so the OpenAI builder defaults to
  // the pre-defined client credentials instead of DCR (a fresh path, because
  // OpenAI kept serving its cached copy of the old /mcp-oauth metadata).
  // /mcp-oauth-dynamic keeps DCR for Claude, Cursor and every other
  // self-registering client. The authorization response names the same
  // issuer in `iss` (RFC 9207, oauthAppIssuer in oauth-types.ts).
  // HubSpot agents follow the 2025-03-26 MCP authorization spec: they read the
  // metadata at the domain root of the MCP url (no path issuer), connect with
  // a pre-registered app instead of DCR and require the refresh_token grant,
  // so the root is answered only when that app is configured
  // (HUBSPOT_OAUTH_CLIENT_ID) and the MCP base sits at a domain root
  const rootIssuer = hubspotOAuthClientId()
    ? rootAuthorizationServerIssuer()
    : undefined;
  const authorizationServers: Record<
    string,
    { issuer: string; registration: boolean; refresh: boolean }
  > = {
    '/mcp-oauth-chatgpt': {
      issuer: authorizationServerIssuer('/mcp-oauth-chatgpt'),
      registration: false,
      refresh: false,
    },
    '/mcp-oauth-dynamic': {
      issuer: authorizationServerIssuer('/mcp-oauth-dynamic'),
      registration: true,
      refresh: false,
    },
    ...(rootIssuer
      ? { '/': { issuer: rootIssuer, registration: false, refresh: true } }
      : {}),
  };

  const authorizationServerMetadata = (server: {
    issuer: string;
    registration: boolean;
    refresh: boolean;
  }) => ({
    // RFC 8414: metadata served at /.well-known/oauth-authorization-server/<path>
    // belongs to the path-based issuer <backend>/<path>
    issuer: server.issuer,
    authorization_endpoint: `${process.env.FRONTEND_URL}/oauth/authorize`,
    token_endpoint: `${mcpBackendUrl}/oauth/token`,
    ...(server.registration && {
      registration_endpoint: `${mcpBackendUrl}/oauth/register`,
    }),
    ...(enableOidcEmailClaims && {
      userinfo_endpoint: `${mcpBackendUrl}/oauth/userinfo`,
    }),
    response_types_supported: ['code'],
    grant_types_supported: server.refresh
      ? ['authorization_code', 'refresh_token']
      : ['authorization_code'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: oauthScopes,
    authorization_response_iss_parameter_supported: true,
  });

  // Every OAuth-protected MCP path is its own RFC 9728 protected resource
  // (the token endpoint ignores the RFC 8707 resource param, so the issuers
  // above cover all of them)
  const createResourceMiddleware = (mcpPath: string, authorizationServer: string) =>
    createOAuthMiddleware({
      resourceMetadataUrl: joinBaseUrl(
        mcpBackendUrl,
        `/.well-known/oauth-protected-resource${mcpPath}`
      ),
      oauth: {
        resource: joinBaseUrl(mcpBackendUrl, mcpPath),
        authorizationServers: [authorizationServers[authorizationServer].issuer],
        scopesSupported: oauthScopes,
        validateToken: async (token: string) => {
          const org = await resolveAuth(token);
          if (!org) {
            return {
              valid: false,
              error: 'invalid_token',
              errorDescription: await refusal(token, 'Invalid API Key or OAuth token'),
            };
          }
          return { valid: true, subject: token };
        },
      },
      mcpPath,
    });

  const oauthResources: Record<
    string,
    { middleware: ReturnType<typeof createOAuthMiddleware>; mcpServer: MCPServer }
  > = {
    // ChatGPT app submission (pre-defined client credentials, no DCR)
    '/mcp-oauth-chatgpt': { middleware: createResourceMiddleware('/mcp-oauth-chatgpt', '/mcp-oauth-chatgpt'), mcpServer: oauthServer },
    // Former ChatGPT path, kept for connectors that were created against it
    '/mcp-oauth': { middleware: createResourceMiddleware('/mcp-oauth', '/mcp-oauth-dynamic'), mcpServer: oauthServer },
    // Claude connector directory submission
    '/mcp-oauth-claude': { middleware: createResourceMiddleware('/mcp-oauth-claude', '/mcp-oauth-dynamic'), mcpServer: claudeOauthServer },
    // Clients that register themselves through DCR (/oauth/register) - not
    // directory-reviewed, so they get the full toolset (media generation included)
    '/mcp-oauth-dynamic': { middleware: createResourceMiddleware('/mcp-oauth-dynamic', '/mcp-oauth-dynamic'), mcpServer: oauthServer },
  };

  if (process.env.OPENAI_APP_CHALLANGE) {
    app.use('/.well-known/openai-apps-challenge', (req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/plain');
      res.send(process.env.OPENAI_APP_CHALLANGE);
    });
  }

  // Muse connector verification: the challenge token is both the last path
  // segment and the value of the plain-text file
  const museChallenge = process.env.MUSE_CHALLENGE?.trim();
  if (museChallenge) {
    app.use('/.well-known/muse-challenge', (req: Request, res: Response, next: () => void) => {
      if (req.path !== `/${museChallenge}`) {
        next();
        return;
      }

      res.setHeader('Content-Type', 'text/plain');
      res.send(`muse-challenge=${museChallenge}`);
    });
  }

  app.use('/.well-known/oauth-protected-resource', async (req: Request, res: Response, next: () => void) => {
    // Only the paths in oauthResources are OAuth-protected.
    // Answering discovery on any other path (including the root, which clients
    // fall back to) makes them demand OAuth for /mcp/:id too
    const resource = oauthResources[req.path];
    if (!resource) {
      next();
      return;
    }

    // Unlike the advertised URLs above, the request urls built in this file keep
    // new URL(): only their pathname is read, matched against the paths mounted
    // here, which never carry the base path (the proxy strips /api first). With
    // it kept they would stop matching, and the OAuth middleware would let
    // /mcp-oauth past the token check. SSE is the exception: it puts the base
    // path on both its url and the paths it matches (ssePrefix below)
    const url = new URL('/.well-known/oauth-protected-resource', process.env.NEXT_PUBLIC_BACKEND_URL);
    await resource.middleware(req, res, url);
  });

  app.use('/.well-known/oauth-authorization-server', async (req: Request, res: Response, next: () => void) => {
    const server = authorizationServers[req.path];
    if (!server) {
      next();
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.writeHead(204);
      res.end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'max-age=3600');
    res.json(authorizationServerMetadata(server));
  });

  app.use('/.well-known/openid-configuration', async (req: Request, res: Response, next: () => void) => {
    const server = authorizationServers[req.path];
    // the root issuer is HubSpot's, which never gets email claims
    if (!server || !enableOidcEmailClaims || req.path === '/') {
      next();
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.writeHead(204);
      res.end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'max-age=3600');
    res.json({
      ...authorizationServerMetadata(server),
      subject_types_supported: ['public'],
      claims_supported: ['sub', 'email', 'email_verified'],
    });
  });

  app.use(Object.keys(oauthResources), async (req: Request, res: Response, next: () => void) => {
    // Skip if this is the /mcp/:id route
    if (req.path !== '/' && req.path !== '') {
      next();
      return;
    }

    // baseUrl is the mount path that matched, e.g. /mcp-oauth-claude
    const { middleware, mcpServer } = oauthResources[req.baseUrl];
    const url = new URL(req.baseUrl, process.env.NEXT_PUBLIC_BACKEND_URL);

    const result = await middleware(req, res, url);
    if (!result.proceed) return;

    const token = result.tokenValidation?.subject;
    const auth = await resolveAuth(token!);
    if (!auth) {
      res.status(401).json({ error: 'invalid_token', error_description: 'Could not resolve organization' });
      return;
    }

    endListenStream(req, res);
    fixAcceptHeader(req);
    await runWithContext({ requestId: token!, auth }, async () => {
      await mcpServer.startHTTP({
        url: url,
        httpPath: url.pathname,
        options: {
          serverless: true,
        },
        req,
        res,
      });
    });
  });

  app.use('/mcp', async (req: Request, res: Response, next: () => void) => {
    // Skip if this is the /mcp/:id route
    if (req.path !== '/' && req.path !== '') {
      next();
      return;
    }

    // @ts-ignore
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Expose-Headers', '*');

    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }

    const token = extractMcpToken(req.headers.authorization);
    if (!token) {
      res.status(401).send('Missing Authorization header');
      return;
    }

    // @ts-ignore
    req.auth = await resolveAuth(token);
    // @ts-ignore
    if (!req.auth) {
      res
        .status(401)
        .send(
          await refusal(
            token,
            'Invalid API Key or OAuth token, or no active subscription'
          )
        );
      return;
    }

    const url = new URL('/mcp', process.env.NEXT_PUBLIC_BACKEND_URL);

    endListenStream(req, res);
    fixAcceptHeader(req);
    // @ts-ignore
    await runWithContext({ requestId: token, auth: req.auth }, async () => {
      await server.startHTTP({
        url,
        httpPath: url.pathname,
        options: {
          serverless: true,
        },
        req,
        res,
      });
    });
  });

  app.use('/mcp/:id', async (req: Request, res: Response) => {
    // @ts-ignore
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Expose-Headers', '*');

    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }

    // @ts-ignore
    req.auth = await resolveAuth(req.params.id);
    // @ts-ignore
    if (!req.auth) {
      res.status(400).send('Invalid API Key or no active subscription');
      return;
    }

    const url = new URL(
      `/mcp/${req.params.id}`,
      process.env.NEXT_PUBLIC_BACKEND_URL
    );

    endListenStream(req, res);
    fixAcceptHeader(req);
    await runWithContext(
      // @ts-ignore
      { requestId: req.params.id, auth: req.auth },
      async () => {
        await server.startHTTP({
          url,
          httpPath: url.pathname,
          options: {
            serverless: true,
          },
          req,
          res,
        });
      }
    );
  });

  // An MCPServer holds one SSE transport, so each stream keeps its own server
  // and the POSTs of that session must reach it; a fresh server per request
  // answered every message with 503. Keyed by the transport's sessionId,
  // which the endpoint event hands the client.
  const sseSessions = new Map<string, { id: string; server: MCPServer }>();
  // The endpoint event is a path on the client's origin, so a backend served
  // under a path (https://host/api, no override) needs that path in front of
  // /message. Empty in production, where the base is https://api.postqueen.ai
  const ssePrefix = new URL(mcpBackendUrl).pathname.replace(/\/+$/, '');

  app.use(['/sse/:id', '/message/:id'], async (req: Request, res: Response) => {
    // @ts-ignore
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Expose-Headers', '*');
    // nginx buffers proxied responses by default, which holds the events of
    // an SSE stream back until the buffer fills, so the client never sees the
    // reply to its first request. The container's nginx is one such proxy.
    res.setHeader('X-Accel-Buffering', 'no');

    if (req.method === 'OPTIONS') {
      res.sendStatus(200);
      return;
    }

    // @ts-ignore
    req.auth = await resolveAuth(req.params.id);
    // @ts-ignore
    if (!req.auth) {
      res.status(400).send('Invalid API Key or no active subscription');
      return;
    }

    const url = new URL(
      `${ssePrefix}${req.originalUrl}`,
      process.env.NEXT_PUBLIC_BACKEND_URL
    );
    const ssePath = `${ssePrefix}/sse/${req.params.id}`;
    const messagePath = `${ssePrefix}/message/${req.params.id}`;

    let sseServer: MCPServer;
    if (url.pathname === messagePath) {
      const session = sseSessions.get(String(req.query.sessionId));
      if (!session || session.id !== req.params.id) {
        res.status(404).send('Unknown SSE session');
        return;
      }
      sseServer = session.server;
    } else {
      sseServer = new MCPServer(serverConfig);
    }

    await runWithContext(
      // @ts-ignore
      { requestId: req.params.id, auth: req.auth },
      async () => {
        await sseServer.startSSE({
          url,
          ssePath,
          messagePath,
          req,
          res,
        });
      }
    );

    // A new stream is connected by now and has its sessionId. A client gone
    // before that (while resolveAuth ran) already fired 'close', so it is
    // never added
    const sessionId = sseServer.getSseTransport()?.sessionId;
    if (url.pathname === ssePath && sessionId && !res.destroyed) {
      sseSessions.set(sessionId, {
        id: String(req.params.id),
        server: sseServer,
      });
      res.on('close', () => sseSessions.delete(sessionId));
    }
  });
};
