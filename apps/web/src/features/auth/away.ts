/**
 * Sends the browser to `url` on another site (a sign-in provider), leaving
 * the app. Only an `http` or `https` address is followed; anything else is
 * refused, and the answer says whether the browser is on its way.
 */
export function goAway(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  window.location.assign(parsed.href);
  return true;
}
