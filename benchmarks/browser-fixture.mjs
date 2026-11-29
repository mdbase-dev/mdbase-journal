import {createTestMdbase} from "@mdbase-dev/sdk/testing";
import {JournalDrafts} from "../src/drafts.ts";
import {JOURNAL_CONTRACT, JournalData} from "../src/journal-data.ts";
import {mountJournal} from "../src/view.ts";

const el = id => document.getElementById(id);
const pastDate = "2010-01-01";
const largeBody = "A line of journal writing.\n".repeat(2048);
const recordId = index => "018e0000-0000-7000-8000-" + (index + 1).toString(16).padStart(12, "0");
const pastId = recordId(0);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function until(check) {
  const deadline = performance.now() + 10000;
  while (!check()) {
    if (performance.now() > deadline) throw Error("Timed out waiting for " + check);
    await tick();
  }
}

const burst = "journal";
const editedBody = largeBody + "!" + burst;

export async function start(size, recovery = false, returning = false) {
  const type = "journal-bench-entry";
  const records = Array.from({length: size}, (_, index) => {
    const created = new Date(Date.UTC(2010, 0, index + 1, 12)).toISOString();
    return {id: recordId(index), path: 'journal/' + created.slice(0, 10) + '.md',
      types: [type], frontmatter: {created}};
  });
  const original = records[0];
  const mdbase = await createTestMdbase({collections: [{name: "Writing", id: "018e0000-0000-7000-8000-000000010000", contracts: [
    {id: JOURNAL_CONTRACT.id, version: JOURNAL_CONTRACT.version, type, fields: {created: "created"}, contractDigest: JOURNAL_CONTRACT.digest}
  ]}]});
  const client = mdbase.fixture.client();
  await client.settle(client.create({id: pastId, path: original.path, type, frontmatter: original.frontmatter, body: returning ? editedBody : largeBody}));
  let historyReads = 0;
  client.pages = async function* () {
    for (let i = 0; i < size; i += 500) yield {complete: true, records: records.slice(i, i + 500)};
    historyReads++;
  };
  const drafts = new JournalDrafts(localStorage, undefined, op => navigator.locks.request("journal.native.drafts", op));
  if (recovery) await drafts.mutate(() => drafts.put({...drafts.blank(client.collection), body: "Keep my local changes",
    path: original.path, recordId: pastId, savedBody: largeBody, reviewRequired: true}));
  // Measure the mount's first complete history read separately from the
  // independent fresh JournalData read in sample(). Both revisions use this fixture.
  const entries = JournalData.prototype.entries;
  let initialHydration;
  JournalData.prototype.entries = async function (...args) {
    JournalData.prototype.entries = entries;
    const before = performance.now();
    const rows = await entries.apply(this, args);
    initialHydration = performance.now() - before;
    if (rows.length !== size) throw Error("Incomplete initial history");
    return rows;
  };
  const start = performance.now();
  const view = await drafts.mutate(() => mountJournal(document, drafts, mdbase));
  await until(() => historyReads > 0 && initialHydration !== undefined);
  if (returning) await until(() => el("page").value === editedBody && el("status").textContent === "Saved" && el("draft-conflict").hidden);
  const startup = performance.now() - start;
  async function previousDay() {
    const before = performance.now();
    el("previous-day").click();
    await until(() => view.currentDraft().created.startsWith("2009-12-31"));
    return performance.now() - before;
  }
  async function returningPicker() {
    if (!drafts.list().some(draft => draft.recordId === pastId && draft.savedBody === editedBody)) throw Error("Missing confirmed local copy");
    const before = performance.now();
    el("browse-button").click();
    await until(() => el("entry-range").textContent === '1–50 of ' + size && !el("entries-status").textContent);
    el("entry-list").getBoundingClientRect();
    return performance.now() - before;
  }
  async function pickerRevisit() {
    const date = el("entry-date"), list = el("entry-list"), status = el("entries-status");
    el("browse-button").click();
    await until(() => list.childElementCount === Math.min(size, 50) && !status.textContent);
    return () => {
      const snapshots = [];
      let elapsed = 0;
      for (let i = 0; i < 16; i++) {
        for (const value of [pastDate, ""]) {
          const before = performance.now();
          date.value = value;
          date.dispatchEvent(new Event("input"));
          elapsed += performance.now() - before;
          if (list.childElementCount !== (value ? 1 : Math.min(size, 50))) throw Error("Wrong date results");
          snapshots.push({
            date: date.value, rows: list.innerHTML, status: status.textContent,
            range: el("entry-range").textContent, paginationHidden: el("entry-pagination").hidden,
            disabled: [el("newer-entries").disabled, el("older-entries").disabled],
            focus: document.activeElement.id, scroll: list.scrollTop,
          });
        }
      }
      return {elapsed, snapshots};
    };
  }
  return {startup, initialHydration, previousDay, returningPicker, pickerRevisit, async sample() {
    const data = new JournalData(mdbase.connection(client.collection), drafts);
    const h = performance.now();
    const history = await data.entries([{name: type, createdField: "created"}]);
    const hydrate = performance.now() - h;
    if (history.length !== size || history.at(-1).id !== pastId) throw Error("Incomplete history");
    data.release();
    const t = performance.now();
    el("browse-button").click();
    await until(() => el("entry-range").textContent === '1–50 of ' + size && !el("entries-status").textContent);
    const picker = performance.now() - t;
    el("entry-list").getBoundingClientRect();
    const pickerLayout = performance.now() - t;
    const list = el("entry-list");
    const scrollStart = performance.now();
    list.scrollTop = list.scrollHeight;
    const lastRow = list.lastElementChild.getBoundingClientRect(), viewport = list.getBoundingClientRect();
    if (list.scrollTop === 0 || lastRow.bottom <= viewport.top || lastRow.top >= viewport.bottom) throw Error("Last row not visible");
    const scrollLayout = performance.now() - scrollStart;
    const p = performance.now();
    el("older-entries").click();
    if (el("entry-range").textContent !== '51–100 of ' + size) throw Error("Wrong page");
    const paginate = performance.now() - p;
    const d = performance.now();
    el("entry-date").value = pastDate;
    el("entry-date").dispatchEvent(new Event("input"));
    if (el("entry-list").children.length !== 1) throw Error("Wrong date");
    const filter = performance.now() - d;
    el("entry-list").getBoundingClientRect();
    const filterLayout = performance.now() - d;
    const sequence = performance.now();
    for (const index of [Math.floor(size / 2), size - 1, 0]) {
      el("entry-date").value = records[index].frontmatter.created.slice(0, 10);
      el("entry-date").dispatchEvent(new Event("input"));
      if (el("entry-list").childElementCount !== 1 || el("entry-list").firstElementChild.dataset.entryId !== recordId(index)) throw Error("Wrong filtered entry");
      el("entry-list").getBoundingClientRect();
    }
    const changeDates = performance.now() - sequence;
    const o = performance.now();
    el("entry-list").firstElementChild.click();
    await until(() => el("page").value === largeBody && el("status").textContent === "Saved");
    const input = el("page");
    const largeOpen = performance.now() - o;
    const k = performance.now();
    input.setRangeText("!", input.value.length, input.value.length, "end");
    input.dispatchEvent(new Event("input"));
    const typing = performance.now() - k;
    await until(() => view.currentDraft().savedBody === largeBody + "!");
    const autosave = performance.now() - k;
    const startBurst = performance.now();
    for (const ch of burst) {
      input.setRangeText(ch, input.value.length, input.value.length, "end");
      input.dispatchEvent(new Event("input"));
    }
    const burstInput = performance.now() - startBurst;
    const presented = new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - startBurst))));
    const key = "journal.native.note." + pastId;
    await until(() => JSON.parse(localStorage.getItem(key))?.body === editedBody);
    const checkpoint = performance.now() - startBurst;
    await until(() => view.currentDraft().savedBody === editedBody && el("status").textContent === "Saved");
    return {hydrate, picker, pickerLayout, scrollLayout, paginate, filter, filterLayout, changeDates, largeOpen, typing, autosave, burstInput, checkpoint, burstSave: performance.now() - startBurst, burstFrame: await presented};
  }};
}
