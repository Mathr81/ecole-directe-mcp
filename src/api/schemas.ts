/**
 * What the API returns, as zod schemas: the source of the OpenAPI document and
 * of the response tables in the docs. They describe the interfaces of
 * client/types.ts, and `describes` breaks the build when the two drift apart.
 */
import { z } from 'zod';
import type {
  Attachment,
  AuthStatus,
  ClassLifeSummary,
  Grade,
  HomeworkReport,
  MessageDetail,
  MessageSummary,
  PeriodAverages,
  SchoolDocument,
  SchoolLifeEntry,
  TimelineEntry,
  TimetableSlot,
  Workspace,
  WorkspaceEntry,
} from '../client/types.js';

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const describes =
  <T>() =>
  <S extends z.ZodType>(schema: S & (Same<z.output<S>, T> extends true ? unknown : 'differs from client/types.ts')): S =>
    schema;

const id = (what: string) => z.string().describe(`Identifiant ${what}`);
const nullableNumber = (description: string) => z.number().nullable().describe(description);
const nullableText = (description: string) => z.string().nullable().describe(description);

export const authStatus = describes<AuthStatus>()(
  z.object({
    sessionExists: z.boolean().describe('Une session École Directe est enregistrée'),
    username: nullableText('Identifiant École Directe du compte'),
    lastRefreshAt: nullableText('Dernier rafraîchissement de la session (ISO 8601, UTC)'),
    lastErrorCode: nullableNumber('Toujours `null` pour l\'instant'),
  }),
);

export const grades = describes<Grade[]>()(
  z.array(
    z.object({
      id: id('de la note'),
      subject: z.string().describe('Matière, ou son code quand École Directe ne donne pas le libellé'),
      subjectCode: z.string().describe('Code de la matière'),
      period: z.string().describe('Période (« 1er Semestre »), vide si inconnue'),
      periodCode: z.string().describe('Code de la période'),
      type: z.string().describe("Type d'évaluation (« Interrogation Ecrite »…)"),
      label: z.string().describe('Intitulé du devoir'),
      value: nullableNumber('Note, `null` si elle n\'est pas chiffrée (voir `status`)'),
      status: nullableText("Marqueur d'une note non chiffrée (`Abs`, `NE`, `Disp`…), sinon `null`"),
      significant: z.boolean().describe('`false` si la note ne compte pas dans la moyenne'),
      scale: z.number().describe('Barème'),
      date: z.string().describe('AAAA-MM-JJ'),
      coefficient: z.number().describe('Coefficient de la note'),
      classAverage: nullableNumber('Moyenne de la classe à ce devoir'),
      classMin: nullableNumber('Note la plus basse de la classe'),
      classMax: nullableNumber('Note la plus haute de la classe'),
    }),
  ),
);

export const averages = describes<PeriodAverages[]>()(
  z.array(
    z.object({
      code: z.string().describe('Code de la période'),
      label: z.string().describe('Nom de la période'),
      start: z.string().describe('Début, AAAA-MM-JJ'),
      end: z.string().describe('Fin, AAAA-MM-JJ'),
      closed: z.boolean().describe('Période close : les moyennes officielles sont publiées'),
      annual: z.boolean().describe("Période qui couvre toute l'année"),
      overall: nullableNumber('Moyenne générale calculée, sur 20'),
      officialOverall: nullableNumber('Moyenne générale officielle, une fois la période close'),
      subjects: z.array(
        z.object({
          code: z.string().describe('Code de la matière'),
          subject: z.string().describe('Matière'),
          coefficient: z.number().describe('Coefficient de la matière'),
          average: nullableNumber('Moyenne calculée, sur 20'),
          classAverageEstimate: nullableNumber('Moyenne de la classe, estimée avec la même formule'),
          gradeCount: z.number().describe('Nombre de notes prises en compte'),
          officialAverage: nullableNumber('Moyenne officielle, une fois la période close'),
        }),
      ),
    }),
  ),
);

const attachments = describes<Attachment[]>()(
  z.array(
    z.object({
      id: z.string().describe('À passer en `fileId` à `/documents/download`'),
      filename: z.string().describe('Nom du fichier'),
      fileType: z.string().describe('À passer en `fileType` à `/documents/download`'),
      sizeBytes: z.number().describe('Taille en octets'),
    }),
  ),
);

export const homework = describes<HomeworkReport>()(
  z.object({
    homework: z
      .array(
        z.object({
          id: z.string().describe('Identifiant, à passer à `PATCH /homework/{id}`'),
          subject: z.string().describe('Matière'),
          teacher: nullableText('Professeur'),
          dueDate: z.string().describe('À rendre le, AAAA-MM-JJ'),
          givenOn: nullableText('Donné le, AAAA-MM-JJ'),
          description: z.string().describe('Énoncé'),
          done: z.boolean().describe('Coché comme fait'),
          isTest: z.boolean().describe('Une interrogation est prévue ce jour-là'),
          lessonContent: nullableText('Contenu de la séance où le devoir a été donné'),
          attachments,
        }),
      )
      .describe('Devoirs à rendre dans la période'),
    lessons: z
      .array(
        z.object({
          date: z.string().describe('AAAA-MM-JJ'),
          subject: z.string().describe('Matière'),
          teacher: nullableText('Professeur'),
          content: nullableText('Ce qui a été fait en classe'),
          attachments,
        }),
      )
      .describe('Contenu des séances de la période, même sans devoir'),
  }),
);

export const homeworkMark = z.object({
  id: id('du devoir'),
  done: z.boolean().describe('Nouvel état'),
});

export const timetable = describes<TimetableSlot[]>()(
  z.array(
    z.object({
      id: id('du cours'),
      subject: z.string().describe('Matière'),
      teacher: nullableText('Professeur'),
      room: nullableText('Salle'),
      group: nullableText('Code du groupe. Plusieurs cours à la même heure avec le même groupe sont des alternatives'),
      start: z.string().describe('Début, AAAA-MM-JJ HH:MM, heure de Paris'),
      end: z.string().describe('Fin, AAAA-MM-JJ HH:MM, heure de Paris'),
      cancelled: z.boolean().describe('Cours annulé'),
      modified: z.boolean().describe('Horaire, salle ou professeur modifié (École Directe ne dit pas quoi)'),
    }),
  ),
);

export const schoolLife = describes<SchoolLifeEntry[]>()(
  z.array(
    z.object({
      id: id("de l'élément"),
      type: z.string().describe('Absence, retard, dispense, sanction…'),
      date: z.string().describe('Date'),
      description: z.string().describe('Détail'),
      justified: z.boolean().nullable().describe('Justifié, `null` si École Directe ne le précise pas'),
    }),
  ),
);

export const classLife = describes<ClassLifeSummary>()(
  z.object({
    className: z.string().describe('Nom de la classe'),
    content: nullableText("Contenu publié, `null` s'il n'y a rien"),
    updatedAt: nullableText('Dernière mise à jour'),
    comments: z.array(
      z.object({
        id: id('du commentaire'),
        author: z.string().describe('Auteur'),
        date: z.string().describe('Date'),
        message: z.string().describe('Texte'),
      }),
    ),
  }),
);

export const timeline = describes<TimelineEntry[]>()(
  z.array(
    z.object({
      id: nullableText('Identifiant, `null` pour une entrée groupée (« Nouvelles évaluations »)'),
      date: z.string().describe('Date'),
      type: z.string().describe("Type d'entrée"),
      summary: z.string().describe('Résumé'),
    }),
  ),
);

export const folder = z.enum(['received', 'sent', 'draft', 'archived']);

const messageSummary = z.object({
  id: id('du message'),
  folder: folder.describe('Dossier'),
  subject: z.string().describe('Objet'),
  correspondent: z.string().describe("Expéditeur d'un message reçu, premier destinataire d'un message envoyé"),
  date: z.string().describe('AAAA-MM-JJ HH:MM:SS, heure de Paris'),
  read: z.boolean().describe('Message lu'),
  attachmentCount: z.number().describe('Nombre de pièces jointes'),
});

export const messages = describes<MessageSummary[]>()(z.array(messageSummary));

export const message = describes<MessageDetail>()(
  messageSummary.extend({
    content: z.string().describe('Texte du message, sans HTML'),
    attachments: z.array(
      z.object({
        id: z.string().describe('À passer en `fileId` à `/documents/download`'),
        filename: z.string().describe('Nom du fichier'),
        type: z.string().describe('À passer en `fileType` à `/documents/download`'),
      }),
    ),
  }),
);

export const documents = describes<SchoolDocument[]>()(
  z.array(
    z.object({
      id: z.string().describe('À passer en `fileId` à `/documents/download`'),
      category: z
        .enum(['bulletin', 'vie scolaire', 'administratif', 'facture', 'inscription', 'entreprise'])
        .describe('Catégorie'),
      label: z.string().describe('Nom du document'),
      date: z.string().describe('Date'),
      fileType: z.string().describe('À passer en `fileType` à `/documents/download`'),
      schoolYear: nullableText("À passer en `schoolYear` à `/documents/download`, `null` pour l'année en cours"),
    }),
  ),
);

export const documentText = z.object({
  filename: z.string().describe('Nom du fichier'),
  mimeType: z.string().describe('Type MIME'),
  sizeBytes: z.number().describe('Taille en octets'),
  text: nullableText('Texte extrait (PDF, DOCX, TXT, CSV, HTML), `null` si impossible'),
  textTruncated: z.boolean().describe('Texte coupé à 100 000 caractères'),
  textUnavailableReason: nullableText('Pourquoi `text` est `null`'),
});

export const workspaces = describes<Workspace[]>()(
  z.array(
    z.object({
      id: z.number().describe("Identifiant de l'espace (`workspaceId`)"),
      title: z.string().describe('Nom'),
      summary: z.string().describe('Description'),
      member: z.boolean().describe("L'élève a rejoint l'espace"),
      hasFiles: z.boolean().describe("L'espace a un cloud"),
      createdBy: z.string().describe('Créateur'),
    }),
  ),
);

const entryBase = {
  name: z.string().describe('Nom'),
  parent: z.string().describe('Dossier parent, vide à la racine'),
  date: nullableText('Date'),
  sizeBytes: z.number().describe('Taille en octets'),
};

export const workspaceFiles = describes<WorkspaceEntry[]>()(
  z.array(
    z.discriminatedUnion('type', [
      z.object({
        type: z.literal('folder'),
        ...entryBase,
        folder: z.string().describe('Chemin, à passer en `folder` pour lister son contenu'),
        contentsListed: z.boolean().describe('`false` : contenu absent de la réponse, à demander avec `folder`'),
      }),
      z.object({
        type: z.literal('file'),
        ...entryBase,
        fileId: z.string().describe('À passer à `/documents/download` avec `fileType=CLOUD` et `workspaceId`'),
      }),
    ]),
  ),
);
