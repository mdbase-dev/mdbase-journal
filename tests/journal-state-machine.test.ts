import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";
import {JournalDrafts} from "../src/drafts.js";
import {JournalData, journalEntryTypes} from "../src/journal-data.js";
import {mountJournal} from "../src/view.js";
import {applicationFixture, catalog, deferred, memoryStorage} from "./support.js";

// Also register under npm test, which bundles this directory for node:test.
const {test}: {test: (name: string, run: () => Promise<void>) => unknown} =
  process.env.VITEST ? await import("vitest") : await import("node:test");
const seeds = [17, 31337, 0x51a7e];
const entryType = journalEntryTypes(catalog())[0]!;
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

function scenario(seed: number) {
  let state = seed;
  const trace: string[] = [];
  return {
    pick(count: number) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) % count;
    },
    async step(name: string, action: () => unknown) {
      trace.push(name);
      try {await action();}
      catch (cause) {throw new Error(`seed ${seed}: ${trace.join(" → ")}`, {cause});}
    }
  };
}

for (const seed of seeds) test(`offline draft reconciliation (seed ${seed})`, async () => {
  const s = scenario(seed), h = await applicationFixture(), storage = memoryStorage();
  let drafts = new JournalDrafts(storage), data = new JournalData(h.connection, drafts);
  try {
    let local = "Common base", remote = local;
    const {id} = drafts.put({...drafts.blank(h.connection.id), body: local, path: "offline.md"});
    const lease = await data.open(id, entryType);
    const recordId = lease.session.getSnapshot().record.id;
    data.release();
    h.replica.setOnline(false);
    for (let i = 0; i < 14; i++) {
      const action = i === 0 ? 0 : i === 1 ? 1 : s.pick(seed === seeds[0] ? 2 : 3);
      await s.step(["edit", "checkpoint and reload", "remote edit"][action]!, () => {
        if (action === 2) {
          remote += `\nRemote line ${i}`;
          h.replica.editElsewhere(recordId, {body: remote});
        } else {
          const original = drafts.get(id)!;
          local += `\nLocal line ${i} — 完`;
          if (action === 0) drafts.updateBody(original, local, original.path);
          else {
            drafts.checkpoint({...original, body: local}, true, null);
            drafts = new JournalDrafts(storage);
            assert.equal(drafts.recoverInputs(h.connection.id), undefined);
          }
        }
        assert.equal(drafts.get(id)?.body, local);
        assert.equal(drafts.get(id)?.savedBody, "Common base");
      });
    }
    await s.step("reconnect and reopen", async () => {
      h.replica.setOnline(true);
      drafts = new JournalDrafts(storage);
      data = new JournalData(h.connection, drafts);
      if (remote === "Common base") {
        await data.open(id);
        await data.flush(id);
        remote = local;
      } else {
        await assert.rejects(data.open(id), /changed elsewhere/);
        assert.equal(drafts.get(id)?.reviewRequired, true);
      }
      assert.equal(drafts.get(id)?.body, local);
      assert.equal((await h.records.get(recordId, {include: {body: true}})).body, remote);
    });
    await s.step("explicitly reconcile with saved version", async () => {
      const selected = await data.useSavedVersion(id);
      assert.equal(selected.body, remote);
      assert.equal(selected.reviewRequired, false);
      assert.equal(new JournalDrafts(storage).get(id)?.body, remote);
      assert.equal((await h.records.get(recordId, {include: {body: true}})).body, remote);
    });
  } finally {data.release(); await h.fixture.close();}
});

for (const [zone, days] of [
  ["America/New_York", ["2026-03-07", "2026-03-08", "2026-03-09"]],
  ["Australia/Melbourne", ["2026-10-03", "2026-10-04", "2026-10-05"]],
  ["Pacific/Kiritimati", ["2025-12-31", "2026-01-01", "2026-01-02"]]
] as const) test(`civil days, navigation and picker in ${zone}`, async () => {
  const previousZone = process.env.TZ;
  process.env.TZ = zone;
  const format = new Intl.DateTimeFormat("en-CA", {timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit"});
  const s = scenario(31337), drafts = new JournalDrafts(memoryStorage());
  const window = new JSDOM(html, {url: "https://journal.fixture/"}).window;
  const {document} = window;
  const dialog = document.querySelector<HTMLDialogElement>("#entries")!;
  const date = document.querySelector<HTMLInputElement>("#entry-date")!;
  dialog.showModal = () => dialog.setAttribute("open", "");
  dialog.close = () => dialog.removeAttribute("open");
  const notes = days.flatMap(day => ["00:00:00", "23:59:59"].map(time => {
    const instant = new Date(`${day}T${time}`);
    assert.equal(format.format(instant), day);
    const draft = drafts.put({...drafts.blank(null, instant), body: `${day} ${time}`});
    assert.equal(draft.created.slice(0, 10), day);
    assert.equal(Date.parse(draft.created), +instant);
    return {day, instant: +instant, id: draft.id, body: draft.body};
  }));
  const view = mountJournal(document, drafts, null);
  try {
    let currentDay = days.findIndex(day => day === format.format(view.currentDraft().createdMs));
    assert(currentDay >= 0);
    for (let i = 0; i < 12; i++) {
      const offset = currentDay === 0 ? 1 : currentDay === days.length - 1 ? -1 : s.pick(2) ? 1 : -1;
      currentDay += offset;
      const day = days[currentDay]!;
      const expected = notes.filter(note => note.day === day).sort((a, b) => b.instant - a.instant);
      await s.step(`navigate ${offset} to ${day}`, async () => {
        document.getElementById(offset === 1 ? "next-day" : "previous-day")!.click();
        await drafts.mutate(() => {});
        assert.equal(view.currentDraft().id, expected[0]!.id);
        assert.equal(view.currentDraft().body, expected[0]!.body);
      });
      await s.step(`filter picker by ${day}`, async () => {
        document.getElementById("browse-button")!.click();
        date.value = day;
        date.dispatchEvent(new window.Event("input"));
        const buttons = [...document.querySelectorAll<HTMLButtonElement>("#entry-list button")];
        assert.deepEqual(buttons.map(button => button.dataset.entryId), expected.map(note => note.id));
        const index = s.pick(expected.length);
        buttons[index]!.click();
        await drafts.mutate(() => {});
        assert.equal(dialog.open, false);
        assert.equal(view.currentDraft().id, expected[index]!.id);
        assert.equal(view.currentDraft().body, expected[index]!.body);
      });
    }
  } finally {
    view.dispose();
    window.close();
    if (previousZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousZone;
  }
});

for (const seed of seeds) test(`record lifecycle keeps the history index current (seed ${seed})`, async () => {
  const s = scenario(seed), h = await applicationFixture();
  const data = new JournalData(h.connection, new JournalDrafts(memoryStorage()));
  const expected = new Map<string, {id: string; path: string; created: string}>();
  try {
    for (let i = 0; i < 18; i++) {
      const action = !expected.size ? 0 : s.pick(3);
      await s.step(`${["create", "rename", "delete"][action]} entry ${i}`, async () => {
        const path = `entry-${i}.md`;
        if (action === 0) {
          const created = new Date(Date.UTC(2026, 0, 1, 23, 55 + i)).toISOString();
          const id = crypto.randomUUID();
          const result = await h.records.settle(h.records.create({id, path, type: entryType.name, frontmatter: {created}, body: path}));
          assert.equal(result.outcome, "confirmed");
          expected.set(id, {id, path, created});
        } else {
          const target = [...expected.values()][s.pick(expected.size)]!;
          const result = action === 1
            ? await h.records.settle(h.records.rename(await h.records.get(target.id), path))
            : await h.records.settle(h.records.delete(target.id));
          assert.equal(result.outcome, "confirmed");
          if (action === 1) target.path = path;
          else expected.delete(target.id);
        }
        const actual = await data.entries([entryType]);
        assert.deepEqual(actual.map(({id, path, created}) => ({id, path, created})),
          [...expected.values()].sort((a, b) => b.created.localeCompare(a.created)));
      });
    }
  } finally {data.release(); await h.fixture.close();}
});

for (const seed of seeds) test(`collection switches isolate drafts and in-flight reads (seed ${seed})`, async () => {
  const s = scenario(seed), collections = [await applicationFixture(), await applicationFixture()];
  const drafts = new JournalDrafts(memoryStorage());
  const notes = collections.map(({connection}, i) =>
    drafts.put({...drafts.blank(connection.id), path: "same-path.md", body: `Private text ${i}`}));
  try {
    for (let i = 0; i < 8; i++) {
      const from = i % 2, to = 1 - from;
      const source = collections[from]!, destination = collections[to]!;
      const note = notes[from]!, other = notes[to]!;
      const started = deferred<void>(), complete = deferred<void>();
      const pages = source.records.pages;
      source.records.pages = async function* (...args) {
        started.resolve();
        await complete.promise;
        // Complete this response even though the app retired its caller.
        yield* pages.call(source.records, args[0]);
      };
      const old = new JournalData(source.connection, drafts);
      const next = new JournalData(destination.connection, drafts);
      try {
        await s.step(`edit collection ${from} and switch to ${to}`, async () => {
          note.body += `\nEdit ${i}`;
          await old.setBody(note.id, note.body);
          const reading = assert.rejects(old.entries([entryType]), /abort|read failed/i);
          await started.promise;
          old.release();
          if (s.pick(2)) complete.reject(new Error("read failed"));
          else complete.resolve();
          await reading;
          await assert.rejects(old.setBody(note.id, "late input from retired publisher"), /abort/i);
          assert.deepEqual(await next.entries([entryType]), []);
          await assert.rejects(next.open(note.id, entryType), /another collection/);
          await assert.rejects(next.setBody(note.id, other.body), /another collection/);
          assert.equal(drafts.get(note.id)?.body, note.body);
          assert.equal(drafts.get(other.id)?.body, other.body);
          assert.equal(drafts.get(note.id)?.targetCollectionId, source.connection.id);
          assert.equal(drafts.get(other.id)?.targetCollectionId, destination.connection.id);
        });
      } finally {
        complete.resolve();
        source.records.pages = pages;
        old.release();
        next.release();
      }
    }
    for (const [i, collection] of collections.entries()) {
      await s.step(`publish only collection ${i}'s draft`, async () => {
        const data = new JournalData(collection.connection, drafts);
        try {
          const lease = await data.open(notes[i]!.id, entryType);
          const {id} = lease.session.getSnapshot().record;
          assert.deepEqual((await data.entries([entryType])).map(entry => entry.id), [id]);
          assert.equal((await collection.records.get(id, {include: {body: true}})).body, notes[i]!.body);
        } finally {data.release();}
      });
    }
  } finally {for (const h of collections) await h.fixture.close();}
});
