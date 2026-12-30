/**
 * Makes a public link of `input` (what a review confirmed) and gives its id,
 * its reference, and the token of its address, which the server gives by a
 * request of its own. `send` asks the API as an administrator.
 */
export async function madeLink(send, input) {
  const made = await send("public-links", input);
  return { ...made, ...(await send(`public-links/${made.id}/address`, {})) };
}
