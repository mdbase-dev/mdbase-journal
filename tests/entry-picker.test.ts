import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {JSDOM} from "jsdom";
import {JournalDrafts} from "../src/drafts.js";
import {dayBounds, visibleEntries} from "../src/entry-picker.js";
import {mountJournal} from "../src/view.js";
import {memoryStorage} from "./support.js";

test("picker dates use half-open local days across leap, century and year boundaries", () => {
  const dates = [
    [2000, 1, 29, 2000, 2, 1],
    [1900, 1, 28, 1900, 2, 1],
    [2024, 1, 28, 2024, 1, 29],
    [2024, 11, 31, 2025, 0, 1],
    [2024, 2, 10, 2024, 2, 11],
    [2024, 10, 3, 2024, 10, 4],
  ] as const;
  for (const [year, month, day, nextYear, nextMonth, nextDay] of dates) {
    const bounds = dayBounds(year, month, day);
    assert.deepEqual(bounds, [+new Date(year, month, day), +new Date(nextYear, nextMonth, nextDay)]);
    const [start, end] = bounds;
    const history = [end + 1, end, end - 1, start, start, start - 1].map((createdMs, index) => ({
      id: String(index), createdMs, created: new Date(createdMs).toISOString(), path: `${index}.md`,
    }));
    assert.deepEqual(visibleEntries(bounds, [], history, null).map(row => row.id), ["2", "3", "4"]);
  }
});

test("rapid date changes clear stale rows and select the entry on the final date", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const {window} = new JSDOM(html);
  const {document} = window;
  const drafts = new JournalDrafts(memoryStorage());
  const pages = [
    {date: new Date(2023, 11, 31, 12), body: "Year end"},
    {date: new Date(2024, 1, 29, 12), body: "Leap day"},
    {date: new Date(2024, 3, 1, 12), body: "April opening"},
  ].map(({date, body}) => drafts.put({...drafts.blank(null, date), body, finished: true}));
  const view = mountJournal(document, drafts, null);
  const dialog = document.querySelector<HTMLDialogElement>("#entries")!;
  dialog.showModal = () => dialog.setAttribute("open", "");
  dialog.close = () => dialog.removeAttribute("open");
  const input = document.querySelector<HTMLInputElement>("#entry-date")!;
  const list = document.getElementById("entry-list")!;
  try {
    document.getElementById("browse-button")!.click();
    const transitions = [
      ["2024-02-29", [pages[1]!.id]],
      ["2024-02-28", []],
      ["2024-03-01", []],
      ["", [pages[2]!.id, pages[1]!.id, pages[0]!.id]],
      ["2023-12-31", [pages[0]!.id]],
      ["2024-04-01", [pages[2]!.id]],
      ["2024-02-29", [pages[1]!.id]],
    ] as const;
    for (const [date, ids] of transitions) {
      input.value = date;
      input.dispatchEvent(new window.Event("input"));
      assert.deepEqual(Array.from(list.querySelectorAll("button"), button => button.dataset.entryId), ids, date);
    }
    list.querySelector("button")!.click();
    assert.equal(dialog.open, false);
    assert.equal(view.currentDraft().id, pages[1]!.id);
    assert.equal(document.querySelector<HTMLTextAreaElement>("#page")!.value, "Leap day");
  } finally {
    view.dispose();
    window.close();
  }
});
