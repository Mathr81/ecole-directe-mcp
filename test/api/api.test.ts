import { readdir, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_ROUTES } from '../../src/api/routes.js';
import { buildOpenApi } from '../../src/api/openapi.js';
import { AuthenticationRequiredError, EcoleDirecteApiError, SchoolUnavailableError } from '../../src/client/errors.js';
import { createSessionBox } from '../../src/client/sessionBox.js';
import type { DownloadResult, Session } from '../../src/client/types.js';
import { loadConfig } from '../../src/config.js';
import { writeSession } from '../../src/store/sessionStore.js';
import { startHttpServer, type StartHttpServerResult } from '../../src/transport/http.js';
import { FakeEcoleDirecteClient, makeSession } from '../fakes/FakeEcoleDirecteClient.js';
import { buildMultiUser, PerUserFake } from '../fakes/multiUserFake.js';

const TOKEN = 'jeton-api-0123456789';
let running: StartHttpServerResult | null = null;
let dir = '';

/** Every downloaded file has the same name, and its content is its id. */
class SameNameFake extends FakeEcoleDirecteClient {
  destinations: string[] = [];
  override async downloadDocument(_s: Session, fileId: string, _t: string, destinationDir: string): Promise<DownloadResult> {
    this.destinations.push(destinationDir);
    const path = join(destinationDir, 'Cours été.txt');
    await writeFile(path, `contenu ${fileId}`);
    return { path, filename: 'Cours été.txt', mimeType: 'text/plain', sizeBytes: 9 };
  }
}

async function start<F extends FakeEcoleDirecteClient>(fake: F, env: Record<string, string> = {}, session: Session | null = makeSession()): Promise<F> {
  const config = loadConfig(
    { MCP_AUTH_TOKEN: TOKEN, MCP_HTTP_HOST: '127.0.0.1', MCP_HTTP_PORT: '0', READ_ONLY: 'false', ...env },
    { readOnlyDefault: true },
  );
  running = await startHttpServer({ client: fake, sessionBox: createSessionBox(session, async () => {}), config });
  return fake;
}

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json: any;
}

function call(path: string, options: { method?: string; token?: string | null; body?: string } = {}): Promise<Reply> {
  const token = options.token === undefined ? TOKEN : options.token;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: running!.port,
        path,
        method: options.method ?? 'GET',
        agent: false,
        headers: {
          ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => {
          const isJson = String(res.headers['content-type']).includes('json');
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json: isJson ? JSON.parse(body) : null });
        });
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ed-api-test-'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await running?.close();
  running = null;
  await rm(dir, { recursive: true, force: true });
});

describe('API routes', () => {
  it.each([
    ['/status', 'getAuthStatus', []],
    ['/grades?schoolYear=2025-2026', 'getGrades', ['2025-2026']],
    ['/averages', 'getAverages', [undefined]],
    ['/homework?fromDate=2026-12-01&toDate=2026-12-05', 'getHomework', ['2026-12-01', '2026-12-05']],
    ['/timetable?fromDate=2026-12-01&toDate=2026-12-01', 'getTimetable', ['2026-12-01', '2026-12-01']],
    ['/school-life', 'getSchoolLife', []],
    ['/class-life', 'getClassLife', []],
    ['/timeline', 'getTimeline', []],
    ['/messages', 'getMessages', ['received', 20]],
    ['/messages?folder=sent&limit=5', 'getMessages', ['sent', 5]],
    ['/messages/42', 'getMessage', ['42']],
    ['/documents', 'getDocuments', [undefined]],
    ['/workspaces', 'getWorkspaces', []],
    ['/workspaces/7/files?folder=%5CCOURS', 'getWorkspaceFiles', [7, '\\COURS']],
  ] as const)('GET %s calls %s', async (path, method, args) => {
    const fake = await start(new FakeEcoleDirecteClient());
    const spy = vi.spyOn(fake, method);
    const reply = await call(`/api/v1${path}`);

    expect(reply.status).toBe(200);
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(spy.mock.calls[0].slice(1)).toEqual(args);
    expect(reply.json).toEqual(JSON.parse(JSON.stringify(await spy.mock.results[0].value)));
  });

  it('PATCH /homework/:id marks a homework done or not done', async () => {
    const fake = await start(new FakeEcoleDirecteClient());
    const spy = vi.spyOn(fake, 'markHomeworkDone');

    const reply = await call('/api/v1/homework/123', { method: 'PATCH', body: '{"done":false}' });

    expect(reply).toMatchObject({ status: 200, json: { id: '123', done: false } });
    expect(spy.mock.calls[0].slice(1)).toEqual(['123', false]);
  });

  it('refuses writes in read-only mode without calling École Directe', async () => {
    const fake = await start(new FakeEcoleDirecteClient(), { READ_ONLY: 'true' });
    const reply = await call('/api/v1/homework/123', { method: 'PATCH', body: '{"done":true}' });

    expect(reply).toMatchObject({ status: 403, json: { error: 'read_only' } });
    expect(fake.callCounts.markHomeworkDone).toBeUndefined();
  });

  it('sends the file itself, and concurrent files of the same name stay apart', async () => {
    const fake = await start(new SameNameFake());
    const ids = ['a', 'b', 'c'];
    const replies = await Promise.all(ids.map((id) => call(`/api/v1/documents/download?fileId=${id}&fileType=CLOUD&workspaceId=7`)));

    expect(replies.map((r) => r.body)).toEqual(ids.map((id) => `contenu ${id}`));
    expect(replies[0].headers['content-type']).toContain('text/plain');
    expect(replies[0].headers['content-disposition']).toBe("attachment; filename*=UTF-8''Cours%20%C3%A9t%C3%A9.txt");
    expect(replies[0].headers['cache-control']).toBe('no-store');
    expect(new Set(fake.destinations).size).toBe(3);
    await vi.waitFor(async () => {
      for (const destination of fake.destinations) await expect(readdir(destination)).rejects.toThrow('ENOENT');
    });
  });

  it('extracts the text of a document, and never leaks the server path', async () => {
    const fake = await start(new SameNameFake());
    const reply = await call('/api/v1/documents/text?fileId=a&fileType=CLOUD');

    expect(reply.json).toEqual({ filename: 'Cours été.txt', mimeType: 'text/plain', sizeBytes: 9, text: 'contenu a', textTruncated: false, textUnavailableReason: null });
    await expect(readdir(fake.destinations[0])).rejects.toThrow('ENOENT');
  });
});

describe('API errors', () => {
  it.each([
    ['/homework?fromDate=2026-12-01', 'toDate'],
    ['/homework?fromDate=2026-02-30&toDate=2026-03-01', 'inexistante'],
    ['/timetable?fromDate=2026-12-05&toDate=2026-12-01', 'postérieure'],
    ['/grades?schoolyear=2025-2026', 'schoolyear'],
    ['/messages?limit=500', 'limit'],
    ['/messages?limit=5&limit=6', 'limit'],
    ['/workspaces/abc/files', 'id'],
  ])('GET %s is a 400 that names the problem', async (path, expected) => {
    await start(new FakeEcoleDirecteClient());
    const reply = await call(`/api/v1${path}`);
    expect(reply).toMatchObject({ status: 400, json: { error: 'invalid_request' } });
    expect(reply.json.message).toContain(expected);
  });

  it.each([
    ['/homework/abc', '{"done":true}'],
    ['/homework/1', '{"done":"oui"}'],
    ['/homework/1', '{"done":'],
    ['/homework/1', undefined],
  ])('PATCH %s with body %s is a 400', async (path, body) => {
    const fake = await start(new FakeEcoleDirecteClient());
    expect(await call(`/api/v1${path}`, { method: 'PATCH', body })).toMatchObject({ status: 400, json: { error: 'invalid_request' } });
    expect(fake.callCounts.markHomeworkDone).toBeUndefined();
  });

  it.each([
    [new EcoleDirecteApiError(403, 'Accès refusé'), 502, { error: 'ecole_directe_error', code: 403, message: 'Accès refusé' }],
    [new SchoolUnavailableError(535, 'Maintenance'), 503, { error: 'school_unavailable', message: 'Maintenance' }],
    [new AuthenticationRequiredError('Reconnecte-toi'), 503, { error: 'session_required', message: 'Reconnecte-toi' }],
    [new Error('secret interne'), 500, { error: 'internal_error' }],
  ])('maps %s to %i', async (error, status, json) => {
    const fake = await start(new FakeEcoleDirecteClient());
    fake.queueFailure('getGrades', error);
    const reply = await call('/api/v1/grades');
    expect(reply.status).toBe(status);
    expect(reply.json).toEqual(json);
  });

  it('answers 503 without a session, except /status', async () => {
    await start(new FakeEcoleDirecteClient(), {}, null);
    expect(await call('/api/v1/grades')).toMatchObject({ status: 503, json: { error: 'session_required' } });
    expect(await call('/api/v1/status')).toMatchObject({ status: 200, json: { sessionExists: false } });
  });

  it('answers 404 on an unknown route', async () => {
    await start(new FakeEcoleDirecteClient());
    expect(await call('/api/v1/nope')).toMatchObject({ status: 404, json: { error: 'not_found' } });
  });
});

describe('API authentication', () => {
  it('requires the token', async () => {
    const fake = await start(new FakeEcoleDirecteClient());
    for (const token of [null, 'faux']) {
      expect(await call('/api/v1/grades', { token })).toMatchObject({ status: 401, json: { error: 'unauthorized' } });
    }
    expect(fake.callCounts.getGrades).toBeUndefined();
  });

  it('blocks an address after 20 wrong tokens, even with the right one', async () => {
    await start(new FakeEcoleDirecteClient());
    for (let i = 0; i < 20; i += 1) expect((await call('/api/v1/status', { token: `faux-${i}` })).status).toBe(401);
    expect(await call('/api/v1/status')).toMatchObject({ status: 429, json: { error: 'too_many_attempts' } });
  });

  it("acts as the owner, refuses connectors' OAuth tokens, and lands in the journal", async () => {
    const fake = new PerUserFake();
    await writeSession({ ...fake.sessionFor('moi') }, join(dir, 'session.json'));
    const { config, multiUser } = await buildMultiUser(
      {
        MCP_AUTH_TOKEN: TOKEN,
        MCP_HTTP_HOST: '127.0.0.1',
        MCP_HTTP_PORT: '0',
        MCP_PUBLIC_URL: 'https://ed.example.com/mcp',
        MCP_OAUTH_PASSPHRASE: 'p',
        MCP_OAUTH_STORE_PATH: join(dir, 'oauth.json'),
        SESSION_PATH: join(dir, 'session.json'),
      },
      fake,
    );
    running = await startHttpServer({ client: fake, sessionBox: createSessionBox(null, async () => {}), config }, { multiUser });
    const owner = (await multiUser.users.owner())!.userId;
    const { accessToken } = await multiUser.oauthStore.issueTokens({ clientId: 'c', scopes: ['ecoledirecte:read'], userId: owner }, 3_600_000, 3_600_000);

    expect((await call('/api/v1/grades')).json[0].label).toBe('moi');
    expect((await call('/api/v1/grades', { token: accessToken })).status).toBe(401);
    expect(multiUser.activity.events()).toMatchObject([{ type: 'tool', userId: owner, tool: 'get_grades', ok: true }]);
    expect((await call('/api/docs', { token: null })).body).toContain('https://ed.example.com/api/v1');

    await multiUser.removeUser(owner);
    expect(await call('/api/v1/grades')).toMatchObject({ status: 503, json: { error: 'session_required' } });
    expect(await call('/api/v1/status')).toMatchObject({ status: 200, json: { sessionExists: false } });
  });
});

describe('API documentation', () => {
  it('every example response matches its schema', () => {
    for (const route of API_ROUTES) {
      if (route.response !== 'file') expect(route.response.safeParse(route.exampleResponse).error, route.path).toBeUndefined();
    }
  });

  it('serves the page and the OpenAPI document without a token, covering every route', async () => {
    await start(new FakeEcoleDirecteClient());
    const docs = await call('/api/docs', { token: null });
    const openapi = await call('/api/openapi.json', { token: null });

    expect(docs.status).toBe(200);
    expect(docs.body).not.toContain(TOKEN);
    expect((await call('/static/app.css', { token: null })).status).toBe(200);
    expect(openapi.json).toEqual(JSON.parse(JSON.stringify(buildOpenApi())));
    for (const route of API_ROUTES) {
      const path = route.path.replace(/:(\w+)/g, '{$1}');
      expect(docs.body).toContain(path);
      expect(openapi.json.paths[path][route.method].summary).toBe(route.summary);
    }
  });

  it('describes parameters, body and responses', () => {
    const { paths } = JSON.parse(JSON.stringify(buildOpenApi()));
    expect(paths['/messages'].get.parameters).toContainEqual(
      expect.objectContaining({ name: 'limit', in: 'query', required: false, schema: expect.objectContaining({ type: 'integer', maximum: 100, default: 20 }) }),
    );
    expect(paths['/homework/{id}'].patch.parameters).toEqual([expect.objectContaining({ name: 'id', in: 'path', required: true })]);
    expect(paths['/homework/{id}'].patch.requestBody.content['application/json'].schema.required).toEqual(['done']);
    expect(paths['/grades'].get.responses['200'].content['application/json'].schema.items.properties.value.type).toEqual(['number', 'null']);
  });
});
