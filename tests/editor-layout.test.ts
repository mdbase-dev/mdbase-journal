import assert from "node:assert/strict";
import {test} from "node:test";
import {JSDOM} from "jsdom";
import {editorLayout} from "../src/editor-layout.js";

function fixture(intrinsic: boolean) {
  const {window} = new JSDOM('<header><button id="menu-button"></button></header><textarea></textarea><footer><button id="status-button"></button></footer>');
  const {document} = window;
  const page = document.querySelector("textarea")!;
  const frames = new Map<number, FrameRequestCallback>();
  const scrolls: number[][] = [];
  const viewport = {offsetTop: 40, height: 180};
  const controller = new AbortController();
  let nextFrame = 0;
  Object.assign(window, {
    CSS: {supports: () => intrinsic},
    visualViewport: viewport,
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    },
    cancelAnimationFrame: (frame: number) => frames.delete(frame),
    scrollBy: (x: number, y: number) => scrolls.push([x, y]),
  });
  return {window, document, page, frames, scrolls, viewport, controller, layout: editorLayout(page, controller.signal)};
}

test("fallback height clamps at 240px and restores document scroll after measurement", () => {
  const {window, page, layout} = fixture(false);
  const restored: number[][] = [];
  let height = 239;
  Object.assign(window, {scrollX: 12, scrollY: 400, scrollTo: (x: number, y: number) => restored.push([x, y])});
  Object.defineProperty(page, "scrollHeight", {get() {
    assert.equal(page.style.height, "auto");
    Object.assign(window, {scrollY: 120});
    return height;
  }});
  try {
    layout.fit();
    assert.equal(page.style.height, "240px");
    assert.deepEqual(restored, [[12, 400]]);
    height = 241;
    layout.fit();
    assert.equal(page.style.height, "241px");
  } finally {window.close();}
});

test("caret reveal clamps against chrome and viewport and uses the latest selection per frame", () => {
  const {window, document, page, frames, scrolls, viewport, layout, controller} = fixture(true);
  const rect = (top: number, height: number) => new window.DOMRect(0, top, 300, height);
  let caretTop = 0;
  page.style.cssText = "min-height: 240px; line-height: 20px; padding-bottom: 10px";
  // Intrinsic sizing uses the bottom line for a collapsed caret at the end.
  page.value = "End";
  page.getBoundingClientRect = () => rect(caretTop - 270, 300);
  document.querySelector("header")!.getBoundingClientRect = () => rect(0, 50);
  document.querySelector("footer")!.getBoundingClientRect = () => rect(200, 30);
  function flush() {
    assert.equal(frames.size, 1);
    const [id, frame] = [...frames][0]!;
    frames.delete(id);
    frame(0);
  }
  try {
    layout.fit();
    assert.equal(page.style.height, "");
    page.focus();
    for (const [offset, top, expected] of [
      [40, 49, [[0, -1]]], [40, 50, []], [60, 59, [[0, -1]]],
      [40, 172, []], [40, 173, [[0, 1]]], [0, 153, [[0, 1]]],
    ] as const) {
      viewport.offsetTop = offset;
      caretTop = top;
      scrolls.length = 0;
      page.setSelectionRange(0, 1);
      layout.scheduleCaret();
      page.setSelectionRange(3, 3);
      layout.scheduleCaret();
      flush();
      assert.deepEqual(scrolls, expected, `viewport offset ${offset}, caret top ${top}`);
    }
    scrolls.length = 0;
    page.setSelectionRange(0, 3);
    layout.scheduleCaret();
    flush();
    page.blur();
    page.setSelectionRange(3, 3);
    layout.scheduleCaret();
    flush();
    assert.deepEqual(scrolls, []);
    layout.scheduleCaret();
    controller.abort();
    assert.equal(frames.size, 0);
  } finally {window.close();}
});
