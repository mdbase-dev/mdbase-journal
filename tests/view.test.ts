import assert from "node:assert/strict";
import {mock, test} from "node:test";
import {readFileSync} from "node:fs";
import type {MdbaseSnapshot} from "@mdbase-dev/sdk";
import {JSDOM} from "jsdom";
import {draftRevision, JournalDrafts} from "../src/drafts.js";
import {mountJournal} from "../src/view.js";
import {createJournalApplication, journalConnection} from "../src/application.js";
import {applicationFixture, catalog, deferred, ledgerSnapshot, memoryStorage, snapshot} from "./support.js";
// Parse the actual writing surface; no old inline script or network executes.
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
/** The shared collection UI renders with React, which commits asynchronously. */
async function until<T>(find: () => T | undefined, attempts = 100): Promise<T> {
  for (let i = 0; i < attempts; i++) {const found = find(); if (found) return found; await new Promise(resolve => setTimeout(resolve, 5));}
  throw new Error("Timed out waiting for the shared collection UI");
}
function dom() {
  const window = new JSDOM(html, {url: "https://journal.fixture/", runScripts: "outside-only"}).window;
  const page = window.document.querySelector<HTMLTextAreaElement>("#page")!;
  const menu = window.document.querySelector<HTMLDialogElement>("#menu")!;
  menu.showModal = () => menu.setAttribute("open", "");
  return {window, page, write(body: string) {page.value = body; page.dispatchEvent(new window.Event("input", {bubbles: true}));}, click(id: string) {window.document.getElementById(id)!.click();}};
}
test("actual public singleton is lazy not_started in a controlled browser host, not an unavailable shell", async () => {
  // One realm: the SDK's page listeners pass this host's AbortSignal to its EventTarget.
  // Browser-host stand-ins qualify constructor laziness only, never native
  // initialization, registration, storage readiness or popup lifecycle.
  const h = dom(), descriptors = new Map<string, PropertyDescriptor | undefined>();
  const fetch = mock.method(globalThis, "fetch", () => {throw new Error("Unexpected network");});
  for (const [name, value] of Object.entries({window: undefined, location: h.window.location, document: h.window.document, AbortController: h.window.AbortController, Worker: class {constructor() {throw new Error("Unexpected Worker");}}})) {
    descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name)); Object.defineProperty(globalThis, name, {configurable: true, value});
  }
  try {
    const mdbase = createJournalApplication({registeredApplicationId: "build-fixture-only", environment: "lab", origin: "https://journal.fixture"});
    const state = mdbase.getSnapshot();
    assert.equal(state.status, "not_started"); assert.equal(state.problem, null); assert.equal(state.selection.state, "none");
    assert.equal(state.readiness.assessment, null); assert.equal(mdbase.connection("22222222-2222-4222-8222-222222222222"), null);
    assert.equal(fetch.mock.callCount(), 0); await mdbase.close();
  } finally {
    fetch.mock.restore(); for (const [name, descriptor] of descriptors) {if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name);}
    h.window.close();
  }
});
test("the ready writing page has one level-one heading naming the current journal date", async () => {
  const h = dom(), f = await applicationFixture();
  const view = mountJournal(h.window.document, new JournalDrafts(memoryStorage()), f.mdbase);
  try {
    await until(() => h.window.document.getElementById("menu-connection")!.textContent === "Notes save to Writing.");
    const headings = h.window.document.querySelectorAll("h1");
    assert.equal(headings.length, 1);
    const date = h.window.document.querySelector("#browse-button")!.textContent!.trim();
    assert.ok(date);
    assert.equal(headings[0]!.textContent!.trim(), date);
    assert.equal(headings[0]!.querySelector("#browse-button")?.getAttribute("aria-controls"), "entries");
    assert.equal(headings[0]!.closest("dialog, [hidden], [aria-hidden=true]"), null);
  } finally {view.dispose(); f.close(); h.window.close();}
});
test("the writing footer keeps offline, stalled and rejected writes visible until sync recovers", async () => {
  const h = dom(), f = await applicationFixture();
  let state = f.mdbase.getSnapshot();
  const healthy = state.sync!;
  const view = mountJournal(h.window.document, new JournalDrafts(memoryStorage()), {...f.mdbase, getSnapshot: () => state});
  const style = h.window.document.createElement("style");
  style.textContent = readFileSync(new URL("../public/journal.css", import.meta.url), "utf8");
  h.window.document.head.append(style);
  const status = h.window.document.querySelector("footer #status")!;
  const button = h.window.document.getElementById("status-button")!;
  function publish(sync: NonNullable<MdbaseSnapshot["sync"]>) {
    state = {...state, sync};
    f.fixture.controls.publishSnapshot(f.ready);
  }
  function expectAlert(message: string) {
    assert.equal(status.textContent, message);
    assert.equal(button.matches(".notice, .routine"), false, "quiet mode must leave this message visible");
    assert.ok(button.querySelector(".dot.pending"));
  }
  try {
    h.page.focus();
    h.write("Keep my writing");
    await until(() => status.textContent === "Saved to collection");
    assert.ok(h.window.document.body.classList.contains("quiet"));
    const offline = {...healthy, connection: "offline" as const, state: "saved_on_device" as const, pending: 1,
      pendingFor: "moment" as const};
    publish(offline);
    assert.equal(status.textContent, "Offline · Waiting for sync");
    assert.equal(h.window.document.activeElement, h.page);
    assert.notEqual(h.window.getComputedStyle(button).opacity, "0", "Offline stays visible while typing");
    publish({...offline, pendingFor: "long"});
    expectAlert("Changes haven't reached the server");
    const write = {mutationId: crypto.randomUUID(), records: [view.currentDraft().recordId!], createdAt: Date.now(),
      state: "rejected" as const};
    for (const [code, message] of [
      ["permission_denied", "Changes haven't reached the server"],
      ["outcome_unknown", "Can't confirm this change was saved yet. Keep your copy."],
    ] as const) {
      publish({...healthy, connection: "offline", state: "attention", attention: ["rejected"],
        writes: ledgerSnapshot({deferred: true, restored: true, saveState: "rejected", pending: [], rejected: [{...write,
          problem: {code, message: code, recovery: "refresh"}}]})});
      expectAlert(message);
    }
    Object.defineProperty(h.window.navigator, "onLine", {value: false});
    publish(healthy);
    assert.equal(status.textContent, "Saved to collection", "the SDK snapshot owns connection status");
    assert.equal(button.matches(".notice, .routine"), false);
  } finally {view.dispose(); h.window.close(); await f.fixture.close();}
});
test("the SDK starts once while settings is closed and remains started when opened", async () => {
  const h = dom(), f = await applicationFixture();
  const waiting = deferred<typeof f.ready>();
  const start = mock.fn(() => waiting.promise);
  f.fixture.controls.publishSnapshot({...f.ready, status: "not_started"});
  const view = mountJournal(h.window.document, new JournalDrafts(memoryStorage()), {...f.mdbase, start});
  try {
    await until(() => start.mock.callCount() === 1);
    f.fixture.controls.publishSnapshot({...f.ready, status: "not_started"});
    h.click("menu-button");
    f.fixture.controls.publishSnapshot(f.ready);
    waiting.resolve(f.ready);
    await until(() => h.window.document.querySelector("#collection-panel button") ?? undefined);
    assert.equal(start.mock.callCount(), 1);
  } finally {view.dispose(); f.close(); h.window.close();}
});
test("shared collection panel has one Add a collection entry, not the stale private link", async () => {
  const h = dom(), f = await applicationFixture();
  const view = mountJournal(h.window.document, new JournalDrafts(memoryStorage()), f.mdbase);
  try {
    f.fixture.controls.publishSnapshot(f.ready);
    assert.equal(h.window.document.getElementById("collection-panel")!.childElementCount, 0);
    h.click("menu-button");
    const add = await until(() => [...h.window.document.querySelectorAll<HTMLButtonElement>("#collection-panel button")].find(button => button.textContent?.trim() === "Add a collection…"));
    assert.equal(add.tagName, "BUTTON");
    assert.doesNotMatch(h.window.document.getElementById("collection-panel")!.textContent!, /Add a Private collection/);
  } finally {view.dispose(); f.close(); h.window.close();}
});
test("local writing reopens the same entry on reload and never needs an SDK", () => {
  const h = dom(), storage = memoryStorage(), drafts = new JournalDrafts(storage);
  const a = mountJournal(h.window.document, drafts, null);
  h.write("A private page"); assert.equal(a.currentDraft().body, "A private page");
  assert.match(h.window.document.getElementById("status")!.textContent!, /Sign-in is unavailable in this build/);
  // UX-010: the status button names what it does and the current status.
  assert.match(h.window.document.getElementById("status-button")!.getAttribute("aria-label")!, /^Journal settings\. On this device\. Sign-in is unavailable/);
  const id = a.currentDraft().id; a.dispose();
  const b = mountJournal(h.window.document, drafts, null);
  assert.equal(b.currentDraft().id, id); assert.equal(h.page.value, "A private page"); assert.equal(drafts.get(id)?.body, "A private page");
  b.dispose(); h.window.close();
});
test("first run imports prototype text quietly and reload never duplicates or overwrites resumed writing", () => {
  const h = dom(), storage = memoryStorage(), original = JSON.stringify({body: "Earlier local writing", createdIn: "old"});
  storage.setItem("journal.note.original", original);
  const drafts = new JournalDrafts(storage), view = mountJournal(h.window.document, drafts, null);
  assert.equal(h.page.value, "", "migration does not replace the new writing surface");
  assert.equal(drafts.list().length, 1); assert.equal(drafts.list()[0]!.createAttempt, null);
  const resume = h.window.document.querySelector<HTMLButtonElement>("#pending-details button")!;
  assert.equal(resume.textContent, "Resume writing"); resume.click();
  const id = view.currentDraft().id; h.write("Resumed original text plus more"); view.dispose();
  const again = mountJournal(h.window.document, new JournalDrafts(storage), null);
  assert.equal(drafts.list().length, 1); assert.equal(drafts.get(id)?.body, "Resumed original text plus more");
  assert.equal(storage.getItem("journal.note.original"), original);
  assert.equal(drafts.get(id)?.createAttempt, null); assert.equal(drafts.get(id)?.legacyKey, "journal.note.original");
  again.dispose(); h.window.close();
});
test("first-input writing controls reappear when quiet mode ends and reset on a new page", () => {
  const h = dom(), drafts = new JournalDrafts(memoryStorage()), view = mountJournal(h.window.document, drafts, null);
  assert.equal(h.window.document.body.classList.contains("typing"), false);
  h.write("First note"); const original = view.currentDraft();
  assert.equal(h.window.document.body.classList.contains("typing"), true);
  assert.equal(h.window.document.body.classList.contains("quiet"), true);
  h.window.document.dispatchEvent(new h.window.Event("pointermove"));
  assert.equal(h.window.document.body.classList.contains("quiet"), false);
  assert.equal(h.window.document.getElementById("new-button")!.hidden, false);
  assert.equal(h.window.document.getElementById("word-count")!.textContent, "2 words");
  view.newPage();
  assert.equal(h.window.document.body.classList.contains("typing"), false);
  assert.equal(h.window.document.getElementById("new-button")!.hidden, true);
  assert.equal(h.window.document.getElementById("undo-button")!.hidden, false);
  assert.equal(drafts.get(original.id)?.body, "First note");
  view.dispose(); h.window.close();
});
test("editing earlier lines or joining paragraphs keeps the locale word count exact", () => {
  const h = dom(), view = mountJournal(h.window.document, new JournalDrafts(memoryStorage()), null);
  try {
    const segmenter = new Intl.Segmenter(undefined, {granularity: "word"});
    for (const body of ["昨日。\nHello", "昨日。\nHello world", "two earlier words\nHello world", "two earlier wordsHello world", "Version 1.2, later. OK!", "foo.bar? yes", ""]) {
      h.write(body);
      const words = [...segmenter.segment(body)].filter(part => part.isWordLike).length;
      assert.equal(h.window.document.getElementById("word-count")!.textContent, `${words} word${words === 1 ? "" : "s"}`);
    }
  } finally {view.dispose(); h.window.close();}
});
for (const fallback of [false, true]) test(`paragraph word counts survive pastes, joins and replacements (fallback=${fallback})`, () => {
  const segmenter = new Intl.Segmenter(undefined, {granularity: "word"});
  const descriptor = Object.getOwnPropertyDescriptor(Intl, "Segmenter")!;
  if (fallback) Object.defineProperty(Intl, "Segmenter", {...descriptor, value: undefined});
  const h = dom(), view = mountJournal(h.window.document, new JournalDrafts(memoryStorage()), null);
  const count = h.window.document.getElementById("word-count")!;
  const phrase = "Cafe\u0301 👩🏽‍🌾 昨日 ภาษาไทย foo.bar 1.2 ";
  const prefix = phrase.repeat(Math.floor(55_000 / Buffer.byteLength(phrase)));
  const body = prefix.padEnd(prefix.length + 55_000 - Buffer.byteLength(prefix), "a");
  try {
    for (const input of [body, body + "\n", body + "\n\n",
      body + "\n\njoined", body + "\n\njoined\nfirst\n昨日", body + "\n\njoinedfirst\n昨日",
      "one two", "one_two\n", "one_two\n\u0301after", "one_two\n\u0301after\r\n👨‍👩‍👧", "", "\n", ""]) {
      h.write(input);
      const text = h.page.value; // The textarea normalizes CRLF on input.
      let words = 0;
      if (fallback) words = text.match(/\S+/g)?.length ?? 0;
      else for (const part of segmenter.segment(text)) if (part.isWordLike) words++;
      assert.equal(count.textContent, `${words} word${words === 1 ? "" : "s"}`);
      assert.equal(count.hidden, words === 0);
      assert.equal(view.currentDraft().body, text);
    }
  } finally {view.dispose(); h.window.close(); if (fallback) Object.defineProperty(Intl, "Segmenter", descriptor);}
});
for (const fallback of [false, true]) test(`a large note recounts localized line edits exactly (fallback=${fallback})`, () => {
  const segmenter = new Intl.Segmenter(undefined, {granularity: "word"});
  const descriptor = Object.getOwnPropertyDescriptor(Intl, "Segmenter")!;
  if (fallback) Object.defineProperty(Intl, "Segmenter", {...descriptor, value: undefined});
  const h = dom(), storage = memoryStorage(), view = mountJournal(h.window.document, new JournalDrafts(storage), null);
  const count = h.window.document.getElementById("word-count")!;
  const unit = "Cafe\u0301 👩🏽‍🌾 昨日 ภาษาไทย 1.2.\n";
  const unchanged = unit.repeat(Math.floor((55_000 - Buffer.byteLength("ab\ncd\nTail")) / (2 * Buffer.byteLength(unit))));
  const tail = "Tail".padEnd(55_000 - Buffer.byteLength(unchanged) * 2 - Buffer.byteLength("ab\ncd\n"), "x");
  const original = `${unchanged}ab\ncd\n${unchanged}${tail}`;
  assert.equal(Buffer.byteLength(original), 55_000);
  try {
    for (const body of [original, original.replace("ab\ncd", "abcd"), original.replace("ab\ncd", "a\u0301\n👩🏻‍💻\nไทย"),
      "Changed start.\n" + original.slice(unit.length), original, original.slice(unit.length),
      original.replace(`${unit}${tail}`, `different\n${tail}`),
      "Replacement with unrelated lines.\n".repeat(1800), "First word\nLast word", "", original]) {
      h.write(body);
      let words = 0;
      if (fallback) words = body.match(/\S+/g)?.length ?? 0;
      else for (const part of segmenter.segment(body)) if (part.isWordLike) words++;
      assert.equal(count.textContent, `${words} word${words === 1 ? "" : "s"}`);
      assert.equal(count.hidden, words === 0);
      const {id} = view.currentDraft();
      assert.equal(JSON.parse(storage.getItem(`journal.native.note.${id}`)!).body, body);
    }
  } finally {view.dispose(); h.window.close(); if (fallback) Object.defineProperty(Intl, "Segmenter", descriptor);}
});
test("settings dialog has a visible accessible name and its trigger identifies it", () => {
  const h = dom(), menu = h.window.document.getElementById("menu")!;
  const title = h.window.document.getElementById(menu.getAttribute("aria-labelledby")!);
  assert.equal(title?.textContent, "Journal");
  assert.equal(h.window.document.getElementById("menu-button")!.getAttribute("aria-controls"), menu.id);
  assert.equal(menu.getAttribute("aria-describedby"), "menu-connection");
  h.window.close();
});
for (const trigger of ["menu-button", "status-button"]) for (const close of ["button", "escape"]) test(`${trigger} initializes settings and regains focus after ${close}`, () => {
  const h = dom(), drafts = new JournalDrafts(memoryStorage());
  drafts.savePreferences({folder: "writing", theme: "system"});
  const menu = h.window.document.getElementById("menu") as HTMLDialogElement;
  // Only native dialog presentation is simulated; no SDK/application exists.
  menu.showModal = () => menu.setAttribute("open", "");
  menu.close = () => {menu.removeAttribute("open"); menu.dispatchEvent(new h.window.Event("close"));};
  const view = mountJournal(h.window.document, drafts, null);
  h.write("Original note"); const original = view.currentDraft();
  h.click(trigger);
  assert.equal(menu.open, true);
  assert.equal((h.window.document.getElementById("folder") as HTMLInputElement).value, "writing");
  h.window.document.getElementById("folder")!.focus();
  if (close === "button") h.click("close-menu");
  else {
    // Native Escape dispatches cancel and then closes unless cancelled.
    const cancel = new h.window.Event("cancel", {cancelable: true});
    if (menu.dispatchEvent(cancel)) menu.close();
  }
  assert.equal(menu.open, false); assert.equal(h.window.document.activeElement, h.window.document.getElementById(trigger));
  assert.equal(drafts.preferences().folder, "writing");
  assert.equal(view.currentDraft().id, original.id); assert.equal(view.currentDraft().body, "Original note");
  view.newPage(); h.write("Next note"); assert(view.currentDraft().path?.startsWith("writing/"));
  assert.equal(drafts.get(original.id)?.body, "Original note");
  view.dispose(); h.window.close();
});
test("new page and Undo restore the same original draft identity and path", () => {
  const h = dom(), drafts = new JournalDrafts(memoryStorage()), view = mountJournal(h.window.document, drafts, null);
  h.write("Original"); const before = view.currentDraft(); h.click("new-button");
  assert.equal(h.page.value, ""); assert.notEqual(view.currentDraft().id, before.id);
  h.click("undo-button"); assert.equal(view.currentDraft().id, before.id); assert.equal(view.currentDraft().path, before.path); assert.equal(h.page.value, "Original");
  view.dispose(); h.window.close();
});
test("typing a new page dismisses Undo but retains its prior draft", () => {
  const h = dom(), drafts = new JournalDrafts(memoryStorage()), view = mountJournal(h.window.document, drafts, null);
  h.write("Old"); const id = view.currentDraft().id; view.newPage(); h.write("New"); view.undoNewPage();
  assert.equal(view.currentDraft().body, "New"); assert.equal(drafts.get(id)?.body, "Old");
  view.dispose(); h.window.close();
});
test("Undo expires at the original eight-second boundary", context => {
  context.mock.timers.enable({apis: ["setTimeout"]});
  const h = dom(), drafts = new JournalDrafts(memoryStorage()), view = mountJournal(h.window.document, drafts, null);
  h.write("Old"); view.newPage(); const id = view.currentDraft().id;
  context.mock.timers.tick(8000); view.undoNewPage(); assert.equal(view.currentDraft().id, id);
  view.dispose(); h.window.close(); context.mock.timers.reset();
});
test("keyboard new-page shortcut only acts from the writing surface outside dialogs", () => {
  const h = dom(), view = mountJournal(h.window.document, new JournalDrafts(memoryStorage()), null);
  h.write("Text"); const id = view.currentDraft().id;
  h.window.document.getElementById("folder")!.dispatchEvent(new h.window.KeyboardEvent("keydown", {key: "Enter", ctrlKey: true, bubbles: true}));
  assert.equal(view.currentDraft().id, id);
  h.page.dispatchEvent(new h.window.KeyboardEvent("keydown", {key: "Enter", ctrlKey: true, bubbles: true})); assert.notEqual(view.currentDraft().id, id);
  view.dispose(); h.window.close();
});
test("quota failure never overwrites RAM text or clears the page", () => {
  const h = dom(), storage = memoryStorage(), drafts = new JournalDrafts(storage), view = mountJournal(h.window.document, drafts, null);
  h.write("Stored"); storage.setItem = () => {throw new Error("quota");}; h.write("Latest unpersisted text");
  assert.equal(view.currentDraft().body, "Latest unpersisted text"); assert.equal(h.page.value, "Latest unpersisted text");
  view.newPage(); assert.equal(h.page.value, "Latest unpersisted text"); assert.match(h.window.document.getElementById("status")!.textContent!, /Keep this page open/);
  view.dispose(); h.window.close();
});
test("queued typing keeps its displayed base when another tab edits between keystrokes", async () => {
  const h = dom(), storage = memoryStorage(), peer = new JournalDrafts(storage);
  const queued: Array<() => void> = [];
  const drafts = new JournalDrafts(storage, undefined, operation => new Promise((resolve, reject) => {
    queued.push(() => {try {resolve(operation());} catch (error) {reject(error);}});
  }));
  const mounting = drafts.mutate(() => mountJournal(h.window.document, drafts, null));
  queued.shift()!();
  const view = await mounting;
  try {
    h.write("first");
    queued.shift()!();
    h.write("first and");
    h.write("first and second");
    assert.equal(queued.length, 1);
    const preview = view.currentDraft();
    assert.equal(preview.revision, draftRevision(preview.body));
    assert.equal(peer.get(preview.id)?.body, "first");
    peer.patch(preview.id, {body: "another tab"});
    queued.shift()!();
    await until(() => !h.window.document.getElementById("draft-conflict")!.hidden || undefined);
    assert.equal(peer.get(preview.id)?.body, "another tab");
    assert.equal(h.page.value, "first and second");
  } finally {view.dispose(); h.window.close();}
});
for (const lifecycle of ["pagehide", "visibilitychange"]) test(`${lifecycle} preserves queued input across restart without replacing a peer edit`, async () => {
  const storage = memoryStorage(), peer = new JournalDrafts(storage);
  const seed = peer.put({...peer.blank(null), body: "Shared base"});
  const old = dom(), fresh = dom();
  const gate = deferred<void>();
  let held = false;
  const drafts = new JournalDrafts(storage, undefined, async operation => {
    if (held) await gate.promise;
    return operation();
  });
  const view = await drafts.mutate(() => mountJournal(old.window.document, drafts, null));
  held = true;
  old.write("My complete edit");
  const setItem = storage.setItem;
  storage.setItem = () => {throw new Error("quota");};
  const leaving = new old.window.Event("beforeunload", {cancelable: true});
  old.window.dispatchEvent(leaving);
  assert.equal(leaving.defaultPrevented, true);
  storage.setItem = setItem;
  if (lifecycle === "visibilitychange") {
    Object.defineProperty(old.window.document, "visibilityState", {value: "hidden"});
    old.window.document.dispatchEvent(new old.window.Event(lifecycle));
  } else old.window.dispatchEvent(new old.window.Event(lifecycle));
  assert.equal(peer.get(seed.id)?.body, "Shared base");
  peer.patch(seed.id, {body: "Peer edit"});
  view.dispose();
  gate.resolve();
  old.window.close();
  const restored = mountJournal(fresh.window.document, peer, null);
  try {
    assert.equal(fresh.page.value, "My complete edit");
    assert.equal(fresh.window.document.getElementById("draft-conflict")!.hidden, false);
    assert.equal(peer.get(seed.id)?.body, "Peer edit");
    fresh.click("use-saved-version");
    await until(() => fresh.page.value === "Peer edit");
    assert.equal(peer.recoverInputs(null), undefined);
  } finally {restored.dispose(); fresh.window.close();}
});
test("initial quota failure keeps writing usable and recovers the same draft after storage returns", () => {
  const h = dom(), storage = memoryStorage(), original = storage.setItem;
  storage.setItem = () => {throw new Error("quota at startup");};
  const drafts = new JournalDrafts(storage), view = mountJournal(h.window.document, drafts, null);
  const id = view.currentDraft().id; h.write("Unpersisted original text");
  assert.equal(view.currentDraft().body, "Unpersisted original text"); assert.equal(drafts.get(id), null);
  view.newPage(); assert.equal(view.currentDraft().id, id);
  storage.setItem = original; h.write("Unpersisted original text plus more");
  assert.equal(drafts.get(id)?.body, "Unpersisted original text plus more");
  assert.equal(view.currentDraft().id, id);
  view.dispose(); h.window.close();
});
test("SDK selection notification during a storage failure cannot clear or repin the page", async () => {
  const f = await applicationFixture(), h = dom(), storage = memoryStorage(), drafts = new JournalDrafts(storage);
  f.fixture.controls.publishSnapshot({...f.ready, status: "opening"});
  const view = mountJournal(h.window.document, drafts, f.mdbase); h.write("Original destination"); const before = view.currentDraft();
  storage.setItem = () => {throw new Error("quota");};
  assert.doesNotThrow(() => f.fixture.controls.publishSnapshot(snapshot({status: "unselected", signIn: f.ready.signIn, selectedCollectionId: "other"})));
  f.fixture.controls.publishSnapshot(snapshot({status: "opening", selectedCollectionId: "other"}));
  assert.equal(h.window.document.getElementById("collection-switcher")!.hidden, true);
  assert.equal(h.page.readOnly, false);
  assert.equal(h.page.value, "Original destination"); assert.equal(view.currentDraft().id, before.id);
  assert.equal(drafts.get(before.id)?.targetCollectionId, f.connection.id);
  assert.match(h.window.document.getElementById("status")!.textContent!, /Keep this page open/);
  view.dispose(); h.window.close(); f.close();
});
test("existing preferences and script-like text render as data", () => {
  const h = dom(), drafts = new JournalDrafts(memoryStorage()); drafts.savePreferences({folder: "writing", theme: "dark"});
  const view = mountJournal(h.window.document, drafts, null); h.write("<img src=x onerror=alert(1)> 日本語");
  assert.equal(h.window.document.documentElement.dataset.theme, "dark"); assert.equal(h.window.document.querySelectorAll("#page img").length, 0);
  assert(view.currentDraft().path?.startsWith("writing/")); assert.match(h.window.document.getElementById("word-count")!.textContent!, /words/);
  view.dispose(); h.window.close();
});
test("an open collection stays usable through re-checks; a retired client never is", async () => {
  const f = await applicationFixture();
  try {
    assert.equal(journalConnection(f.mdbase)?.records, f.records);
    f.fixture.controls.publishSnapshot({...f.ready, readiness: {...f.ready.readiness, checking: true}});
    assert.equal(journalConnection(f.mdbase)?.records, f.records, "a re-check keeps the open lease");
    f.retire(); const state = f.mdbase.getSnapshot();
    assert.equal(journalConnection({getSnapshot: () => ({...state, phase: {...state.phase, connection: f.connection}} as typeof state)}), null);
  } finally {f.close();}
});
test("application selection changes keep old text pinned and start a new page", async () => {
  const f = await applicationFixture(), h = dom(), drafts = new JournalDrafts(memoryStorage());
  f.fixture.controls.publishSnapshot({...f.ready, status: "opening"});
  const view = mountJournal(h.window.document, drafts, f.mdbase); h.write("Original destination"); const original = view.currentDraft();
  f.fixture.controls.publishSnapshot(snapshot({status: "unselected", selectedCollectionId: "another", collections: [{collectionId: "another", displayName: "Work", role: "owner"}]}));
  assert.equal(h.page.value, ""); assert.equal(drafts.get(original.id)?.targetCollectionId, f.connection.id); assert.equal(drafts.get(original.id)?.body, "Original destination");
  assert.equal(view.currentDraft().targetCollectionId, "another"); view.undoNewPage(); assert.notEqual(view.currentDraft().id, original.id);
  view.dispose(); h.window.close(); f.close();
});
test("an unapproved request cannot borrow the old ready client or move the page", async () => {
  const f = await applicationFixture(), h = dom(), drafts = new JournalDrafts(memoryStorage());
  f.fixture.controls.publishSnapshot({...f.ready, selection: {...f.ready.selection, state: "approval_required",
    requested: {collectionId: "22222222-2222-4222-8222-222222222222", source: "url", displayName: null, approved: false}}});
  assert.equal(journalConnection(f.mdbase), null);
  const view = mountJournal(h.window.document, drafts, f.mdbase); h.write("Original destination");
  const original = view.currentDraft();
  assert.match(h.window.document.getElementById("status")!.textContent!, /Approve the collection/);
  assert.match(h.window.document.getElementById("menu-connection")!.textContent!, /stay on this device/);
  assert.equal(view.currentDraft().body, original.body); assert.equal(view.currentDraft().targetCollectionId, f.connection.id);
  view.dispose(); h.window.close(); f.close();
});
const pairedSignIn = (collectionId: string) => ({requestId: "fixture-request", installationId: "fixture-installation", deviceId: "fixture-device", appId: "journal.fixture", kind: "app-runtime" as const, verificationUri: "https://fixture.example/verify", state: "paired" as const, accountId: "fixture-account", collectionIds: [collectionId], createCollections: false, requestedCreateCollections: false});
test("Sign out in settings goes through the SDK's signOut, never close, and erases notes kept in this browser", async () => {
  const f = await applicationFixture(), h = dom(), storage = memoryStorage();
  f.fixture.controls.publishSnapshot({...f.ready, status: "unselected", selectedCollectionId: null, signIn: pairedSignIn(f.connection.id),
    selection: {...f.ready.selection, state: "none", usable: null, requested: {collectionId: null, source: "none", approved: false, displayName: null}}});
  const drafts = new JournalDrafts(storage), view = mountJournal(h.window.document, drafts, f.mdbase); h.write("Not sent yet");
  try {
    await drafts.mutate(() => {});
    h.click("menu-button");
    assert.equal(h.window.document.getElementById("sign-out-notice")!.hidden, false, "signed in with unsent text warns before sign-out");
    const signOut = await until(() => [...h.window.document.querySelectorAll<HTMLButtonElement>("#collection-panel button")].find(button => button.textContent === "Sign out"));
    signOut.click();
    await until(() => f.fixture.controls.observedActions().some(call => call.action === "signOut") || undefined);
    assert.equal(f.fixture.controls.observedActions().some(call => call.action === "close"), false);
    await until(() => f.mdbase.getSnapshot().status === "signed_out" || undefined);
    assert.equal(view.currentDraft().body, ""); assert.equal(h.page.value, "");
    assert.deepEqual(Array.from({length: storage.length}, (_, i) => storage.key(i)).filter(key => key?.startsWith("journal.native.")), []);
    assert.equal(h.window.document.getElementById("sign-out-notice")!.hidden, true);
  } finally {view.dispose(); h.window.close(); f.close();}
});
test("a durable peer-tab edit feeds the same ready native lease without losing either addition", async () => {
  const f = await applicationFixture(), ha = dom(), hb = dom(), storage = memoryStorage();
  const a = new JournalDrafts(storage), b = new JournalDrafts(storage);
  const va = mountJournal(ha.window.document, a, f.mdbase);
  let vb: ReturnType<typeof mountJournal> | null = null;
  try {
    ha.write("Seed\\nA");
    await until(() => a.get(va.currentDraft().id)?.savedBody === "Seed\\nA" || undefined);
    vb = mountJournal(hb.window.document, b, null);
    hb.write("Seed\\nA\\nB");
    ha.window.dispatchEvent(new ha.window.StorageEvent("storage", {key: `journal.native.note.${va.currentDraft().id}`}));
    await until(() => a.get(va.currentDraft().id)?.savedBody === "Seed\\nA\\nB" || undefined, 500);
    const draft = a.get(va.currentDraft().id)!;
    assert.equal((await f.records.get(draft.recordId!, {include: {body: true}})).body, "Seed\\nA\\nB");
    assert.equal(ha.page.value, "Seed\\nA\\nB");
    assert.equal(draft.reviewRequired, undefined);
  } finally {va.dispose(); vb?.dispose(); ha.window.close(); hb.window.close(); f.close();}
});
test("reload reacquires the original confirmed entry and shows Saved without another write", async () => {
  const f = await applicationFixture(), h = dom(), storage = memoryStorage(), drafts = new JournalDrafts(storage);
  const first = mountJournal(h.window.document, drafts, f.mdbase);
  let reloaded: ReturnType<typeof mountJournal> | null = null;
  try {
    h.write("Confirmed original note");
    await until(() => h.window.document.getElementById("status")!.textContent === "Saved to collection" || undefined);
    const original = first.currentDraft(); first.dispose();
    const create = mock.method(f.records, "create"), save = mock.method(f.records, "settle");
    try {
      reloaded = mountJournal(h.window.document, new JournalDrafts(storage), f.mdbase);
      await until(() => h.window.document.getElementById("status")!.textContent === "Saved to collection" || undefined);
      assert.equal(reloaded.currentDraft().id, original.id); assert.equal(h.page.value, original.body);
      assert.equal(reloaded.currentDraft().recordId, original.recordId);
      assert.equal(create.mock.callCount(), 0); assert.equal(save.mock.callCount(), 0);
      assert.equal((await f.records.get(original.recordId!, {include: {body: true}})).body, original.body);
    } finally {create.mock.restore(); save.mock.restore();}
  } finally {first.dispose(); reloaded?.dispose(); h.window.close(); f.close();}
});
test("late catalog completion after disposal cannot start data writes or close a borrowed client", async () => {
  const f = await applicationFixture(), h = dom(), job = deferred<ReturnType<typeof catalog>>();
  const describe = mock.method(f.records, "describe", () => job.promise), close = mock.method(f.records, "close"), create = mock.method(f.records, "create");
  const view = mountJournal(h.window.document, new JournalDrafts(memoryStorage()), f.mdbase);
  h.write("Local"); view.dispose(); job.resolve(catalog()); await Promise.resolve(); await Promise.resolve();
  assert.equal(create.mock.callCount(), 0); assert.equal(close.mock.callCount(), 0); assert.equal(f.records.link, "open");
  describe.mock.restore(); create.mock.restore(); close.mock.restore(); h.window.close(); f.close();
});
test("the footer keeps the save destination visible and starts sign-in without leaving the draft", async () => {
  const f = await applicationFixture(), h = dom(), view = mountJournal(h.window.document, new JournalDrafts(memoryStorage()), f.mdbase);
  const button = h.window.document.getElementById("status-button")!, dot = h.window.document.getElementById("dot")!;
  const signInToSync = h.window.document.querySelector<HTMLButtonElement>("#sign-in-to-sync")!;
  try {
    h.write("Quiet note");
    await until(() => h.window.document.getElementById("status")!.textContent === "Saved to collection" || undefined, 1000);
    assert.equal(button.matches(".notice, .routine"), false);
    assert.equal(dot.className, "dot saved");
    assert.equal(signInToSync.hidden, true);
    f.fixture.controls.publishSnapshot(snapshot());
    assert.equal(signInToSync.hidden, false);
    assert.equal(signInToSync.textContent, "Sign in to sync");
    h.page.focus(); h.write("Browser draft");
    await until(() => h.window.document.getElementById("status")!.textContent === "Draft saved in this browser" || undefined);
    assert.equal(button.matches(".notice, .routine"), false);
    assert.equal(dot.className, "dot");
    h.click("sign-in-to-sync");
    await until(() => f.fixture.controls.observedActions().some(call => call.action === "authorize") || undefined);
    assert.equal(h.page.value, "Browser draft");
  } finally {view.dispose(); f.close(); h.window.close();}
  const local = dom(), storage = memoryStorage(), drafts = new JournalDrafts(storage), quiet = mountJournal(local.window.document, drafts, null);
  const fail = mock.method(storage, "setItem", () => {throw new Error("Storage full");});
  try {
    local.write("Unsaved");
    await until(() => /cannot preserve/.test(local.window.document.getElementById("status")!.textContent!) || undefined);
    const status = local.window.document.getElementById("status-button")!;
    assert.equal(status.classList.contains("routine") || status.classList.contains("notice"), false);
    assert.equal(local.window.document.getElementById("dot")!.className, "dot pending");
  } finally {fail.mock.restore(); quiet.dispose(); local.window.close();}
});
test("an unexpected failure during a connection change is not reported as lost text", async () => {
  const f = await applicationFixture(), h = dom(), drafts = new JournalDrafts(memoryStorage());
  const view = mountJournal(h.window.document, drafts, f.mdbase);
  const records = journalConnection(f.mdbase)!.records;
  const logged = mock.method(console, "error", () => {});
  try {
    h.write("Kept text");
    f.fixture.controls.publishSnapshot(snapshot({status: "unselected", signIn: f.ready.signIn}));
    const broken = mock.method(records, "onStatus", () => {throw new Error("listener failed");});
    try {
      f.fixture.controls.publishSnapshot(f.ready);
      const status = await until(() => {const text = h.window.document.getElementById("status")!.textContent!; return text.startsWith("Something went wrong") ? text : undefined;});
      assert.doesNotMatch(status, /cannot preserve/);
      assert.equal(logged.mock.callCount(), 1); assert.equal((logged.mock.calls[0]!.arguments[1] as Error).message, "listener failed");
      assert.ok(drafts.list().some(draft => draft.body === "Kept text"));
    } finally {broken.mock.restore();}
  } finally {logged.mock.restore(); view.dispose(); f.close(); h.window.close();}
});
