import {createApplicationFixture, createTestMdbase} from "@mdbase-dev/sdk/testing";
import {JournalDrafts} from "../../src/drafts.js";
import {JOURNAL_CONTRACT} from "../../src/journal-data.js";
import {mountJournal} from "../../src/view.js";
import {metadataOnlyReceipts} from "./journal-receipts.js";

async function createBackend() {
  const app = await createTestMdbase({collections: [{name: "Writing", role: "owner", contracts: [{
    id: JOURNAL_CONTRACT.id, version: JOURNAL_CONTRACT.version, contractDigest: JOURNAL_CONTRACT.digest,
    type: "journal-entry", fields: {created: "created"},
  }]}]});
  const {fixture} = app, replica = fixture.replica(), reader = fixture.client();
  const original = app.connection(reader.collection)!;
  const initialSnapshot = app.getSnapshot();
  let opening: Promise<void> | undefined;
  let resume: (() => void) | undefined;
  let waiting = false;
  return {
    holdOpen() {opening = new Promise<void>(resolve => {resume = resolve;});},
    waitingForOpen() {return waiting;},
    releaseOpen() {resume?.(); opening = undefined;},
    async connect() {
      const records = await replica.client();
      const sessions = records.records;
      Object.defineProperty(records, "records", {value: {...sessions, open: async (...args: Parameters<typeof sessions.open>) => {
        const lease = await sessions.open(...args);
        if (opening) {waiting = true; await opening; waiting = false;}
        return lease;
      }}});
      metadataOnlyReceipts(records, {maxWaitMs: 200});
      const {mdbase, controls} = createApplicationFixture({declaration: fixture.controls.declaration,
        initialSnapshot, connections: [{...original, records, files: records.files}]});
      // The application fixture derives sync only when its snapshot changes.
      const unlisten = records.onStatus(() => controls.publishSnapshot(initialSnapshot));
      return {mdbase, close() {unlisten(); controls.close(); records.close();}};
    },
    offline() {replica.setOnline(false);},
    reconnect() {replica.setOnline(true); replica.confirmAll();},
    editElsewhere(id: string, body: string) {replica.editElsewhere(id, {body});},
    async read(id: string) {
      const record = await reader.get(id, {include: {body: true}});
      return {body: record.body, state: record.state.state};
    },
  };
}

declare global {
  interface Window {
    journalBackend: Awaited<ReturnType<typeof createBackend>>;
    recoveryShows: number;
    journalMounted: boolean;
  }
}

if (location.pathname === "/fixture") {
  window.journalBackend = await createBackend();
} else {
  const banner = document.getElementById("draft-conflict")!;
  window.recoveryShows = 0;
  new MutationObserver(changes => {
    // oldValue also catches a show and hide in the same microtask.
    if (!banner.hidden || changes.some(change => change.oldValue === null)) window.recoveryShows++;
  }).observe(banner, {attributes: true, attributeFilter: ["hidden"], attributeOldValue: true});
  const connection = await (window.opener as Window).journalBackend.connect();
  const drafts = new JournalDrafts(localStorage, undefined, operation => navigator.locks.request("journal.native.drafts", operation));
  const view = await drafts.mutate(() => mountJournal(document, drafts, connection.mdbase));
  addEventListener("pagehide", event => {if (!event.persisted) {view.dispose(); connection.close();}});
  window.journalMounted = true;
}
