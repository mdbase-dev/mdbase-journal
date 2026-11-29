import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {JSDOM} from "jsdom";
import {JournalDrafts} from "../src/drafts.js";
import {JournalData} from "../src/journal-data.js";
import {mountJournal} from "../src/view.js";
import {applicationFixture, memoryStorage} from "./support.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
for (const seed of [17, 42]) {
  test(`writing during revocation survives a collection switch and reload (seed ${seed})`, async t => {
    const original = await applicationFixture();
    t.after(() => original.fixture.close());
    const other = await applicationFixture();
    t.after(() => other.fixture.close());
    const storage = memoryStorage(), drafts = new JournalDrafts(storage);
    const window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
    const view = mountJournal(window.document, drafts, original.mdbase);
    const controls = original.fixture.controls;
    const page = window.document.querySelector<HTMLTextAreaElement>("#page")!;
    const id = view.currentDraft().id;
    let body = "";
    try {
      controls.setConnections([]);
      controls.publishSnapshot({...original.ready, status: "blocked", collections: [],
        removedScopeIds: [original.connection.id], problem: "installation_removed"});
      assert.match(window.document.getElementById("status")!.textContent!, /Access was removed/);
      let state = seed;
      for (let edit = 0; edit < 5; edit++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        body += "\n" + state.toString(36);
        page.value = body;
        page.dispatchEvent(new window.Event("input", {bubbles: true}));
        if (state & 1) await drafts.mutate(() => {});
      }
      await drafts.mutate(() => {});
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
