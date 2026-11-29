import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdir, mkdtemp, readFile, rm} from "node:fs/promises";
import {join, resolve} from "node:path";
import {performance} from "node:perf_hooks";
import {pathToFileURL} from "node:url";
import {build} from "esbuild";
import {JSDOM} from "jsdom";

const [baseRef, headRef, first] = process.argv.slice(2);
assert(baseRef && headRef && ["base", "head"].includes(first),
  "Usage: node benchmarks/paragraph-input.mjs BASE_SHA HEAD_SHA base|head");
const git = (...args) => execFileSync("git", args);
const commits = [baseRef, headRef].map(ref => git("rev-parse", "--verify", ref + "^{commit}").toString().trim());
git("diff", "--quiet", ...commits, "--", "package-lock.json", "tests/support.ts", "public/index.html");
process.env.TZ = "Australia/Melbourne";
Date.now = () => Date.UTC(2025, 3, 5, 16); // Identical persisted touchedMs on both sides.
const scratch = await mkdtemp(resolve(".test-build-paragraph-"));
const warmups = 20, pairs = 60;

async function load(commit, side) {
  const dir = join(scratch, side);
  await mkdir(dir);
  const archive = git("archive", commit, "src", "tests/support.ts", "public/.well-known", "public/index.html");
  execFileSync("tar", ["xf", "-", "-C", dir], {input: archive});
  const outfile = join(dir, "api.mjs");
  await build({stdin: {contents: ['src/drafts', 'src/view', 'tests/support']
    .map(module => `export * from "./${module}.ts";`).join("\n"), resolveDir: dir},
    bundle: true, packages: "external", platform: "node", format: "esm", outfile});
  return {api: await import(pathToFileURL(outfile)), html: await readFile(join(dir, "public/index.html"), "utf8")};
}

function fixture({api, html}, body) {
  const {window} = new JSDOM(html, {url: "https://journal.fixture/"});
  const {document} = window, storage = api.memoryStorage(), drafts = new api.JournalDrafts(storage);
  const id = "018e0000-0000-7000-8000-000000000050";
  drafts.put({...drafts.blank(null, new Date(Date.now())), id, body, path: "journal/page.md"});
  const view = api.mountJournal(document, drafts, null);
  const page = document.getElementById("page"), count = document.getElementById("word-count");
  return {
    write(text) {
      page.value = text;
      page.dispatchEvent(new window.Event("input", {bubbles: true}));
    },
    snapshot(expected) {
      assert.equal(view.currentDraft().body, expected);
      assert.equal(storage.length, 1);
      const bytes = storage.getItem("journal.native.note." + id);
      assert.equal(JSON.parse(bytes).body, expected);
      return [bytes, count.textContent, count.hidden];
    },
    close() {view.dispose(); window.close();},
  };
}

function bodyOf(unit) {
  const prefix = unit.repeat(Math.floor(55_000 / Buffer.byteLength(unit)));
  return prefix + "a".repeat(55_000 - Buffer.byteLength(prefix));
}

function quantiles(samples) {
  samples.sort((a, b) => a - b);
  return [0.5, 0.95].map(q => samples[Math.ceil(samples.length * q) - 1]);
}

try {
  const versions = await Promise.all(commits.map((c, i) => load(c, String(i))));
  console.log(JSON.stringify({commits, first, node: process.version, icu: process.versions.icu, warmups, pairs}));
  let regressed = false;
  for (const [shape, unit] of [
    ["ascii-lines", "Morning walk by the creek.\n"],
    ["unicode-lines", "Cafe\u0301 👩🏽‍🌾 昨日 ภาษาไทย.\n"],
    ["unicode-paragraph", "Cafe\u0301 👩🏽‍🌾 昨日 ภาษาไทย. "],
  ]) {
    const body = bodyOf(unit);
    for (const [edit, suffix] of [["Return", "\n"], ["paste", "\nFirst line.\n日本語 👩🏽‍🌾"]]) {
      const sides = versions.map(version => fixture(version, body));
      const samples = [[], []], next = body + suffix;
      try {
        for (let round = 0; round < warmups + pairs; round++) {
          const startSide = (round + Number(first === "head")) % 2;
          for (const i of [startSide, 1 - startSide]) {
            sides[i].write(body);
            const start = performance.now();
            sides[i].write(next);
            const elapsed = performance.now() - start;
            if (round >= warmups) samples[i].push(elapsed);
          }
          assert.deepEqual(sides[0].snapshot(next), sides[1].snapshot(next));
        }
      } finally {for (const side of sides) side.close();}
      const [base, head] = samples.map(quantiles);
      console.log(JSON.stringify({shape, edit, base, head}));
      if (head.some((value, i) => value > base[i])) regressed = true;
    }
  }
  assert(!regressed, "A candidate median or p95 exceeded its baseline");
} finally {await rm(scratch, {recursive: true, force: true});}
