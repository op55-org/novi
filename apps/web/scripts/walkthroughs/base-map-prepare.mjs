// A shared map in two sizes, the smaller the least the editor allows.
// The viewer opens the shared link without the administrator's session.
import { randomUUID } from "node:crypto";

const base = process.argv[process.argv.indexOf("--base") + 1];
let cookie = "";
async function api(method, path, body) {
  const response = await fetch(`${base}/api/v1/${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Origin: base,
      "X-Novi-Request": "1",
      Cookie: cookie,
    },
    body: JSON.stringify(body),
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
const question = await api("POST", "questions", {
  name: "Shops by the bay",
  collectionId,
  query: {
    type: "native",
    version: 1,
    datasourceId: sample.id,
    language: "sql",
    tags: [],
    text: "SELECT 'Kotor' AS city, 42.425 AS latitude, 18.771 AS longitude UNION ALL SELECT 'Budva', 42.291, 18.84 UNION ALL SELECT 'Herceg Novi', 42.453, 18.531",
  },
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
