#!/usr/bin/env node
// A question with three units and a dashboard comparing two and three
// axes. A chart with more measures loses axes even at a phone's width.
// A second question draws two of the units, for a goal to be one's.
import { randomUUID } from "node:crypto";

const base = process.argv[process.argv.indexOf("--base") + 1];
let cookie = "";
async function send(path, body, method = body ? "POST" : "GET") {
  const response = await fetch(`${base}/api/v1/${path}`, {
    method,
    headers: {
      Origin: base,
      "X-Novi-Request": "1",
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  const set = response.headers.getSetCookie();
  if (set.length) cookie = set.map((each) => each.split(";")[0]).join("; ");
  return response.json();
}

await send("auth/sign-in", {
  email: process.env.NOVI_SCREENSHOT_EMAIL,
  password: process.env.NOVI_SCREENSHOT_PASSWORD,
});
const collectionId = (await send("me")).user.personalCollectionId;
const source = (await send("datasources")).datasources.find((one) => one.name === "Sample data");
const rates = ["conversion", "returns", "discount", "churn", "margin"];
const settings = {
  columns: {
    month: { title: "Month" },
    revenue: { title: "Revenue" },
    orders: { title: "Orders" },
    ...Object.fromEntries(
      rates.map((name) => [
        name,
        { title: name[0].toUpperCase() + name.slice(1), display: { format: { number: ".1%" } } },
      ]),
    ),
  },
};
const query = {
  type: "native",
  version: 1,
  datasourceId: source.id,
  language: "sql",
  text: `SELECT 'Jan' AS month, 1200000 AS revenue, 4900 AS orders, 0.032 AS conversion,
              0.08 AS returns, 0.12 AS discount, 0.03 AS churn, 0.284 AS margin
      UNION ALL SELECT 'Feb', 1450000, 3200, 0.025, 0.06, 0.13, 0.02, 0.2
      UNION ALL SELECT 'Mar', 960000, 3700, 0.048, 0.05, 0.14, 0.05, 0.15
      UNION ALL SELECT 'Apr', 1680000, 4000, 0.037, 0.07, 0.11, 0.04, 0.19
      UNION ALL SELECT 'May', 1840000, 5300, 0.041, 0.08, 0.13, 0.03, 0.21
      UNION ALL SELECT 'Jun', 1610000, 4200, 0.058, 0.09, 0.15, 0.01, 0.26`,
  tags: [],
};
const question = await send("questions", {
  name: "Revenue, orders and conversion",
  collectionId,
  query,
  visualization: {
    type: "combo",
    settings: { ...settings, y: ["revenue", "orders", "conversion"] },
  },
});
const two = await send("questions", {
  name: "Revenue and conversion",
  collectionId,
  query,
  visualization: { type: "combo", settings: { ...settings, y: ["revenue", "conversion"] } },
});
const dashboard = await send("dashboards", { name: "Sales by month", collectionId });
function card(title, x, y, w, h, overrides) {
  return {
    id: randomUUID(),
    kind: "question",
    questionId: question.id,
    tabId: null,
    x,
    y,
    w,
    h,
    overrides: {
      title,
      ...(overrides
        ? { visualization: { type: "combo", settings: { ...settings, ...overrides } } }
        : {}),
    },
  };
}
await send(
  `dashboards/${dashboard.id}`,
  {
    revision: dashboard.revision,
    name: dashboard.name,
    description: null,
    parameters: [],
    tabs: [],
    cards: [
      card("Revenue and orders", 0, 0, 12, 7, { y: ["revenue", "orders"] }),
      card(question.name, 12, 0, 12, 7),
      card("Sales", 0, 7, 4, 3),
      card("Rates by month", 4, 7, 9, 5, {
        seriesSettings: {
          orders: { axis: "right" },
          ...Object.fromEntries(rates.map((name) => [name, { axis: "own" }])),
        },
      }),
    ],
  },
  "PUT",
);
console.log(`export AXIS_QUESTION=${question.id}`);
console.log(`export AXIS_DASHBOARD=${dashboard.id}`);
console.log(`export AXIS_GOAL_QUESTION=${two.id}`);
