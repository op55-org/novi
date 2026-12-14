// Two people edit a question. Once the edits are saved the second person has view alone.
const base = process.argv[process.argv.indexOf("--base") + 1];
const root = "00000000-0000-7000-8000-000000000010";
const everyone = "00000000-0000-7000-8000-000000000001";
const reader = { email: "jo.history@example.com", password: "history-walkthrough" };

function client() {
  let cookie = "";
  return async (method, path, body) => {
    const response = await fetch(`${base}/api/v1/${path}`, {
      method,
      headers: {
        "X-Novi-Request": "1",
        Origin: base,
        "Content-Type": "application/json",
        Cookie: cookie,
      },
      body: JSON.stringify(body),
    });
    const set = response.headers.getSetCookie();
    if (set.length) cookie = set.map((line) => line.split(";")[0]).join("; ");
    const data = await response.json();
    if (!response.ok) throw new Error(`${method} ${path} ${JSON.stringify(data)}`);
    return data;
  };
}
const admin = client();
await admin("POST", "auth/sign-in", {
  email: process.env.NOVI_SCREENSHOT_EMAIL,
  password: process.env.NOVI_SCREENSHOT_PASSWORD,
});
// The people walkthrough gives Everyone only view access to the sample data.
const groupName = "History readers";
const group =
  (await admin("GET", "groups")).groups.find((g) => g.name === groupName) ??
  (await admin("POST", "groups", { name: groupName }));
if (
  !(await admin("GET", `users?q=${encodeURIComponent(reader.email)}`)).users.some(
    (user) => user.email === reader.email,
  )
) {
  const made = await admin("POST", "users", {
    name: "Jo Patel",
    email: reader.email,
    groupIds: [group.id],
  });
  const token = new URL(made.invitation.url).hash.slice("#token=".length);
  await client()("POST", "auth/link/complete", { token, password: reader.password });
}
const colleague = client();
await colleague("POST", "auth/sign-in", reader);
const { id: collectionId } = await admin("POST", "collections", {
  name: `History ${crypto.randomUUID().slice(0, 6)}`,
  parentId: root,
});
async function grant(level) {
  const { revision, grants } = await admin("GET", "permissions/content");
  await admin("PUT", "permissions/content", {
    revision,
    grants: [
      ...grants.filter((grant) => grant.collectionId !== collectionId),
      { groupId: everyone, collectionId, level },
    ],
  });
}
await grant("edit");
const source = (await admin("GET", "datasources")).datasources.find(
  (row) => row.name === "Sample data",
);
const { tables } = await admin("GET", `datasources/${source.id}/table-list?limit=100`);
const orders = tables.find((table) => table.name === "orders");
const dataPath = `permissions/data/${source.id}`;
const data = await admin("GET", dataPath);
await admin("PUT", dataPath, {
  revision: data.revision,
  grants: [
    ...data.grants.filter((grant) => grant.groupId !== group.id),
    {
      groupId: group.id,
      datasourceId: source.id,
      scope: { kind: "table", tableId: orders.id },
      level: "query",
    },
  ],
});
const stage = {
  breakouts: [{ name: "status", expr: { type: "column", name: "status" } }],
  aggregations: [{ name: "count", expr: { type: "call", fn: "count", args: [] } }],
};
const query = {
  version: 1,
  type: "structured",
  datasourceId: source.id,
  source: { type: "table", schema: null, table: "orders" },
  stages: [stage],
};
const { id } = await admin("POST", "questions", {
  collectionId,
  name: "Orders by status",
  query,
  visualization: { type: "bar", settings: {} },
});
const path = `questions/${id}`;
await colleague("PATCH", path, {
  revision: 1,
  query: {
    ...query,
    stages: [
      {
        ...stage,
        filters: [
          {
            type: "call",
            fn: ">",
            args: [
              { type: "column", name: "total" },
              { type: "literal", value: 50 },
            ],
          },
        ],
      },
    ],
  },
});
await admin("PATCH", path, { revision: 2, visualization: { type: "table", settings: {} } });
await colleague("PATCH", path, { revision: 3, name: "Orders over $50" });
const { id: dashboard } = await admin("POST", "dashboards", {
  collectionId,
  name: "Order overview",
});
const card = {
  id: crypto.randomUUID(),
  kind: "question",
  questionId: id,
  x: 0,
  y: 0,
  w: 15,
  h: 8,
  tabId: null,
  wiring: [
    {
      parameterId: "amount",
      target: { type: "column", stage: 0, column: { type: "column", name: "total" } },
    },
  ],
};
const own = {
  id: crypto.randomUUID(),
  name: "All orders",
  description: null,
  query: { ...query, stages: [{ aggregations: stage.aggregations }] },
  visualization: { type: "number", settings: {} },
};
const second = { ...card, id: crypto.randomUUID(), questionId: own.id, x: 15, w: 9 };
const filter = {
  id: "amount",
  slug: "amount",
  name: "Order total",
  type: "number",
  operator: "greater-than",
  default: 50,
};
const doc = {
  name: "Order overview",
  description: null,
  tabs: [],
  revision: 1,
  cards: [card, second],
  questions: [own],
  parameters: [filter],
};
await admin("PUT", `dashboards/${dashboard}`, doc);
await admin("PUT", `dashboards/${dashboard}`, {
  ...doc,
  revision: 2,
  cards: [card],
  questions: [],
  parameters: [{ ...filter, default: 100 }],
});
await grant("view");
console.log(`export HISTORY_QUESTION=${id}
export HISTORY_BOARD=${dashboard}
export HISTORY_VIEWER=${reader.email}::${reader.password}`);
