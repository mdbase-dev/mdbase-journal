// Offline SDK intake of this checkout: the committed receipt, the frozen lock
// and the installed SDK, and for a unified release every consumed member.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sdkIntake } from "../scripts/publisher/originals.mjs";
import { legacySigner, unifiedMembers, unifiedSigner } from "../scripts/publisher/sdk-signer.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

test("the committed production SDK, its signer's members and the installed packages agree", async () => {
  const { pin, signer, members } = await sdkIntake(root);
  assert.ok([legacySigner, unifiedSigner].includes(signer));
  if (signer === unifiedSigner) assert.deepEqual(Object.keys(members).sort(), [...unifiedMembers].sort());
  else assert.deepEqual(members, {});
  assert.equal(pin.environment, "production");
});
