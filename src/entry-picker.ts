import {hasDraftContent, type JournalDraft} from "./drafts.js";
import type {JournalEntry} from "./journal-data.js";

export type PickerEntry = JournalEntry & {draft?: JournalDraft};

export function dayBounds(year: number, month: number, day: number): [start: number, end: number] {
  const midnight = (day: number) => {
    const local = new Date(0);
    local.setFullYear(year, month, day);
    return local.setHours(0, 0, 0, 0);
  };
  return [midnight(day), midnight(day + 1)];
}

/** JournalData returns newest first, so a date filter can skip unrelated entries. */
function firstOlderThan(entries: readonly JournalEntry[], time: number): number {
  let start = 0, end = entries.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (entries[middle]!.createdMs >= time) start = middle + 1;
    else end = middle;
  }
  return start;
}


export function visibleEntries(bounds: [number, number] | null, localDrafts: readonly JournalDraft[], history: JournalEntry[], collection: string | null): PickerEntry[] {
  const local = localDrafts.filter(draft => draft.targetCollectionId === collection &&
    (draft.deletedElsewhere ? draft.body !== draft.savedBody : draft.reviewRequired || hasDraftContent(draft)));
  const [start, end] = bounds ?? [-Infinity, Infinity];
  const saved = bounds ? history.slice(firstOlderThan(history, end), firstOlderThan(history, start)) : history;
  if (!local.length) return saved;
  const localRecordIds = new Set(local.map(draft => draft.recordId));
  const rows: PickerEntry[] = [];
  let savedIndex = 0;
  function appendSaved(until: number): void {
    while (savedIndex < until) {
      const entry = saved[savedIndex++]!;
      if (!localRecordIds.has(entry.id)) rows.push(entry);
    }
  }
  // The saved list is already ordered. Locate each draft's insertion point
  // without reading every saved timestamp. Saved entries win timestamp ties.
  const matching = local.filter(draft => draft.createdMs >= start && draft.createdMs < end);
  for (const draft of matching.sort((a, b) => b.createdMs - a.createdMs)) {
    appendSaved(firstOlderThan(saved, draft.createdMs));
    rows.push({id: draft.id, created: draft.created, createdMs: draft.createdMs, path: draft.path ?? "", draft});
  }
  appendSaved(saved.length);
  return rows;
}

/** The first written line, without the Markdown marks that open it. */
export function openingLine(body: string): string {
  const line = body.trimStart().slice(0, 200).split("\n", 1)[0]!.trim();
  return line.replace(/^(?:#{1,6}|>|[-*+](?: \[[ xX]\])?|\d+[.)])\s+(?=\S)/, "") || "Empty page";
}
/** Text that has not been confirmed in its collection. Writing without a
 * collection is all local, and the footer already says so. */
export function onlyOnDevice(draft: JournalDraft | undefined): boolean {
  return !!draft?.targetCollectionId && !draft.deletedElsewhere && draft.body !== draft.savedBody;
}

/** `opening` gives a saved entry's first line, or null until it has been read. */
export function entryButtonRenderer(document: Document, opening: (entry: JournalEntry) => string | null) {
  const format = {weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit"} as const;
  let thisYear: Intl.DateTimeFormat | undefined, otherYears: Intl.DateTimeFormat | undefined;
  const year = new Date().getFullYear();
  const savedLabels = new WeakMap<JournalEntry, string>();
  return (button: HTMLButtonElement, entry: PickerEntry, reuse: boolean) => {
    const draft = entry.draft;
    if (!reuse) button.type = "button";
    button.dataset.entryId = entry.id;
    // History refreshes retain unchanged entries. Keep their date text for
    // revisits without keeping rows alive after history changes.
    let label = draft ? undefined : savedLabels.get(entry);
    if (!label) {
      label = (new Date(entry.createdMs).getFullYear() === year ? thisYear ??= new Intl.DateTimeFormat(undefined, format) :
        otherYears ??= new Intl.DateTimeFormat(undefined, {...format, year: "numeric"})).format(entry.createdMs);
      if (!draft) savedLabels.set(entry, label);
    }
    // A no-break space holds the line's height while the entry is read.
    const summary = draft ? `${draft.deletedElsewhere ? "Deleted elsewhere · " : onlyOnDevice(draft) ? "On this device · " : ""}${openingLine(draft.body)}` : opening(entry) ?? "\u00a0";
    if (reuse) {
      button.firstChild!.nodeValue = label;
      button.lastElementChild!.firstChild!.nodeValue = summary;
    } else {
      const small = document.createElement("small");
      small.textContent = summary;
      button.append(label, small);
    }
  };
}
