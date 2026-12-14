import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { canonicalUrl, pageChange, pageIssue, snapshotOf, textLines } from "../portal.mjs";
import { run } from "../watch.mjs";

const TARGET = "acme/tracker";
const SECRETS = { TARGET_REPO: TARGET, TARGET_TOKEN: "target-token" };
const NOW = new Date("2027-03-10T12:00:00Z");
const PATH = "pt-br/biblioteca/documentacao-tecnica/rtc";

const link = (text, url) => ({ type: "link", data: { url }, children: [{ text }] });
const paragraph = (...children) => ({ type: "p", children });

/** A page as the Plone REST API serves it: blocks in layout order and the files in its folder. */
function page({ files = [], lines = [], modified = "2027-03-01T10:00:00+00:00" } = {}) {
  const blocks = {};
  const items = [];
  lines.forEach((line, i) => {
    blocks[`b${i}`] = { "@type": "slate", value: [line], plaintext: "duplicado" };
    items.push(`b${i}`);
  });
  return {
    title: "RTC",
    description: "Documentação técnica",
    modified,
    blocks,
    blocks_layout: { items },
    items: [
      { "@type": "Link", "@id": "https://www.gov.br/nfse/pt-br/x", title: "atalho" },
      ...files.map(([name, size, date]) => ({
        "@type": "File",
        "@id": `https://www.gov.br/nfse/${PATH}/${name}`,
        title: name,
        getObjSize: size,
        modified: `${date}T10:00:00+00:00`,
      })),
    ],
  };
}

const NT8 = ["nt-008-v1-03.pdf", "1.7 MB", "2026-12-11"];
const ANEXO_VI = ["anexovi-v1-04-02.xlsx", "289.4 KB", "2026-10-23"];

/** gov.br serves `content`; everything else is the target tracker. */
function fakes(content, issues = {}) {
  const calls = [];
  let next = 300;
  const json = (status, body) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetch = async (url, init = {}) => {
    const { hostname, pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ hostname, method, pathname, body });
    if (hostname === "www.gov.br") {
      assert.equal(pathname, `/nfse/++api++/${PATH}`);
      assert.equal(searchParams.get("b_size"), "500");
      return typeof content === "number" ? json(content, {}) : json(200, content);
    }
    const rest = pathname.slice(`/repos/${TARGET}`.length);
    if (rest === "/issues" && method === "GET") {
      return json(200, Object.values(issues).filter((i) => i.state === searchParams.get("state")));
    }
    if (rest === "/issues" && method === "POST") {
      const number = next++;
      issues[number] = { number, state: "open", ...body, labels: body.labels.map((name) => ({ name })), comments: [] };
      return json(201, issues[number]);
    }
    const match = rest.match(/^\/issues\/(\d+)(\/comments)?$/);
    const issue = match && issues[match[1]];
    if (!issue) return json(404, {});
    if (!match[2] && method === "GET") return json(200, issue);
    if (!match[2] && method === "PATCH") return json(200, Object.assign(issue, body));
    issue.comments.push(body.body);
    return json(201, {});
  };
  return { fetch, calls, issues };
}

const pin = (extra = {}) => ({ path: PATH, name: "Notas técnicas e anexos da RTC", reviewed: null, reviewedOn: null, ...extra });

async function watch(pages, fake, { apply = true, env = SECRETS } = {}) {
  const out = [];
  const result = await run({
    pins: { repos: [], pages },
    apply,
    fetch: fake.fetch,
    env,
    now: NOW,
    log: (line) => out.push(line),
    warn: (line) => out.push(line),
  });
  const written = result.files["pins.json"] ? JSON.parse(result.files["pins.json"]).pages : null;
  return { ...result, out: out.join("\n"), written };
}

describe("page snapshot", () => {
  it("reads text and link targets in layout order, without the duplicated plaintext", () => {
    const lines = textLines([
      paragraph({ text: "Nota Técnica " }, link("008 v1.03", "https://www.gov.br/nfse/a.pdf/@@display-file/file")),
    ]);
    assert.deepEqual(lines, ["Nota Técnica 008 v1.03 </nfse/a.pdf>"]);
  });

  it("drops the host and the Plone view from addresses", () => {
    assert.equal(canonicalUrl("https://www.gov.br/nfse/x.xlsx/@@download/file"), "/nfse/x.xlsx");
    assert.equal(canonicalUrl("/nfse/y.pdf/view"), "/nfse/y.pdf");
  });

  it("keeps only files, and the fingerprint ignores the page's own modification date", () => {
    const a = snapshotOf(page({ files: [NT8] }));
    const b = snapshotOf(page({ files: [NT8], modified: "2027-03-09T00:00:00+00:00" }));
    assert.equal(a.documents.length, 1);
    assert.equal(a.fingerprint, b.fingerprint);
  });

  it("names added, removed and replaced documents and the text lines that changed", () => {
    const before = snapshotOf(page({ files: [NT8, ANEXO_VI], lines: [paragraph({ text: "Release 3 em 08/12" })] }));
    const after = snapshotOf(
      page({
        files: [[NT8[0], "1.8 MB", "2027-03-02"], ["anexovi-v1-05-00.xlsx", "300 KB", "2027-03-02"]],
        lines: [paragraph({ text: "Release 4 em 01/04" })],
      }),
    );
    const change = pageChange(before, after);
    assert.deepEqual(change.added.map((d) => d.title), ["anexovi-v1-05-00.xlsx"]);
    assert.deepEqual(change.removed.map((d) => d.title), ["anexovi-v1-04-02.xlsx"]);
    assert.deepEqual(change.changed.map((d) => d.after.size), ["1.8 MB"]);
    assert.deepEqual(change.linesAdded, ["Release 4 em 01/04"]);
    assert.deepEqual(change.linesRemoved, ["Release 3 em 08/12"]);
    const { body } = pageIssue(pin(), before, after, "2026-12-14");
    assert.match(body, /publicação de ativação/);
    assert.match(body, /Retirados \(1\)/);
  });
});

describe("page watch", () => {
  it("files a first review that lists every document, and records it as pending", async () => {
    const fake = fakes(page({ files: [NT8, ANEXO_VI] }));
    const { written, message, out } = await watch([pin()], fake);
    const [issue] = Object.values(fake.issues);
    assert.equal(issue.title, "Portal da NFS-e: primeira revisão de Notas técnicas e anexos da RTC");
    assert.match(issue.body, /Publicados \(2\)/);
    assert.deepEqual(issue.labels, [{ name: "needs-triage" }]);
    assert.equal(written[0].pending.issue, issue.number);
    assert.equal(written[0].reviewed, null);
    assert.match(message, /Registra a issue 300/);
    assert.doesNotMatch(out, /acme/);
  });

  it("records the review when the issue is closed and stays quiet while nothing changes", async () => {
    const content = page({ files: [NT8] });
    const snapshot = snapshotOf(content);
    const issues = { 7: { number: 7, state: "closed", closed_at: "2027-03-05T12:00:00Z", body: "" } };
    const fake = fakes(content, issues);
    const { written } = await watch([pin({ pending: { issue: 7, filedOn: "2027-03-01", snapshot } })], fake);
    assert.equal(written[0].reviewed.fingerprint, snapshot.fingerprint);
    assert.equal(written[0].reviewedOn, "2027-03-05");
    assert.equal(written[0].pending, undefined);
    const again = await watch(written, fakes(content));
    assert.equal(again.written, null);
    assert.match(again.out, /no change since the review/);
  });

  it("refreshes the open issue when the page changes again before the review", async () => {
    const reviewed = snapshotOf(page({ files: [NT8] }));
    const pending = snapshotOf(page({ files: [NT8, ANEXO_VI] }));
    const issues = { 8: { number: 8, state: "open", body: "", comments: [] } };
    const fake = fakes(page({ files: [NT8, ANEXO_VI, ["nt-009-v1-03.pdf", "700 KB", "2027-03-08"]] }), issues);
    const { written } = await watch(
      [pin({ reviewed, reviewedOn: "2026-12-14", pending: { issue: 8, filedOn: "2027-03-01", snapshot: pending } })],
      fake,
    );
    assert.match(issues[8].body, /Novos \(2\)/);
    assert.equal(issues[8].comments.length, 1);
    assert.equal(written[0].pending.snapshot.documents.length, 3);
    assert.equal(written[0].reviewed.fingerprint, reviewed.fingerprint);
  });

  it("keeps the pin when gov.br fails, and a dry run writes nothing", async () => {
    const failing = await watch([pin()], fakes(503));
    assert.equal(failing.failed, true);
    assert.equal(failing.written, null);
    assert.match(failing.out, /gov.br answered 503/);
    const dry = await watch([pin()], fakes(page({ files: [NT8] })), { apply: false, env: {} });
    assert.match(dry.out, /would file "Portal da NFS-e: primeira revisão/);
    assert.deepEqual(dry.files, {});
  });
});
