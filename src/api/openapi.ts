/** The OpenAPI 3.1 document, generated from the route table. */
import { z } from 'zod';
import { API_ROUTES, type ApiRoute } from './routes.js';

export interface JsonSchema {
  type?: string | string[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  oneOf?: JsonSchema[];
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  [key: string]: unknown;
}

export interface ErrorDoc {
  status: number;
  error: string;
  when: string;
}

export const API_ERRORS: ErrorDoc[] = [
  { status: 400, error: 'invalid_request', when: 'Paramètre manquant, invalide ou inconnu, ou JSON mal formé. `message` dit lequel.' },
  { status: 401, error: 'unauthorized', when: 'Jeton absent ou incorrect.' },
  { status: 403, error: 'read_only', when: 'Écriture alors que le serveur est en lecture seule.' },
  { status: 404, error: 'not_found', when: "Route inconnue. Un identifiant inconnu donne plutôt un 502 : c'est École Directe qui le refuse." },
  { status: 429, error: 'too_many_attempts', when: '20 jetons refusés en 15 minutes depuis la même adresse.' },
  { status: 500, error: 'internal_error', when: 'Erreur imprévue du serveur, détaillée dans ses logs.' },
  { status: 502, error: 'ecole_directe_error', when: 'École Directe a refusé la demande. `code` est son code, `message` son explication.' },
  { status: 503, error: 'session_required', when: 'La session École Directe est à refaire : inutile de réessayer avant.' },
  { status: 503, error: 'school_unavailable', when: 'École Directe est en maintenance : réessaie plus tard.' },
];

export const openApiPath = (route: ApiRoute) => route.path.replace(/:(\w+)/g, '{$1}');

/** Errors this route can answer. */
export function routeErrors(route: ApiRoute): ErrorDoc[] {
  return API_ERRORS.filter(({ status }) => status !== 404 && (status !== 403 || route.method !== 'get'));
}

export function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io }) as JsonSchema;
  return rest;
}

export interface ParameterDoc {
  name: string;
  in: 'path' | 'query';
  required: boolean;
  description: string;
  schema: JsonSchema;
}

export function routeParameters(route: ApiRoute): ParameterDoc[] {
  const list = (schema: z.ZodType | undefined, where: 'path' | 'query'): ParameterDoc[] => {
    if (!schema) return [];
    const { properties = {}, required = [] } = jsonSchema(schema, 'input');
    return Object.entries(properties).map(([name, { description = '', ...rest }]) => ({
      name,
      in: where,
      required: required.includes(name),
      description,
      schema: rest,
    }));
  };
  return [...list(route.params, 'path'), ...list(route.query, 'query')];
}

function operation(route: ApiRoute) {
  const known = routeErrors(route);
  // One entry per status: 503 covers two errors.
  const errors = [...new Set(known.map(({ status }) => status))].map((status) => [
    String(status),
    {
      description: known.filter((doc) => doc.status === status).map(({ error, when }) => `\`${error}\` : ${when}`).join('\n\n'),
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
    },
  ]);
  return {
    // Two routes share the download_document tool, so the id comes from the path.
    operationId: `${route.method}${route.path.replace(/:?(\w+)/g, (_m, word: string) => word[0].toUpperCase() + word.slice(1)).replace(/[/-]/g, '')}`,
    tags: [route.group],
    summary: route.summary,
    description: route.description,
    parameters: routeParameters(route),
    ...(route.body
      ? { requestBody: { required: true, content: { 'application/json': { schema: jsonSchema(route.body, 'input'), example: route.example.body } } } }
      : {}),
    responses: {
      '200': {
        description: 'Succès',
        content:
          route.response === 'file'
            ? { '*/*': { schema: { type: 'string', format: 'binary' } } }
            : { 'application/json': { schema: jsonSchema(route.response, 'output'), example: route.exampleResponse } },
      },
      ...Object.fromEntries(errors),
    },
  };
}

export function buildOpenApi() {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of API_ROUTES) (paths[openApiPath(route)] ??= {})[route.method] = operation(route);
  return {
    openapi: '3.1.0',
    info: {
      title: 'École Directe MCP : API REST',
      version: '1.0.0',
      description: 'Lit les données École Directe du propriétaire du serveur, et coche ses devoirs. Documentation : /api/docs.',
    },
    // Relative to the document, so it works on the tailnet and on the public domain alike.
    servers: [{ url: '/api/v1' }],
    security: [{ token: [] }],
    paths,
    components: {
      securitySchemes: { token: { type: 'http', scheme: 'bearer', description: 'MCP_AUTH_TOKEN du serveur' } },
      schemas: {
        Error: {
          type: 'object',
          properties: {
            error: { type: 'string', enum: API_ERRORS.map(({ error }) => error), description: 'Code stable, à tester dans un script' },
            message: { type: 'string', description: 'Explication en français, absente sur une erreur 500' },
            code: { type: 'integer', description: "Code d'École Directe, sur une erreur 502" },
          },
          required: ['error'],
        },
      },
    },
  };
}
