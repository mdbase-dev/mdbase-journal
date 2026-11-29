import assert from "node:assert/strict";
import {test} from "node:test";
import {assertGreenSource} from "./refs.mjs";

const source = "a".repeat(40);
for (const seed of [17, 101, 31337]) {
  test(`CI admission follows the latest matching run attempt regardless of response order (seed ${seed})`, async () => {
    let state = seed;
    for (const latest of ["success", "failure", "in_progress"]) {
      const base = {id: 20, run_attempt: 2, head_sha: source, head_branch: "main", event: "push",
        path: ".github/workflows/ci.yml", status: "completed", conclusion: "success"};
      const runs = [
        {...base, id: 19, run_attempt: 9, conclusion: "failure"},
        {...base, run_attempt: 1, conclusion: latest === "success" ? "failure" : "success"},
        {...base, status: latest === "in_progress" ? latest : "completed", conclusion: latest === "in_progress" ? null : latest},
        {...base, id: 21, event: "pull_request", conclusion: "failure"},
      ];
      for (let i = runs.length - 1; i > 0; i--) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        const j = state % (i + 1);
        [runs[i], runs[j]] = [runs[j], runs[i]];
      }
      const result = assertGreenSource(source, {fetchImpl: async () => Response.json({workflow_runs: runs})});
      if (latest === "success") await result;
      else await assert.rejects(result, /exact-source-ci-required/);
    }
  });
}
