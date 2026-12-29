import { useEffect, useState } from "react";

/**
 * Whether a search asks for the words in its field yet: once typing has
 * rested for `restMs`, or at once where it had rested before this change
 * with the words before `answered`. A single letter always waits: it begins
 * a word, and finds the most. So a word costs at most one request more for
 * each rest in it, and a slow or failing server is asked only at rests.
 */
export function useTyping(words: string, answered: (words: string) => boolean, restMs: number) {
  const [typing, setTyping] = useState({ words: "", asked: true, rested: true });
  let now = typing;
  if (words !== typing.words) {
    const asked = typing.rested && words.length !== 1 && answered(typing.words);
    now = { words, asked, rested: false };
    setTyping(now);
  }
  useEffect(() => {
    if (now.rested) return;
    const rest = () => setTyping((typed) => ({ ...typed, asked: true, rested: true }));
    const timer = setTimeout(rest, restMs);
    return () => clearTimeout(timer);
  }, [words, now.rested, restMs]);
  return now.asked;
}
