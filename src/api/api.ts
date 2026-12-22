/**
 * /api: the same data as the MCP tools, as a plain REST API for scripts.
 *
 * Only MCP_AUTH_TOKEN opens it, and it always acts on the owner's account:
 * tokens issued to MCP connectors are refused. There is no Host check as on
 * /mcp: a DNS-rebinding page has no way to know the token.
 */
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { AuthenticationRequiredError, EcoleDirecteApiError, SchoolUnavailableError } from '../client/errors.js';
import type { ToolContext } from '../mcp/server.js';
import { isAuthorized } from '../transport/httpAuth.js';
import { RateLimiter } from '../transport/rateLimiter.js';
import { renderApiDocs } from './docsPage.js';
import { buildOpenApi } from './openapi.js';
import { API_ROUTES, type ApiRoute } from './routes.js';

export const API_PREFIX = '/api/v1';

export interface ApiOptions {
  authToken: string;
  readOnly: boolean;
  /** The owner's context; its session box is empty when there is no usable session. */
  context: () => Promise<ToolContext>;
  /** Origin shown in the docs, known once the port is bound. */
  origin: () => string;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

const french = z.locales.fr().localeError;

function parse(schema: z.ZodType | undefined, value: unknown): unknown {
  if (!schema) return undefined;
  const result = schema.safeParse(value, { error: french });
  if (result.success) return result.data;
  const message = result.error.issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')} : ${issue.message}` : issue.message))
    .join(' ');
  throw new ApiError(400, 'invalid_request', message);
}

/** Null for a bug on our side: the app's own handler logs it and answers 500. */
function toApiError(error: unknown): ApiError | null {
  if (error instanceof ApiError) return error;
  if (error instanceof AuthenticationRequiredError) return new ApiError(503, 'session_required', error.message);
  if (error instanceof SchoolUnavailableError) return new ApiError(503, 'school_unavailable', error.message);
  if (error instanceof EcoleDirecteApiError) return new ApiError(502, 'ecole_directe_error', error.message, error.code);
  // express.json() and the router (malformed %-escape) tag what the caller got wrong.
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number' && status >= 400 && status < 500) return new ApiError(status, 'invalid_request', 'Requête illisible : vérifie le JSON et l\'URL.');
  return null;
}

async function run(route: ApiRoute, options: ApiOptions, req: Request, res: Response): Promise<void> {
  if (route.method !== 'get' && options.readOnly) {
    throw new ApiError(403, 'read_only', 'Le serveur est en lecture seule (READ_ONLY=true).');
  }
  const input = { params: parse(route.params, req.params), query: parse(route.query ?? z.strictObject({}), req.query), body: parse(route.body, req.body) };
  const context = await options.context();
  const session = context.sessionBox.get();
  if (!session && route.path !== '/status') {
    throw new ApiError(503, 'session_required', 'Aucune session École Directe active : relance `ecoledirecte-mcp login`, puis redémarre le serveur.');
  }
  const started = Date.now();
  let ok = false;
  try {
    // Only /status runs without a session, and it does not use it.
    const result = await route.handle({ ...input, context, session: session!, res });
    if (route.response !== 'file') res.json(result);
    ok = true;
  } finally {
    context.onToolCall?.(route.tool, ok, Date.now() - started);
  }
}

export function mountApi(app: Express, options: ApiOptions): void {
  const openapi = buildOpenApi();
  app.get('/api/openapi.json', (_req, res) => {
    res.json(openapi);
  });
  app.get('/api/docs', (_req, res) => {
    res.set('Cache-Control', 'no-cache').type('html').send(renderApiDocs(`${options.origin()}${API_PREFIX}`));
  });

  const api = express.Router();
  const failures = new RateLimiter(20, 15 * 60 * 1000);

  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const ip = req.ip ?? '';
    // Before the token check: otherwise a blocked address could keep guessing.
    if (failures.blocked(ip)) throw new ApiError(429, 'too_many_attempts', 'Trop de jetons refusés depuis cette adresse, réessaie dans 15 minutes.');
    if (!isAuthorized(req.headers.authorization, options.authToken)) {
      failures.hit(ip);
      throw new ApiError(401, 'unauthorized', 'Jeton absent ou incorrect : envoie `Authorization: Bearer <MCP_AUTH_TOKEN>`.');
    }
    next();
  });
  api.use(express.json({ limit: '16kb' }));

  for (const route of API_ROUTES) {
    api[route.method](route.path, (req, res, next) => {
      run(route, options, req, res).catch(next);
    });
  }

  api.use(() => {
    throw new ApiError(404, 'not_found', 'Route inconnue, voir /api/docs.');
  });

  api.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      // The client hung up mid-download: nobody is left to answer.
      res.destroy();
      return;
    }
    const known = toApiError(error);
    if (!known) {
      next(error);
      return;
    }
    res.status(known.status).json({ error: known.error, message: known.message, ...(known.code === undefined ? {} : { code: known.code }) });
  });

  app.use(API_PREFIX, api);
}
