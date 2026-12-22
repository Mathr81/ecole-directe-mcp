/**
 * The API's route table. Everything comes from it: the Express handlers
 * (api.ts), the OpenAPI document (openapi.ts) and the docs page (docsPage.ts),
 * so a route cannot exist without being documented.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Response } from 'express';
import { z } from 'zod';
import { extractText } from '../client/extractText.js';
import type { DownloadResult, Session } from '../client/types.js';
import { isoDate } from '../mcp/dateRange.js';
import { schoolYear } from '../mcp/schoolYear.js';
import type { ToolContext } from '../mcp/server.js';
import { sendDownload } from '../transport/downloadLinks.js';
import * as schemas from './schemas.js';

interface RouteInput<P, Q, B> {
  context: ToolContext;
  session: Session;
  params: P;
  query: Q;
  body: B;
  res: Response;
}

interface RouteDefinition<P extends z.ZodType, Q extends z.ZodType, B extends z.ZodType, R extends z.ZodType> {
  method: 'get' | 'patch';
  /** Relative to /api/v1, Express style. */
  path: string;
  group: 'Compte' | 'Scolarité' | 'Messagerie' | 'Documents';
  /** The equivalent MCP tool: the name the admin journal shows. */
  tool: string;
  summary: string;
  description: string;
  params?: P;
  query?: Q;
  body?: B;
  /** 'file': the handler sends the file itself. */
  response: R | 'file';
  /** Fills the examples of the docs. */
  example: { params?: Record<string, string>; query?: Record<string, string>; body?: z.input<B> };
  exampleResponse?: z.output<R>;
  handle(input: RouteInput<z.output<P>, z.output<Q>, z.output<B>>): Promise<unknown>;
}

export type ApiRoute = RouteDefinition<z.ZodType, z.ZodType, z.ZodType, z.ZodType>;

/** Checks each definition against its own schemas, then forgets their types. */
function route<R extends z.ZodType, P extends z.ZodType = z.ZodType, Q extends z.ZodType = z.ZodType, B extends z.ZodType = z.ZodType>(
  definition: RouteDefinition<P, Q, B, R>,
): ApiRoute {
  return definition as unknown as ApiRoute;
}

// Strict objects: a misspelt parameter is an error, not a silently ignored filter.
const yearQuery = z.strictObject({
  schoolYear: schoolYear.describe("Année scolaire, AAAA-AAAA. Par défaut, l'année en cours."),
});

const rangeQuery = z
  .strictObject({
    fromDate: isoDate('Premier jour, AAAA-MM-JJ'),
    toDate: isoDate('Dernier jour inclus, AAAA-MM-JJ'),
  })
  .refine(({ fromDate, toDate }) => fromDate <= toDate, 'fromDate est postérieure à toDate : la période est vide.');

const fileQuery = z.strictObject({
  fileId: z.string().min(1).describe('Identifiant du fichier'),
  fileType: z
    .string()
    .min(1)
    .describe('`PIECE_JOINTE` (message), `FICHIER_CDT` (cahier de textes), `CLOUD` (espace de travail), ou le `fileType` donné par `/documents`'),
  schoolYear: schoolYear.describe("Année d'un document archivé, telle que donnée par `/documents`"),
  workspaceId: z.coerce.number().int().positive().optional().describe("Obligatoire pour un fichier d'espace de travail : l'`id` de l'espace"),
});

/** A folder of its own per request: two files with the same name must not overwrite each other. */
async function withDownload<T>(
  context: ToolContext,
  session: Session,
  { fileId, fileType, schoolYear: year, workspaceId }: z.output<typeof fileQuery>,
  use: (file: DownloadResult) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'ed-api-'));
  try {
    return await use(await context.client.downloadDocument(session, fileId, fileType, dir, year, workspaceId));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const RANGE_EXAMPLE = { fromDate: '2026-12-14', toDate: '2026-12-18' };
const FILE_EXAMPLE = { fileId: '48213', fileType: 'FICHIER_CDT' };

export const API_ROUTES: ApiRoute[] = [
  route({
    method: 'get',
    path: '/status',
    group: 'Compte',
    tool: 'get_auth_status',
    summary: 'État de la session',
    description: "Dit si une session École Directe est enregistrée. Répond même sans session, et n'appelle pas École Directe.",
    response: schemas.authStatus,
    example: {},
    exampleResponse: { sessionExists: true, username: 'jdupont', lastRefreshAt: '2026-12-14T07:12:40.000Z', lastErrorCode: null },
    handle: ({ context }) => context.client.getAuthStatus(context.sessionBox.get()),
  }),
  route({
    method: 'get',
    path: '/grades',
    group: 'Scolarité',
    tool: 'get_grades',
    summary: 'Notes',
    description: "Toutes les notes d'une année scolaire.",
    query: yearQuery,
    response: schemas.grades,
    example: {},
    exampleResponse: [
      {
        id: '90412', subject: 'MATHEMATIQUES', subjectCode: 'MATHS', period: '1er Semestre', periodCode: 'A001',
        type: 'Devoir sur table', label: 'Suites et limites', value: 15.5, status: null, significant: true, scale: 20,
        date: '2026-12-04', coefficient: 2, classAverage: 11.8, classMin: 4, classMax: 18,
      },
    ],
    handle: ({ context, session, query }) => context.client.getGrades(session, query.schoolYear),
  }),
  route({
    method: 'get',
    path: '/averages',
    group: 'Scolarité',
    tool: 'get_averages',
    summary: 'Moyennes',
    description:
      'Moyennes par période, par matière et générale, sur 20. Elles sont calculées à partir des notes. ' +
      'Les chiffres officiels s\'y ajoutent une fois la période close.',
    query: yearQuery,
    response: schemas.averages,
    example: {},
    exampleResponse: [
      {
        code: 'A001', label: '1er Semestre', start: '2026-09-01', end: '2027-01-22', closed: false, annual: false, overall: 14.62, officialOverall: null,
        subjects: [{ code: 'MATHS', subject: 'MATHEMATIQUES', coefficient: 1, average: 15.1, classAverageEstimate: 11.9, gradeCount: 4, officialAverage: null }],
      },
    ],
    handle: ({ context, session, query }) => context.client.getAverages(session, query.schoolYear),
  }),
  route({
    method: 'get',
    path: '/homework',
    group: 'Scolarité',
    tool: 'get_homework',
    summary: 'Devoirs et contenu des séances',
    description: 'Cahier de textes entre deux dates. École Directe ne couvre que les jours où il a quelque chose à afficher.',
    query: rangeQuery,
    response: schemas.homework,
    example: { query: RANGE_EXAMPLE },
    exampleResponse: {
      homework: [
        {
          id: '51877', subject: 'ANGLAIS', teacher: 'Mme MARTIN', dueDate: '2026-12-15', givenOn: '2026-12-08', description: 'Vocabulaire, unité 4',
          done: false, isTest: true, lessonContent: null, attachments: [{ id: '48213', filename: 'unit4.pdf', fileType: 'FICHIER_CDT', sizeBytes: 182044 }],
        },
      ],
      lessons: [{ date: '2026-12-14', subject: 'PHILOSOPHIE', teacher: 'M. DURAND', content: 'La liberté : introduction', attachments: [] }],
    },
    handle: ({ context, session, query }) => context.client.getHomework(session, query.fromDate, query.toDate),
  }),
  route({
    method: 'patch',
    path: '/homework/:id',
    group: 'Scolarité',
    tool: 'mark_homework_done',
    summary: 'Cocher ou décocher un devoir',
    description: 'La seule écriture de l\'API. Répond 403 si le serveur est en lecture seule (`READ_ONLY=true`).',
    params: z.object({ id: z.string().regex(/^\d+$/, 'Identifiant numérique attendu.').describe('`id` du devoir, donné par `/homework`') }),
    body: z.strictObject({ done: z.boolean().describe('`true` : fait, `false` : à faire') }),
    response: schemas.homeworkMark,
    example: { params: { id: '51877' }, body: { done: true } },
    exampleResponse: { id: '51877', done: true },
    handle: async ({ context, session, params, body }) => {
      await context.client.markHomeworkDone(session, params.id, body.done);
      return { id: params.id, done: body.done };
    },
  }),
  route({
    method: 'get',
    path: '/timetable',
    group: 'Scolarité',
    tool: 'get_timetable',
    summary: 'Emploi du temps',
    description: 'Cours entre deux dates, dans l\'ordre chronologique, cours annulés compris.',
    query: rangeQuery,
    response: schemas.timetable,
    example: { query: RANGE_EXAMPLE },
    exampleResponse: [
      { id: '7741', subject: 'MATHEMATIQUES', teacher: 'M. PETIT', room: 'B204', group: null, start: '2026-12-14 08:00', end: '2026-12-14 09:55', cancelled: false, modified: false },
    ],
    handle: ({ context, session, query }) => context.client.getTimetable(session, query.fromDate, query.toDate),
  }),
  route({
    method: 'get',
    path: '/school-life',
    group: 'Scolarité',
    tool: 'get_school_life',
    summary: 'Vie scolaire',
    description: 'Absences, retards, dispenses, sanctions et encouragements.',
    response: schemas.schoolLife,
    example: {},
    exampleResponse: [{ id: '3310', type: 'Retard', date: '2026-11-19', description: '10 minutes', justified: true }],
    handle: ({ context, session }) => context.client.getSchoolLife(session),
  }),
  route({
    method: 'get',
    path: '/class-life',
    group: 'Scolarité',
    tool: 'get_class_life',
    summary: 'Vie de la classe',
    description: 'Informations publiées pour la classe, et leurs commentaires.',
    response: schemas.classLife,
    example: {},
    exampleResponse: { className: 'Terminale G3', content: null, updatedAt: null, comments: [] },
    handle: ({ context, session }) => context.client.getClassLife(session),
  }),
  route({
    method: 'get',
    path: '/timeline',
    group: 'Scolarité',
    tool: 'get_timeline',
    summary: "Fil d'actualité",
    description: "Fil d'actualité de l'élève : notes, absences, documents…",
    response: schemas.timeline,
    example: {},
    exampleResponse: [{ id: null, date: '2026-12-04', type: 'Note', summary: 'Nouvelles évaluations' }],
    handle: ({ context, session }) => context.client.getTimeline(session),
  }),
  route({
    method: 'get',
    path: '/messages',
    group: 'Messagerie',
    tool: 'get_messages',
    summary: 'Liste des messages',
    description: "Messages d'un dossier, du plus récent au plus ancien, sans leur contenu.",
    query: z.strictObject({
      folder: schemas.folder.default('received').describe('Dossier : reçus, envoyés, brouillons ou archivés'),
      limit: z.coerce.number().int().min(1).max(100).default(20).describe('Nombre maximum de messages'),
    }),
    response: schemas.messages,
    example: { query: { folder: 'received', limit: '5' } },
    exampleResponse: [
      { id: '20655', folder: 'received', subject: 'Sortie au musée', correspondent: 'Mme Claire MARTIN', date: '2026-12-10 16:42:11', read: false, attachmentCount: 1 },
    ],
    handle: ({ context, session, query }) => context.client.getMessages(session, query.folder, query.limit),
  }),
  route({
    method: 'get',
    path: '/messages/:id',
    group: 'Messagerie',
    tool: 'read_message',
    summary: 'Lire un message',
    description: "Contenu d'un message et ses pièces jointes.",
    params: z.object({ id: z.string().describe('`id` du message, donné par `/messages`') }),
    response: schemas.message,
    example: { params: { id: '20655' } },
    exampleResponse: {
      id: '20655', folder: 'received', subject: 'Sortie au musée', correspondent: 'Mme Claire MARTIN', date: '2026-12-10 16:42:11', read: true, attachmentCount: 1,
      content: "Bonjour, voici l'autorisation à signer.", attachments: [{ id: '77120', filename: 'autorisation.pdf', type: 'PIECE_JOINTE' }],
    },
    handle: ({ context, session, params }) => context.client.getMessage(session, params.id),
  }),
  route({
    method: 'get',
    path: '/documents',
    group: 'Documents',
    tool: 'get_documents',
    summary: 'Liste des documents',
    description: 'Bulletins, certificats, factures et autres documents. Un bulletin n\'apparaît qu\'une fois la période close.',
    query: yearQuery,
    response: schemas.documents,
    example: { query: { schoolYear: '2025-2026' } },
    exampleResponse: [{ id: '6021', category: 'bulletin', label: 'Bulletin du 2nd Semestre', date: '2026-06-12', fileType: 'Note', schoolYear: '2025-2026' }],
    handle: ({ context, session, query }) => context.client.getDocuments(session, query.schoolYear),
  }),
  route({
    method: 'get',
    path: '/documents/download',
    group: 'Documents',
    tool: 'download_document',
    summary: 'Télécharger un fichier',
    description: "Renvoie le fichier lui-même : bulletin, pièce jointe ou fichier d'un espace de travail. Son nom est dans l'en-tête `Content-Disposition`.",
    query: fileQuery,
    response: 'file',
    example: { query: FILE_EXAMPLE },
    handle: ({ context, session, query, res }) => withDownload(context, session, query, (file) => sendDownload(res, file)),
  }),
  route({
    method: 'get',
    path: '/documents/text',
    group: 'Documents',
    tool: 'download_document',
    summary: "Texte d'un fichier",
    description: 'Même fichier, mais seulement son texte. Mêmes paramètres que le téléchargement.',
    query: fileQuery,
    response: schemas.documentText,
    example: { query: FILE_EXAMPLE },
    exampleResponse: { filename: 'unit4.pdf', mimeType: 'application/pdf', sizeBytes: 182044, text: 'Unit 4: vocabulary…', textTruncated: false, textUnavailableReason: null },
    handle: ({ context, session, query }) =>
      withDownload(context, session, query, async ({ path, filename, mimeType, sizeBytes }) => {
        const { text, truncated, unavailableReason } = await extractText(path, mimeType);
        return { filename, mimeType, sizeBytes, text, textTruncated: truncated, textUnavailableReason: unavailableReason ?? null };
      }),
  }),
  route({
    method: 'get',
    path: '/workspaces',
    group: 'Documents',
    tool: 'get_workspaces',
    summary: 'Espaces de travail',
    description: "Espaces de travail visibles par l'élève, rejoints ou non.",
    response: schemas.workspaces,
    example: {},
    exampleResponse: [{ id: 789, title: 'Philo TG3 2026-27', summary: '', member: true, hasFiles: true, createdBy: 'M. DURAND' }],
    handle: ({ context, session }) => context.client.getWorkspaces(session),
  }),
  route({
    method: 'get',
    path: '/workspaces/:id/files',
    group: 'Documents',
    tool: 'get_workspace_files',
    summary: "Fichiers d'un espace de travail",
    description: 'Dossiers et fichiers, à plat. Rappeler la route avec `folder` pour un dossier dont `contentsListed` vaut `false`.',
    params: z.object({ id: z.coerce.number().int().positive().describe("`id` de l'espace, donné par `/workspaces`") }),
    query: z.strictObject({ folder: z.string().optional().describe('Dossier à lister, tel que donné par `folder`. Par défaut, la racine.') }),
    response: schemas.workspaceFiles,
    example: { params: { id: '789' }, query: { folder: '\\METHODOLOGIE' } },
    exampleResponse: [
      { type: 'folder', name: 'Dissertation', folder: '\\METHODOLOGIE\\Dissertation', parent: '\\METHODOLOGIE', date: null, sizeBytes: 0, contentsListed: false },
      { type: 'file', name: 'plan.docx', fileId: '\\RNE\\W\\789\\METHODOLOGIE\\plan.docx', parent: '\\METHODOLOGIE', date: '2026-10-02 18:20:00', sizeBytes: 20480 },
    ],
    handle: ({ context, session, params, query }) => context.client.getWorkspaceFiles(session, params.id, query.folder),
  }),
];
