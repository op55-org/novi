/**
 * The sentence's words as one line, as a new question is named by default:
 * "Sum of Total from Orders by Created at: Month". A part whose words
 * follow the period shown has others for a name (`SentencePart.name`):
 * "Sum of Total from Orders by Created at". Commas keep to the word
 * before them.
 */
export function sentenceText(
  parts: readonly { text: string; name?: string | undefined }[],
): string {
  return parts
    .map((part) => part.name ?? part.text)
    .reduce(
      (text, words) =>
        text === "" ? words : /^[,.]/.test(words) ? `${text}${words}` : `${text} ${words}`,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
}
