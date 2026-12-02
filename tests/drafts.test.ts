import assert from "node:assert/strict";
import {mock, test} from "node:test";
import {JournalDrafts, DraftConflictError, DraftPersistenceError, draftRevision, notePath} from "../src/drafts.js";
import {memoryStorage} from "./support.js";
test("blank pages have independent durable identities and fixed local time", () => {
  const storage = memoryStorage(), drafts = new JournalDrafts(storage), date = new Date(2025, 3, 8, 9, 10, 11);
  const a = drafts.create(null, date), b = drafts.create(null, date);
  assert.notEqual(a.id, b.id); assert.equal(a.body, ""); assert.equal(a.recordId, null); assert.equal(a.createdMs, date.getTime());
  assert.equal(new JournalDrafts(storage).get(a.id)?.created, a.created);
  assert.equal(notePath(date, "/writing/"), "writing/2025/04/2025-04-08 09.10.md");
});
test("draft patches retain original destination and original creation capture", () => {
  const drafts = new JournalDrafts(memoryStorage()), draft = drafts.create("original");
  const capture = {mutationId: crypto.randomUUID(), recordId: crypto.randomUUID(), body: "First", typeName: "owned", createdField: "date", path: "original.md", created: draft.created, account: "a", installation: "i"};
  drafts.patch(draft.id, {body: "Newer", path: capture.path, createAttempt: capture});
  const value = drafts.patch(draft.id, {finished: true});
  assert.equal(value.targetCollectionId, "original"); assert.deepEqual(value.createAttempt, capture); assert.equal(value.body, "Newer");
});
test("a failed read cannot hide a local draft or let a stale edit replace it", () => {
  const storage = memoryStorage(), drafts = new JournalDrafts(storage);
  const base = drafts.create(null);
  drafts.updateBody(base, "Newer text", null);
  const read = storage.getItem;
  let reads = 0;
  storage.getItem = key => {
    if (++reads === 1) throw new Error("transient read failure");
    return read(key);
  };
  assert.throws(() => drafts.updateBody(base, "Stale edit", null), DraftPersistenceError);
  storage.getItem = () => {throw new Error("local storage is unavailable");};
  assert.throws(() => drafts.list(), DraftPersistenceError);
  storage.getItem = read;
  assert.equal(drafts.get(base.id)?.body, "Newer text");
});

test("failed or silently dropped storage writes refuse native capture", () => {
  const storage = memoryStorage(); storage.setItem = () => {};
  assert.throws(() => new JournalDrafts(storage).create(null), DraftPersistenceError);
});
test("legacy prototype drafts remain byte-identical and visible as retained pending text", () => {
  const storage = memoryStorage(), old = JSON.stringify({id: "legacy", body: "Private writing", savedBody: null, targetCollectionId: "old"});
  storage.setItem("journal.note.legacy", old);
  const drafts = new JournalDrafts(storage); drafts.create(null);
  assert.equal(drafts.legacyPendingCount(), 1); assert.equal(storage.getItem("journal.note.legacy"), old);
});
test("malformed native drafts never become write intents", () => {
  const storage = memoryStorage(); storage.setItem("journal.native.note.bad", JSON.stringify({id: "bad", body: "Text"}));
  const drafts = new JournalDrafts(storage); assert.equal(drafts.get("bad"), null); assert.deepEqual(drafts.list(), []);
});
test("theme and folder preferences are independent of selection/registration", () => {
  const storage = memoryStorage(), drafts = new JournalDrafts(storage);
  drafts.savePreferences({theme: "dark", folder: "writing"});
  assert.deepEqual(new JournalDrafts(storage).preferences(), {theme: "dark", folder: "writing"});
  assert.throws(() => notePath(new Date(), "../other"), /within this collection/);
  assert.equal(storage.getItem("journal.collection"), null);
});

test("repeated reads isolate capture metadata and observe new, corrupt and removed storage bytes", () => {
  const storage = memoryStorage(), drafts = new JournalDrafts(storage), draft = drafts.create("original");
  const key = "journal.native.note." + draft.id;
  const capture = {mutationId: crypto.randomUUID(), recordId: crypto.randomUUID(), body: "First", typeName: "entry", createdField: "date", path: "a.md", created: draft.created, account: "a", installation: "i"};
  const written = drafts.patch(draft.id, {path: capture.path, createAttempt: {...capture}, body: "First"});
  Object.assign(written.createAttempt!, {path: "changed-after-write.md"});
  assert.deepEqual(drafts.get(draft.id)!.createAttempt, capture);
  Object.assign(drafts.get(draft.id)!.createAttempt!, {path: "tampered.md"});
  assert.deepEqual(drafts.get(draft.id)!.createAttempt, capture);
  const other = crypto.randomUUID();
  storage.setItem("journal.native.note." + other, storage.getItem(key)!);
  assert.equal(drafts.get(other), null);
  new JournalDrafts(storage).patch(draft.id, {body: "Next"});
  assert.equal(drafts.get(draft.id)!.body, "Next");
  storage.setItem(key, "{}");
  assert.equal(drafts.get(draft.id), null);
  storage.removeItem(key);
  assert.equal(drafts.get(draft.id), null);
});

test("inventory reuses byte-identical slots and reads peer changes before the next write", () => {
  const storage = memoryStorage(), drafts = new JournalDrafts(storage), peer = new JournalDrafts(storage);
  const prefix = "Cafe\u0301 👩🏽‍💻 日本語\r\n".repeat(1000);
  const body = prefix + "x".repeat(55000 - Buffer.byteLength(prefix));
  const a = peer.put({...peer.blank("journal", new Date("2026-04-05T02:30:00+11:00")), body});
  const b = peer.put({...peer.blank("journal", new Date("2026-04-05T02:30:00+10:00")), body: "Next"});
  const key = "journal.native.note." + a.id;
  const revision = mock.method(drafts, "revision");
  assert.deepEqual(drafts.list().map(draft => draft.id), [a.id, b.id]);
  const hashes = revision.mock.callCount();
  const original = drafts.list()[0]!;
  assert.equal(revision.mock.callCount(), hashes);
  original.body = "caller edit";
  peer.patch(a.id, {reviewRequired: true, deletedElsewhere: true});
  assert.deepEqual(drafts.list()[0], peer.get(a.id));
  assert(revision.mock.callCount() > hashes, "changed metadata invalidates the complete slot");
  const changed = body.slice(0, -1) + "y";
  // Older/foreign bytes may carry a missing or stale derived revision.
  storage.setItem(key, JSON.stringify({...peer.get(a.id), body: changed, revision: a.revision}));
  const current = drafts.list()[0]!;
  assert.equal(current.revision, draftRevision(changed));
  assert.equal(current.body, changed);
  assert.throws(() => drafts.updateBody(a, "stale", a.path, true), DraftConflictError);
  assert.equal(drafts.get(a.id)?.body, changed);
  storage.setItem(key, JSON.stringify({...current, id: b.id}));
  assert.deepEqual(drafts.list().map(draft => draft.id), [b.id]);
  storage.clear();
  assert.deepEqual(drafts.list(), []);
});

test("listed captures are independent snapshots, including fields from newer writers", () => {
  const storage = memoryStorage(), drafts = new JournalDrafts(storage);
  const first = drafts.create("journal");
  drafts.create("journal");
  const key = "journal.native.note." + first.id;
  const capture = {mutationId: crypto.randomUUID(), recordId: crypto.randomUUID(), body: "Original", path: "a.md",
    created: first.created, typeName: "entry", createdField: "date", account: "a", installation: "i"};
  const future = {labels: ["original"]};
  storage.setItem(key, JSON.stringify({...first, createAttempt: capture, path: capture.path, future}));
  for (let i = 0; i < 2; i++) {
    const value = drafts.list().find(draft => draft.id === first.id)!;
    Object.assign(value.createAttempt!, {path: "changed"});
    (value as typeof value & {future: typeof future}).future.labels.pop();
  }
  const next = drafts.list().find(draft => draft.id === first.id)!;
  assert.deepEqual(next.createAttempt, capture);
  assert.deepEqual((next as typeof next & {future: typeof future}).future, future);
});
