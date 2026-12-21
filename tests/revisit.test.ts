import assert from "node:assert/strict";
import {mock, test} from "node:test";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";
import {JournalDrafts} from "../src/drafts.js";
import {openingLine} from "../src/entry-picker.js";
import {JournalData} from "../src/journal-data.js";
import {mountJournal} from "../src/view.js";
import {applicationFixture, memoryStorage} from "./support.js";
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const type = "collection-owned-entry";
async function until(check: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {if (check()) return; await new Promise(resolve => setTimeout(resolve, 5));}
  assert.fail(`Timed out waiting for ${what}`);
}
function host() {
  const {window} = new JSDOM(html, {url: "https://journal.fixture/"}), {document} = window;
  const dialog = document.querySelector<HTMLDialogElement>("#entries")!;
  dialog.showModal = () => dialog.setAttribute("open", "");
  dialog.close = () => {dialog.removeAttribute("open"); dialog.dispatchEvent(new window.Event("close"));};
  const at = <T extends HTMLElement = HTMLButtonElement>(id: string) => document.getElementById(id) as unknown as T;
  const page = at<HTMLTextAreaElement>("page");
  return {window, document, dialog, at, page,
    write(text: string) {page.value = text; page.dispatchEvent(new window.Event("input"));},
    rows: () => [...document.querySelectorAll<HTMLButtonElement>("#entry-list button")],
    summaries: () => [...document.querySelectorAll("#entry-list small")].map(item => item.textContent)};
}
const daysAgo = (days: number, hour = 9) => {const date = new Date(); date.setDate(date.getDate() - days); date.setHours(hour, 0, 0, 0); return date;};

test("an entry's opening is its first written line without Markdown marks", () => {
  for (const [body, expected] of [
    ["Rain most of the day.\nThen soup.", "Rain most of the day."], ["\n\n  Woke early.\n", "Woke early."], ["## Morning pages\n\nSlow.", "Morning pages"],
    ["- [x] ring the framer\n- seeds", "ring the framer"], ["2. second thoughts", "second thoughts"], ["> quoted", "quoted"],
    ["#tag first", "#tag first"], ["-5 degrees", "-5 degrees"], ["---\nafter", "---"], ["  \n", "Empty page"], ["", "Empty page"],
  ] as const) assert.equal(openingLine(body), expected, JSON.stringify(body));
  assert.equal(openingLine("x".repeat(5000)).length, 200);
});

test("opening Journal puts the cursor on the page without taking focus from a control in use", () => {
  for (const used of [false, true]) {
    const h = host(), menu = h.at("menu-button");
    if (used) menu.focus();
    const view = mountJournal(h.document, new JournalDrafts(memoryStorage()), null);
    try {assert.equal(h.document.activeElement, used ? menu : h.page);} finally {view.dispose(); h.window.close();}
  }
});

test("the entry list shows what saved entries say, follows edits and keeps no copies of them", async () => {
  const f = await applicationFixture(), h = host(), drafts = new JournalDrafts(memoryStorage());
  const add = async (days: number, body: string) => {
    const id = crypto.randomUUID();
    await f.records.settle(f.records.create({id, type, path: `journal/${days}.md`, frontmatter: {created: daysAgo(days).toISOString()}, body}));
    return id;
  };
  const ids: string[] = [];
  for (let day = 1; day <= 12; day++) ids.push(await add(day, `# Day ${day}\n\nMore.`));
  const find = f.records.find.bind(f.records);
  let refuse = true;
  const reads = mock.method(f.records, "find", async (...args: Parameters<typeof find>) => {
    if (refuse && args[0] === ids[1]) throw new Error("unavailable");
    return find(...args);
  });
  const view = mountJournal(h.document, drafts, f.mdbase);
  const expected = Array.from({length: 12}, (_, i) => `Day ${i + 1}`);
  try {
    h.at("browse-button").click();
    await until(() => h.summaries().length === 12 && h.summaries().every(text => text?.trim()), "openings");
    assert.deepEqual(h.summaries(), expected.map((text, i) => i === 1 ? "2.md" : text), "an unreadable entry falls back to its file name");
    assert.equal(reads.mock.callCount(), 12);
    assert.equal(drafts.list().length, 0, "listing entries keeps no local copies");

    const row = h.rows()[0]!;
    f.replica.editElsewhere(ids[0]!, {body: "Rewritten elsewhere"});
    await until(() => h.summaries()[0] === "Rewritten elsewhere", "the edited opening");
    assert.equal(h.rows()[0], row, "a new opening replaces text, not the row");
    assert.equal(reads.mock.callCount(), 13, "unchanged entries are not read again");

    refuse = false;
    h.at("close-entries").click(); h.at("browse-button").click();
    await until(() => h.summaries()[1] === "Day 2", "the retried opening");
    assert.equal(reads.mock.callCount(), 14);
  } finally {view.dispose(); reads.mock.restore(); h.window.close(); f.close();}
});

test("a visible row keeps following edits after an unseen entry shifts the history", async () => {
  const f = await applicationFixture(), h = host();
  const add = (id: string, days: number, body: string) => f.records.settle(f.records.create({id, type, path: `journal/${days}.md`,
    frontmatter: {created: daysAgo(days).toISOString()}, body}));
  const shown = "f0000000-0000-4000-8000-000000000001", unseen = "10000000-0000-4000-8000-000000000002";
  await add(shown, 2, "Original");
  const listed = mock.method(JournalData.prototype, "entries"), reads = mock.method(f.records, "find");
  const lastListing = async () => (await listed.mock.calls.at(-1)?.result)?.map(entry => entry.id);
  const view = mountJournal(h.document, new JournalDrafts(memoryStorage()), f.mdbase);
  try {
    h.at("browse-button").click();
    await until(() => h.summaries()[0] === "Original", "the opening");
    const day = daysAgo(2), pad = (value: number) => String(value).padStart(2, "0"), date = h.at<HTMLInputElement>("entry-date");
    date.value = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`; date.dispatchEvent(new h.window.Event("input"));
    const row = h.rows()[0]!; row.focus();
    f.replica.editElsewhere(shown, {body: "Control"});
    await until(() => h.summaries()[0] === "Control", "the edit before the shift");

    await add(unseen, 1, "Hidden by the date");
    for (const deadline = Date.now() + 15_000; (await lastListing())?.length !== 2;) {
      assert(Date.now() < deadline, "the longer history"); await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.deepEqual(h.summaries(), ["Control"]);
    const before = reads.mock.callCount();
    f.replica.editElsewhere(shown, {body: "New title"});
    await until(() => h.summaries()[0] === "New title", "the edit after the shift");
    assert.equal(reads.mock.callCount(), before + 1, "only the edited row is read");
    assert.deepEqual(h.rows(), [row]); assert.equal(h.document.activeElement, row);

    date.value = ""; date.dispatchEvent(new h.window.Event("input"));
    assert.equal(h.summaries()[1], "New title", "a redrawn row keeps its known opening");
    await until(() => h.summaries()[0] === "Hidden by the date", "the entry the date had hidden");
    assert.equal(reads.mock.callCount(), before + 2);
  } finally {view.dispose(); reads.mock.restore(); listed.mock.restore(); h.window.close(); f.close();}
});

test("the entry list marks text its collection has not confirmed, until it has", async () => {
  const f = await applicationFixture({confirmed: false}), h = host();
  const view = mountJournal(h.document, new JournalDrafts(memoryStorage()), f.mdbase);
  try {
    h.write("Written on the train");
    await until(() => !!view.currentDraft().recordId, "the pending save");
    h.at("browse-button").click();
    assert.deepEqual(h.summaries(), ["On this device · Written on the train"]);
    f.replica.setOnline(true); f.replica.confirmAll();
    await until(() => h.summaries()[0] === "Written on the train", "the confirmed row");
    assert.equal(view.currentDraft().savedBody, "Written on the train");
  } finally {view.dispose(); h.window.close(); f.close();}
});

test("Today appears away from today and returns to today's latest entry at its start", () => {
  const drafts = new JournalDrafts(memoryStorage()), h = host();
  const put = (date: Date, body: string, finished = true) => drafts.put({...drafts.blank(null, date), body, finished});
  const old = put(new Date(2020, 4, 6, 9), "Years ago"); put(daysAgo(0, 0), "Earlier today");
  const latest = put(new Date(), "Latest today", false);
  const view = mountJournal(h.document, drafts, null), today = h.at("today-button");
  try {
    assert.equal(view.currentDraft().id, latest.id); assert.equal(today.hidden, true);
    assert(!h.at("when").textContent!.includes(String(new Date().getFullYear())));
    h.document.documentElement.scrollTop = 900;
    h.at("browse-button").click(); h.rows().find(row => row.textContent!.includes("Years ago"))!.click();
    assert.equal(view.currentDraft().id, old.id); assert.equal(today.hidden, false);
    assert.equal(h.document.documentElement.scrollTop, 0, "another entry opens at its start");
    assert.match(h.at("when").textContent!, /2020/, "an older year is part of the date");
    today.click();
    assert.equal(view.currentDraft().id, latest.id); assert.equal(today.hidden, true); assert.equal(h.document.activeElement, h.page);
  } finally {view.dispose(); h.window.close();}
});

test("a page started today is stamped with the current time from every route", () => {
  const now = () => Math.abs(view.currentDraft().createdMs - Date.now()) < 60_000;
  const h = host(), view = mountJournal(h.document, new JournalDrafts(memoryStorage()), null), date = h.at<HTMLInputElement>("entry-date");
  const pick = (value: string) => {date.value = value; date.dispatchEvent(new h.window.Event("input"));};
  try {
    h.at("previous-day").click(); assert.equal(new Date(view.currentDraft().createdMs).getHours(), 12);
    h.at("next-day").click(); assert(now(), "next day");
    h.at("previous-day").click(); h.at("today-button").click(); assert(now(), "Today");
    h.at("browse-button").click();
    assert.equal(h.at("write-date").textContent, "New page"); assert.equal(h.at("entries-status").textContent, "No entries yet.");
    pick("2025-01-02");
    assert.equal(h.at("write-date").textContent, "Write on this date"); assert.equal(h.at("entries-status").textContent, "No entries on this date.");
    h.at("write-date").click(); assert.equal(view.currentDraft().createdMs, +new Date(2025, 0, 2, 12));
    const today = new Date(), pad = (value: number) => String(value).padStart(2, "0");
    h.at("browse-button").click(); pick(`${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`);
    h.at("write-date").click(); assert(now(), "today chosen as a date");
  } finally {view.dispose(); h.window.close();}
});
