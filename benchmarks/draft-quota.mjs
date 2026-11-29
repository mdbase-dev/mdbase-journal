import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtemp, rm} from "node:fs/promises";
import {join, resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {build} from "esbuild";

const [base, head, first] = process.argv.slice(2);
assert(base && head && ["base", "head"].includes(first),
  "Usage: node benchmarks/draft-quota.mjs BASE HEAD base|head");
const git = (...args) => execFileSync("git", args);
const commits = [base, head].map(ref => git("rev-parse", "--verify", ref + "^{commit}").toString().trim());
git("diff", "--quiet", ...commits, "--", "package-lock.json");
const scratch = await mkdtemp(resolve(".test-build-quota-"));
const warmups = 24, pairs = 80, batch = 80;
const prefix = "journal.native.note.";
Date.now = () => Date.UTC(2026, 10, 28, 12);

async function load(commit, side) {
  const outfile = join(scratch, side + ".mjs");
  await build({stdin: {contents: git("show", commit + ":src/drafts.ts").toString(), resolveDir: resolve("src"), loader: "ts", sourcefile: "src/drafts.ts"},
    bundle: true, packages: "external", platform: "node", format: "esm", outfile});
  return (await import(pathToFileURL(outfile))).JournalDrafts;
}

function fixture(JournalDrafts, size) {
  const slots = new Map([["journal.prefs.v2", '{"folder":"journal","theme":"system"}'], ["shared.other", "unrelated"]]);
  const storage = {
    get length() {return slots.size;},
    key: index => keys[index] ?? null,
    getItem: key => slots.get(key) ?? null,
    setItem: (key, value) => {assert(slots.has(key)); slots.set(key, value);},
    removeItem: () => assert.fail("In-budget writes must not prune"),
  };
  const drafts = new JournalDrafts(storage);
  let current;
  for (let i = 0; i < size; i++) {
    const date = new Date(Date.now() - i * 86_400_000);
    const id = "018e0000-0000-7000-8000-" + String(i).padStart(12, "0");
    current = {...drafts.blank(null, date), id, body: "Morning notes 🌿", path: "journal/" + i + ".md"};
    slots.set(prefix + id, JSON.stringify(current));
  }
  const keys = [...slots.keys()];
  current = drafts.get(current.id);
  const currentKey = prefix + current.id;
  const unchanged = [...slots].slice(0, -1);
  return function sample(round) {
    const snapshots = [];
    let elapsed = 0;
    for (let i = 0; i < batch; i++) {
      const replacement = "Morning notes 🌿 " + (round * batch + i);
      const before = process.hrtime.bigint();
      current = drafts.updateBody(current, replacement, current.path, true);
      elapsed += Number(process.hrtime.bigint() - before);
      assert.equal(current.body, replacement);
      assert.deepEqual([...slots].slice(0, -1), unchanged);
      assert.equal([...slots.keys()].at(-1), currentKey);
      snapshots.push([current, slots.get(currentKey)]);
    }
    return {elapsed: elapsed / batch / 1000, snapshots};
  };
}

try {
  const versions = await Promise.all(commits.map((commit, side) => load(commit, String(side))));
  console.log(JSON.stringify({commits, first, warmups, pairs, batch, node: process.version}));
  let regressed = false;
  for (const size of [32, 100, 240]) {
    const sides = versions.map(version => fixture(version, size));
    const samples = [[], []];
    for (let round = 0; round < warmups + pairs; round++) {
      const start = (round + Number(first === "head")) % 2;
      const a = sides[start](round), b = sides[1 - start](round);
      assert.deepEqual(a.snapshots, b.snapshots);
      if (round >= warmups) {
        samples[start].push(a.elapsed);
        samples[1 - start].push(b.elapsed);
      }
    }
    const [[baseMedian, baseP95], [headMedian, headP95]] = samples.map(values => {
      values.sort((a, b) => a - b);
      return [(values[pairs / 2 - 1] + values[pairs / 2]) / 2, values[Math.ceil(.95 * pairs) - 1]];
    });
    if (headMedian >= baseMedian || headP95 >= baseP95) regressed = true;
    console.log(JSON.stringify({size, unit: "µs/write", baseMedian, headMedian, baseP95, headP95}));
  }
  if (regressed) process.exitCode = 1;
} finally {
  await rm(scratch, {recursive: true, force: true});
}
