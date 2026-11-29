import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import {build} from "esbuild";

const require = createRequire(new URL("../tools/smoke/package.json", import.meta.url));
const {chromium} = require("playwright");
const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = await readFile(new URL("./browser-fixture.mjs", import.meta.url), "utf8");
async function assetsFor(directory) {
  const bundle = await build({stdin: {contents: fixture, resolveDir: resolve(directory, "benchmarks")},
    bundle: true, write: false, format: "iife", globalName: "JournalFixture", define: {"process.env.NODE_ENV": '"production"'}});
  const packages = createRequire(resolve(directory, "package.json"));
  const styles = await build({entryPoints: [packages.resolve("@mdbase-dev/ui/collections.css")], bundle: true, write: false});
  return new Map([
    ["/", ["text/html", await readFile(resolve(directory, "public/index.html"), "utf8")]],
    ["/journal.js", ["text/javascript", bundle.outputFiles[0].text + "\nglobalThis.JournalFixture = JournalFixture;"]],
    ["/mdbase-shell-register.js", ["text/javascript", ""]],
    ["/journal.css", ["text/css", await readFile(resolve(directory, "public/journal.css"), "utf8")]],
    ["/mdbase-collections.css", ["text/css", styles.outputFiles[0].text]]
  ]);
}
const headAssets = await assetsFor(root);
const browser = await chromium.launch({chromiumSandbox: true, executablePath: process.env.JOURNAL_CHROMIUM_PATH});
async function open(options = {}, assets = headAssets) {
  const page = await browser.newPage({timezoneId: "UTC", reducedMotion: "reduce", ...options});
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const asset = url.origin === "https://journal.test" && assets.get(url.pathname);
    return asset ? route.fulfill({contentType: asset[0], body: asset[1]}) : route.abort();
  });
  await page.goto("https://journal.test/");
  return page;
}
async function benchmark(base, startupOnly) {
  const revisions = [{name: "head", assets: headAssets}];
  if (base) revisions.unshift({name: "base", assets: await assetsFor(base)});
  const pairs = Number(process.env.JOURNAL_BENCH_PAIRS ?? 20);
  assert(Number.isInteger(pairs) && pairs > 0);
  for (const size of [100, 10000]) {
    const samples = new Map(revisions.map(({name}) => [name, []]));
    for (let i = 0; i <= pairs; i++) {
      for (const revision of i % 2 ? revisions.toReversed() : revisions) {
        const page = await open({}, revision.assets);
        try {
          const row = await page.evaluate(async ({size, startupOnly}) => {
            const fixture = await JournalFixture.start(size);
            const timings = {startup: fixture.startup, initialHydration: fixture.initialHydration};
            return startupOnly ? timings : {...timings, ...await fixture.sample()};
          }, {size, startupOnly});
          if (!startupOnly) {
            await page.reload();
            Object.assign(row, await page.evaluate(async size => {
              const fixture = await JournalFixture.start(size, false, true);
              return {warmStartup: fixture.startup, previousDay: await fixture.previousDay(), returningPicker: await fixture.returningPicker()};
            }, size));
          }
          if (i) samples.get(revision.name).push(row);
        } finally {await page.close();}
      }
    }
    for (const [name, rows] of samples) for (const key of Object.keys(rows[0])) {
      const values = rows.map(row => row[key]).sort((a, b) => a - b);
      const median = (values[Math.floor((pairs - 1) / 2)] + values[Math.floor(pairs / 2)]) / 2;
      const p95 = values[Math.ceil(pairs * .95) - 1];
      console.log(name, size, key, "median", median.toFixed(2), "p95", p95.toFixed(2), "ms");
    }
  }
}
async function pickerRevisit(base, first) {
  assert(base && ["base", "head"].includes(first), "Pass the baseline checkout and base or head");
  const sha = cwd => execFileSync("git", ["rev-parse", "HEAD"], {cwd, encoding: "utf8"}).trim();
  const clean = cwd => execFileSync("git", ["status", "--porcelain"], {cwd, encoding: "utf8"}).trim() === "";
  assert(clean(root) && clean(base), "Benchmark requires clean candidate and baseline checkouts");
  console.log(JSON.stringify({baselineSha: sha(base), candidateSha: sha(root)}));
  const assets = [await assetsFor(base), headAssets];
  const warmups = 16, pairs = 60;
  let regressed = false;
  for (const size of [32, 1000, 10000]) {
    const pages = [];
    const samples = [[], []];
    try {
      for (const asset of assets) {
        const page = await open({}, asset);
        pages.push(page);
        await page.evaluate(async size => {
          globalThis.samplePicker = await (await JournalFixture.start(size)).pickerRevisit();
        }, size);
      }
      for (let round = 0; round < warmups + pairs; round++) {
        const start = (round + Number(first === "head")) % 2;
        const snapshots = [];
        for (const side of [start, 1 - start]) {
          const result = await pages[side].evaluate(() => globalThis.samplePicker());
          snapshots[side] = result.snapshots;
          if (round >= warmups) samples[side].push(result.elapsed / result.snapshots.length);
        }
        assert.deepEqual(snapshots[0], snapshots[1]);
      }
    } finally {
      for (const page of pages) await page.close();
    }
    const [baseline, candidate] = samples.map(values => {
      values.sort((a, b) => a - b);
      return [(values[pairs / 2 - 1] + values[pairs / 2]) / 2, values[Math.ceil(pairs * .95) - 1]];
    });
    console.log(JSON.stringify({first, size, warmups, pairs, baseline, candidate}));
    if (candidate.some((value, index) => value >= baseline[index])) regressed = true;
  }
  assert(!regressed, "Every candidate median and p95 must improve");
}
async function audit() {
  let failures = 0;
  for (const width of [360, 390, 1280]) for (const colorScheme of ["light", "dark"]) {
    const mobile = width < 1280;
    const options = {viewport: {width, height: width === 390 ? 844 : 800}, colorScheme, isMobile: mobile, hasTouch: mobile};
    const page = await open(options);
    async function scan(name) {
      const result = await page.evaluate(async () => {
        const scopes = [document.documentElement, ...document.querySelectorAll("dialog[open], dialog[open] .sheet")];
        const overflow = scopes.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.tagName);
        const scope = document.querySelector("dialog[open]") ?? document;
        const undersized = [...scope.querySelectorAll("button, input, select, a[href]")].filter(el => {
          const {width, height} = el.getBoundingClientRect();
          return width && height && (width < 44 || height < 44);
        }).map(el => el.id || el.className || el.textContent.trim());
        const {violations} = await axe.run(document);
        return {overflow, undersized, violations: violations.map(v => [v.id, v.nodes.map(n => [n.target, n.failureSummary])])};
      });
      console.log(width, colorScheme, name, JSON.stringify(result));
      if (result.violations.length || result.overflow.length || result.undersized.length) failures++;
    }
    try {
      await page.evaluate(() => JournalFixture.start(10000).then(() => {}));
      await page.addScriptTag({path: require.resolve("axe-core/axe.min.js")});
      assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), mobile);
      await scan("Today");
      const switcher = page.locator("#collection-switcher button[aria-haspopup=dialog]").first();
      await switcher.focus();
      await page.keyboard.press("Enter");
      await page.getByRole("dialog").waitFor();
      await scan("Collection switcher");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.activeElement?.closest("#collection-switcher"));
      await page.locator("#browse-button").click();
      await page.locator("#entry-range").getByText("1–50 of 10000").waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.id), "entries-title");
      await page.keyboard.press("Tab");
      assert.equal(await page.evaluate(() => document.activeElement.id), "entry-date");
      await scan("Picker");
      const lastRow = page.locator("#entry-list button").last();
      await page.locator("#older-entries").focus();
      await page.keyboard.press("Shift+Tab");
      assert(await lastRow.evaluate(button => {
        const row = button.getBoundingClientRect();
        const list = button.parentElement.getBoundingClientRect();
        return document.activeElement === button && row.bottom > list.top && row.top < list.bottom;
      }), "keyboard navigation must reveal the last row");
      await page.locator("#entry-date").evaluate(input => {
        input.value = "2010-01-01";
        input.dispatchEvent(new Event("input"));
      });
      assert.equal(await page.evaluate(() => document.activeElement.id), "entries-title");
      await page.keyboard.press("Escape");
      // Let the native dialog close event and any app focus handler finish.
      await page.waitForFunction(() => !document.querySelector("#entries").open);
      await page.evaluate(() => new Promise(requestAnimationFrame));
      if (await page.evaluate(() => document.activeElement.id) !== "browse-button") {
        console.error("Picker dismissal lost opener focus", width, colorScheme);
        failures++;
      }
      await page.locator("#browse-button").click();
      await page.locator("#entry-date").fill("2010-01-01");
      await scan("Date search");
      await page.locator("#entry-list button").click();
      await page.waitForFunction(() => document.querySelector("#page").value.length > 50000 && document.activeElement.id === "page");
      await scan("Past entry");
      await page.locator("#page").press("Control+End");
      await page.keyboard.insertText("!");
      await page.waitForFunction(() => {
        const page = document.getElementById("page"), style = getComputedStyle(page);
        const end = page.getBoundingClientRect().bottom - parseFloat(style.paddingBottom);
        return end <= document.querySelector("body > footer").getBoundingClientRect().top && end > document.querySelector("body > header").getBoundingClientRect().bottom;
      });
      if (mobile) {
        const visible = await page.evaluate(() => ["header", ".context", "#menu-button"].every(selector =>
          Number(getComputedStyle(document.querySelector(selector)).opacity) === 1));
        if (!visible) {console.error("Touch navigation faded while typing", colorScheme); failures++;}
        await scan("Touch typing");
      }
      await page.mouse.move(10, 10);
      await page.locator("#menu-button").click();
      await scan("Settings");
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(() => document.activeElement.id), "menu-button");
      await page.reload();
      await page.evaluate(() => {localStorage.clear(); return JournalFixture.start(10000, true).then(() => {});});
      await page.locator("#draft-conflict").waitFor();
      await page.addScriptTag({path: require.resolve("axe-core/axe.min.js")});
      await scan("Recovery");
    } finally {await page.close();}
  }
  assert.equal(failures, 0, "axe, overflow, focus or touch visibility checks failed");
}
try {
  console.log("Chromium", browser.version());
  if (process.argv[2] === "axe") await audit();
  else if (process.argv[2] === "picker-revisit") await pickerRevisit(process.argv[3], process.argv[4]);
  else if (["bench", "bench-startup"].includes(process.argv[2])) await benchmark(process.argv[3], process.argv[2] === "bench-startup");
  else throw Error("Choose bench, bench-startup, picker-revisit or axe");
} finally {await browser.close();}
