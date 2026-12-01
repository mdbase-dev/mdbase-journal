import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {JSDOM} from "jsdom";
import {JournalDrafts, type DraftLock} from "../src/drafts.js";
import {mountJournal} from "../src/view.js";
import {applicationFixture, deferred, memoryStorage} from "./support.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {if (check()) return; await new Promise(resolve => setTimeout(resolve, 10));}
  assert.fail("Journal did not reach the expected state");
}

test("switching away while saving and back restores the exact page without displaying it in the other collection", async t => {
  const a = await applicationFixture(), b = await applicationFixture();
  t.after(() => a.fixture.close()); t.after(() => b.fixture.close());
  const gate = deferred<void>();
  let blocked = false;
  const lock: DraftLock = async operation => {if (blocked) await gate.promise; return operation();};
  const drafts = new JournalDrafts(memoryStorage(), undefined, lock);
  const window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
  const view = await drafts.mutate(() => mountJournal(window.document, drafts, a.mdbase));
  const page = window.document.querySelector<HTMLTextAreaElement>("#page")!;
  const status = () => window.document.getElementById("status")!.textContent;
  const controls = a.fixture.controls;
  const submitted = deferred<void>(), release = deferred<void>();
  const submit = a.records.create.bind(a.records);
  const create = t.mock.method(a.records, "create", async (...args: Parameters<typeof submit>) => {
    const receipt = await submit(...args);
    submitted.resolve(); await release.promise;
    return receipt;
  });
  const destinationCreate = t.mock.method(b.records, "create");
  const source = "Original collection journal text";
  try {
    page.value = source;
    page.dispatchEvent(new window.Event("input"));
    await submitted.promise;
    assert.equal(status(), "Saving…");
    const id = view.currentDraft().id;
    blocked = true;
    controls.setConnections([b.connection]);
    controls.publishSnapshot({...b.ready, status: "opening"});
    assert.equal(page.value, "", "the outgoing text is removed even while the draft lock is busy");
    assert.equal(page.readOnly, true);
    blocked = false; gate.resolve(); release.resolve();
    controls.publishSnapshot(b.ready);
    await until(() => view.currentDraft().targetCollectionId === b.connection.id && !page.readOnly);
    assert.equal(page.value, "");
    controls.setConnections([a.connection]);
    controls.publishSnapshot({...a.ready, status: "opening"});
    assert.ok(page.readOnly || page.value === source, "the returning collection never offers an editable blank");
    controls.publishSnapshot(a.ready);
    await until(() => status() === "Saved");
    assert.equal(view.currentDraft().id, id);
    assert.equal(page.value, source);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(destinationCreate.mock.callCount(), 0);
    assert.equal((await a.records.get(view.currentDraft().recordId!, {include: {body: true}})).body, source);
  } finally {blocked = false; gate.resolve(); release.resolve(); view.dispose(); window.close();}
});
