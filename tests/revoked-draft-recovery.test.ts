import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {JSDOM} from "jsdom";
import {JournalDrafts} from "../src/drafts.js";
import {JournalData} from "../src/journal-data.js";
import {mountJournal} from "../src/view.js";
import {applicationFixture, deferred, memoryStorage} from "./support.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
for (const seed of [17, 42]) {
  test(`removal erases the collection's notes; writing after it survives a collection switch and reload (seed ${seed})`, async t => {
    const original = await applicationFixture();
    t.after(() => original.fixture.close());
    const other = await applicationFixture();
    t.after(() => other.fixture.close());
    const storage = memoryStorage(), drafts = new JournalDrafts(storage);
    const window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
    const view = mountJournal(window.document, drafts, original.mdbase);
    const controls = original.fixture.controls;
    const page = window.document.querySelector<HTMLTextAreaElement>("#page")!;
    let id = view.currentDraft().id;
    let body = "";
    try {
      page.value = "Written before access was removed";
      page.dispatchEvent(new window.Event("input", {bubbles: true}));
      await drafts.mutate(() => {});
      const before = view.currentDraft().id;
      assert.equal(drafts.get(before)?.body, "Written before access was removed");
      controls.setConnections([]);
      controls.publishSnapshot({...original.ready, status: "blocked", collections: [],
        removedScopeIds: [original.connection.id], problem: "installation_removed"});
      assert.match(window.document.getElementById("status")!.textContent!, /Access was removed/);
      assert.equal(drafts.get(before), null);
      assert.equal(page.value, "");
      assert.equal([...Array(storage.length).keys()].some(i => storage.getItem(storage.key(i)!)?.includes("Written before access was removed")), false);
      let state = seed;
      for (let edit = 0; edit < 5; edit++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        body += "\n" + state.toString(36);
        page.value = body;
        page.dispatchEvent(new window.Event("input", {bubbles: true}));
        if (state & 1) await drafts.mutate(() => {});
      }
      await drafts.mutate(() => {});
      id = view.currentDraft().id;
      controls.setConnections([other.connection]);
      controls.publishSnapshot(other.ready);
      assert.equal(view.currentDraft().targetCollectionId, other.connection.id);
      assert.equal(page.value, "");
      assert.equal(drafts.get(id)?.recordId, null);
      assert.equal(drafts.get(id)?.targetCollectionId, original.connection.id);
    } finally {view.dispose(); window.close();}

    const restored = new JournalDrafts(storage);
    const wrong = new JournalData(other.connection, restored);
    const approved = new JournalData({...original.connection, scope: {...original.connection.scope,
      installation: "00000000-0000-4000-8000-000000000001"}}, restored);
    try {
      const types = await approved.types();
      assert.equal(restored.get(id)?.body, body);
      await assert.rejects(wrong.open(id, types[0]!), /another collection/);
      assert.deepEqual(await wrong.entries(await wrong.types()), []);
      const lease = await approved.open(id, types[0]!);
      await approved.flush(id);
      const recordId = lease.session.getSnapshot().record.id;
      assert.deepEqual((await approved.entries(types)).map(entry => entry.id), [recordId]);
      assert.equal((await original.records.get(recordId, {include: {body: true}})).body, body);
    } finally {
      wrong.release(); approved.release();
    }
  });
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("Journal did not reach the expected state");
}

for (const selected of ["older", "today", "none", "empty day"] as const) {
  test(`reapproval after a cleared selection restores ${selected} from the collection`, async t => {
    const f = await applicationFixture();
    t.after(() => f.fixture.close());
    const drafts = new JournalDrafts(memoryStorage());
    const today = new Date(), older = new Date(today);
    older.setDate(older.getDate() - 5);
    const originals = [];
    for (const [name, date] of [["older", older], ["today", today]] as const) {
      if (name === "today" && selected === "empty day") continue;
      const entry = {id: crypto.randomUUID(), path: `journal/${name}.md`, body: `Original ${name} entry`,
        created: date.toISOString(), createdMs: date.getTime()};
      await f.records.settle(f.records.create({id: entry.id, path: entry.path, body: entry.body,
        type: "collection-owned-entry", frontmatter: {created: entry.created}}));
      originals.push(entry);
    }
    const expected = originals.find(entry => entry.created === (selected === "older" ? older : today).toISOString());
    if (selected === "older" || selected === "today") {
      const data = new JournalData(f.connection, drafts);
      try {
        const other = await data.resume(originals.find(entry => entry.id !== expected!.id)!);
        drafts.patch(other.id, {finished: true});
        await data.resume(expected!);
      } finally {data.release();}
    }
    const window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
    let view = mountJournal(window.document, drafts, f.mdbase);
    const page = window.document.querySelector<HTMLTextAreaElement>("#page")!;
    const status = () => window.document.getElementById("status")!.textContent;
    const gate = deferred<void>();
    try {
      if (selected === "older" || selected === "today") {
        await until(() => status() === "Saved to collection");
        assert.equal(page.value, expected!.body);
      }
      f.fixture.controls.setConnections([]);
      f.fixture.controls.publishSnapshot({...f.ready, selectedCollectionId: null, status: "blocked", collections: [],
        problem: "installation_removed", removedScopeIds: [f.connection.id]});
      if (selected === "today") {
        view.dispose();
        view = mountJournal(window.document, drafts, f.mdbase);
      }
      const open = JournalData.prototype.open;
      const lease = t.mock.method(JournalData.prototype, "open", async function (this: JournalData, ...args: Parameters<typeof open>) {
        await gate.promise;
        return open.apply(this, args);
      });
      const read = f.records.get.bind(f.records);
      const get = t.mock.method(f.records, "get", async (...args: Parameters<typeof read>) => {
        await gate.promise;
        return read(...args);
      });
      const create = t.mock.method(f.records, "create"), update = t.mock.method(f.records, "update");
      f.fixture.controls.setConnections([{...f.connection, scope: {...f.connection.scope, installation: crypto.randomUUID()}}]);
      f.fixture.controls.publishSnapshot({...f.ready, status: "opening"});
      f.fixture.controls.publishSnapshot(f.ready);
      if (expected) {
        // Removal erased the local copies: the entry is read from the collection again.
        await until(() => get.mock.callCount() > 0 || lease.mock.callCount() > 0);
        const displayed = page.value;
        assert.equal(page.readOnly, true);
        assert.match(status()!, /loading/i);
        page.value = "Typed before the read completed";
        page.dispatchEvent(new window.Event("input", {bubbles: true}));
        await drafts.mutate(() => {});
        assert.equal(page.value, displayed);
      }
      gate.resolve();
      if (expected) {
        await until(() => status() === "Saved to collection");
        assert.equal(view.currentDraft().recordId, expected.id);
        assert.equal(page.value, expected.body);
      } else {
        await until(() => !page.readOnly);
        assert.equal(page.placeholder, "New page");
        assert.equal(view.currentDraft().recordId, null);
      }
      assert.equal(page.readOnly, false);
      assert.equal(create.mock.callCount(), 0);
      assert.equal(update.mock.callCount(), 0);
      for (const original of originals) assert.equal((await read(original.id, {include: {body: true}})).body, original.body);
    } finally {gate.resolve(); view.dispose(); window.close();}
  });
}
