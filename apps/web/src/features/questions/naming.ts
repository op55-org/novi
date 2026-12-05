/**
 * The sentence's words as one line, as a new question is named by default:
 * "Sum of Total from Orders by Created at: Month". Commas keep to the
 * word before them.
 */
export function sentenceText(parts: readonly { text: string }[]): string {
  return parts
    .map((part) => part.text)
    .reduce(
      (text, words) =>
        text === "" ? words : /^[,.]/.test(words) ? `${text}${words}` : `${text} ${words}`,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
}
