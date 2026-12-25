/**
 * Reads the commands a document gives to copy, as a shell would tell them
 * apart: enough of its grammar for what the documents write (quotes,
 * comments, lines that go on, pipes, substitutions, functions, `if`, `for`,
 * and `while`), not the whole of it.
 */

/** Words that begin or join commands and are none themselves. */
const JOINING = new Set(["if", "then", "elif", "else", "fi", "while", "until", "do", "done"]);
const GROUPING = new Set(["{", "}", "!"]);

/** The commands of a script, each its words without its quotes and what it is given to read or write. */
export function commandsOf(script: string): string[][] {
  const text = script.replace(/\\\n/g, " ");
  const found: string[][] = [];
  let at = 0;

  /** Reads commands until `end`, or to the end of the text. */
  const read = (end: ")" | null) => {
    let words: string[] = [];
    let word = "";
    /** Whether a word has begun: `""` is one of no letters. */
    let begun = false;
    const endWord = () => {
      if (begun) words.push(word);
      word = "";
      begun = false;
    };
    const endCommand = () => {
      endWord();
      while (words[0] !== undefined && (JOINING.has(words[0]) || GROUPING.has(words[0]))) {
        words.shift();
      }
      if (words.length > 0) found.push(words);
      words = [];
    };
    while (at < text.length) {
      const char = text[at] ?? "";
      const next = text[at + 1];
      if (char === "'") {
        const close = text.indexOf("'", at + 1);
        word += text.slice(at + 1, close === -1 ? undefined : close);
        begun = true;
        at = close === -1 ? text.length : close + 1;
      } else if (char === '"') {
        at++;
        begun = true;
        while (at < text.length && text[at] !== '"') {
          if (text[at] === "\\") word += text[at++] ?? "";
          if (text[at] === "$" && text[at + 1] === "(") {
            at += 2;
            read(")");
          } else word += text[at++] ?? "";
        }
        at++;
      } else if (char === "$" && next === "(") {
        at += 2;
        begun = true;
        read(")");
      } else if (char === "$" && next === "{") {
        const close = text.indexOf("}", at);
        word += text.slice(at, close + 1);
        begun = true;
        at = close === -1 ? text.length : close + 1;
      } else if (char === "#" && !begun) {
        while (at < text.length && text[at] !== "\n") at++;
      } else if (char === ")" && end === ")") {
        at++;
        break;
      } else if (char === "(" && next === ")") {
        // A function: what stands in its braces is read as any other commands are.
        word += "()";
        at += 2;
        endWord();
        endCommand();
      } else if (/[\n;|&]/.test(char) && !(char === "&" && /\d?>$/.test(text.slice(0, at)))) {
        endCommand();
        at++;
      } else if (/\s/.test(char)) {
        endWord();
        at++;
      } else {
        word += char === "\\" ? (next ?? "") : char;
        begun = true;
        at += char === "\\" ? 2 : 1;
      }
    }
    endCommand();
  };
  read(null);
  return found;
}

/** A command without the variables set for it alone: `A=1 b c` is `b c`. */
export const withoutSettings = (words: readonly string[]): string[] => {
  const first = words.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word));
  return first === -1 ? [] : words.slice(first);
};
