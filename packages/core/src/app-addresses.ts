/**
 * The addresses an app that connects by signing in may be sent back to.
 * What is sent there can be traded for a token, so an address is `https`,
 * or on the person's own computer, where nothing leaves it (OAuth 2.1,
 * 2.3.1; the Model Context Protocol's authorization, "Communication
 * Security"). An address of an app's own scheme (`cursor://…`) is neither:
 * any program on the computer may claim it.
 */

/** The longest address to be sent back to that is taken. */
export const MAX_REDIRECT_ADDRESS = 1_000;

/** The most addresses one app may name. */
export const MAX_REDIRECT_ADDRESSES = 20;

/** An `http` address of the person's own computer, in its parts: host, port, and the rest. */
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost)(?::(\d{1,5}))?((?:[/?].*)?)$/;

/** Whether an address is on the computer the browser runs on. */
export function isThisComputer(address: string): boolean {
  return LOOPBACK.test(address);
}

/**
 * Why `address` cannot be one an app is sent back to, or null when it can.
 * Judged as it is written, which is also how it is compared and sent to.
 */
export function redirectAddressProblem(address: string): string | null {
  if (address.length > MAX_REDIRECT_ADDRESS) {
    return `An address can be at most ${MAX_REDIRECT_ADDRESS} characters.`;
  }
  // One spelling for every reader: a blank, a backslash, or a letter a browser rewrites is refused.
  if (!/^[!-~]+$/.test(address) || address.includes("\\")) {
    return "An address holds no blanks, backslashes, or letters outside ASCII.";
  }
  const whole = "Enter a whole address, such as https://app.example.com/callback.";
  // A parser would take the path's first name for the host.
  if (/^https?:\/\/[/?#]/.test(address)) return whole;
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return whole;
  }
  if (!address.startsWith("https://") && !isThisComputer(address)) {
    return "An address starts with https://, or is on the person's own computer: http://127.0.0.1, http://[::1], or http://localhost.";
  }
  if (url.username !== "" || url.password !== "" || /^https?:\/\/[^/?#]*@/.test(address)) {
    return "An address holds no user name or password.";
  }
  if (address.includes("#")) return "An address holds no fragment (#).";
  return null;
}

/**
 * Whether `asked` is the address `known`: the same text, character for
 * character. On the person's own computer the port alone may differ, since
 * an app there listens on whichever is free (RFC 8252, 7.3).
 */
export function sameRedirectAddress(known: string, asked: string): boolean {
  if (redirectAddressProblem(asked) !== null) return false;
  if (known === asked) return true;
  const one = LOOPBACK.exec(known);
  const other = LOOPBACK.exec(asked);
  return one !== null && other !== null && one[1] === other[1] && one[3] === other[3];
}
