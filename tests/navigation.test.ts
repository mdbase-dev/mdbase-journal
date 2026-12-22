import assert from "node:assert/strict";
import {mock, test} from "node:test";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";
import {JournalDrafts} from "../src/drafts.js";
import {JournalData, journalEntryTypes, type JournalEntry} from "../src/journal-data.js";
import {mountJournal} from "../src/view.js";
import {applicationFixture, catalog, deferred, memoryStorage} from "./support.js";
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
test("choosing a date or saved entry closes the picker and focuses the writer after the draft lock runs", async () => {
  const window = new JSDOM(html, {url: "https://journal.fixture/"}).window, document = window.document;
  const drafts = new JournalDrafts(memoryStorage(), undefined, operation => Promise.resolve().then(operation));
  const saved = await drafts.mutate(() => drafts.patch(drafts.create(null).id, {body: "Earlier writing"}));
  const view = await drafts.mutate(() => mountJournal(document, drafts, null));
  const dialog = document.querySelector<HTMLDialogElement>("#entries")!, page = document.querySelector<HTMLTextAreaElement>("#page")!;
  dialog.showModal = () => dialog.setAttribute("open", ""); dialog.close = () => dialog.removeAttribute("open");
  async function select(button: HTMLButtonElement) {
    button.focus(); button.click();
    assert.equal(dialog.open, true);
    await drafts.mutate(() => {});
    assert.equal(dialog.open, false);
    assert.equal(document.activeElement, page);
  }
  try {
    document.getElementById("browse-button")!.click();
    document.querySelector<HTMLInputElement>("#entry-date")!.value = "2025-01-02";
    await select(document.querySelector<HTMLButtonElement>("#write-date")!);
    assert.equal(view.currentDraft().created.slice(0, 10), "2025-01-02");
    document.getElementById("browse-button")!.click();
    await select(document.querySelector<HTMLButtonElement>("#entry-list button")!);
    assert.equal(view.currentDraft().id, saved.id);
    assert.equal(page.value, saved.body);
  } finally {view.dispose(); window.close();}
});
test("date navigation lists every local page, resumes its identity and survives reload", () => {
  const window = new JSDOM(html, {url: "https://journal.fixture/"}).window, document = window.document;
  const drafts = new JournalDrafts(memoryStorage());
  const first = drafts.create(null, new Date(2026, 0, 2, 9)); drafts.patch(first.id, {body: "First January page", finished: true});
  const second = drafts.create(null, new Date(2026, 0, 2, 10)); drafts.patch(second.id, {body: "Second January page"});
  const foreign = drafts.create("other", new Date(2026, 0, 2, 11)); drafts.patch(foreign.id, {body: "Other collection", finished: true});
  // The latest unfinished entry is the active page; other destinations stay separate.
  const view = mountJournal(document, drafts, null), dialog = document.querySelector<HTMLDialogElement>("#entries")!;
  dialog.showModal = () => dialog.setAttribute("open", ""); dialog.close = () => dialog.removeAttribute("open");
  assert.equal(view.currentDraft().id, second.id);
  document.getElementById("browse-button")!.click();
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("#entry-list button")];
  assert.equal(buttons.length, 2); assert(!dialog.textContent!.includes("Other collection"));
  buttons.find(button => button.textContent!.includes("First January page"))!.click();
  assert.equal(view.currentDraft().id, first.id); assert.equal(view.currentDraft().body, "First January page");
  view.dispose(); const reloaded = mountJournal(document, drafts, null);
  assert.equal(reloaded.currentDraft().id, first.id);
  document.getElementById("previous-day")!.click();
  assert.equal(dialog.open, false, "day arrows do not open the entry picker");
  assert.equal(reloaded.currentDraft().created.slice(0, 10), "2026-01-01");
  assert.equal(reloaded.currentDraft().body, "");
  document.getElementById("browse-button")!.click();
  const date = document.querySelector<HTMLInputElement>("#entry-date")!; date.value = "2026-01-01";
  date.dispatchEvent(new window.Event("input")); assert.equal(date.value, "2026-01-01");
  assert.equal(document.querySelectorAll("#entry-list button").length, 0);
  document.getElementById("write-date")!.click();
  assert.equal(reloaded.currentDraft().created.slice(0, 10), "2026-01-01");
  assert.equal(drafts.get(first.id)?.body, "First January page");
  reloaded.dispose(); window.close();
});

test("large entry history keeps pagination bounded and date filtering can reach the oldest page", () => {
  const {window} = new JSDOM(html, {url: "https://journal.fixture/"});
  const {document} = window;
  const drafts = new JournalDrafts(memoryStorage());
  for (let day = 1; day <= 120; day++) {
    const entry = drafts.create(null, new Date(2025, 0, day, 12));
    drafts.patch(entry.id, {body: `Page ${day}`, finished: true});
  }
  const view = mountJournal(document, drafts, null);
  const dialog = document.querySelector<HTMLDialogElement>("#entries")!;
  dialog.showModal = () => dialog.setAttribute("open", "");
  dialog.close = () => dialog.removeAttribute("open");
  const list = document.getElementById("entry-list")!;
  const range = document.getElementById("entry-range")!;
  const newer = document.querySelector<HTMLButtonElement>("#newer-entries")!;
  const older = document.querySelector<HTMLButtonElement>("#older-entries")!;
  const date = document.querySelector<HTMLInputElement>("#entry-date")!;
  try {
    document.getElementById("browse-button")!.click();
    assert.equal(list.childElementCount, 50);
    assert.equal(range.textContent, "1–50 of 120");
    assert.equal(newer.disabled, true);
    older.click();
    assert.equal(range.textContent, "51–100 of 120");
    assert.equal(document.activeElement, list.firstElementChild);
    older.click();
    assert.equal(list.childElementCount, 20);
    assert.equal(range.textContent, "101–120 of 120");
    assert.equal(older.disabled, true);
    newer.click();
    assert.equal(range.textContent, "51–100 of 120");

    date.value = "2025-01-01";
    date.dispatchEvent(new window.Event("input"));
    assert.equal(list.childElementCount, 1);
    assert.equal(document.getElementById("entry-pagination")!.hidden, true);
    assert.equal(list.querySelector("small")!.textContent, "Page 1");
    assert.equal(document.activeElement?.id, "entries-title", "a removed focused entry returns focus to the picker heading");
    list.querySelector("button")!.click();
    assert.equal(dialog.open, false);
    assert.equal(view.currentDraft().body, "Page 1");
  } finally {view.dispose(); window.close();}
});
test("turning the picker page opens the displayed local draft with its full recovery text", () => {
  const {window} = new JSDOM(html);
  const {document} = window, drafts = new JournalDrafts(memoryStorage());
  const excerpt = "Cafe\u0301 👩🏽‍🌾 日本語";
  const body = excerpt + "\n" + "x".repeat(55_000 - Buffer.byteLength(excerpt) - 1);
  const local = drafts.put({...drafts.blank(null, new Date(2025, 3, 6)), body, reviewRequired: true,
    deletedElsewhere: true, finished: true});
  for (let offset = -49; offset <= 50; offset++) {
    if (!offset) continue;
    drafts.put({...drafts.blank(null, new Date(2025, 3, 6 + offset)), body: String(offset), finished: true});
  }
  const view = mountJournal(document, drafts, null);
  const dialog = document.querySelector<HTMLDialogElement>("#entries")!;
  dialog.showModal = () => dialog.setAttribute("open", "");
  dialog.close = () => dialog.removeAttribute("open");
  try {
    document.getElementById("browse-button")!.click();
    const first = document.querySelector<HTMLButtonElement>("#entry-list button")!;
    document.getElementById("older-entries")!.click();
    assert.equal(document.activeElement, first);
    assert.equal(first.dataset.entryId, local.id);
    assert.equal(first.querySelector("small")!.textContent, "Deleted elsewhere · " + excerpt);
    first.click();
    assert.equal(view.currentDraft().id, local.id);
    assert.equal(view.currentDraft().body, body);
    assert.equal(view.currentDraft().reviewRequired, true);
    assert.equal(document.activeElement?.id, "page");
  } finally {view.dispose(); window.close();}
});

test("an older failed open cannot enable a pending button on the next picker page", async () => {
  const f = await applicationFixture(), {window} = new JSDOM(html);
  const {document} = window;
  const rows = Array.from({length: 100}, (_, i) => ({id: String(i), createdMs: 100 - i,
    created: new Date(100 - i).toISOString(), path: `journal/${i}.md`}));
  const lookup = mock.method(JournalData.prototype, "entries", async () => rows);
  const requests = [deferred<never>(), deferred<never>()];
  const resume = mock.method(JournalData.prototype, "resume", (entry: JournalEntry) => requests[entry.id === "0" ? 0 : 1]!.promise);
  const view = mountJournal(document, new JournalDrafts(memoryStorage()), f.mdbase);
  const dialog = document.querySelector<HTMLDialogElement>("#entries")!;
  dialog.showModal = () => dialog.setAttribute("open", "");
  const first = () => document.querySelector<HTMLButtonElement>("#entry-list button")!;
  try {
    document.getElementById("browse-button")!.click();
    for (let i = 0; i < 100 && !first(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    const pending = first();
    pending.click();
    assert(pending.disabled);
    document.getElementById("older-entries")!.click();
    assert.equal(first().dataset.entryId, "50");
    first().click();
    requests[0]!.reject(new Error("unavailable"));
    await Promise.resolve();
    assert(first().disabled);
    requests[1]!.reject(new Error("unavailable"));
    await Promise.resolve();
    assert.equal(first().disabled, false);
  } finally {view.dispose(); resume.mock.restore(); lookup.mock.restore(); window.close(); await f.fixture.close();}
});

test("date filtering across 10k entries uses local midnight and hides rows shadowed by a draft", async () => {
  const f = await applicationFixture();
  const {window} = new JSDOM(html, {url: "https://journal.fixture/"});
  const {document} = window;
  const drafts = new JournalDrafts(memoryStorage()); drafts.useAccount(f.connection.scope.account);
  const start = new Date(2025, 3, 6), end = new Date(2025, 3, 7);
  const recordId = "018e0000-0000-7000-8000-000000000050";
  const saved = (name: string, time: number, id = name) => ({id, created: new Date(time).toISOString(), createdMs: time, path: `journal/${name}.md`});
  const shadowed = saved("shadowed", end.getTime() - 1, recordId);
  await f.records.settle(f.records.create({id: recordId, type: "collection-owned-entry", path: shadowed.path,
    frontmatter: {created: shadowed.created}, body: "Local copy"}));
  const rows = [
    saved("next-day", end.getTime()), shadowed, saved("same-time", end.getTime() - 1),
    saved("midnight", start.getTime()), saved("previous-day", start.getTime() - 1),
    ...Array.from({length: 9995}, (_, i) => saved(`history-${i}`, start.getTime() - i - 2)),
  ];
  const lookup = mock.method(JournalData.prototype, "entries", async () => rows);
  const local = drafts.create(f.connection.id, new Date(end.getTime() - 1));
  drafts.patch(local.id, {recordId, body: "Local copy", savedBody: "Local copy"});
  const view = mountJournal(document, drafts, f.mdbase);
  const dialog = document.querySelector<HTMLDialogElement>("#entries")!;
  dialog.showModal = () => dialog.setAttribute("open", "");
  const date = document.querySelector<HTMLInputElement>("#entry-date")!;
  const summaries = () => [...document.querySelectorAll("#entry-list small")].map(item => item.textContent);
  try {
    document.getElementById("browse-button")!.click();
    date.value = "2025-04-06";
    date.dispatchEvent(new window.Event("input"));
    for (let i = 0; i < 100 && (summaries().length !== 3 || summaries().some(text => !text?.trim())); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(summaries(), ["same-time.md", "Local copy", "midnight.md"]);
  } finally {view.dispose(); lookup.mock.restore(); window.close(); await f.fixture.close();}
});

test("day arrows resume the latest same-collection page and step empty dates without creating records", () => {
  const window = new JSDOM(html, {url: "https://journal.fixture/"}).window, document = window.document;
  const drafts = new JournalDrafts(memoryStorage());
  const old = drafts.create(null, new Date(2025, 11, 31, 8)); drafts.patch(old.id, {body: "Older page", finished: true});
  const earlier = drafts.create(null, new Date(2025, 11, 31, 10)); drafts.patch(earlier.id, {body: "Latest earlier page", finished: true});
  const foreign = drafts.create("other", new Date(2025, 11, 31, 11)); drafts.patch(foreign.id, {body: "Foreign page", finished: true});
  const today = drafts.create(null, new Date(2026, 0, 1, 9)); drafts.patch(today.id, {body: "Current page"});
  const view = mountJournal(document, drafts, null), dialog = document.querySelector<HTMLDialogElement>("#entries")!;
  try {
    document.getElementById("previous-day")!.click(); assert.equal(dialog.open, false);
    assert.equal(view.currentDraft().id, earlier.id); assert.equal(view.currentDraft().body, "Latest earlier page");
    document.getElementById("next-day")!.click(); assert.equal(view.currentDraft().id, today.id);
    assert.equal(view.currentDraft().body, "Current page");
    const count = drafts.list().length;
    document.getElementById("next-day")!.click(); assert.equal(dialog.open, false);
    assert.equal(view.currentDraft().created.slice(0, 10), "2026-01-02"); assert.equal(view.currentDraft().body, "");
    assert.equal(drafts.list().length, count, "empty navigation does not persist a new entry");
    document.getElementById("previous-day")!.click(); assert.equal(view.currentDraft().id, today.id);
    assert.equal(drafts.get(earlier.id)?.body, "Latest earlier page"); assert.equal(drafts.get(foreign.id)?.body, "Foreign page");
  } finally {view.dispose(); window.close();}
});

test("day navigation preserves the current page when local storage refuses its archive", () => {
  const window = new JSDOM(html, {url: "https://journal.fixture/"}).window, storage = memoryStorage(), drafts = new JournalDrafts(storage);
  const initial = drafts.create(null, new Date(2026, 0, 2, 9)); drafts.patch(initial.id, {body: "Keep this writing"});
  const view = mountJournal(window.document, drafts, null), fail = mock.method(storage, "setItem", () => {throw new Error("full");});
  try {
    window.document.getElementById("previous-day")!.click();
    assert.equal(view.currentDraft().id, initial.id); assert.equal(view.currentDraft().body, "Keep this writing");
    assert.equal((window.document.getElementById("page") as HTMLTextAreaElement).value, "Keep this writing");
    assert.match(window.document.getElementById("status")!.textContent!, /cannot preserve/);
  } finally {fail.mock.restore(); view.dispose(); window.close();}
});

test("day arrows load saved pages using their original record identity without another create", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage());
  const previous = new Date(); previous.setDate(previous.getDate() - 1); previous.setHours(12, 0, 0, 0);
  const id = "018e0000-0000-7000-8000-000000000001";
  await h.records.settle(h.records.create({id, type: "collection-owned-entry", path: "journal/yesterday.md", frontmatter: {created: previous.toISOString()}, body: "Earlier saved page"}));
  const window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
  const view = mountJournal(window.document, drafts, h.mdbase), create = mock.method(h.records, "create");
  try {
    window.document.getElementById("previous-day")!.click();
    for (let i = 0; i < 100 && view.currentDraft().recordId !== id; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(view.currentDraft().recordId, id); assert.equal(view.currentDraft().body, "Earlier saved page");
    assert.equal(view.currentDraft().createAttempt, null); assert.equal(create.mock.callCount(), 0);
    assert.equal((window.document.getElementById("entries") as HTMLDialogElement).open, false);
  } finally {create.mock.restore(); view.dispose(); window.close(); h.close();}
});

test("a late day lookup cannot replace a new page made while it was loading", async () => {
  const h = await applicationFixture(), window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
  const drafts = new JournalDrafts(memoryStorage()), job = deferred<JournalEntry[]>();
  const lookup = mock.method(JournalData.prototype, "entries", () => job.promise);
  const view = mountJournal(window.document, drafts, h.mdbase);
  try {
    const page = window.document.getElementById("page") as HTMLTextAreaElement;
    page.value = "Keep original text during lookup"; page.dispatchEvent(new window.Event("input"));
    const original = view.currentDraft().id;
    window.document.getElementById("previous-day")!.click();
    assert.equal((window.document.getElementById("next-day") as HTMLButtonElement).disabled, true);
    view.newPage(); const replacement = view.currentDraft().id;
    assert.notEqual(replacement, original); job.resolve([]);
    for (let i = 0; i < 100 && (window.document.getElementById("previous-day") as HTMLButtonElement).disabled; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(view.currentDraft().id, replacement); assert.equal(page.value, "");
    assert.equal(drafts.get(original)?.body, "Keep original text during lookup");
    assert.equal((window.document.getElementById("previous-day") as HTMLButtonElement).disabled, false);
  } finally {job.resolve([]); lookup.mock.restore(); view.dispose(); window.close(); h.close();}
});

test("opening the picker while a day change waits for the draft lock preserves the current page", async () => {
  const h = await applicationFixture(), window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
  const requested = deferred<void>(), release = deferred<void>();
  let hold = false;
  const drafts = new JournalDrafts(memoryStorage(), undefined, async operation => {
    if (hold) {requested.resolve(); await release.promise;}
    return operation();
  });
  const view = await drafts.mutate(() => mountJournal(window.document, drafts, h.mdbase));
  const {document} = window, dialog = document.querySelector<HTMLDialogElement>("#entries")!;
  dialog.showModal = () => dialog.setAttribute("open", "");
  const next = document.querySelector<HTMLButtonElement>("#next-day")!;
  try {
    const original = view.currentDraft().id;
    hold = true;
    next.click();
    await requested.promise;
    assert.equal(next.disabled, true);
    document.getElementById("browse-button")!.click();
    hold = false; release.resolve();
    for (let i = 0; i < 100 && next.disabled; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(next.disabled, false);
    assert.equal(dialog.open, true);
    assert.equal(view.currentDraft().id, original);
  } finally {release.resolve(); view.dispose(); window.close(); h.close();}
});

test("a refused day lookup keeps the original page and re-enables navigation", async () => {
  const h = await applicationFixture(), window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
  const lookup = mock.method(JournalData.prototype, "entries", async () => {throw new Error("offline");});
  const view = mountJournal(window.document, new JournalDrafts(memoryStorage()), h.mdbase);
  try {
    const original = view.currentDraft().id;
    window.document.getElementById("previous-day")!.click();
    for (let i = 0; i < 100 && (window.document.getElementById("previous-day") as HTMLButtonElement).disabled; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(view.currentDraft().id, original);
    assert.match(window.document.getElementById("status")!.textContent!, /current page is unchanged/);
    assert.equal((window.document.getElementById("entries") as HTMLDialogElement).open, false);
    assert.equal((window.document.getElementById("next-day") as HTMLButtonElement).disabled, false);
  } finally {lookup.mock.restore(); view.dispose(); window.close(); h.close();}
});

test("browsing before the catalog is ready loads saved entries and returns to the writer on selection", async () => {
  const h = await applicationFixture(), job = deferred<ReturnType<typeof catalog>>();
  await h.records.settle(h.records.create({type: "collection-owned-entry", path: "journal/earlier.md", frontmatter: {created: "2025-01-02T09:00:00+00:00"}, body: "Earlier saved entry"}));
  const describe = mock.method(h.records, "describe", () => job.promise);
  const window = new JSDOM(html, {url: "https://journal.fixture/"}).window, document = window.document;
  const dialog = document.querySelector<HTMLDialogElement>("#entries")!;
  dialog.showModal = () => dialog.setAttribute("open", ""); dialog.close = () => dialog.removeAttribute("open");
  const drafts = new JournalDrafts(memoryStorage(), undefined, operation => Promise.resolve().then(operation));
  const view = await drafts.mutate(() => mountJournal(document, drafts, h.mdbase));
  try {
    document.getElementById("browse-button")!.click();
    assert.match(document.getElementById("entries-status")!.textContent!, /Loading entries/);
    job.resolve(catalog());
    for (let i = 0; i < 100 && !document.querySelector("#entry-list button"); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(document.querySelectorAll("#entry-list button").length, 1);
    assert.equal(document.getElementById("entries-status")!.textContent, "");
    const button = document.querySelector<HTMLButtonElement>("#entry-list button")!;
    button.focus(); button.click();
    for (let i = 0; i < 100 && view.currentDraft().body !== "Earlier saved entry"; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(view.currentDraft().body, "Earlier saved entry");
    assert.equal(dialog.open, false);
    assert.equal(document.activeElement, document.getElementById("page"));
  } finally {job.resolve(catalog()); describe.mock.restore(); view.dispose(); window.close(); h.close();}
});

test("saved entries use the bound type and original record, without another create", async () => {
  const h = await applicationFixture(), drafts = new JournalDrafts(memoryStorage()), data = new JournalData(h.connection, drafts);
  const type = journalEntryTypes(catalog("written", "my-entry"))[0]!;
  try {
    const saved = await h.records.settle(h.records.create({type: type.name, path: "journal/old.md", frontmatter: {written: "2025-01-02T09:00:00+00:00"}, body: "Earlier saved entry"}));
    assert.equal(saved.outcome, "confirmed");
    const entries = await data.entries([type]); assert.equal(entries.length, 1);
    const spy = mock.method(h.records, "create");
    try {
      const draft = await data.resume(entries[0]!);
      assert.equal(draft.recordId, entries[0]!.id); assert.equal(draft.createAttempt, null);
      assert.equal(draft.body, "Earlier saved entry");
      await data.open(draft.id);
      data.setBody(draft.id, "Earlier saved entry edited"); await data.flush(draft.id);
      assert.equal((await h.records.get(draft.recordId!, {include: {body: true}})).body, "Earlier saved entry edited");
      assert.equal(spy.mock.callCount(), 0);
      assert.equal((await data.resume(entries[0]!)).id, draft.id);
    } finally {spy.mock.restore();}
  } finally {data.release(); h.close();}
});
test("existing entries save without choosing a type in a collection with several implementations", async () => {
  const f = await applicationFixture(), drafts = new JournalDrafts(memoryStorage());
  const first = catalog(), other = catalog("written", "another-entry");
  const describe = mock.method(f.records, "describe", async () => ({...first, types: [...first.types, ...other.types],
    contracts: [{...first.contracts[0]!, implementedBy: [first.types[0]!.name, other.types[0]!.name]}]}));
  const date = new Date(); date.setDate(date.getDate() - 1);
  const created = await f.records.settle(f.records.create({type: first.types[0]!.name, path: "journal/existing.md", frontmatter: {created: date.toISOString()}, body: "Existing page"}));
  assert.equal(created.outcome, "confirmed");
  const window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
  const {memoryLocks} = await import("./support.js");
  Object.defineProperty(window.navigator, "locks", {value: memoryLocks()});
  const view = mountJournal(window.document, drafts, f.mdbase), create = mock.method(f.records, "create");
  const until = async (ready: () => boolean) => {for (let i = 0; i < 200 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5)); assert(ready());};
  let lease: Awaited<ReturnType<typeof f.records.records.open>> | null = null;
  try {
    window.document.getElementById("previous-day")!.click();
    await until(() => window.document.getElementById("status")!.textContent === "Saved to collection");
    const page = window.document.getElementById("page") as HTMLTextAreaElement;
    assert.equal(page.value, "Existing page");
    assert.equal((window.document.getElementById("entry-type") as HTMLSelectElement).value, "");
    lease = await f.records.records.open(view.currentDraft().recordId!, {autosave: {idleMs: 1200}, requireLive: true});
    page.value = "Existing page edited"; page.dispatchEvent(new window.Event("input"));
    await until(() => lease!.session.getSnapshot().body === page.value);
    assert.equal((await lease.session.flush()).ok, true);
    await until(() => window.document.getElementById("status")!.textContent === "Saved to collection");
    assert.equal(create.mock.callCount(), 0);
    assert.equal((await f.records.get(view.currentDraft().recordId!, {include: {body: true}})).body, page.value);
  } finally {lease?.release(); create.mock.restore(); view.dispose(); describe.mock.restore(); window.close(); await f.fixture.close();}
});

test("a refused day lookup can still resume a local draft on the requested date", async () => {
  const h = await applicationFixture(), window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
  const drafts = new JournalDrafts(memoryStorage()); drafts.useAccount(h.connection.scope.account);
  const first = drafts.put({...drafts.blank(h.connection.id, new Date(2026, 0, 1, 12)), body: "First offline edit", finished: true});
  const second = drafts.put({...drafts.blank(h.connection.id, new Date(2026, 0, 2, 12)), body: "Second offline edit"});
  const lookup = mock.method(JournalData.prototype, "entries", async () => {throw new Error("offline");});
  const view = mountJournal(window.document, drafts, h.mdbase);
  try {
    assert.equal(view.currentDraft().id, second.id);
    window.document.getElementById("previous-day")!.click();
    for (let i = 0; i < 100 && view.currentDraft().id !== first.id; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(view.currentDraft().id, first.id);
    assert.equal(view.currentDraft().body, first.body);
    assert.equal(drafts.get(second.id)?.body, second.body);
  } finally {lookup.mock.restore(); view.dispose(); window.close(); h.close();}
});
