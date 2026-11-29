export function wordCounter() {
  let segmenter: Intl.Segmenter | undefined;
  return function countWords(text: string): number {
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
  };
}
