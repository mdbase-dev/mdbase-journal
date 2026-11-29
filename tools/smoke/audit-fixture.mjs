import {createTestMdbase} from "@mdbase-dev/sdk/testing";
import {JournalDrafts} from "../../src/drafts.ts";
import {JOURNAL_CONTRACT} from "../../src/journal-data.ts";
import {mountJournal} from "../../src/view.ts";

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

export async function start(size, recovery = false) {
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
  await client.settle(client.create({id: pastId, path: original.path, type, frontmatter: original.frontmatter, body: largeBody}));
  let historyReads = 0;
  client.pages = async function* () {
    for (let i = 0; i < size; i += 500) yield {complete: true, records: records.slice(i, i + 500)};
    historyReads++;
  };
  const drafts = new JournalDrafts(localStorage, undefined, op => navigator.locks.request("journal.native.drafts", op));
  if (recovery) await drafts.mutate(() => drafts.put({...drafts.blank(client.collection), body: "Keep my local changes",
    path: original.path, recordId: pastId, savedBody: largeBody, reviewRequired: true}));
  await drafts.mutate(() => mountJournal(document, drafts, mdbase));
  await until(() => historyReads > 0);
}
