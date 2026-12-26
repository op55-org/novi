// A shared map in two sizes, the smaller the least the editor allows.
// The viewer opens the shared link without the administrator's session.
import { randomUUID } from "node:crypto";
import { checkMaps } from "./base-map-checks.mjs";

const base = process.argv[process.argv.indexOf("--base") + 1];
let cookie = "";
async function api(method, path, body) {
  const response = await fetch(`${base}/api/v1/${path}`, {
    method,
    headers: {
      "Content-Type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json",
      Origin: base,
      "X-Novi-Request": "1",
      Cookie: cookie,
    },
    body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`${path}: ${JSON.stringify(json)}`);
  if (path === "auth/sign-in")
    cookie = response.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .join("; ");
  return json;
}

await api("POST", "auth/sign-in", {
  email: process.env.NOVI_SCREENSHOT_EMAIL,
  password: process.env.NOVI_SCREENSHOT_PASSWORD,
});
const collectionId = "00000000-0000-7000-8000-000000000010";
const sample = (await api("GET", "datasources")).datasources.find(
  (source) => source.name === "Sample data",
);
const mapped = (name, query) =>
  api("POST", "questions", {
    name,
    collectionId,
    query,
    visualization: {
      type: "map",
      settings: {
        latitude: "latitude",
        longitude: "longitude",
        name: "city",
        size: null,
        legend: "none",
      },
    },
  });
function places(name, text) {
  return mapped(name, {
    type: "native",
    version: 1,
    datasourceId: sample.id,
    language: "sql",
    tags: [],
    text,
  });
}

/** A table of a CSV, uploaded as a person's file is, once it can be asked. */
async function uploaded(name, csv) {
  const file = Buffer.from(csv);
  const { id } = await api("POST", "uploads", { fileName: `${name}.csv`, size: file.length });
  await api("PUT", `uploads/${id}/parts/0`, file);
  await api("POST", `uploads/${id}/finish`);
  const { token } = await api("POST", `uploads/${id}/preview`, { header: true });
  await api("POST", `uploads/${id}/confirm`, { token, name });
  for (let tries = 0; tries < 300; tries++) {
    const status = await api("GET", `uploads/${id}`);
    if (status.stage === "failed") throw new Error(`${name}: ${status.error}`);
    if (status.table) return status.table;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`${name} was not read in 30 seconds`);
}
const question = await places(
  "Shops by the bay",
  "SELECT 'Kotor' AS city, 42.425 AS latitude, 18.771 AS longitude UNION ALL SELECT 'Budva', 42.291, 18.84 UNION ALL SELECT 'Herceg Novi', 42.453, 18.531",
);
const cluster = await places(
  "Nearby shops",
  "SELECT 'A' AS city, 42.44 AS latitude, 18.54 AS longitude UNION ALL SELECT 'B', 42.441, 18.542 UNION ALL SELECT 'C', 42.442, 18.545",
);
const pole = await places(
  "Far north",
  "SELECT 'A' AS city, 78 AS latitude, 10 AS longitude UNION ALL SELECT 'B', 81, 10",
);
const single = await places(
  "One shop",
  "SELECT 'A' AS city, 42.44 AS latitude, 18.54 AS longitude",
);
const dashboard = await api("POST", "dashboards", { name: "Shop locations", collectionId });
function card(title, x, w, h) {
  return {
    id: randomUUID(),
    tabId: null,
    kind: "question",
    questionId: question.id,
    x,
    y: 0,
    w,
    h,
    overrides: { title },
  };
}
await api("PUT", `dashboards/${dashboard.id}`, {
  name: dashboard.name,
  revision: dashboard.revision,
  description: null,
  parameters: [],
  tabs: [],
  cards: [
    card("Shops", 0, 16, 9),
    card("Bay", 16, 4, 3),
    { ...card("Further south", 0, 10, 5), y: 15 },
    {
      id: randomUUID(),
      kind: "heading",
      tabId: null,
      x: 0,
      y: 20,
      w: 12,
      h: 1,
      text: "End of the dashboard",
    },
  ],
});
const smallCard = { ...card("Small", 0, 4, 3), questionId: single.id };
const tests = await api("POST", "dashboards", { name: "Map sizes", collectionId });
const expanded = { ...card("North", 0, 24, 12), questionId: pole.id, y: 14 };
await api("PUT", `dashboards/${tests.id}`, {
  name: tests.name,
  revision: tests.revision,
  description: null,
  parameters: [],
  tabs: [],
  cards: [smallCard, card("Large", 4, 20, 12), expanded],
});
// Only the first map asks for tiles. The polar maps leave enough room
// to scroll it completely out of view even when cards stack on a phone.
const scrolling = await api("POST", "dashboards", { name: "Coastlines", collectionId });
await api("PUT", `dashboards/${scrolling.id}`, {
  name: scrolling.name,
  revision: scrolling.revision,
  description: null,
  parameters: [],
  tabs: [],
  cards: [
    card("Bay", 0, 24, 12),
    ...[1, 2, 3].map((i) => ({ ...card(`North ${i}`, 0, 24, 12), y: i * 12, questionId: pole.id })),
  ],
});
// A question of a table, whose places lead to their rows when clicked, on a
// dashboard with room to scroll. Madrid is first, as the walkthrough taps it.
const cities = await uploaded(
  "cities",
  "city,latitude,longitude\nMadrid,40.4168,-3.7038\nVigo,42.2328,-8.7226\nBarcelona,41.3851,2.1734\nMalaga,36.7213,-4.4214\nGijon,43.5322,-5.6611\n",
);
const spain = await mapped("Cities of Spain", {
  type: "structured",
  version: 1,
  datasourceId: cities.source,
  source: { type: "table", schema: null, table: cities.name },
  stages: [{}],
});
const touched = await api("POST", "dashboards", { name: "Spain", collectionId });
await api("PUT", `dashboards/${touched.id}`, {
  name: touched.name,
  revision: touched.revision,
  description: null,
  parameters: [],
  tabs: [],
  cards: [
    { ...card("Cities", 0, 24, 12), questionId: spain.id },
    ...[1, 2].map((i) => ({ ...card(`North ${i}`, 0, 24, 12), y: i * 12, questionId: pole.id })),
  ],
});
await checkMaps({
  scrolling,
  touched,
  base,
  api,
  cookie,
  places,
  cluster,
  pole,
  single,
  dashboard: tests,
  smallCard,
  expanded,
});

// A saved native question needs view access to the whole data source.
// Everyone can have a table exception. Keep the other groups' grants.
const { id: groupId } = await api("POST", "groups", { name: "Map readers" });
const path = `permissions/data/${sample.id}`;
const held = await api("GET", path);
await api("PUT", path, {
  revision: held.revision,
  grants: [
    ...held.grants,
    { groupId, datasourceId: sample.id, scope: { kind: "source" }, level: "view" },
  ],
});

const email = "map-reader@example.com";
const password = "walkthrough-map-reader";
const added = await api("POST", "users", { name: "Map Reader", email, groupIds: [groupId] });
cookie = "";
await api("POST", "auth/link/complete", {
  token: new URL(added.invitation.url).hash.slice("#token=".length),
  password,
});
console.log(`export MAP_VIEWER=${email}`);
console.log(`export MAP_PASSWORD=${password}`);
console.log(`export MAP_QUESTION=${question.id}`);
console.log(`export MAP_DASHBOARD=${dashboard.id}`);
