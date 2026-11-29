import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";
import {chromium} from "playwright";

const root = fileURLToPath(new URL("../../", import.meta.url));
const origin = "http://localhost";
const [bundle, markup, css] = await Promise.all([
  build({absWorkingDir: root, entryPoints: ["tests/fixtures/journal-browser.ts"], bundle: true, format: "esm", write: false}),
  readFile(new URL("../../public/index.html", import.meta.url), "utf8"),
  readFile(new URL("../../public/journal.css", import.meta.url), "utf8"),
]);

async function journal(t) {
  const browser = await chromium.launch({chromiumSandbox: true, executablePath: process.env.JOURNAL_CHROMIUM_PATH});
  t.after(() => browser.close());
  const context = await browser.newContext({timezoneId: "Australia/Melbourne"});
  context.setDefaultTimeout(6000);
  // The fixture serves the shell even when Chromium is offline. The SDK's
  // protocol replica lives in the opener and survives real page reloads.
  const routes = new Map([
    ["/fixture", ["text/html", '<button onclick="window.open(\'/\')">Open Journal</button><script type="module" src="/journal.js"></script>']],
    ["/", ["text/html", markup]],
    ["/journal.js", ["text/javascript", bundle.outputFiles[0].text]],
    ["/journal.css", ["text/css", css]],
  ]);
  await context.route(`${origin}/**`, route => {
    const asset = routes.get(new URL(route.request().url()).pathname);
    return asset ? route.fulfill({contentType: asset[0], body: asset[1]}) : route.fulfill({status: 404});
  });
  await context.route("https://**/*", route => route.abort());
  const backend = await context.newPage();
  await backend.goto(`${origin}/fixture`);
  await backend.waitForFunction(() => !!window.journalBackend);
  const opened = backend.waitForEvent("popup");
  await backend.getByRole("button", {name: "Open Journal"}).click();
  const page = await opened, note = page.getByRole("textbox", {name: "Note"});
  const dialogs = [];
  page.on("dialog", async dialog => {dialogs.push(dialog.type()); await dialog.accept();});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.waitForFunction(() => window.journalMounted);
  const draft = () => page.evaluate(() => {
    const key = Object.keys(localStorage).find(key => key.startsWith("journal.native.note."));
    return JSON.parse(localStorage.getItem(key));
  });
  async function saved(body) {
    await page.waitForFunction(() => document.getElementById("status").textContent === "Saved").catch(async error => {
      const local = await draft();
      const record = local?.recordId ? await backend.evaluate(id => window.journalBackend.read(id), local.recordId) : null;
      assert.fail(`${error.message}\n${JSON.stringify({status: await page.locator("#status").textContent(), local, record})}`);
    });
    const local = await draft();
    const record = await backend.evaluate(id => window.journalBackend.read(id), local.recordId);
    assert.deepEqual(record, {body, state: "confirmed"});
    assert.equal(local.savedBody, body);
    return local.recordId;
  }
  async function reload() {
    await page.reload();
    await page.waitForFunction(() => window.journalMounted);
  }
  async function noRecovery() {
    assert.equal(await page.locator("#draft-conflict").isHidden(), true);
    assert.equal(await page.evaluate(() => window.recoveryShows), 0);
    assert.deepEqual(dialogs, []);
  }
  return {backend, context, page, note, draft, saved, reload, noRecovery, dialogs};
}

test("a confirmed edit reloads without beforeunload or changed-elsewhere recovery", {timeout: 20_000}, async t => {
  const {backend, page, note, saved, reload, noRecovery, dialogs} = await journal(t);
  await note.click();
  assert.equal(await page.evaluate(() => navigator.userActivation.hasBeenActive), true);
  await note.fill("Opening draft");
  const id = await saved("Opening draft");
  const body = "JN207_BASE_01\nExactly this text\n";
  await note.fill(body);
  const settled = () => page.waitForFunction(body => {
    const key = Object.keys(localStorage).find(key => key.startsWith("journal.native.note."));
    const draft = JSON.parse(localStorage.getItem(key));
    return draft?.body === body && (draft.savedBody === body && document.getElementById("status").textContent === "Saved" ||
      draft.reviewRequired && !document.getElementById("draft-conflict").hidden);
  }, body);
  await settled();
  assert.deepEqual(await backend.evaluate(recordId => window.journalBackend.read(recordId), id), {body, state: "confirmed"});
  const beforeReload = await page.evaluate(() => window.recoveryShows);
  await reload();
  await settled();
  const afterReload = await page.evaluate(() => window.recoveryShows);
  assert.deepEqual({dialogs, beforeReload, afterReload}, {dialogs: [], beforeReload: 0, afterReload: 0});
  assert.equal(await saved(body), id);
  assert.equal(await note.inputValue(), body);
  await noRecovery();
});

for (const concurrent of [false, true]) test(`offline reload ${concurrent ? "preserves a draft over a different remote edit" : "reconnects without flashing recovery"}`, {timeout: 20_000}, async t => {
  const {backend, context, page, note, draft, saved, reload, noRecovery, dialogs} = await journal(t);
  await note.click();
  await note.fill("JN207_BASE_01");
  const id = await saved("JN207_BASE_01");

  await backend.evaluate(() => window.journalBackend.offline());
  await context.setOffline(true);
  const body = "JN207_OFFLINE_EDIT\nKeep the offline text\n";
  await note.fill(body);
  await page.waitForFunction(() => Object.keys(localStorage).some(key => key.startsWith("journal.native.note.") && JSON.parse(localStorage.getItem(key)).pendingRecordRevision));
  await noRecovery();
  await reload();
  assert.equal(await page.evaluate(() => navigator.onLine), false);
  assert.equal(await note.inputValue(), body);
  await noRecovery();

  if (concurrent) await backend.evaluate(recordId => window.journalBackend.editElsewhere(recordId, "A different device edit"), id);
  await backend.evaluate(() => window.journalBackend.reconnect());
  await context.setOffline(false);
  if (concurrent) {
    const banner = page.getByRole("region", {name: "Conflicting note"});
    await banner.waitFor({state: "visible"});
    assert.match(await banner.innerText(), /This note changed elsewhere/);
    assert.equal(await note.inputValue(), body);
    assert.equal((await draft()).body, body);
    assert.equal((await draft()).reviewRequired, true);
    assert.deepEqual(await backend.evaluate(recordId => window.journalBackend.read(recordId), id), {body: "A different device edit", state: "confirmed"});
    await note.click();
    await reload();
    await banner.waitFor({state: "visible"});
    assert.equal(await note.inputValue(), body);
    assert.deepEqual(dialogs, ["beforeunload"]);
  } else {
    assert.equal(await saved(body), id);
    assert.equal(await note.inputValue(), body);
    assert.equal((await draft()).pendingRecordRevision, undefined);
    await noRecovery();
  }
});

test("typing through the first record open saves every character without flashing recovery", {timeout: 20_000}, async t => {
  const {backend, page, note, saved, reload, noRecovery} = await journal(t);
  await backend.evaluate(() => window.journalBackend.holdOpen());
  await note.pressSequentially("W");
  await backend.waitForFunction(() => window.journalBackend.waitingForOpen());
  await note.pressSequentially("2");
  await page.waitForFunction(() => Object.keys(localStorage).some(key => key.startsWith("journal.native.note.") &&
    JSON.parse(localStorage.getItem(key)).body === "W2"));

  // Queue the next checkpoint immediately ahead of lease initialization.
  await backend.evaluate(() => new Promise(held => {
    void navigator.locks.request("journal.native.drafts", () => new Promise(release => {
      window.releaseDraftLock = release;
      held();
    }));
  }));
  await note.pressSequentially("3");
  await backend.evaluate(() => window.journalBackend.releaseOpen());
  await backend.waitForFunction(async () => (await navigator.locks.query()).pending
    .filter(lock => lock.name === "journal.native.drafts").length >= 2);
  await backend.evaluate(() => window.releaseDraftLock());
  const id = await saved("W23");
  await noRecovery();
  await reload();
  assert.equal(await saved("W23"), id);
  assert.equal(await note.inputValue(), "W23");
  await noRecovery();
});

for (const existing of [false, true]) test(`immediate reload after 58 keystrokes on a ${existing ? "saved entry" : "new date"}`, {timeout: 30_000}, async t => {
  const {page, note, saved, noRecovery} = await journal(t);
  const prefix = existing ? "Already saved. " : "";
  let id;
  if (existing) {
    await note.fill(prefix);
    id = await saved(prefix);
  } else {
    await page.locator("#previous-day").click();
    await page.waitForFunction(() => !document.getElementById("previous-day").disabled);
  }
  await note.focus();
  await page.keyboard.press("Control+End");
  const burst = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuv";
  assert.equal(burst.length, 58);
  // Trigger the reload inside the final real input event, with no driver
  // round trip in which the lock queue could drain before navigation.
  await page.evaluate(expected => {
    const page = document.getElementById("page");
    page.addEventListener("input", () => {
      if (page.value === expected) location.reload();
    });
  }, prefix + burst);
  await Promise.all([page.waitForEvent("framenavigated"), page.keyboard.type(burst, {delay: 0})]);
  await page.waitForFunction(() => window.journalMounted);
  assert.equal(await note.inputValue(), prefix + burst);
  const confirmed = await saved(prefix + burst);
  if (existing) assert.equal(confirmed, id);
  await noRecovery();
});

test("reapproving the same collection reopens and edits the confirmed record", {timeout: 30_000}, async t => {
  const {backend, page, note, draft, saved, reload, noRecovery} = await journal(t);
  const baseline = "Before revocation", edited = baseline + "\nAfter reapproval";
  await note.fill(baseline);
  const id = await saved(baseline);
  await reload();
  assert.equal(await saved(baseline), id);
  await backend.evaluate(() => window.journalBackend.revokeInstallation());
  await reload();
  await page.locator("#menu-button").click();
  await page.getByRole("button", {name: "Request access again", exact: true}).click();
  await backend.evaluate(collectionId => window.journalBackend.approve(collectionId), (await draft()).targetCollectionId);
  await page.locator("#close-menu").click();
  assert.equal(await saved(baseline), id);
  assert.equal(await note.inputValue(), baseline);
  await note.fill(edited);
  assert.equal(await saved(edited), id);
  await reload();
  assert.equal(await saved(edited), id);
  assert.equal(await note.inputValue(), edited);
  await noRecovery();
});
