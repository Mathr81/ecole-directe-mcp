/** /api/docs: the API reference, generated from the route table in the site's own style. */
import { brand, escapeHtml, page } from '../ui/html.js';
import { API_ERRORS, jsonSchema, openApiPath, routeParameters, type JsonSchema } from './openapi.js';
import { API_ROUTES, type ApiRoute } from './routes.js';

/** Escapes, turns `code` into <code>, and keeps French colons on their line. */
const text = (value: string) => escapeHtml(value).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/ :/g, '&nbsp;:');

function code(source: string, label: string): string {
  return `<div class="snippet"><pre tabindex="0" aria-label="${escapeHtml(label)}"><code>${escapeHtml(source)}</code></pre><button type="button" class="btn is-ghost is-small" data-copy="${escapeHtml(source)}" data-copied="Exemple copié">Copier</button></div>`;
}

function table(caption: string, head: string[], rows: string[][]): string {
  return `<div class="table" tabindex="0" role="region" aria-label="${escapeHtml(caption)}"><table><thead><tr>${head.map((cell) => `<th scope="col">${cell}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

function typeName(schema: JsonSchema): string {
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(' | ');
  // zod writes an unbounded nullable as { anyOf: [T, null] } or type: [T, 'null'], depending on T.
  if (Array.isArray(schema.type)) return schema.type.join(' | ');
  if (Array.isArray(schema.anyOf)) return (schema.anyOf as JsonSchema[]).map(typeName).join(' | ');
  return schema.type ?? 'object';
}

/** One row per field, nested ones written `homework[].attachments[].id`. */
export function fieldRows(schema: JsonSchema, prefix = ''): string[][] {
  if (schema.items) return fieldRows(schema.items, `${prefix}[]`);
  if (schema.oneOf) {
    const seen = new Set<string>();
    return schema.oneOf.flatMap((variant) => fieldRows(variant, prefix)).filter((row) => {
      const key = row.join();
      return !seen.has(key) && seen.add(key);
    });
  }
  return Object.entries(schema.properties ?? {}).flatMap(([name, field]) => {
    const path = prefix ? `${prefix}.${name}` : name;
    return [
      [`<code>${escapeHtml(path)}</code>`, escapeHtml(typeName(field)), text(field.description ?? '')],
      ...(field.items || field.properties ? fieldRows(field, path) : []),
    ];
  });
}

export function curlExample(route: ApiRoute): string {
  const { params = {}, query = {}, body } = route.example;
  const path = route.path.replace(/:(\w+)/g, (_match, name: string) => encodeURIComponent(params[name] ?? ''));
  const queries = Object.entries(query);
  return [
    `curl${queries.length > 0 ? ' -G' : ''}${route.method === 'get' ? '' : ` -X ${route.method.toUpperCase()}`} "$ED_API${path}"`,
    '  -H "Authorization: Bearer $ED_TOKEN"',
    ...queries.map(([name, value]) => `  --data-urlencode '${name}=${value}'`),
    ...(body === undefined ? [] : ["  -H 'Content-Type: application/json'", `  -d '${JSON.stringify(body)}'`]),
    ...(route.response === 'file' ? ['  --fail -o document.pdf'] : []),
  ].join(' \\\n');
}

const anchor = (route: ApiRoute) => `${route.method}${route.path.replace(/[/:]+/g, '-')}`;

function parameterRows(route: ApiRoute): string[][] {
  const row = (name: string, where: string, required: boolean, schema: JsonSchema, description: string) => [
    `<code>${escapeHtml(name)}</code>`,
    where,
    required ? 'oui' : schema.default === undefined ? 'non' : `non, défaut <code>${escapeHtml(String(schema.default))}</code>`,
    `${escapeHtml(typeName(schema))}`,
    text(description),
  ];
  const body = route.body ? jsonSchema(route.body, 'input') : null;
  return [
    ...routeParameters(route).map((p) => row(p.name, p.in === 'path' ? 'chemin' : 'requête', p.required, p.schema, p.description)),
    ...Object.entries(body?.properties ?? {}).map(([name, field]) => row(name, 'corps JSON', body?.required?.includes(name) ?? false, field, field.description ?? '')),
  ];
}

function renderRoute(route: ApiRoute): string {
  const parameters = parameterRows(route);
  const response =
    route.response === 'file'
      ? '<p>Le contenu du fichier, avec son type MIME.</p>'
      : `${table(`Champs de la réponse : ${route.summary}`, ['Champ', 'Type', 'Description'], fieldRows(jsonSchema(route.response, 'output')))}
  <h4>Exemple de réponse</h4>${code(JSON.stringify(route.exampleResponse, null, 2), `Exemple de réponse : ${route.summary}`)}`;
  return `<article class="route" id="${anchor(route)}">
  <h3>${escapeHtml(route.summary)}</h3>
  <p class="route-path"><span class="pill${route.method === 'get' ? ' is-ok' : ' is-pending'}">${route.method.toUpperCase()}</span> <code>${escapeHtml(openApiPath(route))}</code></p>
  <p>${text(route.description)}</p>
  ${parameters.length > 0 ? `<h4>Paramètres</h4>${table(`Paramètres : ${route.summary}`, ['Nom', 'Où', 'Obligatoire', 'Type', 'Description'], parameters)}` : ''}
  <h4>Exemple</h4>${code(curlExample(route), `Exemple curl : ${route.summary}`)}
  <details><summary>Réponse</summary><div>${response}</div></details>
</article>`;
}

/** Lists next week's homework, then ticks the ids given as arguments. */
export const PYTHON_EXAMPLE = `import os, sys
from datetime import date, timedelta
import requests

api = requests.Session()
api.headers["Authorization"] = f"Bearer {os.environ['ED_TOKEN']}"
base = os.environ["ED_API"]

def call(method, path, **options):
    reply = api.request(method, base + path, timeout=60, **options)
    if not reply.ok:
        sys.exit(f"Erreur {reply.status_code} : {reply.json()}")
    return reply.json()

# Les devoirs des 7 prochains jours
today = date.today()
period = {"fromDate": today.isoformat(), "toDate": (today + timedelta(days=7)).isoformat()}
for item in call("GET", "/homework", params=period)["homework"]:
    print("[x]" if item["done"] else "[ ]", item["id"], item["dueDate"], item["subject"], item["description"])

# python devoirs.py 51877 : coche le devoir 51877
for homework_id in sys.argv[1:]:
    print(call("PATCH", f"/homework/{homework_id}", json={"done": True}))
`;

export const JS_EXAMPLE = `const { ED_API, ED_TOKEN } = process.env;

async function call(path, { query = {}, ...options } = {}) {
  const url = \`\${ED_API}\${path}?\${new URLSearchParams(query)}\`;
  const headers = { Authorization: \`Bearer \${ED_TOKEN}\`, 'Content-Type': 'application/json' };
  const reply = await fetch(url, { ...options, headers });
  const data = await reply.json();
  if (!reply.ok) throw new Error(\`Erreur \${reply.status} : \${JSON.stringify(data)}\`);
  return data;
}

// Les 5 derniers messages reçus
for (const message of await call('/messages', { query: { limit: 5 } })) {
  console.log(message.date, message.correspondent, message.subject);
}

// node messages.mjs 51877 : coche le devoir 51877
for (const id of process.argv.slice(2)) {
  console.log(await call(\`/homework/\${id}\`, { method: 'PATCH', body: JSON.stringify({ done: true }) }));
}
`;

export function renderApiDocs(baseUrl: string): string {
  const groups = [...new Set(API_ROUTES.map(({ group }) => group))];
  return page({
    title: 'API REST',
    description: 'Référence de l\'API REST.',
    body: `<a class="skip" href="#contenu">Aller au contenu</a>
<header class="top"><div class="wrap">${brand()}<nav aria-label="Sur cette page"><a href="#demarrer">Démarrer</a><a href="#erreurs">Erreurs</a><a href="#routes">Routes</a><a href="#scripts">Scripts</a></nav></div></header>
<main id="contenu" class="docs"><div class="wrap">
<h1>API REST</h1>
<p class="lead">Tes données École Directe depuis un script&nbsp;: notes, devoirs, emploi du temps, messages et documents. Et tu peux cocher un devoir.</p>

<section id="demarrer"><h2>Démarrer</h2>
<p>Le jeton est la valeur de <code>MCP_AUTH_TOKEN</code> dans le fichier <code>.env</code> du serveur. Il donne accès à tout ton compte&nbsp;: garde-le dans une variable d'environnement, jamais dans un script partagé.</p>
${code(`export ED_API="${baseUrl}"\nexport ED_TOKEN="ton-jeton"\n\ncurl "$ED_API/status" -H "Authorization: Bearer $ED_TOKEN"`, 'Premier appel')}
<p>Toutes les routes de cette page s'ajoutent à cette adresse. Depuis le tailnet, remplace le domaine par l'adresse Tailscale du serveur et son port.</p>
<ul>
<li>Les réponses sont en JSON, sauf le téléchargement de fichier.</li>
<li>Un paramètre inconnu ou mal écrit donne une erreur 400&nbsp;: il n'est jamais ignoré.</li>
<li>Notes, devoirs, emploi du temps, messages et documents peuvent avoir jusqu'à 5 minutes de retard&nbsp;: le serveur les garde en mémoire pour ménager École Directe. Cocher un devoir rafraîchit les devoirs aussitôt.</li>
<li>Les demandes sont envoyées à École Directe une par une&nbsp;: lancer beaucoup d'appels en parallèle ne va pas plus vite.</li>
</ul>
<p>Pour Postman, Bruno ou un générateur de client&nbsp;: <a href="/api/openapi.json">openapi.json</a> (OpenAPI 3.1).</p></section>

<section id="erreurs"><h2>Erreurs</h2>
<p>Une erreur a toujours un code HTTP 4xx ou 5xx et cette forme. Teste <code>error</code>, qui ne change pas, plutôt que <code>message</code>.</p>
${code('{ "error": "invalid_request", "message": "limit : …" }', "Forme d'une erreur")}
${table('Erreurs', ['HTTP', 'error', 'Quand'], API_ERRORS.map(({ status, error, when }) => [String(status), `<code>${error}</code>`, text(when)]))}</section>

<section id="routes"><h2>Routes</h2>
${table('Toutes les routes', ['Route', 'Rôle'], API_ROUTES.map((route) => [`<a href="#${anchor(route)}"><code>${route.method.toUpperCase()} ${escapeHtml(openApiPath(route))}</code></a>`, escapeHtml(route.summary)]))}</section>

${groups.map((group) => `<section><h2>${group}</h2>${API_ROUTES.filter((route) => route.group === group).map(renderRoute).join('\n')}</section>`).join('\n')}

<section id="scripts"><h2>Scripts complets</h2>
<h3>Python</h3>
<p>Affiche les devoirs de la semaine, et coche ceux passés en argument. Demande <code>pip install requests</code>.</p>
${code(PYTHON_EXAMPLE, 'Script Python')}
<h3>JavaScript</h3>
<p>Affiche les derniers messages, et coche les devoirs passés en argument. Node 20 ou plus, rien à installer.</p>
${code(JS_EXAMPLE, 'Script JavaScript')}</section>
</div></main>`,
  });
}
