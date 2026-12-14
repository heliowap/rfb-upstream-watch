// Upstream watch: turns changes in the Receita Federal's official repositories and in the files
// published on the Portal Nacional da NFS-e into review issues.
//
// pins.json keeps, per upstream repository, the commit whose rules were last reviewed
// (`reviewed`) and, while a review is open, the head it covers and the issue filed for it
// (`pending`). Each run compares the pins with the upstream default branch:
//
//   no pending, head equals reviewed    nothing to do
//   no pending, head moved              file a review issue, record pending
//   pending, issue open, head moved     refresh the issue and comment, move pending.head
//   pending, issue closed               reviewed = pending.head, clear pending, then check again
//
// Each watched page of the Portal Nacional works the same way, with the set of published files
// (address and SHA-256 of each) in place of the commit.
//
// Closing the issue is the only human act: the next run records the review here.
//
//   node watch.mjs            dry run: prints what it would do, writes nothing
//   node watch.mjs --apply    files and refreshes issues, writes pins.json (CI)
//
// Environment:
//   GITHUB_TOKEN          reads the upstream repositories (optional, raises the rate limit)
//   TARGET_REPO           owner/name of the tracker that receives the issues (never printed)
//   TARGET_TOKEN          token with Issues read and write on TARGET_REPO
//   COMMIT_MESSAGE_FILE   with --apply, where to write the commit message when a file changed
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const API = "https://api.github.com";
const LABEL = "needs-triage";
const MAX_COMMITS = 30;
const MAX_FILES_PER_KIND = 20;
export const KEEP_ALIVE_DAYS = 45;
const DAY_MS = 24 * 60 * 60 * 1000;

// First match wins, so tests and data are recognised before the generic source folders.
export const KINDS = [
  {
    name: "Tabelas e regras em dados (SQL)",
    review:
      "Tabelas, vigências e fórmulas. Confira os códigos e valores que o glossário fiscal cita: CST, `cClassTrib`, `cAtivSN`, tipo de receita e enquadramento do Simples.",
    test: (file) => file.endsWith(".sql"),
  },
  {
    name: "Esquemas XSD",
    review: "Campos e domínios da DPS e da NFS-e usados na emissão.",
    test: (file) => file.endsWith(".xsd"),
  },
  {
    name: "Notas técnicas, decisões e documentação",
    review:
      "Notas técnicas e decisões da RFB. Confira prazos, o leiaute do DANFSe e as convenções adotadas, como o arredondamento.",
    test: (file) => file.startsWith("docs/") || /^(CHANGELOG|ROADMAP|README)\.md$/.test(file),
  },
  {
    name: "Casos de teste",
    review:
      "Caso novo ou alterado indica regra nova ou corrigida. Avalie trazê-lo como caso de teste do projeto.",
    test: (file) =>
      file.startsWith("src/test/") || file.endsWith("_test.go") || file.includes("/testdata/"),
  },
  {
    name: "Código de cálculo e de leiaute",
    review: "Regras de cálculo, validações e montagem do DANFSe.",
    test: (file) => /^(src\/main|internal|cmd|api)\//.test(file),
  },
  {
    name: "Outros arquivos",
    review: "Build, governança e configuração. Raramente mudam regra.",
    test: () => true,
  },
];

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const MISSING_TARGET =
  "TARGET_TOKEN and TARGET_REPO must both be set to read or file review issues. " +
  "Add them as repository secrets (see README, section Segredos).";

const short = (sha) => sha.slice(0, 7);
const day = (commit) => commit.commit.committer.date.slice(0, 10);
const subject = (commit) => commit.commit.message.split("\n")[0];
const marker = (repo, head = "") => `<!-- upstream-watch:${repo}@${head}`;
const PORTAL_AGENT = "rfb-upstream-watch (+https://github.com/heliowap/rfb-upstream-watch)";
// Files the portal publishes; the page itself changes with every visit and is not compared.
const DOCUMENT = /\.(pdf|xlsx?|zip|xsd|json|docx?|csv)$/i;
const nameOf = (repo) => repo.split("/")[1];

function client({ fetch, upstreamToken, targetToken, target }) {
  async function call(path, init, token, hint) {
    const response = await fetch(`${API}${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "rfb-upstream-watch",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    if (!response.ok) {
      throw new GitHubError(response.status, `GitHub answered ${response.status} for ${hint}`);
    }
    return response.json();
  }
  return {
    upstream: (path, init) => call(path, init, upstreamToken, path),
    // The target's name never reaches an error message or a log line.
    target: (path, init) => {
      const where = `TARGET_REPO ${init?.method ?? "GET"} ${path}`;
      const help = " (check that TARGET_TOKEN has not expired and has Issues read and write)";
      return call(`/repos/${target}${path}`, init, targetToken, where).catch((error) => {
        if (error instanceof GitHubError && [401, 403].includes(error.status)) {
          error.message += help;
        }
        throw error;
      });
    },
  };
}

async function upstreamHead(github, repo) {
  const { default_branch: branch } = await github.upstream(`/repos/${repo}`);
  const head = await github.upstream(`/repos/${repo}/commits/${branch}`);
  return { branch, sha: head.sha, on: day(head) };
}

/** What moved upstream between the reviewed commit and the head. */
async function readChange(github, pin, head) {
  const { repo, reviewed, reviewedOn } = pin;
  const change = { repo, reviewed, reviewedOn, head: head.sha, headOn: head.on };
  try {
    const compare = await github.upstream(
      `/repos/${repo}/compare/${reviewed}...${head.sha}?per_page=100`,
    );
    return {
      ...change,
      // "diverged" means the reviewed commit is no longer an ancestor of the head.
      rewritten: compare.status !== "ahead",
      totalCommits: compare.total_commits,
      commits: compare.commits.toReversed(),
      files: compare.files ?? [],
    };
  } catch (error) {
    if (!(error instanceof GitHubError) || error.status !== 404) throw error;
    // The reviewed commit is gone: history was rewritten. Show the latest commits instead.
    const commits = await github.upstream(
      `/repos/${repo}/commits?sha=${head.branch}&per_page=${MAX_COMMITS}`,
    );
    return { ...change, rewritten: true, totalCommits: null, commits, files: null };
  }
}

function fileSections(files) {
  if (files === null) {
    return ["A comparação não está disponível. Leia o repositório inteiro no commit atual.", ""];
  }
  const lines = [];
  for (const kind of KINDS) {
    const own = files.filter((file) => KINDS.find((k) => k.test(file.filename)) === kind);
    if (own.length === 0) continue;
    lines.push(`### ${kind.name} (${own.length})`, "", kind.review, "");
    for (const file of own.slice(0, MAX_FILES_PER_KIND)) {
      lines.push(`- \`${file.filename}\` (${file.status})`);
    }
    if (own.length > MAX_FILES_PER_KIND) {
      lines.push(`- e mais ${own.length - MAX_FILES_PER_KIND}`);
    }
    lines.push("");
  }
  if (files.length >= 300) {
    lines.push("A lista parou em 300 arquivos, o limite da comparação do GitHub.", "");
  }
  return lines;
}

export function issueFor(change) {
  const { repo, reviewed, head } = change;
  const name = nameOf(repo);
  const url = `https://github.com/${repo}`;
  const commits = change.commits.slice(0, MAX_COMMITS);
  const count = change.totalCommits ?? "desconhecido";

  const body = [
    `${marker(repo, head)} -->`,
    "",
    `O repositório oficial [\`${repo}\`](${url}) mudou desde a última revisão.`,
    "",
    `- **Revisado:** \`${short(reviewed)}\`, em ${change.reviewedOn}`,
    `- **Atual:** [\`${short(head)}\`](${url}/commit/${head}), de ${change.headOn}`,
    `- **Commits novos:** ${count}`,
    ...(change.files === null ? [] : [`- **Comparação:** ${url}/compare/${reviewed}...${head}`]),
    "",
    ...(change.rewritten
      ? [
          "**O histórico foi reescrito:** o commit revisado não é mais ancestral do atual. Não confie só na comparação.",
          "",
        ]
      : []),
    "## Commits",
    "",
    ...commits.map((commit) => `- \`${short(commit.sha)}\` ${day(commit)} ${subject(commit)}`),
    ...(change.commits.length > MAX_COMMITS
      ? [`- e mais ${change.commits.length - MAX_COMMITS}`]
      : []),
    "",
    "## Arquivos alterados",
    "",
    ...fileSections(change.files),
    "## Como revisar",
    "",
    `1. Leia a seção de \`${name}\` na nota de pesquisa sobre este repositório.`,
    "2. Compare o que mudou com as entradas do glossário fiscal e com as regras já implementadas.",
    "3. Atualize o glossário, as regras e a nota de pesquisa. Se nada muda, registre aqui o motivo.",
    `4. Feche esta issue. Isso encerra a revisão: na execução seguinte, o vigia registra \`${short(head)}\` como o commit revisado. Se o repositório avançar antes disso, esta issue é atualizada.`,
    "",
  ].join("\n");

  return {
    title: `Receita Federal: revisar ${name} (${short(reviewed)} → ${short(head)})`,
    body,
  };
}

/** An open issue already filed for this repository, if the last run lost track of it. */
async function findOpenIssue(github, repo) {
  for (let page = 1; page <= 10; page += 1) {
    const issues = await github.target(`/issues?state=open&per_page=100&page=${page}`);
    const found = issues.find((issue) => !issue.pull_request && issue.body?.includes(marker(repo)));
    if (found) return found;
    if (issues.length < 100) return null;
  }
  return null;
}

/** The issue, or null when it no longer exists in the tracker (deleted or moved away). */
async function readIssue(github, number) {
  try {
    return await github.target(`/issues/${number}`);
  } catch (error) {
    if (error instanceof GitHubError && [404, 410].includes(error.status)) return null;
    throw error;
  }
}

async function refreshIssue(github, number, { title, body }, comment) {
  await github.target(`/issues/${number}`, {
    method: "PATCH",
    body: JSON.stringify({ title, body }),
  });
  await github.target(`/issues/${number}/comments`, {
    method: "POST",
    body: JSON.stringify({ body: comment }),
  });
}

const advanced = (head) => `O repositório avançou para \`${short(head)}\`. A descrição foi atualizada.`;

async function createIssue(github, { title, body }, warn) {
  const created = await github.target("/issues", {
    method: "POST",
    body: JSON.stringify({ title, body, labels: [LABEL] }),
  });
  // GitHub drops labels silently when the caller lacks push access; try the labels endpoint.
  if (!created.labels?.some((label) => (label.name ?? label) === LABEL)) {
    try {
      await github.target(`/issues/${created.number}/labels`, {
        method: "POST",
        body: JSON.stringify({ labels: [LABEL] }),
      });
    } catch (error) {
      warn(`! issue ${created.number} was filed without the ${LABEL} label: ${error.message}`);
    }
  }
  return created.number;
}

/** One upstream repository. Mutates `pin` (a draft) and returns the log line and commit notes. */
async function watchOne(pin, { github, apply, targetReady, today, warn }) {
  const name = nameOf(pin.repo);
  const notes = [];
  const said = [];
  const head = await upstreamHead(github, pin.repo);

  if (pin.pending) {
    const { issue: number } = pin.pending;
    if (!targetReady) {
      if (apply) throw new Error(MISSING_TARGET);
      return {
        line: `issue ${number} pending for ${short(pin.pending.head)}; its state needs TARGET_TOKEN and TARGET_REPO`,
        notes,
      };
    }
    const issue = await readIssue(github, number);

    if (issue?.state === "open") {
      if (head.sha === pin.pending.head) {
        return { line: `issue ${number} open, awaiting review of ${short(head.sha)}`, notes };
      }
      const change = await readChange(github, pin, head);
      if (!apply) return { line: `would refresh issue ${number} for ${short(head.sha)}`, notes };
      await refreshIssue(github, number, issueFor(change), advanced(head.sha));
      pin.pending.head = head.sha;
      notes.push(`Atualiza a issue ${number} de ${name} para ${short(head.sha)}`);
      return { line: `refreshed issue ${number} for ${short(head.sha)}`, notes };
    }

    if (issue) {
      said.push(`issue ${number} closed, ${short(pin.pending.head)} is now reviewed`);
      notes.push(`Registra ${name} como revisado em ${short(pin.pending.head)} (issue ${number})`);
      pin.reviewed = pin.pending.head;
      pin.reviewedOn = (issue.closed_at ?? today).slice(0, 10);
    } else {
      said.push(`issue ${number} no longer exists, filing again`);
      notes.push(`Esquece a issue ${number} de ${name}, que não existe mais`);
    }
    delete pin.pending;
  }

  if (head.sha === pin.reviewed) {
    said.push(`no change since ${short(pin.reviewed)}`);
    return { line: said.join("; "), notes };
  }

  const change = await readChange(github, pin, head);
  if (!apply) {
    const { title, body } = issueFor(change);
    said.push(`would file "${title}"`);
    return { line: `${said.join("; ")}\n\n${body}`, notes };
  }
  if (!targetReady) throw new Error(`moved to ${short(head.sha)}, but ${MISSING_TARGET}`);

  const open = await findOpenIssue(github, pin.repo);
  let number;
  if (open) {
    // A previous run filed it but could not record it here: adopt it.
    number = open.number;
    if (!open.body.includes(marker(pin.repo, head.sha))) {
      await refreshIssue(github, number, issueFor(change), advanced(head.sha));
    }
    said.push(`adopted open issue ${number}`);
  } else {
    number = await createIssue(github, issueFor(change), warn);
    said.push(`filed issue ${number}`);
  }
  pin.pending = { head: head.sha, issue: number, filedOn: today };
  notes.push(`Registra a issue ${number} para revisar ${name} em ${short(head.sha)}`);
  return { line: said.join("; "), notes };
}

/** Address of a published file, without the portal's download suffixes, or null. */
export function documentUrl(href, page) {
  let url;
  try {
    url = new URL(href.replaceAll("&amp;", "&"), page);
  } catch {
    return null;
  }
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/(@@download\/file|@@display-file\/file|view)$/, "");
  return DOCUMENT.test(url.pathname) ? url.href : null;
}

/**
 * The files a page links to: normalized address → address to download. The bare address serves
 * an HTML view that changes on every visit; `@@download/file` serves the file itself.
 */
export function documentLinks(html, page) {
  const links = new Map();
  for (const [, href] of html.matchAll(/href="([^"]+)"/g)) {
    const url = documentUrl(href, page);
    if (url) links.set(url, `${url}/@@download/file`);
  }
  return new Map([...links].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

async function portal(fetch, url) {
  const response = await fetch(url, { headers: { "User-Agent": PORTAL_AGENT } });
  // A missing file is a change to review; a server or network error is retried next run.
  if (response.status >= 500) throw new Error(`the portal answered ${response.status} for ${url}`);
  return response;
}

/** Each published file of the page with its SHA-256, or the status that kept it from loading. */
async function pageFiles(fetch, page) {
  const response = await portal(fetch, page);
  if (!response.ok) throw new Error(`the portal answered ${response.status} for ${page}`);
  const links = documentLinks(await response.text(), page);
  if (links.size === 0) throw new Error(`no published file found on ${page}; did the page change?`);
  const files = {};
  for (const [url, download] of links) {
    const file = await portal(fetch, download);
    files[url] = file.ok
      ? createHash("sha256")
          .update(Buffer.from(await file.arrayBuffer()))
          .digest("hex")
      : `HTTP ${file.status}`;
  }
  return files;
}

export const filesDigest = (files) =>
  createHash("sha256")
    .update(
      Object.entries(files)
        .map(([url, sum]) => `${url}\t${sum}\n`)
        .toSorted()
        .join(""),
    )
    .digest("hex");

const fileName = (url) => decodeURIComponent(url.split("/").at(-1));

export function pageIssueFor(pin, files) {
  const before = pin.reviewed;
  const added = Object.keys(files).filter((url) => !(url in before));
  const removed = Object.keys(before).filter((url) => !(url in files));
  const changed = Object.keys(files).filter((url) => url in before && before[url] !== files[url]);
  const list = (urls) => urls.map((url) => `- [${fileName(url)}](${url})`);
  const section = (title, urls) => (urls.length ? [`## ${title} (${urls.length})`, "", ...list(urls), ""] : []);
  const body = [
    `${marker(`page:${pin.url}`, filesDigest(files))} -->`,
    "",
    `A página [${pin.name}](${pin.url}) do Portal Nacional da NFS-e mudou desde a última revisão, em ${pin.reviewedOn}.`,
    "",
    ...section("Arquivos novos", added),
    ...section("Arquivos retirados da página", removed),
    ...section("Arquivos alterados no mesmo endereço", changed),
    "## Como revisar",
    "",
    "1. Leia cada arquivo novo ou alterado. Confira a vigência e o ambiente no cronograma: publicar um leiaute ou uma nota técnica não prova que ele está ativo.",
    "2. Se o arquivo muda o leiaute, um anexo ou uma regra usada na emissão, na prévia ou no DANFSe, atualize as regras, o glossário e a nota de pesquisa. Se ele exige outra versão das calculadoras ou da base, siga o roteiro de atualização dos projetos da Receita. Se nada muda, registre aqui o motivo.",
    "3. Feche esta issue. Isso encerra a revisão: na execução seguinte, o vigia registra estes arquivos como revisados. Se a página mudar antes disso, esta issue é atualizada.",
    "",
  ].join("\n");
  const counts = [
    added.length && `+${added.length}`,
    removed.length && `−${removed.length}`,
    changed.length && `~${changed.length}`,
  ].filter(Boolean);
  return { title: `Portal Nacional: revisar ${pin.name} (${counts.join(" ")})`, body };
}

/** One watched page. Mutates `pin` (a draft) like `watchOne`. */
async function watchPage(pin, { github, fetch, apply, targetReady, today, warn }) {
  const notes = [];
  const said = [];
  const files = await pageFiles(fetch, pin.url);
  const head = filesDigest(files);
  const key = `page:${pin.url}`;

  if (pin.pending) {
    const { issue: number } = pin.pending;
    if (!targetReady) {
      if (apply) throw new Error(MISSING_TARGET);
      return { line: `issue ${number} pending; its state needs TARGET_TOKEN and TARGET_REPO`, notes };
    }
    const issue = await readIssue(github, number);
    if (issue?.state === "open") {
      if (head === filesDigest(pin.pending.files)) {
        return { line: `issue ${number} open, awaiting review`, notes };
      }
      if (!apply) return { line: `would refresh issue ${number}`, notes };
      await refreshIssue(
        github,
        number,
        pageIssueFor(pin, files),
        "A página mudou de novo. A descrição foi atualizada.",
      );
      pin.pending.files = files;
      notes.push(`Atualiza a issue ${number} da página ${pin.name}`);
      return { line: `refreshed issue ${number}`, notes };
    }
    if (issue) {
      said.push(`issue ${number} closed, its files are now reviewed`);
      notes.push(`Registra a página ${pin.name} como revisada (issue ${number})`);
      pin.reviewed = pin.pending.files;
      pin.reviewedOn = (issue.closed_at ?? today).slice(0, 10);
    } else {
      said.push(`issue ${number} no longer exists, filing again`);
      notes.push(`Esquece a issue ${number} da página ${pin.name}, que não existe mais`);
    }
    delete pin.pending;
  }

  if (head === filesDigest(pin.reviewed)) {
    said.push(`no change in ${Object.keys(files).length} files`);
    return { line: said.join("; "), notes };
  }
  const issue = pageIssueFor(pin, files);
  if (!apply) {
    said.push(`would file "${issue.title}"`);
    return { line: `${said.join("; ")}\n\n${issue.body}`, notes };
  }
  if (!targetReady) throw new Error(`changed, but ${MISSING_TARGET}`);
  const open = await findOpenIssue(github, key);
  let number;
  if (open) {
    number = open.number;
    if (!open.body.includes(marker(key, head))) {
      await refreshIssue(github, number, issue, "A página mudou de novo. A descrição foi atualizada.");
    }
    said.push(`adopted open issue ${number}`);
  } else {
    number = await createIssue(github, issue, warn);
    said.push(`filed issue ${number}`);
  }
  pin.pending = { files, issue: number, filedOn: today };
  notes.push(`Registra a issue ${number} para revisar a página ${pin.name}`);
  return { line: said.join("; "), notes };
}

/** Whether the last commit is old enough that the schedule needs a commit to stay enabled. */
export function keepAliveDue(lastCommitAt, now, days = KEEP_ALIVE_DAYS) {
  if (!lastCommitAt) return false;
  return now.getTime() - new Date(lastCommitAt).getTime() >= days * DAY_MS;
}

/**
 * One run. Pure apart from `fetch`: returns the files to write and the commit message,
 * and leaves writing and committing to the caller.
 */
export async function run({
  pins,
  apply = false,
  fetch = globalThis.fetch,
  env = {},
  now = new Date(),
  lastCommitAt = null,
  log = () => {},
  warn = () => {},
}) {
  const target = env.TARGET_REPO || null;
  const targetToken = env.TARGET_TOKEN || null;
  const github = client({
    fetch,
    upstreamToken: env.GITHUB_TOKEN || env.GH_TOKEN || null,
    targetToken,
    target,
  });
  const context = {
    github,
    fetch,
    apply,
    targetReady: Boolean(target && targetToken),
    today: now.toISOString().slice(0, 10),
    warn,
  };

  const next = structuredClone(pins);
  const notes = [];
  let failed = false;
  const watched = [
    ...pins.repos.map((pin, index) => ({ list: "repos", index, label: pin.repo, check: watchOne })),
    ...(pins.pages ?? []).map((pin, index) => ({ list: "pages", index, label: pin.url, check: watchPage })),
  ];
  for (const { list, index, label, check } of watched) {
    // A failure leaves this pin as it was, so the next run retries it whole.
    const draft = structuredClone(pins[list][index]);
    try {
      const result = await check(draft, context);
      next[list][index] = draft;
      notes.push(...result.notes);
      const quiet = result.notes.length === 0 && !result.line.includes("would");
      log(`${quiet ? "✔" : "●"} ${label}: ${result.line}`);
    } catch (error) {
      warn(`✘ ${label}: ${error.message}`);
      failed = true;
    }
  }

  const files = {};
  if (apply && notes.length > 0) files["pins.json"] = `${JSON.stringify(next, null, 2)}\n`;
  if (apply && notes.length === 0 && keepAliveDue(lastCommitAt, now)) {
    files["keepalive.txt"] =
      `${now.toISOString()}\n\nCommit de manutenção: o GitHub desativa o agendamento de um repositório público após 60 dias sem atividade.\n`;
    notes.push("Mantém o agendamento ativo");
    log(`● keep-alive: last commit on ${lastCommitAt.slice(0, 10)}, committing keepalive.txt`);
  }

  const message =
    notes.length === 0
      ? null
      : notes.length === 1
        ? `${notes[0]}\n`
        : `Atualiza o estado da vigilância\n\n${notes.map((note) => `- ${note}`).join("\n")}\n`;

  return { pins: next, files, message, failed };
}

async function main() {
  const root = new URL("./", import.meta.url);
  const apply = process.argv.includes("--apply");
  const pins = JSON.parse(await readFile(new URL("pins.json", root), "utf8"));

  let lastCommitAt = null;
  try {
    lastCommitAt = execFileSync("git", ["log", "-1", "--format=%cI"], {
      cwd: fileURLToPath(root),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    if (apply) console.error("! could not read the last commit date; skipping the keep-alive");
  }

  const result = await run({
    pins,
    apply,
    env: process.env,
    lastCommitAt,
    log: (line) => console.log(line),
    warn: (line) => console.error(line),
  });

  for (const [file, text] of Object.entries(result.files)) {
    await writeFile(new URL(file, root), text);
  }
  if (result.message && process.env.COMMIT_MESSAGE_FILE) {
    await writeFile(process.env.COMMIT_MESSAGE_FILE, result.message);
  }
  if (result.failed) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
