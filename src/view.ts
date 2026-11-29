import {describeDiagnostic, describeError, type Mdbase, type MdbaseSnapshot} from "@mdbase-dev/sdk";
import {mountCollectionUi, type MountedCollectionUi} from "@mdbase-dev/ui/collections";
import {journalConnection} from "./application.js";
import {DraftConflictError, DraftPersistenceError, hasDraftContent, JournalDrafts, notePath, type JournalDraft} from "./drafts.js";
import {DELETED_ENTRY_NOTICE, JournalCatalogError, JournalData, type JournalEntry, type JournalEntryType} from "./journal-data.js";
import {DraftOpens} from "./draft-opens.js";
import {connectionNotice, connectionNoticeLabels} from "./connection-notice.js";
import {
  bundledSetupDefinitions,
  inspectSetupConflicts,
  restoreConfirmationText,
  restoreSetupDefinitions,
  setupConflictGuidanceText,
  type SetupConflictGuidance,
} from "./setup-conflicts.js";
export interface JournalView {dispose(): void; currentDraft(): JournalDraft; newPage(): void; undoNewPage(): void}
const app = {name: "Journal"};
const entriesPerPage = 50;
type PickerEntry = JournalEntry & {draft?: JournalDraft};

function setText(node: HTMLElement, value: string): void {
  if (node.textContent !== value) node.textContent = value;
}

function dayBounds(year: number, month: number, day: number): [start: number, end: number] {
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

interface TypesProblem {readonly title: string; readonly detail: string}
/** Why the open collection gives Journal no entry type. Journal's own catalog
 * checks explain themselves; SDK errors use SDK copy; anything else is named
 * for what failed rather than as a bare generic error. */
export function typesProblem(error: unknown): TypesProblem {
  const kept = "Your notes stay on this device until it is fixed.";
  if (error instanceof JournalCatalogError) return {title: "Journal can't save to this collection", detail: `${error.message} ${kept}`};
  const described = describeError(error);
  if (described && described.key !== "unknown" && described.key !== "internal") return {title: described.title, detail: `${described.message} ${kept}`};
  return {title: "Journal couldn't read this collection's entry types", detail: `Reload to try again. ${kept}`};
}
/** Writing over the page's one mdbase entry. Local text never depends on sign-in.
 * The shared collection UI owns sign-in, the collection list, setup, problems and
 * sign-out (settings panel and header switcher); the view only releases its
 * subscriptions and borrowed record leases. */
export function mountJournal(document: Document, drafts: JournalDrafts, mdbase: Mdbase | null): JournalView {
  const element = <T extends HTMLElement>(id: string): T => {
    const value = document.getElementById(id) as T | null;
    if (!value) throw new Error(`Journal is missing ${id}`);
    return value;
  };
  const page = element<HTMLTextAreaElement>("page");
  const menu = element<HTMLDialogElement>("menu");
  const conflictText = element("draft-conflict").querySelector("p")!;
  const copyFeedback = element("deleted-copy-feedback");
  const typeChoice = element<HTMLSelectElement>("entry-type");
  const status = element("status");
  const pending = element("pending-count");
  const switcherHost = element("collection-switcher");
  const caller = new (document.defaultView?.AbortController ?? AbortController)();
  let data: JournalData | null = null;
  let opens: DraftOpens | null = null;
  let unlistenData: (() => void) | null = null;
  let unlistenStatus: (() => void) | null = null;
  let unlistenEntries: (() => void) | null = null;
  let refreshEntries: (() => Promise<void>) | null = null;
  let catalogProblem: TypesProblem | null = null;
  let types: JournalEntryType[] = [];
  let type: JournalEntryType | null = null;
  let problem: string | null = null;
  let setupConflict: SetupConflictGuidance | null = null;
  let setupConflictCollectionId: string | null = null;
  let setupConflictChecking = false;
  let setupConflictController: AbortController | null = null;
  let recheckingSetup = false;
  let restoringSetup = false;
  let switchingSetupCollection = false;
  let setupConflictFeedback: string | null = null;
  let setupConflictNotice: string | null = null;
  let disposed = false;
  let undoId: string | null = null;
  let undoTimer: ReturnType<typeof setTimeout> | null = null;
  let memoryOnly = false;
  let unpersistedDraft = true;
  // Inputs waiting for the same lock turn share their displayed base. A failed
  // write keeps that base too, so further typing cannot adopt a peer revision.
  let input: {base: JournalDraft; requireExisting: boolean; owned: JournalData | null;
    sourceRevision: string | null; queued: boolean} | null = null;
  let checkpointKey: string | null = null;
  let inputEpoch = 0;
  let displayedRecordRevision: string | null = null;
  let conflicted = false;
  let deletedCopyFeedback = "";
  const retrying = new Set<string>();
  const edited = new Set<string>();
  const preferences = drafts.preferences();
  let folder = preferences.folder;
  let segmenter: Intl.Segmenter | undefined;
  let observedCollectionId = mdbase?.getSnapshot().selectedCollectionId ?? null;
  let current = drafts.blank(observedCollectionId);
  try {
    const recovered = drafts.recoverInputs(observedCollectionId);
    if (recovered) {
      current = recovered.draft;
      unpersistedDraft = !recovered.requireExisting;
      input = {base: current, requireExisting: recovered.requireExisting, owned: null, sourceRevision: null, queued: false};
      checkpointKey = recovered.key;
      memoryOnly = true;
      conflicted = recovered.error instanceof DraftConflictError;
      problem = recovered.error.message;
    } else {
      const earlier = drafts.list().filter(draft => !draft.legacyKey && (hasDraftContent(draft) || draft.reviewRequired || draft.deletedElsewhere && draft.body !== draft.savedBody) &&
        (!draft.deletedElsewhere || draft.body !== draft.savedBody) && (!observedCollectionId || draft.targetCollectionId === observedCollectionId))
        .sort((a, b) => Number(a.finished) - Number(b.finished) || b.touchedMs - a.touchedMs)[0];
      if (earlier) current = earlier.finished ? drafts.patch(earlier.id, {finished: false}) : earlier;
      unpersistedDraft = !earlier;
    }
  } catch {problem = "Earlier notes could not be read on this device. Their text is still preserved.";}
  const entriesDialog = element<HTMLDialogElement>("entries"), entryDate = element<HTMLInputElement>("entry-date");
  const entryList = element("entry-list"), entryStatus = element("entries-status");
  const entryPagination = element("entry-pagination"), entryRange = element("entry-range");
  const newerEntries = element<HTMLButtonElement>("newer-entries"), olderEntries = element<HTMLButtonElement>("older-entries");
  let entryLabel: Intl.DateTimeFormat | undefined;
  const savedEntryText = new WeakMap<JournalEntry, {label: string; summary: string}>();
  let pageLabel: Intl.DateTimeFormat | undefined;
  let entries: JournalEntry[] = [];
  let entryPage = 0;
  let entriesProblem: string | null = null;
  let entriesLoading = false;
  try {drafts.pruneConfirmed();} catch {/* Best-effort cleanup never interrupts local writing. */}
  try {drafts.importLegacy();} catch {problem = "Earlier notes could not be copied on this device. Their original text is still preserved.";}
  const listen = (target: EventTarget, name: string, handler: EventListener) => target.addEventListener(name, handler, {signal: caller.signal});
  const snapshot = (): MdbaseSnapshot | null => mdbase?.getSnapshot() ?? null;
  // Shared collection UI. Without an SDK (a writing-only build) neither is mounted.
  let switcher: MountedCollectionUi | null = null;
  let panel: MountedCollectionUi | null = null;
  if (!mdbase) element("collection-row").hidden = true;
  /** Only a genuine recovery (an original write whose outcome is unknown) offers
   * Retry; writes kept on this device settle on their own. */
  const recovering = (id: string): boolean => !memoryOnly && data?.snapshot(id)?.state === "recovery" && !data.problem(id);
  function retry(id: string): void {
    const owned = data;
    if (!owned || disposed || retrying.has(id) || !recovering(id)) return;
    retrying.add(id); render();
    // Settles the original write through its session; nothing is created again.
    void owned.flush(id).catch(() => {/* The session keeps its recovery state and problem. */})
      .finally(() => {retrying.delete(id); render();});
  }
  function retryButton(button: HTMLButtonElement, id: string): void {
    setText(button, retrying.has(id) ? "Retrying…" : "Retry saving");
    button.toggleAttribute("disabled", retrying.has(id));
  }
  /** Only a storage refusal is reported as one. Anything else (a connection
   * change that failed part way, say) leaves the stored text untouched, so it
   * must not claim the text is at risk, and is logged for diagnosis. */
  function transaction(operation: () => void): Promise<void> {
    return drafts.mutate(operation).catch(error => {
      if (disposed) return;
      if (error instanceof DraftPersistenceError) problem = error.message;
      else {
        console.error("Journal could not complete an update.", error);
        problem = "Something went wrong. Your text is still on this device.";
      }
      render();
    });
  }
  function clearUndo(): void {undoId = null; if (undoTimer !== null) clearTimeout(undoTimer); undoTimer = null;}
  /** Grow the page to its text without moving the reader. Measuring through
   * `auto` briefly shortens the document, and the browser clamps the scroll
   * position to it; on a phone that drops the caret behind the keyboard. */
  const autoHeight = document.defaultView?.CSS?.supports("field-sizing", "content");
  function fit(): void {
    if (autoHeight) return;
    const view = document.defaultView, y = view?.scrollY ?? 0;
    page.style.height = "auto";
    page.style.height = `${Math.max(240, page.scrollHeight)}px`;
    if (view && view.scrollY !== y) view.scrollTo(view.scrollX, y);
  }
  /** Keep a collapsed caret clear of the header, the footer and an on-screen
   * keyboard. The page never scrolls itself (it grows), so the document does. */
  function revealCaret(): void {
    const view = document.defaultView, viewport = view?.visualViewport;
    if (!view || !viewport || document.activeElement !== page || page.selectionStart !== page.selectionEnd) return;
    const style = view.getComputedStyle(page), rect = page.getBoundingClientRect();
    const line = parseFloat(style.lineHeight);
    // An intrinsically sized page taller than its minimum ends at its last
    // line. Appending there needs no second layout of the full note.
    const caretTop = autoHeight && page.selectionEnd === page.value.length && rect.height > parseFloat(style.minHeight) + 1
      ? rect.bottom - parseFloat(style.paddingBottom) - line : rect.top + caretOffset();
    function caretOffset(): number {
      const mirror = document.createElement("div"), caret = document.createElement("span");
      for (const name of ["boxSizing", "width", "paddingTop", "paddingLeft", "paddingRight", "borderTopWidth", "borderLeftWidth", "borderRightWidth", "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariationSettings", "fontOpticalSizing", "letterSpacing", "wordSpacing", "lineHeight", "textIndent", "textTransform", "tabSize"] as const) mirror.style[name] = style[name];
      Object.assign(mirror.style, {position: "absolute", top: "0", left: "0", visibility: "hidden", borderStyle: "solid", borderColor: "transparent", whiteSpace: "pre-wrap", overflowWrap: "break-word"});
      mirror.textContent = page.value.slice(0, page.selectionEnd);
      caret.textContent = "​"; mirror.append(caret); document.body.append(mirror);
      const offset = caret.offsetTop;
      mirror.remove();
      return offset;
    }
    const top = Math.max(viewport.offsetTop, element("menu-button").closest("header")!.getBoundingClientRect().bottom);
    const bottom = Math.min(viewport.offsetTop + viewport.height, element("status-button").closest("footer")!.getBoundingClientRect().top) - 8;
    if (caretTop + line > bottom) view.scrollBy(0, caretTop + line - bottom);
    else if (caretTop < top) view.scrollBy(0, caretTop - top);
  }
  let caretFrame: number | undefined;
  function scheduleCaret(): void {
    const view = document.defaultView;
    if (!view?.requestAnimationFrame || caretFrame !== undefined) return;
    caretFrame = view.requestAnimationFrame(() => {
      caretFrame = undefined;
      if (!disposed) revealCaret();
    });
  }
  let countedBody: string | null = null;
  let countedLines = "", wordsInLines = 0, countedWords = 0;
  function countWords(text: string): number {
    if (!text) return 0;
    if (typeof Intl.Segmenter !== "function") return text.match(/\S+/g)?.length ?? 0;
    // For plain ASCII words separated by whitespace or sentence endings,
    // the Unicode word boundaries are unambiguous. Joined punctuation,
    // non-ASCII scripts and other text still use the locale segmenter.
    if (!/[^a-zA-Z0-9.,!? \t\n\r]|[a-zA-Z0-9][.,][a-zA-Z0-9]/.test(text)) {
      let words = 0;
      let inWord = false;
      for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index);
        // In the checked alphabet, only '?' separates words above '0'.
        const wordCharacter = code >= 48 && code !== 63;
        if (wordCharacter && !inWord) words++;
        inWord = wordCharacter;
      }
      return words;
    }
    segmenter ??= new Intl.Segmenter(undefined, {granularity: "word"});
    let words = 0;
    for (const part of segmenter.segment(text)) if (part.isWordLike) words++;
    return words;
  }
  function recountEditedLines(previous: string, next: string, words: number): number {
    // On large notes, reuse the complete lines on either side of an edit.
    // Counting both versions of the changed span is only worthwhile when
    // that span is small compared with a full recount.
    const limit = Math.min(previous.length, next.length);
    if (limit < 4096) return countWords(next);
    const block = 1024;
    let prefix = 0;
    while (prefix + block <= limit && previous.slice(prefix, prefix + block) === next.slice(prefix, prefix + block)) prefix += block;
    while (prefix < limit && previous.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
    const start = prefix ? next.lastIndexOf("\n", prefix - 1) + 1 : 0;

    const delta = previous.length - next.length;
    let suffix = next.length;
    const floor = prefix + Math.max(0, -delta);
    while (suffix - block >= floor && previous.slice(suffix + delta - block, suffix + delta) === next.slice(suffix - block, suffix)) suffix -= block;
    while (suffix > floor && previous.charCodeAt(suffix + delta - 1) === next.charCodeAt(suffix - 1)) suffix--;
    const after = next.indexOf("\n", suffix) + 1;
    const oldEnd = after ? after + delta : previous.length;
    const newEnd = after || next.length;
    if (oldEnd - start + newEnd - start >= next.length) return countWords(next);
    return words - countWords(previous.slice(start, oldEnd)) + countWords(next.slice(start, newEnd));
  }
  let renderedDraftId = current.id;
  function renderPage(): void {
    deletedCopyFeedback = "";
    if (renderedDraftId !== current.id) conflicted = false;
    renderedDraftId = current.id;
    displayedRecordRevision = data?.snapshot(current.id)?.record.revision ?? null;
    page.value = current.body;
    fit();
    document.body.classList.remove("quiet");
    pageLabel ??= new Intl.DateTimeFormat(undefined, {weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit"});
    const created = new Date(current.createdMs);
    element("when").textContent = Number.isNaN(created.getTime()) ? created.toString() : pageLabel.format(created);
  }
  let renderQueued = false;
  function scheduleRender(): void {
    if (renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {if (renderQueued) render();});
  }
  function render(): void {
    renderQueued = false;
    if (disposed) return;
    opens?.retain(current.id);
    let localDrafts: JournalDraft[] | undefined;
    try {
      localDrafts = drafts.list();
    } catch {
      if (entriesDialog.open) entriesProblem = "Earlier notes could not be read on this device.";
      problem = "Keep this page open: Journal cannot read its drafts on this device.";
    }
    if (!memoryOnly && !input) {
      const latest = localDrafts ? localDrafts.find(draft => draft.id === current.id) : drafts.get(current.id);
      if (latest) {
        const changedBody = latest.body !== current.body;
        if (latest.deletedElsewhere && latest.body === latest.savedBody && page.value === latest.body) {
          current = drafts.blank(snapshot()?.selectedCollectionId ?? null); unpersistedDraft = true;
          clearUndo(); renderPage();
        } else current = latest;
        if (changedBody && current.id === latest.id) {
          const start = page.selectionStart, end = page.selectionEnd, atEnd = start === end && end === page.value.length;
          renderPage();
          page.setSelectionRange(atEnd ? page.value.length : Math.min(start, page.value.length), atEnd ? page.value.length : Math.min(end, page.value.length));
        }
      }
    }
    const observed = data?.snapshot(current.id);
    if (observed && observed.body === current.body && observed.body === page.value) displayedRecordRevision = observed.record.revision;
    element("draft-conflict").toggleAttribute("hidden", !(conflicted || current.reviewRequired || observed?.state === "conflict" || current.deletedElsewhere));
    element("draft-conflict").setAttribute("aria-label", current.deletedElsewhere ? "Deleted entry" : "Conflicting note");
    const conflictMessage = current.deletedElsewhere ? DELETED_ENTRY_NOTICE : "This note changed elsewhere. Copy your text before using the saved version.";
    setText(conflictText, conflictMessage);
    if (!current.deletedElsewhere) deletedCopyFeedback = "";
    copyFeedback.toggleAttribute("hidden", !deletedCopyFeedback);
    setText(copyFeedback, deletedCopyFeedback);
    element("start-new-after-deletion").toggleAttribute("hidden", !current.deletedElsewhere);
    element("use-saved-version").toggleAttribute("hidden", !!current.deletedElsewhere);
    element("use-saved-version").toggleAttribute("disabled", !!current.deletedElsewhere || current.reviewRequired === true && !data);
    const state = snapshot();
    const phase = state?.phase ?? null;
    const name = phase && "collection" in phase ? phase.collection.displayName :
      phase && "displayName" in phase && phase.displayName ? phase.displayName : "your collection";
    const record = observed;
    if (entriesDialog.open) renderEntries(localDrafts ?? []);
    const unresolved = (localDrafts ?? []).filter(draft => draft.reviewRequired || hasDraftContent(draft) && draft.body !== draft.savedBody);
    let message = problem ?? data?.problem(current.id);
    const opening = opens?.state(current.id);
    if (!message && current.deletedElsewhere) message = DELETED_ENTRY_NOTICE;
    if (!message && current.legacyKey) message = "Earlier note: review its original save. Your text stays on this device.";
    if (!message && current.reviewRequired) message = "Your text is on this device. Resolve its original save before continuing.";
    if (!message && opening?.state === "unresolved") message = "The original save is unresolved. Your text stays on this device.";
    if (!message && record && ["conflict", "recovery", "deleted", "error"].includes(record.state)) message = "Your text is on this device. Resolve its original save before continuing.";
    if (!message && catalogProblem) message = catalogProblem.title;
    if (!message && phase?.kind === "ready" && (phase.problem || state?.problem)) message = phase.problem?.title ?? describeError(state)?.title;
    // Never "Saving…" or "Saved" while offline, reconnecting or holding changes on this device.
    // How loudly the footer speaks. "alert" needs attention and stays put;
    // "notice" (not syncing, not signed in) is worth knowing but recedes while
    // writing; "routine" autosave progress is only the dot, its words kept for
    // hover and assistive technology.
    let tone: "alert" | "notice" | "routine" = "alert";
    const notice = connectionNotice(state, document.defaultView?.navigator.onLine ?? true);
    if (!message && notice) {message = connectionNoticeLabels[notice]; tone = "notice";}
    if (!message && opening) {message = "Saving…"; tone = "routine";}
    if (!message && record) {
      message = record.state === "saved" && current.body === current.savedBody ? "Saved" : record.state === "saving" ? "Saving…" :
        record.state === "saved_on_device" ? "Saved on this device; waiting for sync" : "On this device";
      tone = record.state === "saved_on_device" ? "notice" : "routine";
    }
    if (!message) tone = phase?.kind === "problem" || phase?.kind === "needs_setup" && !!setupConflict ? "alert" : phase?.kind === "ready" && data ? "routine" : "notice";
    if (!message) message = !phase ? "On this device. Sign-in is unavailable in this build." :
      phase.kind === "unavailable" ? `On this device. ${phase.problem.title}. ${phase.problem.message}` :
      phase.kind === "authorizing" ? "Waiting for approval in the mdbase window…" :
      phase.kind === "opening" ? `Opening ${name}. Your text stays on this device.` :
      phase.kind === "needs_approval" ? "Approve the collection, or choose another. Your text stays on this device." :
      phase.kind === "needs_setup" ? (setupConflict ? `Resolve Journal setup conflict in ${name}` : `Set up Journal in ${name}`) :
      phase.kind === "problem" ? `${phase.problem.title}. Your text stays on this device.` :
      phase.kind === "choosing" ? "Choose a collection. Your text stays on this device." :
      data ? "On this device" : "On this device. Sign in to save.";
    const warning = state?.saveWarning ? describeError(state.saveWarning) : null;
    if (warning) tone = "alert";
    const statusMessage = warning ? `${message} · ${warning.message}` : message;
    // Updating identical text can announce the same live status on every edit.
    setText(status, statusMessage);
    const statusButton = element("status-button");
    statusButton.classList.toggle("routine", tone === "routine");
    statusButton.classList.toggle("notice", tone === "notice");
    element("dot").className = tone === "alert" ? "dot pending" : message === "Saved" ? "dot saved" : "dot";
    // The footer truncates; the full explanation is also in settings.
    status.title = catalogProblem && message === catalogProblem.title ? `${message}. ${catalogProblem.detail}` : statusMessage;
    status.setAttribute("role", problem ? "alert" : "status");
    // The button's own name: what pressing it does, then the current status.
    statusButton.setAttribute("aria-label", `${problem && data ? "Save again" : "Journal settings"}. ${message}`);
    const other = unresolved.filter(draft => draft.targetCollectionId && draft.targetCollectionId !== state?.selectedCollectionId).length;
    const legacy = drafts.legacyPendingCount();
    const countLabel = `${unresolved.length} note${unresolved.length === 1 ? "" : "s"} on this device${other ? `; ${other} waiting for another collection` : ""}${legacy ? `; ${legacy} earlier prototype note${legacy === 1 ? "" : "s"} preserved separately` : ""}`;
    setText(pending, countLabel);
    element("pending-row").toggleAttribute("hidden", !unresolved.length && !legacy && !memoryOnly);
    const openId = phase?.kind === "ready" ? phase.collectionId : null;
    const details = element("pending-details");
    if (unresolved.length || details.childElementCount) details.replaceChildren(...unresolved.map(draft => {
      const row = document.createElement("div"); row.className = "pending-entry";
      const text = document.createElement("small"), saving = opens?.state(draft.id), record = data?.snapshot(draft.id);
      const state = draft.deletedElsewhere ? "Deleted elsewhere. Your text stays on this device" : draft.legacyKey ? "Earlier note: original save needs review" :
        draft.targetCollectionId && draft.targetCollectionId !== openId ? "Waiting for its collection" :
        draft.reviewRequired || data?.problem(draft.id) ? "Original save needs attention" : saving?.state === "unresolved" ? "Original save unresolved" :
        saving?.state === "opening" || record?.state === "saving" ? "Saving…" :
        record && ["conflict", "recovery", "deleted", "error"].includes(record.state) ? "Original save needs attention" :
        record?.state === "saved_on_device" ? "Saved on this device; waiting for sync" : "On this device";
      text.textContent = `${new Date(draft.createdMs).toLocaleString()} — ${state}`; row.append(text);
      if (draft.id !== current.id && recovering(draft.id)) {
        const again = document.createElement("button"); again.type = "button"; retryButton(again, draft.id);
        again.onclick = () => retry(draft.id); row.append(again);
      }
      if (draft.id !== current.id) {
        const resume = document.createElement("button"); resume.type = "button"; resume.textContent = "Resume writing";
        resume.disabled = memoryOnly; resume.onclick = () => restoreDraft(draft.id); row.append(resume);
      }
      return row;
    }));
    // The header switcher appears once signed in; signing in starts in settings.
    switcherHost.toggleAttribute("hidden", !phase || ["starting", "signed_out", "unavailable", "closed"].includes(phase.kind));
    if (typeChoice.options.length !== types.length + 1 || types.some((item, index) => typeChoice.options[index + 1]?.value !== item.name)) {
      const option = (label: string, value: string) => {const item = document.createElement("option"); item.textContent = label; item.value = value; return item;};
      typeChoice.replaceChildren(option("Choose a type…", ""), ...types.map(item => option(item.name, item.name)));
    }
    typeChoice.value = type?.name ?? "";
    element("type-row").toggleAttribute("hidden", types.length < 2);
    if (!switcherHost.hidden && mdbase && !switcher) switcher = mountCollectionUi(switcherHost, {part: "switcher", variant: "compact", mdbase, app});
    const retryCurrent = recovering(current.id), retryElement = element<HTMLButtonElement>("retry-button");
    retryElement.toggleAttribute("hidden", !retryCurrent); retryButton(retryElement, current.id);
    document.body.classList.toggle("retry", retryCurrent);
    setText(element("menu-connection"), openId && catalogProblem ? `${catalogProblem.title}. ${catalogProblem.detail}` :
      openId ? `Notes save to ${name}.` : "Notes stay on this device until a collection is open.");
    const recovery = element("setup-conflict-recovery");
    // The shared panel still owns normal setup and its collection navigation.
    // While Journal reviews a conflict, hide the shared replacement controls.
    element("collection-panel").toggleAttribute("data-journal-recovery", !!setupConflictController || !!setupConflict);
    recovery.toggleAttribute("hidden", !setupConflict);
    if (setupConflict) {
      element("setup-conflict-guidance").textContent = setupConflictGuidanceText(setupConflict);
      const restoreButton = element<HTMLButtonElement>("restore-setup-definition");
      restoreButton.hidden = !setupConflict.canRestoreWithBackup;
      restoreButton.textContent = restoringSetup ? "Restoring…" : "Restore Journal’s version (keep backup)";
      const busy = restoringSetup || switchingSetupCollection || recheckingSetup;
      restoreButton.disabled = busy || !!setupConflictController;
      const switchButton = element<HTMLButtonElement>("switch-setup-collection");
      switchButton.hidden = state?.signIn?.state !== "paired";
      switchButton.textContent = switchingSetupCollection ? "Switching…" : "Switch collection";
      switchButton.disabled = busy;
      const retrySetup = element<HTMLButtonElement>("retry-setup-conflict");
      retrySetup.disabled = busy;
      retrySetup.textContent = recheckingSetup ? "Checking…" : "Try again";
      element<HTMLButtonElement>("cancel-setup-conflict").disabled = busy;
      const feedback = element("setup-conflict-feedback");
      feedback.hidden = !setupConflictFeedback;
      feedback.textContent = setupConflictFeedback ?? "";
    }
    const noticeElement = element("setup-conflict-notice");
    noticeElement.toggleAttribute("hidden", !setupConflictNotice || !!setupConflict);
    setText(noticeElement, setupConflictNotice ?? "");
    renderWriting();
  }
  const wordCount = element("word-count");
  const newButton = element("new-button"), undoButton = element("undo-button");
  function renderWriting(): void {
    document.body.classList.toggle("typing", !!current.body.trim());
    document.body.classList.toggle("undo", !!undoId);
    const hideNew = !hasDraftContent(current) || !!current.deletedElsewhere;
    if (newButton.hidden !== hideNew) newButton.hidden = hideNew;
    if (undoButton.hidden !== !undoId) undoButton.hidden = !undoId;
    if (current.body !== countedBody) {
      // A newline is a word boundary in both counters. While writing the last
      // paragraph, only that paragraph needs segmenting, including for CJK.
      const tail = current.body.lastIndexOf("\n") + 1;
      const lines = current.body.slice(0, tail);
      if (countedLines !== lines) {
        // Return and newline-prefixed pastes complete the previously counted
        // paragraph. The LF separates it from every word in the appended text.
        if (countedBody !== null && lines[countedBody.length] === "\n" && lines.startsWith(countedBody)) {
          wordsInLines = countedWords + countWords(lines.slice(countedBody.length + 1));
        } else {
          wordsInLines = recountEditedLines(countedLines, lines, wordsInLines);
        }
        countedLines = lines;
      }
      countedBody = current.body;
      const words = wordsInLines + countWords(current.body.slice(tail));
      countedWords = words;
      const label = `${words} word${words === 1 ? "" : "s"}`;
      if (wordCount.textContent !== label) wordCount.textContent = label;
      if (wordCount.hidden !== (words === 0)) wordCount.hidden = words === 0;
    }
  }
  function newPage(): void {transaction(() => {
    if (input?.queued) return;
    if (!hasDraftContent(current) && !current.deletedElsewhere) {page.focus(); return;}
    if (memoryOnly) {problem = "Keep this page open: its text has not been preserved on this device."; render(); return;}
    const previous = current;
    try {
      const next = drafts.blank(snapshot()?.selectedCollectionId ?? null);
      drafts.patch(previous.id, {finished: true, touchedMs: Date.now()});
      current = next; unpersistedDraft = true;
      clearUndo(); undoId = previous.id;
      undoTimer = setTimeout(() => {clearUndo(); render();}, 8000);
      problem = null; renderPage(); render(); page.focus();
    } catch {current = previous; problem = "Keep this page open: Journal cannot preserve its text on this device."; render();}
  });}
  function undoNewPage(): void {transaction(() => {
    if (input || !undoId || current.body.trim()) return;
    const previous = drafts.get(undoId);
    if (!previous || previous.targetCollectionId !== snapshot()?.selectedCollectionId && snapshot()?.selectedCollectionId !== undefined) {clearUndo(); render(); return;}
    try {current = drafts.patch(previous.id, {finished: false}); unpersistedDraft = false; clearUndo(); renderPage(); render(); page.focus();}
    catch {problem = "Keep this page open: Journal cannot restore the previous draft safely."; render();}
  });}
  function restoreDraft(id: string, onSelected?: () => void, canSelect?: () => boolean): Promise<void> {return transaction(() => {
    if (disposed || input || memoryOnly || canSelect && !canSelect()) return;
    try {
      const earlier = drafts.get(id);
      if (!earlier) throw new DraftPersistenceError();
      if (hasDraftContent(current)) drafts.patch(current.id, {finished: true, touchedMs: Date.now()});
      current = drafts.patch(id, {finished: false, touchedMs: Date.now()}); unpersistedDraft = false;
      clearUndo(); problem = null;
      onSelected?.();
      page.focus({preventScroll: true});
      renderPage();
      save();
    } catch {problem = "Keep this page open: Journal cannot restore the earlier text safely."; render();}
  });}
  function visibleEntries(bounds: [number, number] | null, localDrafts: readonly JournalDraft[], history = entries): PickerEntry[] {
    const collection = snapshot()?.selectedCollectionId ?? current.targetCollectionId;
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
  let displayedRows: PickerEntry[] = [];
  let displayedMemoryOnly: boolean | null = null;
  function renderEntries(localDrafts?: readonly JournalDraft[], pageTurn = false): void {
    let rows: PickerEntry[] = [];
    try {
      const [year, month, day] = entryDate.value.split("-").map(Number);
      const bounds = year && month && day ? dayBounds(year, month - 1, day) : null;
      rows = visibleEntries(bounds, localDrafts ?? drafts.list());
    }
    catch {entriesProblem = "Earlier notes could not be read on this device.";}
    const message = entriesProblem ?? (entriesLoading ? "Loading entries…" : rows.length ? "" : "No entries on this date. Start a page below.");
    if (entryStatus.textContent !== message) entryStatus.textContent = message;
    entryPage = Math.min(entryPage, Math.max(0, Math.ceil(rows.length / entriesPerPage) - 1));
    const first = entryPage * entriesPerPage, last = Math.min(first + entriesPerPage, rows.length);
    entryPagination.hidden = rows.length <= entriesPerPage;
    newerEntries.disabled = first === 0;
    olderEntries.disabled = last === rows.length;
    const range = rows.length > entriesPerPage ? `${first + 1}–${last} of ${rows.length}` : "";
    if (entryRange.textContent !== range) entryRange.textContent = range;
    const visible = rows.slice(first, last);
    if (displayedMemoryOnly === memoryOnly && displayedRows.length === visible.length && visible.every((entry, i) => {
      const previous = displayedRows[i]!;
      return previous === entry || previous.id === entry.id && previous.path === entry.path && previous.created === entry.created && previous.createdMs === entry.createdMs &&
        previous.draft?.body === entry.draft?.body && previous.draft?.deletedElsewhere === entry.draft?.deletedElsewhere;
    })) return;
    displayedRows = visible;
    displayedMemoryOnly = memoryOnly;
    const focusedId = entryList.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.entryId : null;
    let refocus: HTMLButtonElement | undefined;
    // On an explicit page turn focus moves to the first result. Rebind the
    // mounted rows, except when a disabled button belongs to a pending open.
    const reuse = pageTurn && entryList.childElementCount === visible.length && !entryList.querySelector("button:disabled");
    const buttons = visible.map((entry, index) => {
      const draft = entry.draft;
      const button = reuse ? entryList.children[index] as HTMLButtonElement : document.createElement("button");
      if (!reuse) button.type = "button";
      button.dataset.entryId = entry.id;
      if (entry.id === focusedId) refocus = button;
      entryLabel ??= new Intl.DateTimeFormat(undefined, {weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit"});
      // History refreshes retain unchanged entries. Keep their display text for
      // revisits without keeping rows alive after history changes.
      let text = draft ? undefined : savedEntryText.get(entry);
      if (!text) {
        const label = entryLabel.format(entry.createdMs);
        const excerpt = draft?.body.trim().slice(0, 100).split("\n")[0] || entry.path.split("/").pop() || "Journal entry";
        text = {label, summary: draft?.deletedElsewhere ? `Deleted elsewhere · ${excerpt}` : excerpt};
        if (!draft) savedEntryText.set(entry, text);
      }
      const {label, summary} = text;
      if (reuse) {
        button.firstChild!.nodeValue = label;
        button.lastElementChild!.firstChild!.nodeValue = summary;
      } else {
        const small = document.createElement("small");
        small.textContent = summary;
        button.append(label, small);
      }
      button.disabled = memoryOnly;
      button.onclick = () => {
        if (draft) {restoreDraft(draft.id, closeEntries); return;}
        const owned = data;
        if (!owned || memoryOnly) return;
        button.disabled = true;
        void owned.resume(entry).then(value => {
          if (disposed || data !== owned) return;
          restoreDraft(value.id, closeEntries);
        }, () => {if (!disposed && data === owned) {button.disabled = memoryOnly; entriesProblem = "This entry could not be opened. Your current page is unchanged."; renderEntries();}});
      };
      return button;
    });
    if (!reuse) entryList.replaceChildren(...buttons);
    if (focusedId) (refocus ?? element("entries-title")).focus({preventScroll: true});
  }
  function browse(): void {
    entryDate.value = ""; entryPage = 0; entriesProblem = null; entriesLoading = !!data;
    if (!entriesDialog.open) entriesDialog.showModal();
    else entryList.scrollTop = 0;
    renderEntries();
    // The ready connection can arrive before its catalog. Its completion below
    // refreshes this sheet; never mistake that interval for an empty journal.
    if (types.length) void refreshEntries?.();
  }
  function closeEntries(): void {entriesDialog.close();}
  listen(entriesDialog, "close", () => {
    if (entriesDialog.open) return;
    displayedRows = []; displayedMemoryOnly = null; entryList.replaceChildren();
  });
  function startOnDate(date: Date, onSelected?: () => void, canSelect?: () => boolean): Promise<void> {return transaction(() => {
    if (disposed || input || memoryOnly || !Number.isFinite(date.getTime()) || canSelect && !canSelect()) return;
    try {
      const next = drafts.blank(snapshot()?.selectedCollectionId ?? null, date);
      if (hasDraftContent(current)) drafts.patch(current.id, {finished: true, touchedMs: Date.now()});
      current = next; unpersistedDraft = true;
      clearUndo(); problem = null; renderPage(); render(); onSelected?.();
      // A fresh, empty page already fits the viewport.
      page.focus({preventScroll: true});
    } catch {problem = "Keep this page open: Journal cannot preserve its text on this device."; render();}
  });}
  let navigatingDay = false;
  async function adjacentDay(offset: number): Promise<void> {
    if (navigatingDay || memoryOnly) return;
    const originalId = current.id, owned = data;
    const date = new Date(current.createdMs);
    date.setDate(date.getDate() + offset); date.setHours(12, 0, 0, 0);
    const destination = dayBounds(date.getFullYear(), date.getMonth(), date.getDate());
    const stillCurrent = (): boolean => !disposed && !memoryOnly && data === owned && current.id === originalId && !entriesDialog.open;
    navigatingDay = true;
    element<HTMLButtonElement>("previous-day").disabled = true;
    element<HTMLButtonElement>("next-day").disabled = true;
    try {
      if (owned) {
        try {
          const availableTypes = types.length ? types : await owned.types();
          const loaded = await owned.entries(availableTypes);
          if (!stillCurrent()) return;
          entries = loaded;
        } catch (error) {
          if (!stillCurrent()) return;
          // A failed listing cannot establish an empty date. An existing
          // local draft can still be resumed by its original identity.
          const cached = visibleEntries(destination, drafts.list(), [])[0]?.draft;
          if (!cached) throw error;
          await restoreDraft(cached.id, undefined, stillCurrent);
          return;
        }
      }
      const row = visibleEntries(destination, drafts.list())[0];
      let transition: Promise<void>;
      if (row) {
        const earlier = row.draft ?? await owned?.resume(row);
        if (!stillCurrent() || !earlier) return;
        transition = restoreDraft(earlier.id, undefined, stillCurrent);
      } else transition = startOnDate(date, undefined, stillCurrent);
      if (owned) await transition;
    } catch {
      if (stillCurrent()) {problem = "This day could not be opened. Your current page is unchanged."; render();}
    } finally {
      navigatingDay = false;
      element<HTMLButtonElement>("previous-day").disabled = false;
      element<HTMLButtonElement>("next-day").disabled = false;
    }
  }
  listen(element("browse-button"), "click", () => browse());
  listen(element("previous-day"), "click", () => {void adjacentDay(-1);});
  listen(element("next-day"), "click", () => {void adjacentDay(1);});
  listen(entryDate, "input", () => {
    entryPage = 0;
    entryList.scrollTop = 0;
    renderEntries();
  });
  function moveEntryPage(offset: number): void {
    entryPage += offset;
    entryList.scrollTop = 0;
    renderEntries(undefined, true);
    entryList.querySelector("button")?.focus({preventScroll: true});
  }
  listen(newerEntries, "click", () => moveEntryPage(-1));
  listen(olderEntries, "click", () => moveEntryPage(1));
  listen(element("close-entries"), "click", closeEntries);
  listen(element("write-date"), "click", () => {
    startOnDate(entryDate.value ? new Date(`${entryDate.value}T12:00:00`) : new Date(), closeEntries);
  });
  function save(updateView = render): void {
    const owned = data, selectedType = type ?? undefined, queue = opens;
    if (!owned || !queue || disposed || memoryOnly) {updateView(); return;}
    try {
      for (const draft of drafts.list()) queue.request(draft.id, selectedType, draft.id === current.id, edited.has(draft.id));
    } catch {problem = "Keep this page open: Journal cannot read its drafts on this device.";}
    updateView();
  }
  function inspectSetupPlan(collectionId: string): void {
    if (!mdbase || disposed) return;
    setupConflictController?.abort();
    const controller = new (document.defaultView?.AbortController ?? AbortController)();
    setupConflictController = controller;
    const signal = controller.signal;
    const inspect = async () => {
      const plan = await mdbase.setup.plan({signal});
      const adopt = Object.fromEntries(Object.entries(plan.adoptable).filter(([target]) => !bundledSetupDefinitions().has(target)));
      let staged = plan.staged;
      if (plan.refusal?.code === "setup_conflict" && Object.keys(adopt).length) {
        // A dry replan gives the exact staged document at Core's resolved path.
        // It never applies the SDK's unbacked replacement.
        try {staged = (await mdbase.setup.plan({adopt, signal})).staged;} catch {/* Unknown paths stay manual. */}
      }
      const currentPhase = snapshot()?.phase;
      if (signal.aborted || currentPhase?.kind !== "needs_setup" || currentPhase.collectionId !== collectionId) return;
      setupConflict = inspectSetupConflicts(plan, collectionId, mdbase.connection(collectionId), staged);
    };
    void inspect().catch(() => {
      if (disposed || controller.signal.aborted || setupConflictController !== controller) return;
      // An existing review stays in place if a recheck fails.
      if (setupConflict) setupConflictFeedback = "Could not check setup right now. Try again.";
    }).finally(() => {
      if (disposed || controller.signal.aborted || setupConflictController !== controller) return;
      setupConflictController = null;
      render();
    });
  }
  let starting = false;
  function changed(): void {
    if (!mdbase || disposed) return;
    const currentSnapshot = snapshot();
    if (currentSnapshot?.status === "not_started" && !starting) {
      starting = true;
      // The hidden settings panel is mounted on demand. Start the SDK after
      // this transaction releases the draft lock, even if Settings never opens.
      void Promise.resolve().then(() => {
        if (!disposed && mdbase.getSnapshot().status === "not_started") return mdbase.start();
        return undefined;
      }).catch(() => { /* The SDK publishes startup failures on its snapshot. */ }).finally(() => {starting = false;});
    }
    const selectedId = currentSnapshot?.selectedCollectionId ?? null;
    const selectionChanged = selectedId !== observedCollectionId;
    if (!input) observedCollectionId = selectedId;
    if (selectionChanged) setupConflictNotice = null;
    const currentPhase = currentSnapshot?.phase ?? null;
    if (currentPhase?.kind === "needs_setup") {
      const checking = currentSnapshot?.readiness.checking ?? false;
      const entered = setupConflictCollectionId !== currentPhase.collectionId;
      const settled = setupConflictCollectionId === currentPhase.collectionId && setupConflictChecking && !checking;
      setupConflictCollectionId = currentPhase.collectionId;
      setupConflictChecking = checking;
      if (entered) {setupConflict = null; setupConflictFeedback = null;}
      if ((entered || settled) && !restoringSetup && !recheckingSetup) inspectSetupPlan(currentPhase.collectionId);
    } else {
      setupConflictController?.abort();
      setupConflictController = null;
      setupConflict = null;
      setupConflictCollectionId = null;
      setupConflictChecking = false;
      setupConflictFeedback = null;
    }
    const next = journalConnection(mdbase);
    if (next !== data?.connection) {
      unlistenData?.(); unlistenData = null; unlistenStatus?.(); unlistenStatus = null; unlistenEntries?.(); unlistenEntries = null; refreshEntries = null;
      opens?.dispose(); opens = null; data?.release(); data = null; types = []; type = null; catalogProblem = null;
      displayedMemoryOnly = null; entries = []; entryPage = 0; entriesLoading = !!next && entriesDialog.open;
      if (next) {
        const owned = new JournalData(next, drafts); data = owned;
        let refreshing: Promise<void> | null = null, refreshAgain = false, historyLoaded = false;
        const refresh = (again = true): Promise<void> => {
          if (disposed || data !== owned || !types.length) return Promise.resolve();
          if (refreshing) {refreshAgain ||= again; return refreshing;}
          refreshing = (async () => {
            do {
              refreshAgain = false;
              try {
                const value = await owned.entries(types);
                if (disposed || data !== owned) return;
                entries = value; entriesProblem = null; historyLoaded = true;
              } catch {
                if (disposed || data !== owned) return;
                entriesProblem = "Saved entries could not be loaded. Notes on this device are still available.";
                historyLoaded = false;
              }
              entriesLoading = false;
              if (entriesDialog.open) renderEntries();
            } while (refreshAgain && !disposed && data === owned);
          })().finally(() => {refreshing = null; if (refreshAgain) void refresh();});
          return refreshing;
        };
        refreshEntries = () => refresh(false);
        opens = new DraftOpens(owned, drafts, () => !disposed && data === owned && owned.connection.isCurrent(), scheduleRender, document.defaultView?.navigator.locks);
        unlistenData = owned.subscribe(scheduleRender);
        // Entry types come from the collection's catalog. Until they load, notes
        // stay on this device; a failed read is retried when the collection
        // changes (for example after its type is repaired) or its status does.
        let loadingTypes = false;
        const loadTypes = (): void => {
          if (disposed || data !== owned || types.length || loadingTypes) return;
          loadingTypes = true;
          void owned.types().then(value => {
            loadingTypes = false;
            if (disposed || data !== owned) return;
            catalogProblem = null;
            types = value; type = value.find(item => item.name === preferences.entryTypes?.[owned.connection.id]) ?? (value.length === 1 ? value[0]! : null);
            save();
            void refresh();
          }, error => {
            loadingTypes = false;
            if (disposed || data !== owned) return;
            catalogProblem = typesProblem(error);
            console.warn("Journal could not load entry types from the open collection.", describeDiagnostic(error) ?? error);
            entriesLoading = false; entriesProblem = "Saved entries could not be loaded. Notes on this device are still available."; render();
          });
        };
        // A status push (back online, pending writes settled) is when a failed open can succeed.
        const watch = next.records.watchChanges(() => {loadTypes(); void refresh();});
        unlistenEntries = watch;
        unlistenStatus = next.records.onStatus(() => {
          save(scheduleRender);
          loadTypes();
          // Record changes invalidate an active feed. Routine sync status
          // notifications also arrive during typing, without changing history.
          if (!historyLoaded || watch.state !== "active") void refresh();
        });
        void watch.ready.catch(() => {/* Next status change or browsing retries the read. */});
        loadTypes();
      }
    }
    if (!memoryOnly && !input && selectionChanged && selectedId !== current.targetCollectionId) {
      clearUndo();
      try {
        if (!current.targetCollectionId && selectedId && !current.legacyKey) {
          current = unpersistedDraft ? {...current, targetCollectionId: selectedId} : drafts.patch(current.id, {targetCollectionId: selectedId});
        } else if (hasDraftContent(current)) {
          const next = drafts.blank(selectedId);
          drafts.patch(current.id, {finished: true, touchedMs: Date.now()}); current = next; unpersistedDraft = true; renderPage();
        } else current = unpersistedDraft ? {...current, targetCollectionId: selectedId} : drafts.patch(current.id, {targetCollectionId: selectedId});
      } catch {memoryOnly = true; problem = "Keep this page open: Journal cannot preserve its text before changing collections.";}
    }
    render();
  }
  function clearCheckpoint(): void {
    if (checkpointKey) drafts.forgetCheckpoint(checkpointKey);
    checkpointKey = null;
  }
  function inputPath(base: JournalDraft): string | null {
    return base.path ?? (current.body.trim() ? notePath(new Date(base.createdMs), folder, base.id) : null);
  }
  function flushInput(): boolean {
    if (!input) return true;
    try {
      const {base, requireExisting} = input;
      checkpointKey = drafts.checkpoint({...base, body: current.body, path: inputPath(base)}, requireExisting, checkpointKey);
      return true;
    } catch {
      problem = new DraftPersistenceError().message;
      render();
      return false;
    }
  }
  listen(page, "input", () => {
    clearUndo();
    deletedCopyFeedback = "";
    inputEpoch++;
    const batch = input ??= {base: current, requireExisting: !unpersistedDraft, owned: data,
      sourceRevision: displayedRecordRevision, queued: false};
    const body = page.value;
    current = {...batch.base, body};
    if (!batch.queued) {
      batch.queued = true;
      const failed = (error: unknown) => {
        if (input !== batch) return;
        batch.queued = false;
        memoryOnly = true;
        conflicted = error instanceof DraftConflictError;
        problem = error instanceof Error ? error.message : new DraftPersistenceError().message;
        render();
      };
      void drafts.mutate(() => {
        if (disposed || input !== batch) return;
        const {base, owned} = batch, latestBody = current.body;
        try {
          const value = drafts.updateBody(base, latestBody, inputPath(base), batch.requireExisting);
          clearCheckpoint();
          input = null;
          current = value;
          memoryOnly = false;
          unpersistedDraft = false;
          problem = null;
        } catch (error) {failed(error); return;}
        if (snapshot()?.selectedCollectionId !== observedCollectionId && mdbase) changed();
        edited.add(base.id);
        if (owned === data && owned?.snapshot(base.id)) {
          void owned.setBody(base.id, latestBody, {body: base.body, revision: batch.sourceRevision}).catch(error => {
            if (current.id === base.id) {conflicted ||= error instanceof DraftConflictError; problem = error instanceof Error ? error.message : "Your original save needs review."; render();}
          });
        } else save();
        scheduleRender();
      }).catch(failed);
    }
    fit();
    document.body.classList.toggle("quiet", !!body.trim());
    renderWriting();
    // Keep the writing controls current even while the draft lock is busy.
    // Reconcile the rest of the view once before paint for a burst of inputs.
    scheduleRender();
    scheduleCaret();
  });
  // The keyboard opening shrinks the visual viewport after focus moves to the page.
  const viewport = document.defaultView?.visualViewport;
  if (viewport) listen(viewport, "resize", scheduleCaret);
  listen(document, "keydown", event => {const key = event as KeyboardEvent; if ((key.ctrlKey || key.metaKey) && key.key === "Enter" && key.target === page && !document.querySelector("dialog[open]")) {key.preventDefault(); newPage();}});
  listen(element("new-button"), "click", newPage);
  listen(element("start-new-after-deletion"), "click", newPage);
  listen(element("undo-button"), "click", undoNewPage);
  listen(element("retry-button"), "click", () => retry(current.id));
  let menuOpener: HTMLElement | null = null;
  function openMenu(opener: HTMLElement): void {
    if (mdbase && !panel) panel = mountCollectionUi(element("collection-panel"), {part: "panel", autoStart: false, mdbase, app});
    menuOpener = opener; element<HTMLInputElement>("folder").value = folder; render(); menu.showModal();
  }
  listen(element("menu-button"), "click", event => openMenu(event.currentTarget as HTMLElement));
  listen(element("close-menu"), "click", () => menu.close());
  listen(menu, "close", () => {
    setupConflictNotice = null;
    const candidate = element<HTMLInputElement>("folder").value.trim() || "journal";
    try {notePath(new Date(), candidate); transaction(() => {drafts.savePreferences({...preferences, folder: candidate}); folder = candidate;});}
    catch {problem = "Choose a folder within this collection that Journal can preserve on this device."; render();}
    menuOpener?.focus();
  });
  listen(element("restore-setup-definition"), "click", () => {
    const active = setupConflict;
    if (!mdbase || disposed || setupConflictController || restoringSetup || switchingSetupCollection || recheckingSetup || !active?.canRestoreWithBackup) return;
    restoringSetup = true; setupConflictFeedback = null; setupConflictNotice = null; render();
    void restoreSetupDefinitions(mdbase, active.collectionId, active.restorable, {signal: caller.signal}).then(async result => {
      if (disposed) return;
      const confirmation = restoreConfirmationText(result);
      setupConflictNotice = confirmation;
      setupConflictFeedback = confirmation;
      try {await mdbase.assess({signal: caller.signal});}
      catch {
        setupConflictNotice = `${confirmation} Journal could not recheck setup. Open Settings to try again.`;
        setupConflictFeedback = setupConflictNotice;
      }
    }, error => {
      if (disposed) return;
      setupConflictFeedback = error instanceof Error && error.message.trim() ? error.message : "Could not restore Journal’s definition. Your file was left unchanged.";
    }).finally(() => {
      restoringSetup = false;
      if (disposed) return;
      const currentPhase = snapshot()?.phase;
      if (currentPhase?.kind === "needs_setup") inspectSetupPlan(currentPhase.collectionId);
      render();
    });
  });
  listen(element("retry-setup-conflict"), "click", () => {
    const active = setupConflict;
    if (!mdbase || !active || disposed || restoringSetup || switchingSetupCollection || recheckingSetup) return;
    recheckingSetup = true; setupConflictFeedback = null; render();
    void mdbase.assess({signal: caller.signal}).then(() => {
      const phase = snapshot()?.phase;
      if (!disposed && phase?.kind === "needs_setup" && phase.collectionId === active.collectionId) inspectSetupPlan(active.collectionId);
    }, () => {
      if (!disposed && setupConflict === active) setupConflictFeedback = "Could not check setup right now. Try again.";
    }).finally(() => {recheckingSetup = false; render();});
  });
  listen(element("switch-setup-collection"), "click", () => {
    if (!mdbase || disposed || restoringSetup || switchingSetupCollection || recheckingSetup) return;
    switchingSetupCollection = true; setupConflictFeedback = null; render();
    void mdbase.chooseAnother({signal: caller.signal}).catch(error => {
      if (disposed) return;
      const described = describeError(error);
      setupConflictFeedback = described && described.key !== "unknown" && described.key !== "internal"
        ? described.message
        : "Could not switch collections right now. Try again.";
    }).finally(() => {
      switchingSetupCollection = false;
      if (!disposed) render();
    });
  });
  listen(element("cancel-setup-conflict"), "click", () => {
    if (disposed || restoringSetup || switchingSetupCollection || recheckingSetup) return;
    setupConflictNotice = null;
    setupConflictFeedback = null;
    if (menu.open) menu.close();
    else render();
  });
  listen(typeChoice, "change", () => {
    type = types.find(item => item.name === typeChoice.value) ?? null;
    if (data && type) {
      preferences.entryTypes = Object.fromEntries(Object.entries({...preferences.entryTypes, [data.connection.id]: type.name}).slice(-64));
      try {transaction(() => drafts.savePreferences({...preferences, folder}));} catch {problem = "Journal could not preserve your entry type preference on this device.";}
    }
    save();
  });
  listen(element("status-button"), "click", event => {if (problem && data) void save(); else openMenu(event.currentTarget as HTMLElement);});
  function applyTheme(): void {
    if (preferences.theme === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.dataset.theme = preferences.theme;
    for (const button of document.querySelectorAll<HTMLElement>("[data-theme-choice]")) button.setAttribute("aria-pressed", String(button.dataset.themeChoice === preferences.theme));
  }
  for (const button of document.querySelectorAll<HTMLElement>("[data-theme-choice]")) listen(button, "click", () => {
    const theme = button.dataset.themeChoice;
    preferences.theme = theme === "light" || theme === "dark" ? theme : "system";
    try {transaction(() => drafts.savePreferences({...preferences, folder}));} catch {problem = "Journal could not preserve your theme preference.";}
    applyTheme(); render();
  });
  for (const name of ["pointermove", "wheel", "touchmove", "focusin"]) listen(document, name, () => document.body.classList.remove("quiet"));
  element("keys").textContent = /Mac|iPhone|iPad/.test(document.defaultView?.navigator.platform ?? "") ? "⌘↩" : "Ctrl+↩";
  applyTheme();
  const unlistenApp = mdbase?.subscribe(() => transaction(changed)) ?? (() => {});
  if (document.defaultView) for (const name of ["online", "offline"]) listen(document.defaultView, name, render);
  listen(element("copy-conflicting-text"), "click", async () => {
    const clipboard = document.defaultView?.navigator.clipboard;
    const id = current.id, epoch = inputEpoch, body = page.value;
    let copied = false;
    if (clipboard) {
      try {await clipboard.writeText(body); copied = true;}
      catch {/* Clipboard access can be denied. Select the text for manual copying. */}
    }
    if (disposed || current.id !== id || inputEpoch !== epoch || page.value !== body) return;
    if (!copied) {page.focus(); page.select();}
    if (current.deletedElsewhere) {
      deletedCopyFeedback = copied ? "Text copied." : "Your text is selected. Copy it before starting a new page.";
    } else {
      problem = copied ? "Text copied. You can now use the saved version." : "Your text is selected. Copy it before using the saved version.";
    }
    render();
  });
  listen(element("use-saved-version"), "click", () => {
    const id = current.id, chosenEpoch = inputEpoch;
    const choose = (current.reviewRequired || data?.snapshot(id)?.state === "conflict") && data ? data.useSavedVersion(id) : drafts.mutate(() => drafts.get(id));
    void choose.then(value => {
      if (disposed || current.id !== id || inputEpoch !== chosenEpoch || !value) return;
      clearCheckpoint();
      input = null;
      current = value; memoryOnly = false; conflicted = false; problem = null;
      renderPage(); save();
    }).catch(error => {problem = error instanceof Error ? error.message : "The saved version could not be opened. Keep your text here."; render();});
  });
  if (document.defaultView) {
    listen(document.defaultView, "storage", event => {
      const key = (event as StorageEvent).key;
      if (key !== null && !key.startsWith("journal.native.note.")) return;
      const before = current, owned = data, source = {body: current.body, revision: displayedRecordRevision};
      render();
      // Only the autosave owner follows durable peer edits, including its
      // previous pages. Other tabs may display text without becoming writers.
      const draft = key === null ? null : drafts.get(key.slice("journal.native.note.".length));
      const record = draft ? owned?.snapshot(draft.id) : null;
      if (owned === data && owned && draft && (draft.id !== current.id || !memoryOnly && !input) && opens?.owns(draft.id) && record && record.body !== draft.body) {
        let baseline = draft.id === before.id ? source : null;
        if (!baseline) {
          // A hidden page still needs the peer edit's old text as its source,
          // never a native revision that advanced while the event was queued.
          try {
            const previous = JSON.parse((event as StorageEvent).oldValue ?? "null");
            if (previous?.id === draft.id && typeof previous.body === "string") baseline = {body: previous.body, revision: null};
          } catch {/* Missing source text leaves the durable draft for review. */}
        }
        if (baseline) void owned.setBody(draft.id, draft.body, baseline).catch(error => {
          if (draft.id === current.id) {conflicted ||= error instanceof DraftConflictError; problem = error instanceof Error ? error.message : "Your original save needs review.";}
          render();
        });
      }
      save();
    });
    listen(document, "visibilitychange", () => {if (document.visibilityState === "hidden") flushInput();});
    listen(document.defaultView, "pagehide", flushInput);
    listen(document.defaultView, "beforeunload", event => {
      if (!flushInput() || memoryOnly || current.reviewRequired) {event.preventDefault(); (event as BeforeUnloadEvent).returnValue = "";}
    });
  }
  renderPage();
  if (mdbase) changed(); else render();
  return {currentDraft: () => input ? {...current, revision: drafts.revision(current.body)} : current, newPage, undoNewPage, dispose() {
    if (disposed) return;
    if (caretFrame !== undefined) document.defaultView?.cancelAnimationFrame(caretFrame);
    disposed = true; caller.abort(); setupConflictController?.abort(); setupConflictController = null; clearUndo(); unlistenApp(); unlistenData?.(); unlistenStatus?.(); unlistenEntries?.(); opens?.dispose(); data?.release();
    panel?.unmount(); switcher?.unmount();
    // No SDK replacement, physical close or borrowed-client shutdown on disposal.
  }};
}
