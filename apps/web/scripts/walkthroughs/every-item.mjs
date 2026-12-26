/**
 * Everything a collection holds, read a part at a time: a preparation that
 * runs late finds more than one part. `read` answers a `GET` of a path of
 * the API with its JSON.
 */
export async function everyItem(read, collectionId) {
  const items = [];
  let cursor = null;
  do {
    const query = new URLSearchParams({ limit: "100", ...(cursor === null ? {} : { cursor }) });
    const part = await read(`/api/v1/collections/${collectionId}/items?${query}`);
    items.push(...part.items);
    cursor = part.nextCursor;
  } while (cursor !== null);
  return items;
}
