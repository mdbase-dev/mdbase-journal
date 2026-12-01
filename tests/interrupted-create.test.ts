import assert from "node:assert/strict";
import {mock, test} from "node:test";
import {JournalDrafts} from "../src/drafts.js";
import {JournalData, journalEntryTypes} from "../src/journal-data.js";
import {applicationFixture, catalog, memoryStorage} from "./support.js";

// A page's first save keeps its identity on this device before anything is sent.
// When the page stops between that and the SDK having the write, the next visit
// finds a kept identity, no record and no receipt.
for (const retainedIntent of [false, true]) test(`an uncaptured first save recovers its original identities (retained SDK intent: ${retainedIntent})`, async t => {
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
  if (retainedIntent) {
    // A newer SDK keeps an interrupted intent in its ledger and reports unknown.
    const settle = h.records.settle.bind(h.records);
    t.mock.method(h.records, "settle", (...args: Parameters<typeof settle>) =>
      args[0] === pinned.mutationId ? Promise.resolve({outcome: "unknown", mutationId: pinned.mutationId,
        problem: {code: "outcome_unknown", recovery: "resolve_outcome", message: "Receipt is unavailable"}}) : settle(...args));
  }

  const drafts = new JournalDrafts(storage), data = new JournalData(h.connection, drafts);
  const create = mock.method(h.records, "create");
  try {
    if (retainedIntent) {
      const unavailable = t.mock.method(h.records, "receipt", async () => {throw new Error("Receipt lookup unavailable");});
      await assert.rejects(data.open(draft.id, type), /Receipt lookup unavailable/);
      assert.equal(create.mock.callCount(), 0);
      unavailable.mock.restore();
    }
    await data.open(draft.id, type);
    const saved = drafts.get(draft.id)!;
    assert.equal(saved.recordId, pinned.recordId);
    assert.equal(create.mock.callCount(), 1);
    assert.equal(create.mock.calls[0]!.arguments[0].id, pinned.recordId);
    assert.equal(create.mock.calls[0]!.arguments[1]!.mutationId, pinned.mutationId);
    assert.equal((await h.records.get(pinned.recordId, {include: {body: true}})).body, "Written before the tab closed");
  } finally {create.mock.restore(); data.release(); h.close();}
});
