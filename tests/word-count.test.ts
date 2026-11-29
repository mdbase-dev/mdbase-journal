import assert from "node:assert/strict";
import {test} from "node:test";
import {wordCounter} from "../src/word-count.js";

const reference = new Intl.Segmenter(undefined, {granularity: "word"});
const expected = (text: string) => Array.from(reference.segment(text)).filter(part => part.isWordLike).length;

test("the word counter uses Unicode word boundaries in raw Markdown", () => {
  const count = wordCounter();
  const cases = [
    ["", 0], [" \t\r\n", 0], ["One?! Two, 3.", 3],
    ["Cafe\u0301 and café", 3], ["שלום world مرحبا", 3],
    ["👩🏽‍🌾 🇦🇺 🧑‍🧑‍🧒", 0], ["# **hello** _world_", 2],
    ["```js\r\nlet x = 3;\r\n```", 4],
    ["[example](https://example.com/a?b=2#tag)", 7],
  ] as const;
  for (const [source, words] of cases) assert.equal(count(source), words, JSON.stringify(source));
  for (const source of ["今日は mixed 中文 한국어", "字👩🏽‍🌾Cafe\u0301", "日本語\r\nالعَرَبِيَّة", "한글 🇦🇺 שלום"]) {
    assert.equal(count(source), expected(source), source);
  }
});

test("seeded word-boundary sequences agree with the Unicode reference", () => {
  const count = wordCounter();
  const tokens = ["a", "42", "Z9", "word", "1,200", "e.g", "Cafe\u0301", "日本語", "مرحبا", "🇦🇺"];
  const separators = ["", " ", "\t", "\r\n", ",", ".", "?", "!", "...", " ", "—", "_", "`"];
  let seed = 0x4a4f5552;
  function pick<T>(values: readonly T[]): T {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[(seed >>> 16) % values.length]!;
  }
  for (let sample = 0; sample < 256; sample++) {
    const alphabet = sample % 2 ? tokens : tokens.slice(0, 6);
    const boundaries = sample % 2 ? separators : separators.slice(0, 9);
    const source = Array.from({length: 2 + sample % 12}, () => pick(alphabet) + pick(boundaries)).join("");
    assert.equal(count(source), expected(source), `sample ${sample} ${JSON.stringify(source)}`);
  }
});
