import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdir, mkdtemp, rm} from "node:fs/promises";
import {join, resolve} from "node:path";
import {performance} from "node:perf_hooks";
import {setTimeout} from "node:timers/promises";
import {pathToFileURL} from "node:url";
import {build} from "esbuild";
import {JSDOM} from "jsdom";

const [baseRef, headRef = "HEAD", pickerFirst] = process.argv.slice(2);
assert(baseRef && [undefined, "base", "head"].includes(pickerFirst),
  "Usage: node benchmarks/draft-inventory.mjs BASE_SHA [HEAD_SHA [base|head]] (specify a starting side for picker-only runs)");
process.env.TZ = "Australia/Melbourne";
const git = (...args) => execFileSync("git", args);
const commits = [baseRef, headRef].map(ref => git("rev-parse", "--verify", ref + "^{commit}").toString().trim());
git("diff", "--quiet", ...commits, "--", "package-lock.json", "tests/support.ts", "public/index.html");
const scratch = await mkdtemp(resolve(".test-build-inventory-"));
const html = git("show", commits[0] + ":public/index.html").toString();
const warmups = 20, pairs = 40;
const type = {name: "collection-owned-entry", createdField: "created"};

async function load(commit, side) {
  const dir = join(scratch, side);
  await mkdir(dir);
  const archive = git("archive", commit, "src", "public/.well-known", "tests/support.ts");
  execFileSync("tar", ["xf", "-", "-C", dir], {input: archive});
  const outfile = join(dir, "journal.mjs");
  await build({stdin: {contents: ['src/journal-data', 'src/drafts', 'src/view', 'tests/support']
    .map(module => `export * from "./${module}.ts";`).join("\n"), resolveDir: dir},
    bundle: true, packages: "external", platform: "node", format: "esm", outfile});
  return import(pathToFileURL(outfile));
}

function history(size) {
  return Array.from({length: size}, (_, index) => ({
    id: `018e0000-0000-7000-8000-${String(index).padStart(12, "0")}`, path: `journal/${index}.md`,
    types: [type.name], frontmatter: {created: new Date(Date.UTC(2026, 9, 3, 12, index * 30)).toISOString()},
  }));
}

async function fixture(api, sdk, records) {
  const storage = api.memoryStorage(), drafts = new api.JournalDrafts(storage);
  const {window} = new JSDOM(html, {url: "https://journal.fixture/"});
  const doc = window.document, view = api.mountJournal(doc, drafts, sdk.mdbase);
  const originals = new Map();
  const prefix = "Cafe\u0301 🌿 日本語\r\n".repeat(1600);
  for (const row of records.slice(-8)) {
    const body = prefix + "x".repeat(55000 - Buffer.byteLength(prefix + row.id)) + row.id;
    const key = "journal.native.note." + row.id;
    const draft = {...drafts.blank(sdk.connection.id, new Date(row.frontmatter.created)), id: row.id, recordId: row.id,
      path: row.path, body, savedBody: body, finished: true};
    const bytes = JSON.stringify(draft);
    storage.setItem(key, bytes);
    originals.set(key, bytes);
  }
  const dialog = doc.getElementById("entries");
  dialog.showModal = () => dialog.setAttribute("open", "");
  doc.getElementById("browse-button").click();
  const range = doc.getElementById("entry-range"), list = doc.getElementById("entry-list");
  for (let i = 0; i < 200 && range.textContent !== `1–50 of ${records.length}`; i++) await setTimeout(5);
  assert.equal(range.textContent, `1–50 of ${records.length}`);
  const data = new api.JournalData(sdk.connection, drafts);
  const older = doc.getElementById("older-entries"), newer = doc.getElementById("newer-entries");
  return {
    list: () => drafts.list(),
    async first() {
      const fresh = new api.JournalData(sdk.connection, drafts);
      try {return await fresh.entries([type]);} finally {fresh.release();}
    },
    refresh: () => data.entries([type]),
    older: () => older.click(),
    newer: () => newer.click(),
    pageSnapshot(metric) {
      assert.equal(range.textContent, `${metric === "newer" ? "1–50" : "51–100"} of ${records.length}`);
      return [list.innerHTML, range.textContent, older.disabled, newer.disabled, doc.activeElement?.dataset.entryId];
    },
    checkBytes() {
      assert.equal(storage.length, originals.size);
      for (const [key, bytes] of originals) assert.equal(storage.getItem(key), bytes);
    },
    close() {data.release(); view.dispose(); window.close();},
  };
}

function result(metric, value, side) {
  if (metric === "older" || metric === "newer") return side.pageSnapshot(metric);
  if (metric === "list") return value;
  return value.map(({id, created, createdMs, path}) => [id, created, createdMs, path]);
}
function quantile(values, q) {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil(q * sorted.length) - 1];
}

try {
  const versions = await Promise.all(commits.map((commit, i) => load(commit, String(i))));
  console.log(JSON.stringify({base: commits[0], head: commits[1], node: process.version, pickerFirst, warmups, pairs}));
  let regressed = false;
  for (const size of [100, 1000, 10000]) {
    const sdk = await versions[0].applicationFixture(), records = history(size);
    sdk.records.pages = async function* () {
      for (let i = 0; i < size; i += 500) yield {complete: true, records: records.slice(i, i + 500)};
    };
    const sides = [];
    try {
      for (const version of versions) sides.push(await fixture(version, sdk, records));
      for (const metric of (pickerFirst ? ["older", "newer"] : ["list", "first", "refresh", "older", "newer"])) {
        const samples = [[], []];
        for (let round = 0; round < warmups + pairs; round++) {
          if (metric === "newer") for (const side of sides) side.older();
          const results = [];
          for (const i of (round + Number(pickerFirst === "head")) % 2 ? [1, 0] : [0, 1]) {
            const start = performance.now();
            results[i] = await sides[i][metric]();
            const elapsed = performance.now() - start;
            if (round >= warmups) samples[i].push(elapsed);
          }
          assert.deepEqual(result(metric, results[0], sides[0]), result(metric, results[1], sides[1]));
          for (const side of sides) side.checkBytes();
          if (metric === "older") for (const side of sides) side.newer();
        }
        const [base, head] = samples.map(values => [0.5, 0.95].map(q => quantile(values, q)));
        regressed ||= head.some((value, i) => value > base[i]);
        console.log(JSON.stringify({size, metric, base, head}));
      }
    } finally {for (const side of sides) side.close(); await sdk.fixture.close();}
  }
  assert(!regressed, "A candidate median or p95 exceeded its baseline");
} finally {await rm(scratch, {recursive: true, force: true});}
