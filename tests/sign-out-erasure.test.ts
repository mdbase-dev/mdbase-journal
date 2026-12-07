import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {JSDOM} from "jsdom";
import {JournalDrafts} from "../src/drafts.js";
import {JournalData, journalEntryTypes} from "../src/journal-data.js";
import {mountJournal} from "../src/view.js";
import {applicationFixture, catalog, memoryStorage, snapshot} from "./support.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const OTHER_COLLECTION = "22222222-2222-4222-8222-222222222222";
const OTHER_ACCOUNT = "33333333-3333-4333-8333-333333333333";

function dom() {
  const window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
  const page = window.document.querySelector<HTMLTextAreaElement>("#page")!;
  return {window, page, write(body: string) {page.value = body; page.dispatchEvent(new window.Event("input", {bubbles: true}));}};
}
function journalKeys(storage: Storage): string[] {
  return Array.from({length: storage.length}, (_, i) => storage.key(i)!).filter(key => key.startsWith("journal.native.") || key.startsWith("journal.note."));
}
function holds(storage: Storage, text: string): boolean {
  return Array.from({length: storage.length}, (_, i) => storage.getItem(storage.key(i)!) ?? "").some(value => value.includes(text));
}
/** Drafts written by `account` for `collection`, as a signed-in visit stores them. */
function seed(storage: Storage, account: string, collection: string, body: string) {
  const drafts = new JournalDrafts(storage); drafts.useAccount(account);
  return drafts.put({...drafts.blank(collection), body});
}

for (const offline of [false, true]) {
  test(`sign-out erases unsent text and pending input for the account (${offline ? "offline" : "online"})`, async () => {
    const f = await applicationFixture({confirmed: !offline}), h = dom(), storage = memoryStorage(), drafts = new JournalDrafts(storage);
    const view = mountJournal(h.window.document, drafts, f.mdbase);
    try {
      h.write("Unsent private text");
      await drafts.mutate(() => {});
      const id = view.currentDraft().id;
      assert.equal(drafts.get(id)?.account, f.connection.scope.account);
      assert.equal(drafts.get(id)?.targetCollectionId, f.connection.id);
      // Typing that has not reached storage yet is held in a checkpoint slot.
      h.write("Unsent private text, still typing");
      drafts.checkpoint({...view.currentDraft(), body: "Unsent private text, still typing"}, true, null);
      f.fixture.controls.publishSnapshot({...snapshot(), signOutResult: {server: offline ? "incomplete" : "revoked"}} as ReturnType<typeof snapshot>);
      assert.deepEqual(journalKeys(storage), []);
      assert.equal(holds(storage, "Unsent private text"), false);
      assert.equal(h.page.value, ""); assert.equal(view.currentDraft().body, "");
      assert.match(h.window.document.getElementById("status")!.textContent!, /Draft stays in this browser|Sign/);
      // Approving the same collection again offers nothing from before sign-out.
      f.fixture.controls.publishSnapshot(f.ready);
      await drafts.mutate(() => {});
      assert.equal(h.page.value, "");
      assert.deepEqual(drafts.list(), []);
    } finally {view.dispose(); h.window.close(); f.close();}
  });
}

test("sign-out in another tab erases this tab's page and storage too", async () => {
  const f = await applicationFixture(), a = dom(), b = dom(), storage = memoryStorage();
  const first = new JournalDrafts(storage), second = new JournalDrafts(storage);
  const va = mountJournal(a.window.document, first, f.mdbase), vb = mountJournal(b.window.document, second, f.mdbase);
  try {
    a.write("Written in the first tab"); await first.mutate(() => {});
    f.fixture.controls.publishSnapshot(snapshot());
    assert.equal(holds(storage, "Written in the first tab"), false);
    assert.equal(a.page.value, ""); assert.equal(b.page.value, "");
    assert.equal(va.currentDraft().body, ""); assert.equal(vb.currentDraft().body, "");
  } finally {va.dispose(); vb.dispose(); a.window.close(); b.window.close(); f.close();}
});

test("a draft for one collection is not offered to another collection or another account", async () => {
  const f = await applicationFixture(), storage = memoryStorage();
  const x = seed(storage, f.connection.scope.account, OTHER_COLLECTION, "Belongs to collection X");
  // Collection Y (the fixture's) never shows or saves X's draft.
  const h = dom(), drafts = new JournalDrafts(storage), view = mountJournal(h.window.document, drafts, f.mdbase);
  const data = new JournalData(f.connection, drafts);
  try {
    assert.notEqual(view.currentDraft().id, x.id); assert.equal(h.page.value, "");
    await assert.rejects(data.open(x.id, journalEntryTypes(catalog())[0]!), /another collection/);
    assert.equal(drafts.get(x.id)?.body, "Belongs to collection X");
  } finally {data.release(); view.dispose(); h.window.close();}
  // The same collection under another account: never visible, and erased.
  const other = new JournalDrafts(storage);
  const mine = seed(storage, f.connection.scope.account, f.connection.id, "Belongs to this account");
  const stranger = new JournalData({...f.connection, scope: {...f.connection.scope, account: OTHER_ACCOUNT}}, other);
  try {
    await assert.rejects(stranger.open(mine.id, journalEntryTypes(catalog())[0]!), /another account/);
    other.useAccount(OTHER_ACCOUNT);
    assert.equal(other.get(mine.id), null); assert.deepEqual(other.list(), []);
    assert.equal(holds(storage, "Belongs to this account"), false); assert.equal(holds(storage, "Belongs to collection X"), false);
  } finally {stranger.release(); f.close();}
});

test("a signed-in visit erases drafts kept for a different account before showing anything", async () => {
  const f = await applicationFixture(), storage = memoryStorage();
  seed(storage, OTHER_ACCOUNT, f.connection.id, "Another account's text");
  const local = new JournalDrafts(storage).put({...new JournalDrafts(storage).blank(null), body: "Written before signing in"});
  const h = dom(), drafts = new JournalDrafts(storage), view = mountJournal(h.window.document, drafts, f.mdbase);
  try {
    assert.equal(holds(storage, "Another account's text"), false);
    assert.notEqual(h.page.value, "Another account's text");
    assert.equal(drafts.get(local.id)?.body, "Written before signing in");
  } finally {view.dispose(); h.window.close(); f.close();}
});

test("removing access to one collection erases its drafts only", async () => {
  const f = await applicationFixture(), storage = memoryStorage(), account = f.connection.scope.account;
  const y = seed(storage, account, OTHER_COLLECTION, "Collection Y stays");
  const h = dom(), drafts = new JournalDrafts(storage), view = mountJournal(h.window.document, drafts, f.mdbase);
  try {
    h.write("Collection X goes"); await drafts.mutate(() => {});
    const x = view.currentDraft().id;
    const pending = drafts.checkpoint({...drafts.get(x)!, body: "Collection X pending input"}, true, null);
    f.fixture.controls.setConnections([]);
    f.fixture.controls.publishSnapshot({...f.ready, status: "blocked", collections: [{collectionId: OTHER_COLLECTION, displayName: "Y", role: "owner"}],
      removedScopeIds: [f.connection.id], problem: "installation_removed"});
    assert.equal(drafts.get(x), null); assert.equal(storage.getItem(pending), null);
    assert.equal(holds(storage, "Collection X"), false);
    assert.equal(h.page.value, "");
    assert.equal(drafts.get(y.id)?.body, "Collection Y stays");
    // The removal stays listed: later snapshots do not erase new writing again.
    h.write("Written after removal"); await drafts.mutate(() => {});
    f.fixture.controls.publishSnapshot({...f.ready, status: "blocked", collections: [], removedScopeIds: [f.connection.id], problem: "installation_removed"});
    assert.equal(view.currentDraft().body, "Written after removal");
    assert.equal(drafts.get(view.currentDraft().id)?.body, "Written after removal");
  } finally {view.dispose(); h.window.close(); f.close();}
});

test("drafts stored before they recorded an account are cleared on the first signed-in visit", async () => {
  const f = await applicationFixture(), storage = memoryStorage(), id = crypto.randomUUID(), local = crypto.randomUUID();
  const old = new JournalDrafts(storage);
  old.put({...old.blank(f.connection.id), id, body: "Unscoped earlier text"});
  old.put({...old.blank(null), id: local, body: "Unbound local writing"});
  const pending = old.checkpoint({...old.get(id)!, body: "Unscoped pending input"}, true, null);
  assert.ok(storage.getItem("journal.native.note." + id));
  const h = dom(), drafts = new JournalDrafts(storage);
  // Not signed in yet: nothing account-bound may be shown while the SDK starts.
  f.fixture.controls.publishSnapshot(snapshot({status: "starting"}));
  const view = mountJournal(h.window.document, drafts, f.mdbase);
  try {
    assert.equal(storage.getItem("journal.native.note." + id), null); assert.equal(storage.getItem(pending), null);
    assert.equal(holds(storage, "Unscoped"), false);
    assert.equal(drafts.get(local)?.body, "Unbound local writing");
  } finally {view.dispose(); h.window.close(); f.close();}
});

test("an account's drafts wait for that account to be confirmed, then resume", async () => {
  const f = await applicationFixture(), storage = memoryStorage();
  const kept = seed(storage, f.connection.scope.account, f.connection.id, "Kept while signed in");
  f.fixture.controls.publishSnapshot(snapshot({status: "starting"}));
  const h = dom(), drafts = new JournalDrafts(storage), view = mountJournal(h.window.document, drafts, f.mdbase);
  try {
    assert.equal(h.page.value, ""); assert.equal(drafts.get(kept.id), null);
    f.fixture.controls.publishSnapshot(f.ready);
    await drafts.mutate(() => {});
    assert.equal(view.currentDraft().id, kept.id); assert.equal(h.page.value, "Kept while signed in");
  } finally {view.dispose(); h.window.close(); f.close();}
});

test("a visit that starts signed out erases drafts an earlier sign-out left behind", async () => {
  const f = await applicationFixture(), storage = memoryStorage();
  seed(storage, f.connection.scope.account, f.connection.id, "Left behind");
  const local = new JournalDrafts(storage).put({...new JournalDrafts(storage).blank(null), body: "Signed-out writing"});
  f.fixture.controls.publishSnapshot(snapshot());
  const h = dom(), drafts = new JournalDrafts(storage), view = mountJournal(h.window.document, drafts, f.mdbase);
  try {
    assert.equal(holds(storage, "Left behind"), false);
    assert.equal(view.currentDraft().id, local.id); assert.equal(h.page.value, "Signed-out writing");
  } finally {view.dispose(); h.window.close(); f.close();}
});

test("eraseAll removes notes, pending input and prototype copies but keeps settings", () => {
  const storage = memoryStorage(), drafts = new JournalDrafts(storage);
  drafts.savePreferences({folder: "writing", theme: "dark"});
  storage.setItem("journal.note.old", JSON.stringify({body: "Prototype text"}));
  storage.setItem("another-app", "untouched");
  drafts.importLegacy();
  const draft = drafts.put({...drafts.blank(null), body: "Local"});
  drafts.checkpoint({...draft, body: "Local more"}, true, null);
  assert.ok(drafts.eraseAll() >= 4);
  assert.deepEqual(journalKeys(storage), []);
  assert.equal(storage.getItem("another-app"), "untouched");
  assert.equal(drafts.preferences().folder, "writing");
  assert.equal(drafts.legacyPendingCount(), 0);
});
