import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtemp, rm} from "node:fs/promises";
import {join, resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {build} from "esbuild";

const [base, head, first] = process.argv.slice(2);
assert(base && head && ["base", "head"].includes(first));
const scratch = await mkdtemp(resolve(".test-build-flat-"));
const warmups = 20, pairs = 60;
try {
  const versions = [];
  for (const ref of [base, head]) {
    const source = execFileSync("git", ["show", ref + ":src/drafts.ts"], {encoding: "utf8"});
    const outfile = join(scratch, versions.length + ".mjs");
    await build({stdin: {contents: source, loader: "ts", resolveDir: process.cwd()}, outfile,
      bundle: true, platform: "node", packages: "external", format: "esm"});
    versions.push((await import(pathToFileURL(outfile))).JournalDrafts);
  }
  for (const [count, chars] of [[4, 512], [32, 8192], [96, 12288]]) {
    const slots = new Map();
    for (let i = 0; i < count; i++) {
      const id = "018e0000-0000-7000-8000-" + String(i).padStart(12, "0");
      const createdMs = Date.UTC(2025, 0, count - i);
      slots.set("journal.native.note." + id, JSON.stringify({id, created: new Date(createdMs).toISOString(),
        createdMs, body: "記".repeat(chars) + i, path: null, targetCollectionId: null, recordId: null,
        savedBody: null, createAttempt: null, finished: false, touchedMs: createdMs,
        ...(i === 0 ? {extension: {values: [i]}} : {})}));
    }
    const keys = [...slots.keys()];
    const storage = {length: keys.length, key: i => keys[i], getItem: key => slots.get(key) ?? null};
    const sides = versions.map(Drafts => new Drafts(storage));
    const samples = [[], []];
    for (let i = 0; i < warmups + pairs; i++) {
      const results = [];
      for (const side of (i + Number(first === "head")) % 2 ? [1, 0] : [0, 1]) {
        const start = performance.now();
        results[side] = sides[side].list();
        const elapsed = performance.now() - start;
        if (i >= warmups) samples[side].push(elapsed);
      }
      assert.deepEqual(results[0], results[1]);
      for (const rows of results) {
        assert.equal(rows.length, count);
        assert.deepEqual(rows.at(-1).extension.values, [0]);
        rows.at(-1).extension.values.push(1);
        rows[0].body = "caller edit";
      }
    }
    const [baseline, candidate] = samples.map(times => {
      times.sort((a, b) => a - b);
      return [0.5, 0.95].map(q => times[Math.ceil(q * times.length) - 1]);
    });
    console.log(JSON.stringify({first, count, chars, baseline, candidate}));
    assert(candidate.every((time, i) => time < baseline[i]));
  }
} finally {await rm(scratch, {recursive: true, force: true});}
