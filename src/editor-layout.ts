export function editorLayout(page: HTMLTextAreaElement, signal: AbortSignal) {
  const document = page.ownerDocument;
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
    const top = Math.max(viewport.offsetTop, document.getElementById("menu-button")!.closest("header")!.getBoundingClientRect().bottom);
    const bottom = Math.min(viewport.offsetTop + viewport.height, document.getElementById("status-button")!.closest("footer")!.getBoundingClientRect().top) - 8;
    if (caretTop + line > bottom) view.scrollBy(0, caretTop + line - bottom);
    else if (caretTop < top) view.scrollBy(0, caretTop - top);
  }
  let caretFrame: number | undefined;
  function scheduleCaret(): void {
    const view = document.defaultView;
    if (!view?.requestAnimationFrame || caretFrame !== undefined) return;
    caretFrame = view.requestAnimationFrame(() => {
      caretFrame = undefined;
      if (!signal.aborted) revealCaret();
    });
  }
  signal.addEventListener("abort", () => {
    if (caretFrame !== undefined) document.defaultView?.cancelAnimationFrame(caretFrame);
  }, {once: true});
  return {fit, scheduleCaret};
}
