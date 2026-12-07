import assert from "node:assert/strict";
import {mock, test} from "node:test";
import {JournalDrafts} from "../src/drafts.js";
import {JournalCatalogError, JournalData, journalEntryTypes} from "../src/journal-data.js";
import {applicationFixture, catalog, deferred, memoryStorage} from "./support.js";
import {metadataOnlyReceipts} from "./fixtures/journal-receipts.js";

test("catalog uses exact contract semantics and collection-owned field names", () => {
  const value = catalog("written", "my-entry");
  assert.deepEqual(journalEntryTypes(value), [{name: "my-entry", createdField: "written"}]);
  value.contracts[0]!.digest = "sha256:" + "0".repeat(64);
  assert.throws(() => journalEntryTypes(value), /required Journal contract/);
  assert.throws(() => journalEntryTypes(catalog("meta.created")), (error: unknown) => error instanceof JournalCatalogError && /top-level field/.test(error.message));
});
test("missing or ambiguous contract implementations never pick the starter name", () => {
  const value = catalog(); value.types[0]!.implements.push(value.types[0]!.implements[0]!);
  assert.throws(() => journalEntryTypes(value), /ambiguous/);
  value.types = []; assert.throws(() => journalEntryTypes(value), /no Journal entry type/);
});
test("saved entries span bounded SDK pages and sort newest first across them", async () => {
  const h = await applicationFixture(), data = new JournalData(h.connection, new JournalDrafts(memoryStorage()));
  const types = journalEntryTypes(catalog()), query = mock.method(h.records, "query");
  try {
    const ids = Array.from({length: 1001}, (_, index) => h.replica.seed({
      path: `journal/${String(index).padStart(4, "0")}.md`, types: [types[0]!.name],
      frontmatter: {created: new Date(Date.UTC(2026, 0, 1) + index).toISOString()},
    }).id);
    const entries = await data.entries(types);
    const newestFirst = ids.slice().reverse();
    assert.deepEqual(entries.map(entry => entry.id), newestFirst);
    assert.ok(query.mock.calls.some(call => call.arguments[0].cursor), "must follow an SDK continuation");
    // Removing the only row of the final SDK page leaves the preceding projection identical.
    h.replica.deleteElsewhere(ids.at(-1)!);
    assert.deepEqual((await data.entries(types)).map(entry => entry.id), newestFirst.slice(1));
    assert.deepEqual(await data.entries([{name: "absent-type", createdField: "created"}]), []);
  } finally {query.mock.restore(); data.release(); await h.fixture.close();}
});
test("handing a checkpointed edit to the open lease writes its body once", async () => {
  const h = await applicationFixture(), storage = memoryStorage(), drafts = new JournalDrafts(storage);
  const data = new JournalData(h.connection, drafts);
  try {
    const draft = drafts.put({...drafts.blank(h.connection.id), body: "Seed", path: "journal/seed.md"});
    const lease = await data.open(draft.id, journalEntryTypes(catalog())[0]!);
    const shown = lease.session.getSnapshot();
    const writes = mock.method(storage, "setItem");
    drafts.updateBody(drafts.get(draft.id)!, "Seed plus typing", draft.path);
    await data.setBody(draft.id, "Seed plus typing", {body: shown.body, revision: shown.record.revision});
    assert.equal(writes.mock.callCount(), 1);
    assert.equal(lease.session.getSnapshot().body, "Seed plus typing");
    assert.equal(drafts.get(draft.id)?.body, "Seed plus typing");
  } finally {data.release(); await h.fixture.close();}
});
test("real SDK create pins original IDs, then edits through the same record lease", async () => {
  const h = await applicationFixture();
  const drafts = new JournalDrafts(memoryStorage()), draft = drafts.create(h.connection.id);
  drafts.patch(draft.id, {body: "First page", path: "journal/entry.md"});
  const data = new JournalData(h.connection, drafts);
  try {
    const lease = await data.open(draft.id, journalEntryTypes(catalog("written"))[0]!);
    const saved = drafts.get(draft.id)!;
    assert.equal(saved.recordId, saved.createAttempt?.recordId); assert.equal(saved.savedBody, "First page");
    assert.equal(saved.createAttempt?.path, "journal/entry.md");
    const record = await h.records.get(saved.recordId!, {include: {body: true}});
    assert.equal(record.frontmatter["written"], draft.created); assert.equal(record.body, "First page");
    assert.equal(await data.open(draft.id, journalEntryTypes(catalog())[0]!), lease);
    data.setBody(draft.id, "Revised page"); await data.flush(draft.id);
    assert.equal((await h.records.get(saved.recordId!, {include: {body: true}})).body, "Revised page");
    assert.equal(drafts.get(draft.id)?.savedBody, "Revised page");
  } finally {data.release(); assert.equal(h.records.link, "open"); h.close();}
});
test("pending original create is not reported saved and newer typing survives completion", async () => {
  const h = await applicationFixture({confirmed: false}), drafts = new JournalDrafts(memoryStorage()), draft = drafts.create(h.connection.id);
  drafts.patch(draft.id, {path: "pending.md", body: "Original"});
  const data = new JournalData(h.connection, drafts), captured = deferred<void>(), original = h.records.create.bind(h.records);
  const spy = mock.method(h.records, "create", async (...args: Parameters<typeof original>) => {const value = await original(...args); captured.resolve(); return value;});
  try {
    const opening = data.open(draft.id, journalEntryTypes(catalog())[0]!);
    await captured.promise;
    assert.equal(drafts.get(draft.id)?.savedBody, null);
    drafts.patch(draft.id, {body: "Newer writing"}); h.replica.confirmAll();
    const lease = await opening; assert.equal(lease.session.getSnapshot().body, "Newer writing");
    assert.equal(drafts.get(draft.id)?.createAttempt?.body, "Original"); assert.equal(spy.mock.callCount(), 1);
  } finally {spy.mock.restore(); data.release(); h.close();}
});
test("uncertain create recovery sends only the original identity again and never makes a sibling path", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage()), draft = drafts.create(h.connection.id);
  drafts.patch(draft.id, {path: "original.md", body: "Retained"});
  const data = new JournalData(h.connection, drafts);
  const spy = mock.method(h.records, "create", async () => {assert(drafts.get(draft.id)?.createAttempt); throw new Error("unknown original outcome");});
  try {
    await assert.rejects(data.open(draft.id, journalEntryTypes(catalog())[0]!), /unknown original outcome/);
    const original = drafts.get(draft.id)!.createAttempt;
    await assert.rejects(data.open(draft.id, journalEntryTypes(catalog())[0]!));
    // The SDK never had the first attempt, so the second sends the same record and mutation again.
    assert.equal(spy.mock.callCount(), 2);
    for (const call of spy.mock.calls) {
      const [input, options] = call.arguments as unknown as [{id: string; path: string; body: string}, {mutationId: string}];
      assert.deepEqual([input.id, input.path, input.body, options.mutationId], [original!.recordId, "original.md", "Retained", original!.mutationId]);
    }
    assert.deepEqual(drafts.get(draft.id)?.createAttempt, original); assert.equal(drafts.get(draft.id)?.path, "original.md");
    assert.equal(drafts.get(draft.id)?.savedBody, null);
  } finally {spy.mock.restore(); data.release(); h.close();}
});
test("failed local persistence submits no create", async () => {
  const h = await applicationFixture(), storage = memoryStorage(), drafts = new JournalDrafts(storage), draft = drafts.create(h.connection.id);
  drafts.patch(draft.id, {path: "local.md", body: "Local text"});
  storage.setItem = () => {throw new Error("quota");};
  const data = new JournalData(h.connection, drafts), spy = mock.method(h.records, "create");
  try {await assert.rejects(data.open(draft.id, journalEntryTypes(catalog())[0]!), /preserve its text/); assert.equal(spy.mock.callCount(), 0);}
  finally {spy.mock.restore(); data.release(); h.close();}
});
test("retired connection and cross-collection drafts never write", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage()), draft = drafts.create("elsewhere");
  drafts.patch(draft.id, {path: "private.md", body: "Private"});
  const data = new JournalData(h.connection, drafts), spy = mock.method(h.records, "create");
  try {await assert.rejects(data.open(draft.id, journalEntryTypes(catalog())[0]!), /another collection/); h.retire(); await assert.rejects(data.open(draft.id, journalEntryTypes(catalog())[0]!), /collection has changed/); assert.equal(spy.mock.callCount(), 0);}
  finally {spy.mock.restore(); data.release(); h.close();}
});
test("quota failure inside a real session notification is contained and blocks further edits", async () => {
  const h = await applicationFixture(), storage = memoryStorage(), drafts = new JournalDrafts(storage), draft = drafts.create(h.connection.id);
  drafts.patch(draft.id, {path: "notification.md", body: "Original"});
  const data = new JournalData(h.connection, drafts);
  try {
    const lease = await data.open(draft.id, journalEntryTypes(catalog())[0]!);
    data.setBody(draft.id, "Revised"); storage.setItem = () => {throw new Error("quota");};
    await lease.session.flush();
    assert.match(data.problem(draft.id)!, /original save outcome/);
    assert.equal(drafts.get(draft.id)?.savedBody, "Original"); assert.equal(drafts.get(draft.id)?.body, "Revised");
    await assert.rejects(data.flush(draft.id), /original save outcome/);
    assert.equal((await h.records.get(drafts.get(draft.id)!.recordId!, {include: {body: true}})).body, "Revised");
  } finally {data.release(); h.close();}
});
test("protected original readback refuses Saved and recovery retains the original mutation and path", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage()), draft = drafts.create(h.connection.id);
  drafts.patch(draft.id, {path: "protected.md", body: "Original"});
  const data = new JournalData(h.connection, drafts), create = mock.method(h.records, "create"), original = h.records.get.bind(h.records);
  const get = mock.method(h.records, "get", async (...args: Parameters<typeof original>) => {
    const record = await original(...args); return {...record, state: {...record.state, hold: crypto.randomUUID()}};
  });
  try {
    await assert.rejects(data.open(draft.id, journalEntryTypes(catalog())[0]!), /read safely/);
    const attempt = drafts.get(draft.id)!.createAttempt; assert(attempt); assert.equal(drafts.get(draft.id)?.savedBody, null);
    get.mock.restore(); await data.open(draft.id, journalEntryTypes(catalog())[0]!);
    assert.equal(create.mock.callCount(), 1); assert.deepEqual(drafts.get(draft.id)?.createAttempt, attempt);
    assert.equal(drafts.get(draft.id)?.recordId, attempt.recordId); assert.equal(drafts.get(draft.id)?.path, "protected.md");
  } finally {get.mock.restore(); create.mock.restore(); data.release(); h.close();}
});
test("same collection under another account cannot acquire an original draft", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage()), draft = drafts.create(h.connection.id);
  drafts.patch(draft.id, {path: "scoped.md", body: "Private"});
  const original = new JournalData(h.connection, drafts);
  try {
    await original.open(draft.id, journalEntryTypes(catalog())[0]!); original.release();
    const other = new JournalData({...h.connection, scope: {...h.connection.scope, account: "another-account"}}, drafts);
    const get = mock.method(h.records, "get"), create = mock.method(h.records, "create");
    try {
      await assert.rejects(other.open(draft.id, journalEntryTypes(catalog())[0]!), /another account|original signed-in device/);
      assert.equal(get.mock.callCount(), 0); assert.equal(create.mock.callCount(), 0);
    } finally {get.mock.restore(); create.mock.restore(); other.release();}
  } finally {original.release(); h.close();}
});
test("replacement installations cannot claim an unconfirmed create or an outstanding edit", async () => {
  const h = await applicationFixture({confirmed: false}), drafts = new JournalDrafts(memoryStorage());
  const {id} = drafts.put({...drafts.blank(h.connection.id), body: "Original", path: "original.md"});
  const original = new JournalData(h.connection, drafts);
  const rotated = {...h.connection, scope: {...h.connection.scope, installation: crypto.randomUUID()}};
  const replacement = new JournalData(rotated, drafts);
  try {
    await original.open(id, journalEntryTypes(catalog())[0]!);
    const attempt = drafts.get(id)!.createAttempt;
    assert.equal(drafts.get(id)?.savedBody, null);
    await assert.rejects(replacement.open(id), /original signed-in device/);
    h.replica.setOnline(true); h.replica.confirmAll();
    await original.flush(id);
    assert.equal(drafts.get(id)?.savedBody, "Original");
    original.release();
    const lease = await replacement.open(id);
    assert.equal(drafts.get(id)?.recordInstallation, rotated.scope.installation);
    assert.deepEqual(drafts.get(id)?.createAttempt, attempt);

    h.replica.setOnline(false);
    await replacement.setBody(id, "Pending edit");
    await lease.session.flush({timeoutMs: 100});
    assert.ok(drafts.get(id)?.pendingRecordRevision);
    replacement.release();
    const old = new JournalData(h.connection, drafts), reopened = new JournalData(rotated, drafts);
    try {
      await assert.rejects(old.open(id), /original signed-in device/);
      assert.equal((await reopened.open(id)).session.getSnapshot().state, "saved_on_device");
      assert.equal(drafts.get(id)?.body, "Pending edit");
    } finally {old.release(); reopened.release();}
  } finally {original.release(); replacement.release(); await h.fixture.close();}
});
test("reapproval checks a retained local edit against the live original before autosaving", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage());
  const {id} = drafts.put({...drafts.blank(h.connection.id), body: "Original", path: "changed.md"});
  const original = new JournalData(h.connection, drafts);
  const replacement = new JournalData({...h.connection, scope: {...h.connection.scope, installation: crypto.randomUUID()}}, drafts);
  try {
    await original.open(id, journalEntryTypes(catalog())[0]!);
    const recordId = drafts.get(id)!.recordId!;
    original.release();
    drafts.patch(id, {body: "Local follow-up"});
    h.replica.editElsewhere(recordId, {body: "Outside edit"});
    await assert.rejects(replacement.open(id), /changed elsewhere/);
    assert.equal(drafts.get(id)?.reviewRequired, true);
    assert.equal(drafts.get(id)?.body, "Local follow-up");
    assert.equal((await h.records.get(recordId, {include: {body: true}})).body, "Outside edit");
  } finally {original.release(); replacement.release(); await h.fixture.close();}
});
test("stale displayed native text cannot use a fresh SDK revision, including after reload", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage());
  const draft = drafts.put({...drafts.blank(h.connection.id), body: "Seed", path: "native-concurrency.md"});
  const data = new JournalData(h.connection, drafts);
  try {
    const lease = await data.open(draft.id, journalEntryTypes(catalog())[0]!);
    const shown = lease.session.getSnapshot();
    lease.session.setBody("Seed\nOther tab"); await lease.session.flush();
    const update = mock.method(h.records, "update");
    try {
      await assert.rejects(data.setBody(draft.id, "Seed\nStale typing", {body: shown.body, revision: shown.record.revision}), /changed elsewhere/);
      assert.equal(drafts.get(draft.id)?.body, "Seed\nStale typing");
      assert.equal(drafts.get(draft.id)?.reviewRequired, true);
      await assert.rejects(data.flush(draft.id), /changed elsewhere/);
      const reloaded = new JournalData(h.connection, drafts);
      try {await assert.rejects(reloaded.open(draft.id), /changed elsewhere/);} finally {reloaded.release();}
      assert.equal(update.mock.callCount(), 0);
      assert.equal((await h.records.get(drafts.get(draft.id)!.recordId!, {include: {body: true}})).body, "Seed\nOther tab");
      const selected = await data.useSavedVersion(draft.id);
      assert.equal(selected.body, "Seed\nOther tab"); assert.equal(selected.reviewRequired, false);
      assert.equal(update.mock.callCount(), 0, "using the saved version is read-only");
    } finally {update.mock.restore();}
  } finally {data.release(); h.close();}
});
test("a remote edit delivered during reconnect cannot become the base of a stored offline draft", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage());
  const id = drafts.put({...drafts.blank(h.connection.id), body: "Seed", path: "offline-draft.md"}).id;
  const data = new JournalData(h.connection, drafts);
  try {
    const lease = await data.open(id, journalEntryTypes(catalog())[0]!);
    const recordId = lease.session.getSnapshot().record.id;
    h.replica.setOnline(false);
    // The origin store holds the edit before it can reach a borrowed SDK lease.
    drafts.patch(id, {body: "Offline writing"});
    h.replica.setOnline(true);
    h.replica.editElsewhere(recordId, {body: "Other device"});
    for (let i = 0; i < 100 && lease.session.getSnapshot().body !== "Other device"; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(lease.session.getSnapshot().body, "Other device");
    assert.equal(drafts.get(id)?.body, "Offline writing");
    assert.equal(drafts.get(id)?.savedBody, "Seed");
    assert.equal(drafts.get(id)?.reviewRequired, true);
    data.release();
    const reopened = new JournalData(h.connection, drafts);
    try {
      await assert.rejects(reopened.open(id), /changed elsewhere/);
      assert.equal((await h.records.get(recordId, {include: {body: true}})).body, "Other device");
      assert.equal((await reopened.useSavedVersion(id)).body, "Other device");
    } finally {reopened.release();}
  } finally {data.release(); h.close();}
});
for (const newerTyping of [false, true]) test(`an offline capture replaced on reconnect retains ${newerTyping ? "newer typing" : "the captured text"}`, async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage());
  const id = drafts.put({...drafts.blank(h.connection.id), body: "Seed", path: "offline-capture.md"}).id;
  const data = new JournalData(h.connection, drafts);
  try {
    const lease = await data.open(id, journalEntryTypes(catalog())[0]!);
    const recordId = lease.session.getSnapshot().record.id;
    h.replica.setOnline(false);
    await data.setBody(id, "Offline writing");
    const reconnect = deferred<void>(), submit = h.records.update.bind(h.records);
    const update = mock.method(h.records, "update", async (...args: Parameters<typeof submit>) => {
      const write = await submit(...args);
      reconnect.resolve();
      return write;
    });
    const saving = lease.session.flush({timeoutMs: 2000});
    await reconnect.promise;
    if (newerTyping) await data.setBody(id, "Offline writing plus more");
    h.replica.editElsewhere(recordId, {body: "Other device"});
    h.replica.setOnline(true); h.replica.confirmAll();
    await saving;
    assert.equal(update.mock.callCount(), 1);
    assert.equal(drafts.get(id)?.body, newerTyping ? "Offline writing plus more" : "Offline writing");
    assert.equal(drafts.get(id)?.savedBody, "Seed");
    assert.equal(drafts.get(id)?.reviewRequired, true);
    assert.equal((await h.records.get(recordId, {include: {body: true}})).body, "Other device");
    const saved = await data.useSavedVersion(id);
    assert.equal(saved.body, "Other device");
    assert.equal(saved.reviewRequired, false);
    assert.equal((await data.open(id)).session.getSnapshot().dirty, false);
    assert.equal(update.mock.callCount(), 1);
    update.mock.restore();
  } finally {data.release(); h.close();}
});
test("reopening a pending offline edit in a fresh client keeps its witnessed base until review", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage()), data = new JournalData(h.connection, drafts);
  const id = drafts.put({...drafts.blank(h.connection.id), body: "Seed", path: "offline-reopen.md"}).id;
  const records = await h.replica.client();
  const reopened = new JournalData({...h.connection, records, files: records.files}, drafts);
  try {
    const lease = await data.open(id, journalEntryTypes(catalog())[0]!);
    const recordId = lease.session.getSnapshot().record.id;
    h.replica.setOnline(false);
    await data.setBody(id, "Offline writing");
    assert.equal((await lease.session.flush({timeoutMs: 150})).ok, true);
    assert.equal(lease.session.getSnapshot().state, "saved_on_device");
    assert.equal(drafts.get(id)?.pendingRecordRevision, lease.session.getSnapshot().record.revision);
    await data.setBody(id, "Offline writing plus more");
    data.release();
    h.replica.editElsewhere(recordId, {body: "Other device"});
    h.replica.setOnline(true); h.replica.confirmAll();
    await assert.rejects(reopened.open(id), /changed elsewhere/);
    assert.equal(drafts.get(id)?.body, "Offline writing plus more");
    assert.equal(drafts.get(id)?.reviewRequired, true);
    assert.equal((await h.records.get(recordId, {include: {body: true}})).body, "Other device");
  } finally {reopened.release(); records.close(); data.release(); h.close();}
});
for (const localOnly of [false, true]) test(`a ${localOnly ? "local-only" : "synced"} metadata-only receipt checkpoints the saved body and permits a clean reopen`, async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage()), data = new JournalData(h.connection, drafts);
  const id = drafts.put({...drafts.blank(h.connection.id), body: "Seed", path: "confirmed-reopen.md"}).id;
  const records = await h.replica.client();
  const reopened = new JournalData({...h.connection, records, files: records.files}, drafts);
  try {
    const {session} = await data.open(id, journalEntryTypes(catalog())[0]!);
    metadataOnlyReceipts(h.records, {localOnly});
    await data.setBody(id, "My saved edit");
    await data.flush(id);
    const saved = session.getSnapshot();
    assert.equal(saved.lastReceipt?.records, undefined);
    assert.equal(saved.lastReceipt?.seq, localOnly ? undefined : saved.record.state.confirmedSeq);
    assert.equal(drafts.get(id)?.savedBody, "My saved edit");
    assert.equal(drafts.get(id)?.savedRecordRevision, saved.record.revision);
    assert.equal(drafts.get(id)?.reviewRequired, undefined);
    data.release();
    assert.equal((await reopened.open(id)).session.getSnapshot().dirty, false);
  } finally {reopened.release(); records.close(); data.release(); h.close();}
});
for (const remoteEdit of [false, true]) test(`a metadata-only pending receipt survives offline reopen ${remoteEdit ? "with remote review" : "and confirms cleanly"}`, {timeout: 3000}, async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage()), data = new JournalData(h.connection, drafts);
  const id = drafts.put({...drafts.blank(h.connection.id), body: "Seed", path: "pending-reopen.md"}).id;
  const records = await h.replica.client();
  const reopened = new JournalData({...h.connection, records, files: records.files}, drafts);
  const review = deferred<void>();
  let flagged = false;
  const unsubscribe = reopened.subscribe(() => {
    if (drafts.get(id)?.reviewRequired) {flagged = true; review.resolve();}
  });
  try {
    const {session} = await data.open(id, journalEntryTypes(catalog())[0]!);
    const recordId = session.getSnapshot().record.id;
    metadataOnlyReceipts(h.records);
    h.replica.setOnline(false);
    await data.setBody(id, "Offline writing");
    assert.equal((await session.flush({timeoutMs: 150})).ok, true);
    const kept = session.getSnapshot();
    assert.equal(kept.lastReceipt?.records, undefined);
    assert.equal(drafts.get(id)?.pendingRecordRevision, kept.record.revision);
    assert.equal(drafts.get(id)?.reviewRequired, undefined);
    data.release();
    const reloaded = await reopened.open(id);
    assert.equal(reloaded.session.getSnapshot().state, "saved_on_device");
    if (remoteEdit) h.replica.editElsewhere(recordId, {body: "Other device"});
    h.replica.setOnline(true); h.replica.confirmAll();
    if (remoteEdit) {
      await review.promise;
      await assert.rejects(reopened.flush(id), /changed elsewhere/);
      assert.equal(drafts.get(id)?.reviewRequired, true);
      assert.equal(drafts.get(id)?.body, "Offline writing");
      assert.equal((await records.get(recordId, {include: {body: true}})).body, "Other device");
    } else {
      await reopened.flush(id);
      assert.equal(drafts.get(id)?.savedBody, "Offline writing");
      assert.equal(drafts.get(id)?.pendingRecordRevision, undefined);
      assert.equal(flagged, false);
    }
  } finally {unsubscribe(); reopened.release(); records.close(); data.release(); h.close();}
});
test("reopening repairs a persisted review flag when the original confirmed text is identical", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage());
  const record = h.replica.seed({path: "already-confirmed.md", body: "Already saved"});
  const local = drafts.put({...drafts.blank(h.connection.id), path: record.path, recordId: record.id,
    body: "Already saved", savedBody: "Earlier text", reviewRequired: true});
  const data = new JournalData(h.connection, drafts), update = mock.method(h.records, "update");
  try {
    const {session} = await data.open(local.id);
    assert.equal(session.getSnapshot().dirty, false);
    assert.equal(drafts.get(local.id)?.reviewRequired, false);
    assert.equal(drafts.get(local.id)?.savedBody, "Already saved");
    assert.equal(drafts.get(local.id)?.savedRecordRevision, session.getSnapshot().record.revision);
    assert.equal(update.mock.callCount(), 0);
  } finally {update.mock.restore(); data.release(); h.close();}
});
test("an SDK capture retained across lease release cannot replay newer typing against another editor's text", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage()), data = new JournalData(h.connection, drafts);
  const id = drafts.put({...drafts.blank(h.connection.id), body: "Seed", path: "offline-retained.md"}).id;
  const reopened = new JournalData(h.connection, drafts);
  const captured = deferred<void>(), submit = h.records.update.bind(h.records);
  const update = mock.method(h.records, "update", async (...args: Parameters<typeof submit>) => {
    const write = await submit(...args);
    captured.resolve();
    return write;
  });
  try {
    const lease = await data.open(id, journalEntryTypes(catalog())[0]!);
    const recordId = lease.session.getSnapshot().record.id;
    h.replica.setOnline(false);
    await data.setBody(id, "Offline writing");
    const saving = lease.session.flush({timeoutMs: 2000});
    await captured.promise;
    await data.setBody(id, "Offline writing plus more");
    data.release();
    await saving;
    await reopened.open(id);
    h.replica.editElsewhere(recordId, {body: "Other device"});
    h.replica.setOnline(true); h.replica.confirmAll();
    for (let i = 0; i < 100 && !drafts.get(id)?.reviewRequired; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(drafts.get(id)?.reviewRequired, true);
    assert.equal(drafts.get(id)?.body, "Offline writing plus more");
    await assert.rejects(reopened.flush(id), /changed elsewhere/);
    assert.equal(update.mock.callCount(), 1);
    assert.equal((await h.records.get(recordId, {include: {body: true}})).body, "Other device");
  } finally {update.mock.restore(); reopened.release(); data.release(); h.close();}
});
test("clean native SDK source updates reconcile text as well as its saved baseline", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage());
  const draft = drafts.put({...drafts.blank(h.connection.id), body: "Seed", path: "native-clean-update.md"});
  const data = new JournalData(h.connection, drafts);
  try {
    const lease = await data.open(draft.id, journalEntryTypes(catalog())[0]!);
    lease.session.setBody("Seed\nCurrent source"); await lease.session.flush();
    assert.equal(drafts.get(draft.id)?.body, "Seed\nCurrent source");
    assert.equal(drafts.get(draft.id)?.savedBody, "Seed\nCurrent source");
  } finally {data.release(); h.close();}
});
for (const confirmed of [true, false]) test(`an own ${confirmed ? "confirmed" : "on-device"} save does not invalidate typing captured before its echo`, async () => {
  const h = await applicationFixture({confirmed}), drafts = new JournalDrafts(memoryStorage());
  const draft = drafts.put({...drafts.blank(h.connection.id), body: "Seed", path: "self-echo.md"});
  const data = new JournalData(h.connection, drafts);
  try {
    const lease = await data.open(draft.id, journalEntryTypes(catalog())[0]!);
    metadataOnlyReceipts(h.records);
    const seed = lease.session.getSnapshot();
    await data.setBody(draft.id, "Seed\nMy first edit", {body: seed.body, revision: seed.record.revision});
    // The next input already read this source, but the origin storage lock has
    // not run it yet when the previous autosave's genuine SDK receipt arrives.
    const shown = lease.session.getSnapshot();
    await data.flush(draft.id);
    assert.notEqual(lease.session.getSnapshot().record.revision, shown.record.revision);
    await data.setBody(draft.id, "Seed\nMy first edit\nMore typing", {body: shown.body, revision: shown.record.revision});
    assert.equal(drafts.get(draft.id)?.reviewRequired, undefined);
    assert.equal(lease.session.getSnapshot().body, "Seed\nMy first edit\nMore typing");
  } finally {data.release(); h.close();}
});
test("an own save witness cannot excuse a later same-body outside metadata edit", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage());
  const draft = drafts.put({...drafts.blank(h.connection.id), body: "Seed", path: "outside-metadata.md"});
  const data = new JournalData(h.connection, drafts);
  try {
    const lease = await data.open(draft.id, journalEntryTypes(catalog())[0]!);
    metadataOnlyReceipts(h.records);
    await data.setBody(draft.id, "My edit"); const shown = lease.session.getSnapshot();
    await data.flush(draft.id); const own = lease.session.getSnapshot();
    const write = await h.records.settle(h.records.update(own.record, {patch: {outside: "Other editor"}}));
    assert.equal(write.outcome, "confirmed");
    for (let i = 0; i < 100 && lease.session.getSnapshot().record.revision === own.record.revision; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.notEqual(lease.session.getSnapshot().record.revision, own.record.revision);
    assert.equal(lease.session.getSnapshot().body, shown.body);
    await assert.rejects(data.setBody(draft.id, "My edit with stale typing", {body: shown.body, revision: shown.record.revision}), /changed elsewhere/);
    assert.equal(drafts.get(draft.id)?.reviewRequired, true);
    assert.equal((await h.records.get(own.record.id, {include: {body: true}})).body, "My edit");
  } finally {data.release(); h.close();}
});
test("files use the same public FilesApi and real SDK protocol", async () => {
  const h = await applicationFixture(), data = new JournalData(h.connection, new JournalDrafts(memoryStorage()));
  try {
    const bytes = new TextEncoder().encode("journal attachment");
    const upload = await h.connection.files.upload("journal/attachment.txt", bytes); await upload.confirmed;
    assert.equal(data.connection.files, h.records.files); assert.deepEqual(await data.readFile(upload.fileId), bytes);
  } finally {data.release(); h.close();}
});

test("history timestamps agree with Date.parse across month ends, offsets and other SDK date formats", async () => {
  const h = await applicationFixture(), data = new JournalData(h.connection, new JournalDrafts(memoryStorage()));
  const types = journalEntryTypes(catalog());
  try {
    const dates = [
      "0000-02-01T00:00:00.001Z", "0099-02-10T23:59:59Z", "1999-12-28T23:59:59.999-11:30",
      "2000-01-01T00:01:02+14:00", "2000-02-29T12:00:00.123Z", "2001-02-29T12:00:00Z",
      "2025-01-31T23:59:59.999Z", "2025-02-30T23:59:59.999Z", "2025-04-31T23:59:59.999Z",
      "2025-02-29T12:00:00.000Z", "2025-03-01T00:00:00.000Z", "2025-04-01T23:59:59.001+05:45", "2025-04-06T01:30:00+11:00", "2025-04-06T01:30:00+10:00",
      "2025-04-06T01:30:00.5Z", "2025-04-06T01:30:00", "2025-04-06", "2025-04-10T24:00:00Z",
      "+010000-01-01T00:00:00.000Z", "2025-04-00T01:30:00Z", "2025-13-10T00:00:00Z", "invalid",
      ...Array.from({length: 500}, (_, i) => new Date(Date.UTC(2025, 3, 1, 0, 0, i)).toISOString()),
    ];
    for (const [index, created] of dates.entries()) h.replica.seed({
      path: `journal/${index}.md`, types: [types[0]!.name], frontmatter: {created},
    });
    const expected = dates.map(Date.parse).filter(Number.isFinite).sort((a, b) => b - a);
    const entries = await data.entries(types);
    assert.deepEqual(entries.map(entry => entry.createdMs), expected);
    for (const entry of entries) assert.equal(entry.createdMs, Date.parse(entry.created));
    const oldest = entries.at(-1)!, newest = entries[0]!;
    const intact = await data.entries(types);
    intact.reverse();
    assert.deepEqual((await data.entries(types)).map(entry => entry.createdMs), expected);
    h.replica.renameElsewhere(oldest.id, "journal/renamed.md");
    h.replica.editElsewhere(oldest.id, {frontmatter: {created: "2030-01-01T00:00:00.000Z"}});
    h.replica.deleteElsewhere(newest.id);
    const refreshed = await data.entries(types);
    assert.equal(refreshed.length, entries.length - 1);
    assert.equal(refreshed[0]!.id, oldest.id);
    assert.equal(refreshed[0]!.createdMs, Date.UTC(2030, 0, 1));
    assert.equal(refreshed[0]!.path, "journal/renamed.md");
    assert.equal(refreshed.some(entry => entry.id === newest.id), false);
  } finally {data.release(); await h.fixture.close();}
});
