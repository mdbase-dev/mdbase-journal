import assert from "node:assert/strict";
import {test} from "node:test";
import {JournalDrafts} from "../src/drafts.js";
import {JournalData, journalEntryTypes} from "../src/journal-data.js";
import {applicationFixture, catalog, memoryStorage} from "./support.js";

test("Journal saves Markdown byte-for-byte and keeps the offset date in native frontmatter", {timeout: 5000}, async () => {
  const h = await applicationFixture();
  const drafts = new JournalDrafts(memoryStorage());
  const data = new JournalData(h.connection, drafts);
  const created = "2024-02-29T23:59:59.999+05:45";
  const originals = [
    "\uFEFF---\r\ntitle: [unclosed\r\n---\r\n# Café: \"雪\" & [notes]\r\n",
    "---\n# Heading with a colon: one\n\n```yaml\nunclosed: [\n```\n",
  ];
  try {
    const type = journalEntryTypes(catalog())[0]!;
    const envelope = `---\n${type.createdField}: "${created}"\n---\n`;
    for (const [index, body] of originals.entries()) {
      const draft = drafts.put({
        ...drafts.blank(h.connection.id, new Date(created)),
        created,
        path: `journal/${index}-Café #1 & 雪.md`,
        body,
      });
      const lease = await data.open(draft.id, type);
      const id = lease.session.getSnapshot().record.id;
      const saved = await h.records.get(id, {include: {body: true, document: true}});
      assert.deepEqual(Buffer.from(saved.body!), Buffer.from(body));
      assert.equal(saved.document, envelope + body);
      assert.equal(saved.frontmatter[type.createdField], created);
      assert.equal(saved.frontmatter["title"], undefined);
      assert.equal(saved.path, draft.path);

      await data.setBody(draft.id, "");
      await data.flush(draft.id);
      const emptied = await h.records.get(id, {include: {body: true, document: true}});
      assert.equal(emptied.body, "");
      assert.equal(emptied.document, envelope);
      assert.equal(emptied.frontmatter[type.createdField], created);
      data.close(draft.id);
    }
    const entries = await data.entries([type]);
    assert.equal(entries.length, originals.length);
    for (const entry of entries) assert.equal(entry.createdMs, Date.parse(created));
  } finally {data.release(); await h.fixture.close();}
});
