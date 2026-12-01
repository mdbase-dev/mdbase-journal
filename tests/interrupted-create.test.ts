import assert from "node:assert/strict";
import {mock, test} from "node:test";
import {JournalDrafts} from "../src/drafts.js";
import {JournalData, journalEntryTypes} from "../src/journal-data.js";
import {applicationFixture, catalog, memoryStorage} from "./support.js";

// A page's first save keeps its identity on this device before anything is sent.
// When the page stops between that and the SDK having the write, the next visit
// finds a kept identity, no record and no receipt.
test("a first save the SDK never received is saved on the next visit, as the same record", async () => {
  const h = await applicationFixture(), storage = memoryStorage(), type = journalEntryTypes(catalog())[0]!;
  const first = new JournalDrafts(storage), draft = first.create(h.connection.id);
  first.patch(draft.id, {path: "journal/interrupted.md", body: "Written before the tab closed"});
  const visit = new JournalData(h.connection, first);
  const stopped = mock.method(h.records, "create", async () => {throw new Error("the tab closed");});
  await assert.rejects(visit.open(draft.id, type), /the tab closed/);
  stopped.mock.restore(); visit.release();
  const pinned = first.get(draft.id)!.createAttempt!;
  assert.ok(pinned, "the identity was kept before the write was sent");
  // The SDK can say what became of that write: it never had it.
  assert.equal((await h.records.settle(pinned.mutationId)).outcome, "rejected");
  assert.equal(await h.records.find(pinned.recordId), null);

  const drafts = new JournalDrafts(storage), data = new JournalData(h.connection, drafts);
  const create = mock.method(h.records, "create");
  try {
    await data.open(draft.id, type);
    const saved = drafts.get(draft.id)!;
    assert.equal(saved.recordId, pinned.recordId);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(create.mock.calls[0]!.arguments[0].id, pinned.recordId);
    assert.equal(create.mock.calls[0]!.arguments[1]!.mutationId, pinned.mutationId);
    assert.equal((await h.records.get(pinned.recordId, {include: {body: true}})).body, "Written before the tab closed");
  } finally {create.mock.restore(); data.release(); h.close();}
});
