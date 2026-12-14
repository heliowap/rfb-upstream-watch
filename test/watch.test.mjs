import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { createHash } from "node:crypto";

import { MISSING_TARGET, documentLinks, keepAliveDue, run } from "../watch.mjs";

const TARGET = "acme/tracker";
const SECRETS = { TARGET_REPO: TARGET, TARGET_TOKEN: "target-token", GITHUB_TOKEN: "gh-token" };
const NOW = new Date("2027-03-10T12:00:00Z");
const REPO = "ReceitaFederal/calculadora-rtc-regime-regular";
const OTHER = "ReceitaFederal/calculadora-rtc-gerador-danfse";

const sha = (char) => char.repeat(40);
const commit = (char, date = "2027-03-01", message = `Commit ${char}`) => ({
  sha: sha(char),
  commit: { message, committer: { date: `${date}T10:00:00Z` } },
});

/**
 * A stand-in for api.github.com. `upstream` maps a repository to its head and history;
 * `issues` is the target tracker. Every call is recorded.
 */
function fakeGitHub({ upstream, issues = {}, dropLabels = false, targetStatus = null }) {
  const calls = [];
  let nextNumber = 100;
  const json = (status, body) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, pathname, search: searchParams.toString(), body, headers: init.headers });

    const targetPrefix = `/repos/${TARGET}`;
    if (pathname.startsWith(targetPrefix)) {
      assert.equal(init.headers.Authorization, "Bearer target-token");
      if (targetStatus) return json(targetStatus, { message: "nope" });
      const rest = pathname.slice(targetPrefix.length);
      if (rest === "/issues" && method === "GET") {
        return json(
          200,
          Object.values(issues).filter((issue) => issue.state === searchParams.get("state")),
        );
      }
      if (rest === "/issues" && method === "POST") {
        const number = nextNumber++;
        issues[number] = {
          number,
          state: "open",
          ...body,
          labels: dropLabels ? [] : body.labels.map((name) => ({ name })),
          comments: [],
        };
        return json(201, issues[number]);
      }
      const match = rest.match(/^\/issues\/(\d+)(\/comments|\/labels)?$/);
      const issue = match && issues[match[1]];
      if (!issue) return json(404, { message: "Not Found" });
      if (!match[2] && method === "GET") return json(200, issue);
      if (!match[2] && method === "PATCH") return json(200, Object.assign(issue, body));
      if (match[2] === "/comments") {
        issue.comments.push(body.body);
        return json(201, {});
      }
      if (match[2] === "/labels") {
        issue.labels.push(...body.labels.map((name) => ({ name })));
        return json(200, issue.labels);
      }
    }

    const repo = Object.keys(upstream).find(
      (name) => pathname === `/repos/${name}` || pathname.startsWith(`/repos/${name}/`),
    );
    if (repo) {
      const state = upstream[repo];
      const rest = pathname.slice(`/repos/${repo}`.length);
      if (rest === "") return json(200, { default_branch: "main" });
      if (rest === "/commits/main") return json(200, state.history.at(-1));
      if (rest === "/commits") return json(200, state.history.toReversed());
      const compare = rest.match(/^\/compare\/(\w+)\.\.\.(\w+)$/);
      if (compare) {
        const from = state.history.findIndex((c) => c.sha === compare[1]);
        if (from === -1) return json(404, { message: "Not Found" });
        const commits = state.history.slice(from + 1);
        return json(200, {
          status: state.diverged ? "diverged" : "ahead",
          total_commits: commits.length,
          commits: commits.toReversed(),
          files: state.files ?? [],
        });
      }
    }
    throw new Error(`unexpected request ${method} ${pathname}`);
  };
  return { fetch, calls, issues };
}

const pin = (repo, reviewed, extra = {}) => ({
  repo,
  reviewed,
  reviewedOn: "2026-12-07",
  ...extra,
});

async function watch({ pins, github, env = SECRETS, apply = true, lastCommitAt = null }) {
  const out = [];
  const result = await run({
    pins: { repos: pins },
    apply,
    fetch: github.fetch,
    env,
    now: NOW,
    lastCommitAt,
    log: (line) => out.push(line),
    warn: (line) => out.push(line),
  });
  const written = result.files["pins.json"] ? JSON.parse(result.files["pins.json"]).repos : null;
  return { ...result, out: out.join("\n"), written };
}

const writes = (calls) => calls.filter((call) => call.method !== "GET");
const targetCalls = (calls) => calls.filter((call) => call.pathname.startsWith(`/repos/${TARGET}`));

describe("no pending review", () => {
  it("does nothing when the head is the reviewed commit, without needing the secrets", async () => {
    const github = fakeGitHub({ upstream: { [REPO]: { history: [commit("a")] } } });
    const result = await watch({ pins: [pin(REPO, sha("a"))], github, env: {} });

    assert.equal(result.failed, false);
    assert.deepEqual(result.files, {});
    assert.equal(result.message, null);
    assert.deepEqual(targetCalls(github.calls), []);
    assert.match(result.out, /no change since aaaaaaa/);
  });

  it("files a labelled issue when the head moved and records it as pending", async () => {
    const github = fakeGitHub({
      upstream: {
        [REPO]: {
          history: [commit("a"), commit("b", "2027-03-02", "Corrige cClassTrib\n\ndetalhe")],
          files: [
            { filename: "src/main/resources/db/tabela.sql", status: "modified" },
            { filename: "docs/NT-008.pdf", status: "added" },
            { filename: "src/test/java/CasoTest.java", status: "added" },
          ],
        },
      },
    });
    const result = await watch({ pins: [pin(REPO, sha("a"))], github });

    assert.equal(result.failed, false);
    const issue = github.issues[100];
    assert.equal(
      issue.title,
      "Receita Federal: revisar calculadora-rtc-regime-regular (aaaaaaa → bbbbbbb)",
    );
    assert.deepEqual(issue.labels, [{ name: "needs-triage" }]);
    assert.match(
      issue.body,
      /<!-- upstream-watch:ReceitaFederal\/calculadora-rtc-regime-regular@b{40} -->/,
    );
    assert.match(issue.body, /`bbbbbbb` 2027-03-02 Corrige cClassTrib/);
    assert.match(issue.body, /### Tabelas e regras em dados \(SQL\) \(1\)/);
    assert.match(issue.body, /### Notas técnicas, decisões e documentação \(1\)/);
    assert.match(issue.body, /### Casos de teste \(1\)/);
    assert.match(issue.body, /na nota de pesquisa sobre este repositório/);
    assert.match(issue.body, /glossário fiscal/);
    assert.match(issue.body, /Feche esta issue/);
    assert.deepEqual(result.written[0].pending, {
      head: sha("b"),
      issue: 100,
      filedOn: "2027-03-10",
    });
    assert.equal(result.written[0].reviewed, sha("a"));
    assert.match(
      result.message,
      /Registra a issue 100 para revisar calculadora-rtc-regime-regular em bbbbbbb/,
    );
  });

  it("adds the label through the labels endpoint when GitHub drops it on create", async () => {
    const github = fakeGitHub({
      upstream: { [REPO]: { history: [commit("a"), commit("b")] } },
      dropLabels: true,
    });
    await watch({ pins: [pin(REPO, sha("a"))], github });

    assert.ok(github.calls.some((call) => call.pathname.endsWith("/issues/100/labels")));
    assert.deepEqual(github.issues[100].labels, [{ name: "needs-triage" }]);
  });

  it("adopts an open issue a previous run filed but could not record", async () => {
    const github = fakeGitHub({
      upstream: { [REPO]: { history: [commit("a"), commit("b")] } },
      issues: {
        7: {
          number: 7,
          state: "open",
          body: `<!-- upstream-watch:${REPO}@${sha("b")} -->`,
          comments: [],
        },
      },
    });
    const result = await watch({ pins: [pin(REPO, sha("a"))], github });

    assert.deepEqual(writes(github.calls), []);
    assert.equal(result.written[0].pending.issue, 7);
    assert.match(result.out, /adopted open issue 7/);
  });
});

describe("pending review", () => {
  const pending = (issue, head) =>
    pin(REPO, sha("a"), { pending: { head: sha(head), issue, filedOn: "2027-03-01" } });

  it("waits while the issue is open and the head has not moved", async () => {
    const github = fakeGitHub({
      upstream: { [REPO]: { history: [commit("a"), commit("b")] } },
      issues: { 5: { number: 5, state: "open", body: "", comments: [] } },
    });
    const result = await watch({ pins: [pending(5, "b")], github });

    assert.deepEqual(writes(github.calls), []);
    assert.deepEqual(result.files, {});
    assert.match(result.out, /issue 5 open, awaiting review of bbbbbbb/);
  });

  it("refreshes the same issue and comments when the head moves again", async () => {
    const github = fakeGitHub({
      upstream: { [REPO]: { history: [commit("a"), commit("b"), commit("c")] } },
      issues: { 5: { number: 5, state: "open", title: "old", body: "old", comments: [] } },
    });
    const result = await watch({ pins: [pending(5, "b")], github });

    const issue = github.issues[5];
    assert.equal(
      issue.title,
      "Receita Federal: revisar calculadora-rtc-regime-regular (aaaaaaa → ccccccc)",
    );
    assert.match(issue.body, /\*\*Commits novos:\*\* 2/);
    assert.deepEqual(issue.comments, [
      "O repositório avançou para `ccccccc`. A descrição foi atualizada.",
    ]);
    assert.equal(Object.keys(github.issues).length, 1);
    assert.equal(result.written[0].pending.head, sha("c"));
    assert.equal(result.written[0].pending.issue, 5);
  });

  it("records the review when the issue is closed", async () => {
    const github = fakeGitHub({
      upstream: { [REPO]: { history: [commit("a"), commit("b")] } },
      issues: {
        5: { number: 5, state: "closed", closed_at: "2027-03-09T18:00:00Z", comments: [] },
      },
    });
    const result = await watch({ pins: [pending(5, "b")], github });

    assert.deepEqual(writes(github.calls), []);
    assert.deepEqual(result.written[0], pin(REPO, sha("b"), { reviewedOn: "2027-03-09" }));
    assert.match(
      result.message,
      /Registra calculadora-rtc-regime-regular como revisado em bbbbbbb \(issue 5\)/,
    );
  });

  it("records the review and files a new issue when upstream moved past the reviewed head", async () => {
    const github = fakeGitHub({
      upstream: { [REPO]: { history: [commit("a"), commit("b"), commit("c")] } },
      issues: {
        5: { number: 5, state: "closed", closed_at: "2027-03-09T18:00:00Z", comments: [] },
      },
    });
    const result = await watch({ pins: [pending(5, "b")], github });

    const issue = github.issues[100];
    assert.equal(
      issue.title,
      "Receita Federal: revisar calculadora-rtc-regime-regular (bbbbbbb → ccccccc)",
    );
    assert.match(issue.body, /\*\*Commits novos:\*\* 1/);
    assert.equal(result.written[0].reviewed, sha("b"));
    assert.deepEqual(result.written[0].pending, {
      head: sha("c"),
      issue: 100,
      filedOn: "2027-03-10",
    });
    assert.match(
      result.message,
      /^Atualiza o estado da vigilância\n\n- Registra .* revisado .*\n- Registra a issue 100/,
    );
  });

  it("files again when the pending issue no longer exists", async () => {
    const github = fakeGitHub({ upstream: { [REPO]: { history: [commit("a"), commit("b")] } } });
    const result = await watch({ pins: [pending(5, "b")], github });

    assert.equal(result.written[0].reviewed, sha("a"));
    assert.equal(result.written[0].pending.issue, 100);
    assert.match(result.out, /issue 5 no longer exists/);
  });
});

describe("rewritten history", () => {
  it("lists the latest commits when the reviewed commit is gone", async () => {
    const github = fakeGitHub({ upstream: { [REPO]: { history: [commit("x"), commit("y")] } } });
    await watch({ pins: [pin(REPO, sha("a"))], github });

    const { body } = github.issues[100];
    assert.match(body, /O histórico foi reescrito/);
    assert.match(body, /\*\*Commits novos:\*\* desconhecido/);
    assert.match(body, /A comparação não está disponível/);
    assert.match(body, /`yyyyyyy`.*\n- `xxxxxxx`/);
    assert.doesNotMatch(body, /\*\*Comparação:\*\*/);
  });

  it("flags a comparison whose status is not ahead", async () => {
    const github = fakeGitHub({
      upstream: { [REPO]: { history: [commit("a"), commit("b")], diverged: true } },
    });
    await watch({ pins: [pin(REPO, sha("a"))], github });

    assert.match(github.issues[100].body, /O histórico foi reescrito/);
    assert.match(github.issues[100].body, /\*\*Comparação:\*\*/);
  });
});

describe("missing or broken secrets", () => {
  it("fails with a clear message when a change needs the secrets, and still checks the rest", async () => {
    const github = fakeGitHub({
      upstream: {
        [REPO]: { history: [commit("a"), commit("b")] },
        [OTHER]: { history: [commit("d")] },
      },
    });
    const result = await watch({
      pins: [pin(REPO, sha("a")), pin(OTHER, sha("d"))],
      github,
      env: { GITHUB_TOKEN: "gh-token" },
    });

    assert.equal(result.failed, true);
    assert.ok(result.out.includes(`✘ ${REPO}: moved to bbbbbbb, but ${MISSING_TARGET}`));
    assert.match(result.out, /calculadora-rtc-gerador-danfse: no change/);
    assert.deepEqual(result.files, {});
    assert.deepEqual(targetCalls(github.calls), []);
  });

  it("fails when a pending review needs the secrets to read its issue", async () => {
    const github = fakeGitHub({ upstream: { [REPO]: { history: [commit("a"), commit("b")] } } });
    const pending = pin(REPO, sha("a"), { pending: { head: sha("b"), issue: 5 } });
    const result = await watch({ pins: [pending], github, env: { TARGET_TOKEN: "only-half" } });

    assert.equal(result.failed, true);
    assert.ok(result.out.includes(MISSING_TARGET));
  });

  it("never prints the target repository, and keeps the pin when the token is rejected", async () => {
    const github = fakeGitHub({
      upstream: { [REPO]: { history: [commit("a"), commit("b"), commit("c")] } },
      targetStatus: 401,
    });
    const pending = pin(REPO, sha("a"), { pending: { head: sha("b"), issue: 5 } });
    const result = await watch({ pins: [pending], github });

    assert.equal(result.failed, true);
    assert.match(
      result.out,
      /GitHub answered 401 for TARGET_REPO GET \/issues\/5 \(check that TARGET_TOKEN/,
    );
    assert.doesNotMatch(result.out, /acme|tracker/);
    assert.deepEqual(result.files, {});
  });

  it("keeps the pin as it was when filing the next issue fails after a closed review", async () => {
    const github = fakeGitHub({
      upstream: { [REPO]: { history: [commit("a"), commit("b"), commit("c")] } },
      issues: { 5: { number: 5, state: "closed", closed_at: "2027-03-09T18:00:00Z" } },
    });
    const original = github.fetch;
    github.fetch = async (url, init = {}) =>
      init.method === "POST" ? new Response("{}", { status: 500 }) : original(url, init);
    const pending = pin(REPO, sha("a"), { pending: { head: sha("b"), issue: 5 } });
    const result = await watch({ pins: [pending], github });

    assert.equal(result.failed, true);
    assert.deepEqual(result.files, {});
    assert.equal(result.message, null);
  });
});

describe("dry run", () => {
  it("prints the issue it would file and writes nothing", async () => {
    const github = fakeGitHub({ upstream: { [REPO]: { history: [commit("a"), commit("b")] } } });
    const result = await watch({ pins: [pin(REPO, sha("a"))], github, env: {}, apply: false });

    assert.equal(result.failed, false);
    assert.deepEqual(writes(github.calls), []);
    assert.deepEqual(result.files, {});
    assert.match(result.out, /would file "Receita Federal: revisar/);
  });
});

describe("keep-alive", () => {
  it("is due once the last commit is 45 days old", () => {
    assert.equal(keepAliveDue("2027-01-24T12:00:00Z", NOW), true);
    assert.equal(keepAliveDue("2027-01-25T12:00:01Z", NOW), false);
    assert.equal(keepAliveDue(null, NOW), false);
  });

  it("commits keepalive.txt when nothing else changed and the last commit is old", async () => {
    const github = fakeGitHub({ upstream: { [REPO]: { history: [commit("a")] } } });
    const result = await watch({
      pins: [pin(REPO, sha("a"))],
      github,
      env: {},
      lastCommitAt: "2027-01-01T00:00:00Z",
    });

    assert.deepEqual(Object.keys(result.files), ["keepalive.txt"]);
    assert.match(result.files["keepalive.txt"], /^2027-03-10T12:00:00.000Z\n/);
    assert.equal(result.message, "Mantém o agendamento ativo\n");
  });

  it("skips the keep-alive when the last commit is recent, on a dry run, or when pins change", async () => {
    const quiet = fakeGitHub({ upstream: { [REPO]: { history: [commit("a")] } } });
    const recent = await watch({
      pins: [pin(REPO, sha("a"))],
      github: quiet,
      lastCommitAt: "2027-03-01T00:00:00Z",
    });
    assert.deepEqual(recent.files, {});

    const dry = await watch({
      pins: [pin(REPO, sha("a"))],
      github: quiet,
      apply: false,
      lastCommitAt: "2027-01-01T00:00:00Z",
    });
    assert.deepEqual(dry.files, {});

    const moved = fakeGitHub({ upstream: { [REPO]: { history: [commit("a"), commit("b")] } } });
    const filed = await watch({
      pins: [pin(REPO, sha("a"))],
      github: moved,
      lastCommitAt: "2027-01-01T00:00:00Z",
    });
    assert.deepEqual(Object.keys(filed.files), ["pins.json"]);
  });
});

describe("pins.json", () => {
  it("lists each Portal Nacional page once, with a checksum or status per file", async () => {
    const { pages } = JSON.parse(await readFile(new URL("../pins.json", import.meta.url), "utf8"));
    assert.equal(new Set(pages.map((page) => page.url)).size, pages.length);
    for (const page of pages) {
      assert.match(page.url, /^https:\/\/www\.gov\.br\/nfse\//);
      assert.match(page.reviewedOn, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(Object.keys(page.reviewed).length > 0);
      for (const [url, sum] of Object.entries(page.reviewed)) {
        assert.match(url, /^https:\/\/www\.gov\.br\/.+\.\w+$/);
        assert.match(sum, /^([0-9a-f]{64}|HTTP \d{3})$/);
      }
    }
  });

  it("lists each upstream repository once, with a full commit", async () => {
    const { repos } = JSON.parse(await readFile(new URL("../pins.json", import.meta.url), "utf8"));
    assert.equal(new Set(repos.map((entry) => entry.repo)).size, repos.length);
    for (const entry of repos) {
      assert.match(entry.repo, /^ReceitaFederal\/[\w.-]+$/);
      assert.match(entry.reviewed, /^[0-9a-f]{40}$/);
      assert.match(entry.reviewedOn, /^\d{4}-\d{2}-\d{2}$/);
      if (entry.pending) {
        assert.match(entry.pending.head, /^[0-9a-f]{40}$/);
        assert.ok(Number.isInteger(entry.pending.issue));
      }
    }
  });
});

describe("Portal Nacional pages", () => {
  const PAGE = "https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/rtc";
  const NT = `${PAGE}/nt-009-se-cgnfse-v1-02.pdf`;
  const ANEXO = `${PAGE}/anexovi-v1-04-02.xlsx`;
  const NOVO = `${PAGE}/anexovi-v1-05-00.xlsx`;
  const digest = (text) =>
    createHash("sha256").update(Buffer.from(text)).digest("hex");

  /** gov.br stand-in in front of the GitHub fake; `files` maps a download address to content. */
  function portal(github, files, { pageStatus = 200 } = {}) {
    const links = Object.keys(files)
      .map((url) => `<a href="${url.replace("https://www.gov.br", "")}/@@download/file">x</a>`)
      .join("");
    return async (url, init = {}) => {
      if (!url.startsWith("https://www.gov.br/")) return github.fetch(url, init);
      assert.match(init.headers["User-Agent"], /^rfb-upstream-watch/);
      if (url === PAGE) {
        return new Response(`<html><a href="/outra-pagina">p</a>${links}</html>`, {
          status: pageStatus,
        });
      }
      const file = url.replace(/\/@@download\/file$/, "");
      if (!(file in files)) return new Response("", { status: 404 });
      return new Response(files[file], { status: files[file] === null ? 404 : 200 });
    };
  }

  const pagePin = (reviewed, extra = {}) => ({
    name: "Notas técnicas e anexos",
    url: PAGE,
    reviewed,
    reviewedOn: "2026-12-14",
    ...extra,
  });

  async function watchPages({ pages, fetch, env = SECRETS, apply = true }) {
    const out = [];
    const result = await run({
      pins: { repos: [], pages },
      apply,
      fetch,
      env,
      now: NOW,
      log: (line) => out.push(line),
      warn: (line) => out.push(line),
    });
    const written = result.files["pins.json"] ? JSON.parse(result.files["pins.json"]).pages : null;
    return { ...result, out: out.join("\n"), written };
  }

  it("normalizes the download suffixes and ignores links that are not files", () => {
    const links = documentLinks(
      '<a href="/a/nt.pdf/@@display-file/file"></a><a href="/a/b.xlsx"></a><a href="/a/b.xlsx/@@download/file"></a><a href="/a/pagina"></a>',
      PAGE,
    );
    assert.deepEqual([...links.keys()], [
      "https://www.gov.br/a/b.xlsx",
      "https://www.gov.br/a/nt.pdf",
    ]);
  });

  it("does nothing while the files are the reviewed ones", async () => {
    const github = fakeGitHub({ upstream: {} });
    const fetch = portal(github, { [NT]: "nt", [ANEXO]: "anexo" });
    const result = await watchPages({
      pages: [pagePin({ [NT]: digest("nt"), [ANEXO]: digest("anexo") })],
      fetch,
      env: {},
    });
    assert.equal(result.failed, false);
    assert.equal(result.message, null);
    assert.match(result.out, /no change in 2 files/);
  });

  it("files one issue listing new, removed and changed files, then records the review", async () => {
    const github = fakeGitHub({ upstream: {} });
    const reviewed = { [NT]: digest("nt"), [ANEXO]: digest("anexo") };
    let fetch = portal(github, { [NT]: "nt v2", [NOVO]: "novo" });
    const filed = await watchPages({ pages: [pagePin(reviewed)], fetch });

    const issue = github.issues[100];
    assert.equal(issue.title, "Portal Nacional: revisar Notas técnicas e anexos (+1 −1 ~1)");
    assert.match(issue.body, /## Arquivos novos \(1\)\n\n- \[anexovi-v1-05-00\.xlsx\]/);
    assert.match(issue.body, /## Arquivos retirados da página \(1\)\n\n- \[anexovi-v1-04-02\.xlsx\]/);
    assert.match(issue.body, /## Arquivos alterados no mesmo endereço \(1\)\n\n- \[nt-009/);
    assert.match(issue.body, /não prova que ele está ativo/);
    assert.deepEqual(filed.written[0].pending.files, { [NT]: digest("nt v2"), [NOVO]: digest("novo") });
    assert.deepEqual(filed.written[0].reviewed, reviewed);

    // Same files on the next run: nothing to do while the issue is open.
    const waiting = await watchPages({ pages: filed.written, fetch });
    assert.match(waiting.out, /issue 100 open, awaiting review/);
    assert.equal(waiting.message, null);

    // Changed again before the review: the same issue is refreshed.
    fetch = portal(github, { [NT]: "nt v3", [NOVO]: "novo" });
    const refreshed = await watchPages({ pages: filed.written, fetch });
    assert.match(refreshed.out, /refreshed issue 100/);
    assert.equal(issue.comments.length, 1);
    assert.equal(Object.keys(github.issues).length, 1);

    // Closing the issue records the files it covers as reviewed.
    Object.assign(issue, { state: "closed", closed_at: "2027-03-11T10:00:00Z" });
    const closed = await watchPages({ pages: refreshed.written, fetch });
    assert.deepEqual(closed.written[0].reviewed, { [NT]: digest("nt v3"), [NOVO]: digest("novo") });
    assert.equal(closed.written[0].reviewedOn, "2027-03-11");
    assert.equal(closed.written[0].pending, undefined);
    assert.match(closed.out, /no change in 2 files/);
  });

  it("records a file that stopped loading, but retries a page the portal failed to serve", async () => {
    const github = fakeGitHub({ upstream: {} });
    const reviewed = { [NT]: digest("nt") };
    const missing = await watchPages({
      pages: [pagePin(reviewed)],
      fetch: portal(github, { [NT]: null }),
    });
    assert.deepEqual(missing.written[0].pending.files, { [NT]: "HTTP 404" });

    const down = await watchPages({
      pages: [pagePin(reviewed)],
      fetch: portal(github, { [NT]: "nt" }, { pageStatus: 503 }),
    });
    assert.equal(down.failed, true);
    assert.equal(down.written, null);
    assert.match(down.out, /the portal answered 503/);
  });

  it("dry run shows the issue it would file and writes nothing", async () => {
    const github = fakeGitHub({ upstream: {} });
    const result = await watchPages({
      pages: [pagePin({})],
      fetch: portal(github, { [NT]: "nt" }),
      apply: false,
      env: {},
    });
    assert.deepEqual(result.files, {});
    assert.match(result.out, /would file "Portal Nacional: revisar Notas técnicas e anexos \(\+1\)"/);
  });
});
