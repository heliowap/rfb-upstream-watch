// Pages of the Portal Nacional da NFS-e (gov.br) that publish the technical notes, their annexes,
// the production layout and the release schedule. The portal runs Plone 6 (Volto), whose REST
// API answers the same path under `++api++` with the page blocks and the files in its folder.
//
// A page snapshot keeps what a reviewer reads: the documents in the folder (title, address,
// size and modification date) and the page text, line by line, with each link's address. The
// snapshot leaves out the page's own modification date, which moves on cosmetic edits too.
import { createHash } from "node:crypto";

export const PORTAL = "https://www.gov.br";
const API = `${PORTAL}/nfse/++api++/`;
const MAX_LINES = 40;

const INLINE = new Set(["link", "strong", "em", "b", "i", "u", "s", "sub", "sup", "code", "a"]);
const isInline = (node) => typeof node?.text === "string" || INLINE.has(node?.type);

/** A portal address without the host and the Plone view that serves the file. */
export function canonicalUrl(url) {
  return String(url)
    .replace(/^https?:\/\/(www\.)?gov\.br/, "")
    .replace(/\/@@(display-file|download)\/file$/, "")
    .replace(/\/(view|@@images\/[^/]+)$/, "");
}

function inlineText(node) {
  if (typeof node.text === "string") return node.text;
  const inner = (node.children ?? []).map(inlineText).join("");
  const url = node.data?.url ?? node.data?.link?.external?.external_link;
  return node.type === "link" && url ? `${inner} <${canonicalUrl(url)}>` : inner;
}

/** Text lines of a Volto block, in document order: one line per paragraph, heading or cell. */
export function textLines(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) textLines(item, out);
    return out;
  }
  if (!value || typeof value !== "object") return out;
  if (value.type && Array.isArray(value.children) && value.children.every(isInline)) {
    const line = inlineText(value).replace(/\s+/g, " ").trim();
    if (line) out.push(line);
    return out;
  }
  for (const [key, item] of Object.entries(value)) {
    // `plaintext` repeats the slate value; keys and styles carry no content.
    if (["plaintext", "key", "styles", "@type"].includes(key)) continue;
    textLines(item, out);
  }
  return out;
}

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** What a reviewer reads on the page, and its fingerprint. */
export function snapshotOf(content) {
  const documents = (content.items ?? [])
    .filter((item) => item["@type"] === "File")
    .map((item) => ({
      title: item.title,
      url: canonicalUrl(item["@id"]),
      size: item.getObjSize ?? null,
      modified: item.modified ?? null,
    }))
    .toSorted((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  const text = [content.title, content.description].filter(Boolean);
  for (const id of content.blocks_layout?.items ?? []) textLines(content.blocks?.[id], text);
  return { fingerprint: digest({ documents, text }), modified: content.modified, documents, text };
}

export async function readPage(fetch, path) {
  const url = `${API}${path}?metadata_fields=modified&metadata_fields=getObjSize&b_size=500`;
  const response = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "rfb-upstream-watch" },
  });
  if (!response.ok) throw new Error(`gov.br answered ${response.status} for ${path}`);
  return snapshotOf(await response.json());
}

/** Documents and text lines that differ between the reviewed snapshot and the current one. */
export function pageChange(reviewed, current) {
  const before = new Map((reviewed?.documents ?? []).map((d) => [d.url, d]));
  const after = new Map(current.documents.map((d) => [d.url, d]));
  const added = current.documents.filter((d) => !before.has(d.url));
  const removed = (reviewed?.documents ?? []).filter((d) => !after.has(d.url));
  const changed = current.documents
    .filter((d) => before.has(d.url))
    .map((d) => ({ before: before.get(d.url), after: d }))
    .filter(({ before: b, after: a }) => JSON.stringify(b) !== JSON.stringify(a));
  const oldLines = new Set(reviewed?.text ?? []);
  const newLines = new Set(current.text);
  return {
    added,
    removed,
    changed,
    linesAdded: current.text.filter((line) => !oldLines.has(line)),
    linesRemoved: (reviewed?.text ?? []).filter((line) => !newLines.has(line)),
  };
}

const describe = (d) =>
  `[${d.title}](${PORTAL}${d.url}) (${d.size ?? "tamanho desconhecido"}, ${(d.modified ?? "sem data").slice(0, 10)})`;

function list(items, render) {
  const lines = items.slice(0, MAX_LINES).map(render);
  if (items.length > MAX_LINES) lines.push(`- e mais ${items.length - MAX_LINES}`);
  return lines;
}

const marker = (path, fingerprint = "") => `<!-- upstream-watch:page:${path}@${fingerprint}`;
export const pageMarker = marker;

export function pageIssue(page, reviewed, current, reviewedOn) {
  const change = pageChange(reviewed, current);
  const url = `${PORTAL}/nfse/${page.path}`;
  const first = !reviewed;
  const section = (title, items, render) =>
    items.length === 0 ? [] : [`### ${title} (${items.length})`, "", ...list(items, render), ""];
  const body = [
    `${marker(page.path, current.fingerprint)} -->`,
    "",
    first
      ? `Primeira leitura de [${page.name}](${url}) pelo vigia. Confira se a lista abaixo é a que as regras atuais já consideram; ao fechar esta issue, ela passa a ser a referência.`
      : `A página [${page.name}](${url}) mudou desde a última revisão.`,
    "",
    ...(first ? [] : [`- **Revisada:** em ${reviewedOn}`]),
    `- **Página modificada em:** ${(current.modified ?? "sem data").slice(0, 10)}`,
    `- **Documentos na pasta:** ${current.documents.length}`,
    "",
    "## Documentos",
    "",
    ...section(first ? "Publicados" : "Novos", change.added, (d) => `- ${describe(d)}`),
    ...section("Retirados", change.removed, (d) => `- ${describe(d)}`),
    ...section(
      "Substituídos ou alterados",
      change.changed,
      ({ before, after }) => `- ${describe(after)}; antes: ${before.size ?? "?"}, ${(before.modified ?? "?").slice(0, 10)}`,
    ),
    ...(change.added.length + change.removed.length + change.changed.length === 0
      ? ["Nenhum arquivo da pasta mudou.", ""]
      : []),
    "## Texto da página",
    "",
    ...(first
      ? ["O texto atual passa a ser a referência da próxima comparação.", ""]
      : [
          ...section("Linhas novas", change.linesAdded, (line) => `- ${line}`),
          ...section("Linhas retiradas", change.linesRemoved, (line) => `- ${line}`),
          ...(change.linesAdded.length + change.linesRemoved.length === 0
            ? ["O texto não mudou.", ""]
            : []),
        ]),
    "## Como revisar",
    "",
    "1. Separe publicação de ativação: uma nota técnica, um anexo ou uma data prevista não comprovam que a mudança está ativa num ambiente. Confira o cronograma e a Produção Restrita.",
    "2. Compare o que mudou com as regras já implementadas e com as notas de pesquisa. Uma mudança que afeta cálculo, leiaute ou impressão vira uma atualização própria, testada antes de ser ativada.",
    "3. Se nada muda, registre aqui o motivo.",
    "4. Feche esta issue. Isso encerra a revisão: na execução seguinte, o vigia registra a página como revisada. Se ela mudar antes disso, esta issue é atualizada.",
    "",
  ].join("\n");
  const stamp = (current.modified ?? "").slice(0, 10);
  return {
    title: first
      ? `Portal da NFS-e: primeira revisão de ${page.name}`
      : `Portal da NFS-e: revisar ${page.name} (${reviewedOn} → ${stamp})`,
    body,
  };
}
