/**
 * HTTP transport.
 *
 * Two deployments share this code:
 *
 *  - **Tailnet**: reached from the user's own machines, authenticated by a
 *    fixed `MCP_AUTH_TOKEN`, published only on the Tailscale address.
 *  - **Public**: reached by Anthropic's servers so the endpoint can be added
 *    as a Claude.ai custom connector, authenticated by OAuth. A custom
 *    connector is fetched by Anthropic's infrastructure rather than by the
 *    user's device, so a tailnet-only address can never serve that case.
 *
 * Either credential is accepted when both are configured; at least one must
 * be, or the server refuses to start.
 */
import type { Server } from 'node:http';
import { join } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { buildServer, type ToolContext } from '../mcp/server.js';
import { EcoleDirecteOAuthProvider, LOGIN_PATH, SUPPORTED_SCOPES, TWO_FACTOR_PATH } from '../oauth/provider.js';
import { MISSING_KEY_MESSAGE, type MultiUser } from '../users/multiUser.js';
import type { UserRuntime } from '../users/userRuntimes.js';
import { mountAdmin } from '../admin/admin.js';
import { mountApi } from '../api/api.js';
import { createSessionBox } from '../client/sessionBox.js';
import { renderLanding } from '../ui/landing.js';
import { PUBLIC_DIR, STATIC_PREFIX } from '../ui/html.js';
import { isAuthorized } from './httpAuth.js';
import { DOWNLOAD_PATH_PREFIX, DownloadLinks, sendDownload } from './downloadLinks.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { HealthState, SessionMonitor } from '../health/sessionMonitor.js';

export const MCP_PATH = '/mcp';
export const HEALTH_PATH = '/health';

export interface StartHttpServerResult {
  server: Server;
  /** The port actually bound — useful when the configured port is 0 (tests). */
  port: number;
  close(): Promise<void>;
}

async function handleMcp(
  context: ToolContext,
  allowedHosts: string[],
  req: Request,
  res: Response,
): Promise<void> {
  // Stateless: a fresh server and transport per request. There is no
  // server-to-client push to keep alive, and per-request instances avoid
  // request-id collisions between concurrent callers.
  const server = buildServer(context);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    enableDnsRebindingProtection: true,
    allowedHosts,
  });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

export interface StartHttpServerOptions {
  /** Last result of the periodic session check; without one, /health reports `unknown`. */
  monitor?: Pick<SessionMonitor, 'state'>;
  /** Required when OAuth is enabled: OAuth means multi-user. */
  multiUser?: MultiUser;
}

const UNKNOWN_HEALTH: HealthState = { status: 'unknown', reason: null, since: null, checkedAt: null };

export async function startHttpServer(
  context: ToolContext,
  options: StartHttpServerOptions = {},
): Promise<StartHttpServerResult> {
  const { host, port, authToken } = context.config.http;
  const oauth = context.config.oauth;

  if (oauth.enabled && !options.multiUser) throw new Error(MISSING_KEY_MESSAGE);
  if (!authToken && !oauth.enabled) {
    throw new Error(
      "Le transport HTTP n'a aucun moyen d'authentifier ses appelants. Définis MCP_AUTH_TOKEN " +
        '(`openssl rand -hex 32`) pour un accès par jeton fixe, et/ou MCP_PUBLIC_URL + ' +
        'MCP_OAUTH_PASSPHRASE pour OAuth (connecteur Claude.ai).',
    );
  }

  const app = express();
  // Exactly one hop — Nginx Proxy Manager. `true` would trust any
  // X-Forwarded-For a caller sends, which lets anyone spoof their address and
  // walk straight past the rate limiting the SDK's auth router applies to
  // /authorize, /token and /register.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Health check: unauthenticated on purpose, so infrastructure can probe it,
  // and therefore deliberately uninformative — whether the session works and
  // a coarse reason when it does not, nothing that identifies the account or
  // its data. A broken session answers 503, which is what the Docker
  // healthcheck and Uptime Kuma/Gatus alert on.
  app.get(HEALTH_PATH, (_req, res, next) => {
    const reply = async () => {
      const session = options.monitor?.state() ?? UNKNOWN_HEALTH;
      const failing = session.status === 'failing';
      // Multi-user: the owner's session, the one the periodic check watches.
      const sessionExists = options.multiUser
        ? Boolean((await options.multiUser.users.owner())?.session)
        : context.sessionBox.get() !== null;
      res.status(failing ? 503 : 200).json({ status: failing ? 'failing' : 'ok', sessionExists, session });
    };
    reply().catch(next);
  });

  // Created once the port is bound, since the tailnet base URL depends on it.
  let downloadLinks: DownloadLinks | undefined;

  // Unauthenticated by design: a browser cannot send the MCP bearer token, so
  // the unguessable, expiring token in the URL is the credential. The path
  // served is the one the server itself recorded — never taken from the request.
  app.get(`${DOWNLOAD_PATH_PREFIX}:token`, (req, res, next) => {
    const file = downloadLinks?.resolve(req.params.token);
    if (!file) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    sendDownload(res, file).catch((error) => {
      if (!res.headersSent) next(error);
    });
  });

  // Stylesheet, script and fonts of the web pages; nothing else lives in public/.
  app.use(STATIC_PREFIX, express.static(PUBLIC_DIR, { index: false, maxAge: '1d', fallthrough: true }));

  let oauthGuard: ReturnType<typeof requireBearerAuth> | undefined;
  let resourceMetadataUrl = '';

  if (oauth.enabled && options.multiUser) {
    const resourceUrl = new URL(oauth.publicUrl);
    const issuerUrl = new URL(resourceUrl.origin);
    const provider = new EcoleDirecteOAuthProvider({
      multiUser: options.multiUser,
      resourceUrl: oauth.publicUrl,
      adminUrl: new URL('/admin', resourceUrl.origin).href,
    });

    const landing = renderLanding({ mcpUrl: oauth.publicUrl, readOnly: context.config.readOnly });
    app.get('/', (_req, res) => {
      res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', 'no-cache').send(landing);
    });

    mountAdmin(app, {
      multiUser: options.multiUser,
      passphrase: oauth.passphrase,
      secureCookie: resourceUrl.protocol === 'https:',
      readOnly: context.config.readOnly,
      health: options.monitor ? () => options.monitor!.state() : undefined,
    });

    const form = express.urlencoded({ extended: false, limit: '16kb' });
    app.post(LOGIN_PATH, form, (req, res, next) => {
      const body = req.body as { pending?: string; username?: string; password?: string };
      provider
        .handleLogin(res, {
          pending: String(body.pending ?? ''),
          username: String(body.username ?? ''),
          password: String(body.password ?? ''),
          ip: req.ip ?? '',
        })
        .catch(next);
    });
    app.post(TWO_FACTOR_PATH, form, (req, res, next) => {
      const body = req.body as { pending?: string; answer?: string };
      provider
        .handleTwoFactor(res, { pending: String(body.pending ?? ''), answer: String(body.answer ?? ''), ip: req.ip ?? '' })
        .catch(next);
    });

    // Must be mounted at the application root: it owns /authorize, /token,
    // /register, /revoke and the /.well-known metadata documents.
    app.use(
      mcpAuthRouter({
        provider,
        issuerUrl,
        resourceServerUrl: resourceUrl,
        scopesSupported: SUPPORTED_SCOPES,
        resourceName: 'École Directe MCP',
      }),
    );

    resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl);
    oauthGuard = requireBearerAuth({
      verifier: provider,
      // Points Claude at the protected resource metadata from the 401, which
      // is the handshake that tells it where the authorization server is.
      resourceMetadataUrl,
    });
  }

  function authenticate(req: Request, res: Response, next: NextFunction): void {
    // The fixed token short-circuits; anything else falls through to OAuth so
    // Claude still receives a spec-shaped 401 with WWW-Authenticate.
    if (authToken && isAuthorized(req.headers.authorization, authToken)) {
      res.locals.fixedToken = true;
      next();
      return;
    }
    if (oauthGuard) {
      oauthGuard(req, res, next);
      return;
    }
    // No hint about why: a caller either has the token or does not.
    res.status(401).json({ error: 'unauthorized' });
  }

  // Filled in for real once the port is bound: with port 0 the derived
  // `host:0` entry would reject every request.
  let allowedHosts = context.config.http.allowedHosts;

  /**
   * Multi-user: the context of the user the credential belongs to. The fixed
   * token and tokens issued before multi-user mode (no userId) are the owner's.
   */
  async function userContext(req: Request, res: Response): Promise<ToolContext | null> {
    const multiUser = options.multiUser as MultiUser;
    const tokenUserId = (req as Request & { auth?: AuthInfo }).auth?.extra?.userId;
    const userId =
      typeof tokenUserId === 'string' && !res.locals.fixedToken ? tokenUserId : (await multiUser.users.owner())?.userId;
    const runtime = userId ? await multiUser.runtimes.get(userId) : null;
    if (!runtime) {
      // Pending, rejected or removed: the token must stop working for good.
      if (typeof tokenUserId === 'string') await multiUser.oauthStore.revokeUser(tokenUserId);
      res
        .status(401)
        .set('WWW-Authenticate', `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"`)
        .json({ error: 'invalid_token' });
      return null;
    }
    return runtimeContext(multiUser, runtime);
  }

  function runtimeContext(multiUser: MultiUser, runtime: UserRuntime): ToolContext {
    return {
      ...context,
      client: runtime.client,
      sessionBox: runtime.sessionBox,
      config: { ...context.config, downloadDir: join(context.config.downloadDir, runtime.userId) },
      downloadLinks,
      onToolCall: (tool, ok, ms) => void multiUser.activity.record({ type: 'tool', userId: runtime.userId, tool, ok, ms }),
    };
  }

  app.all(MCP_PATH, express.json({ limit: '4mb' }), authenticate, (req, res, next) => {
    const run = async () => {
      const toolContext = options.multiUser ? await userContext(req, res) : { ...context, downloadLinks };
      if (toolContext) await handleMcp(toolContext, allowedHosts, req, res);
    };
    run().catch(next);
  });

  /** The API is the owner's alone; without a usable owner, it reports a missing session. */
  async function ownerContext(): Promise<ToolContext> {
    const { multiUser } = options;
    if (!multiUser) return context;
    const owner = await multiUser.users.owner();
    const runtime = owner ? await multiUser.runtimes.get(owner.userId) : null;
    return runtime ? runtimeContext(multiUser, runtime) : { ...context, sessionBox: createSessionBox(null, async () => {}) };
  }

  let publicOrigin = '';
  if (authToken) {
    mountApi(app, { authToken, readOnly: context.config.readOnly, context: ownerContext, origin: () => publicOrigin });
  }

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
    // stderr only — stdout is not a protocol channel here, but keeping the
    // habit means the same code is safe if it is ever reused under stdio.
    console.error('Erreur pendant le traitement d\'une requête HTTP :', error);
    if (!res.headersSent) res.status(500).json({ error: 'internal_error' });
  });

  const server = await new Promise<Server>((resolve, reject) => {
    const listening = app.listen(port, host, () => {
      listening.removeListener('error', reject);
      resolve(listening);
    });
    listening.once('error', reject);
  });

  const address = server.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : port;
  if (port === 0) {
    allowedHosts = allowedHosts.map((entry) => (entry === `${host}:0` ? `${host}:${boundPort}` : entry));
  }
  // The public origin when there is one — reachable from anywhere, tailnet
  // included — otherwise the first address clients are allowed to use.
  publicOrigin = oauth.publicUrl ? new URL(oauth.publicUrl).origin : `http://${allowedHosts[0]}`;
  downloadLinks = new DownloadLinks(publicOrigin);

  return {
    server,
    port: boundPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections?.();
      }),
  };
}
