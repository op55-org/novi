/**
 * Values in the page's address are JSON where they read as JSON (the
 * router's way), with one difference: a number a double would change is
 * kept as the text it was written as. `?id=9007199254740993` and
 * `?amount=0.12345678901234567891` reach the page as those digits, not as
 * the nearest double, so a filter's value in a shared link stays exact.
 */
export function parseExactJson(text: string): unknown {
  return JSON.parse(quoteInexactNumbers(text));
}

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;

/** JSON text with every number a double would not give back digit for digit turned into a string. */
function quoteInexactNumbers(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index] ?? "";
    if (char === '"') {
      // A string, escapes and all, as it is.
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      out += text.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    const number =
      char === "-" || (char >= "0" && char <= "9") ? NUMBER.exec(text.slice(index)) : null;
    if (number) {
      const digits = number[0];
      out += String(Number(digits)) === digits ? digits : JSON.stringify(digits);
      index += digits.length;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}
