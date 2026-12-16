import assert from "node:assert/strict";
import test from "node:test";
import { answeredRead } from "./artifact.mjs";

const scripted = (...steps) => {
  const calls = [];
  const pauses = [];
  const transport = async (url, options) => {
    calls.push({ url, options });
    const step = steps.shift();
    if (step instanceof Error) throw step;
    return step;
  };
  return { calls, pauses, transport, pause: async (ms) => void pauses.push(ms) };
};

test("a read with no answer is asked again with a fresh deadline", async () => {
  const s = scripted(new TypeError("fetch failed"), { status: 200 });
  const response = await answeredRead(s.transport, "u", { redirect: "error" }, 1000, s.pause);
  assert.equal(response.status, 200);
  assert.deepEqual(s.pauses, [2000]);
  assert.equal(s.calls[1].options.redirect, "error");
  assert.notEqual(s.calls[0].options.signal, s.calls[1].options.signal);
});

test("any HTTP answer is final", async () => {
  for (const status of [302, 403, 404, 500, 503]) {
    const s = scripted({ status });
    assert.equal((await answeredRead(s.transport, "u", {}, 1000, s.pause)).status, status);
    assert.equal(s.calls.length, 1);
  }
});

test("three unanswered reads still fail", async () => {
  const last = new TypeError("third");
  const s = scripted(new TypeError("first"), new TypeError("second"), last);
  await assert.rejects(answeredRead(s.transport, "u", {}, 1000, s.pause), last);
  assert.deepEqual(s.pauses, [2000, 5000]);
});
