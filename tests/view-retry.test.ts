import assert from "node:assert/strict";
import {mock, test} from "node:test";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";
import {JournalDrafts} from "../src/drafts.js";
import {mountJournal} from "../src/view.js";
import {applicationFixture, memoryStorage} from "./support.js";
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {if (check()) return; await new Promise(resolve => setTimeout(resolve, 10));}
  throw new Error("Timed out");
}
function dom() {
  const window = new JSDOM(html, {url: "https://journal.fixture/", runScripts: "outside-only"}).window;
  const page = window.document.querySelector<HTMLTextAreaElement>("#page")!;
  return {window, write(body: string) {page.value = body; page.dispatchEvent(new window.Event("input", {bubbles: true}));}};
}
void test("Retry appears only for an unknown save outcome and settles the original write", {timeout: 15_000}, async () => {
  const f = await applicationFixture(), h = dom(), drafts = new JournalDrafts(memoryStorage());
  const original = f.records.awaitReceipt.bind(f.records), update = mock.method(f.records, "update");
  const view = mountJournal(h.window.document, drafts, f.mdbase);
  const status = h.window.document.getElementById("status")!, retry = h.window.document.getElementById("retry-button") as HTMLButtonElement;
  try {
    h.write("First"); await until(() => status.textContent === "Saved to collection");
    assert.equal(retry.hidden, true);
    const receipt = mock.method(f.records, "awaitReceipt", async () => {throw new Error("connection lost before the outcome");});
    h.write("First, revised"); await until(() => !retry.hidden);
    assert.equal(retry.textContent, "Retry saving"); assert.equal(update.mock.callCount(), 1);
    receipt.mock.mockImplementation(original); retry.click();
    assert.equal(retry.disabled, true);
    await until(() => status.textContent === "Saved to collection" && retry.hidden);
    assert.equal(update.mock.callCount(), 1, "Retry settles the original write without resubmitting it");
    assert.equal((await f.records.get(drafts.get(view.currentDraft().id)!.recordId!, {include: {body: true}})).body, "First, revised");
    receipt.mock.restore();
  } finally {view.dispose(); update.mock.restore(); h.window.close(); f.close();}
});
void test("a write kept on this device while offline does not offer Retry", {timeout: 15_000}, async () => {
  const f = await applicationFixture({confirmed: false}), h = dom(), drafts = new JournalDrafts(memoryStorage());
  const view = mountJournal(h.window.document, drafts, f.mdbase);
  const status = h.window.document.getElementById("status")!, retry = h.window.document.getElementById("retry-button") as HTMLButtonElement;
  try {
    h.write("Written offline"); await until(() => !!drafts.get(view.currentDraft().id)?.recordId);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(drafts.get(view.currentDraft().id)?.savedBody, null, "still waiting for sync");
    assert.equal(retry.hidden, true); assert.equal(h.window.document.body.classList.contains("retry"), false);
    assert.equal(status.textContent, "Waiting for sync");
    f.replica.setOnline(true); f.replica.confirmAll();
    await until(() => status.textContent === "Saved to collection"); assert.equal(retry.hidden, true);
  } finally {view.dispose(); h.window.close(); f.close();}
});

test("a revoked installation can reopen a confirmed entry and save another edit after approval", async () => {
  const f = await applicationFixture(), h = dom(), drafts = new JournalDrafts(memoryStorage());
  const view = mountJournal(h.window.document, drafts, f.mdbase);
  const status = () => h.window.document.getElementById("status")!.textContent!;
  const create = mock.method(f.records, "create");
  try {
    h.write("Baseline");
    await until(() => status() === "Saved to collection");
    const id = view.currentDraft().recordId!;
    const {controls} = f.fixture;
    controls.setConnections([]);
    controls.publishSnapshot({...f.ready, status: "blocked", collections: [], removedScopeIds: [f.connection.id],
      problem: "installation_removed", problemDetail: {name: "AppInstallationSignInError", code: "invalid_connector",
        server: {status: 401, code: "invalid_connector", reason: null, retryAfterMs: null, updateUrl: null}}});
    assert.match(status(), /Access was removed/);
    controls.setConnections([{...f.connection, scope: {...f.connection.scope, installation: crypto.randomUUID()}}]);
    controls.publishSnapshot(f.ready);
    await until(() => status() === "Saved to collection" || status().includes("unresolved"));
    assert.equal(status(), "Saved to collection");
    assert.equal(view.currentDraft().body, "Baseline");
    h.write("Baseline plus another edit");
    await until(() => drafts.get(view.currentDraft().id)?.savedBody === "Baseline plus another edit" && status() === "Saved to collection");
    assert.equal((await f.records.get(id, {include: {body: true}})).body, "Baseline plus another edit");
    assert.equal(create.mock.callCount(), 1);
  } finally {view.dispose(); create.mock.restore(); h.window.close(); await f.fixture.close();}
});
