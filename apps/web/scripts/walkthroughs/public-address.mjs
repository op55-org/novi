/**
 * Makes a public link of `input` (what a review confirmed) and gives its id
 * and the token of its address, which the server gives by a request of its
 * own. `send` asks the API as an administrator.
 */
export async function madeLink(send, input) {
  const { id } = await send("public-links", input);
  const { token } = await send(`public-links/${id}/address`);
  return { id, token };
}
