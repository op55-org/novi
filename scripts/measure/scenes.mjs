// What `pnpm measure` walks: each scene a wait a person has. A scene in
// the browser either opens an address in a new browser (`open`) or gets
// somewhere first (`before`, not measured) and then does one thing
// (`act`). Its `marks` run in the page (scripts/measure/page.js), in
// order: `content`, the first sign of what was asked for; `usable`, when
// the next thing can be done; `answer`, when what was asked for is shown.
// Where a scene opens an address, `content` is the browser's own first
// contentful paint. `after`, where there is one, puts back what `before`
// changed in the installation. `part` finds what the screen is made of, whose renders
// are counted. A scene without a browser measures itself (`measure`).
import { DEFAULT_CACHE_TTL_SECONDS } from "../../packages/core/src/index.ts";
import { LEDGER } from "./data.mjs";
import { serverCounts, until } from "./walker.mjs";

const element = (role, name) => (page) => page.getByRole(role, { name });
const search = element("combobox", "Search tables and saved questions");

/** Waits until `page` shows an answer to what it asks. */
const answered = (page) => until(page, 'window.__measure.drawn(document.querySelector("main"))');
/** Waits until every card of a dashboard in the window shows its answer. */
const cardsAnswered = (page) =>
  until(
    page,
    "window.__measure.cards().length >= 6 && window.__measure.cards().every((card) => window.__measure.drawn(card))",
  );

/** Opens the builder on the ledger's table that holds rows, through its search, as a person does. */
async function openLedger({ page }) {
  await page.goto("/question/new");
  await search(page).fill(LEDGER.name);
  await page.getByRole("option", { name: "Ledger 1001" }).click();
  await answered(page);
}

/** Groups the open question by its account and counts its rows. */
async function groupByAccount(given) {
  await openLedger(given);
  const { page } = given;
  await page.getByRole("button", { name: "Add a measure" }).click();
  await page.getByRole("option", { name: "Count of rows" }).click();
  await page.locator(".viz-tile").waitFor();
  await page.getByRole("button", { name: "Add a grouping" }).click();
  await page.getByRole("option", { name: "Account ID" }).first().waitFor();
}

/** Has the results of `source` kept for `seconds`; null for not at all, as the installation has it. */
async function keepResults(admin, source, seconds) {
  const { revision } = await admin("GET", `datasources/${source}`);
  await admin("PATCH", `datasources/${source}`, { revision, cacheTtlSeconds: seconds });
}

const dashboard = (engine, said) => {
  const address = ({ dashboards }) => `/dashboard/${dashboards[engine]}`;
  const shown = {
    content: () => document.querySelector(".dash__name") !== null,
    usable: () => document.querySelectorAll(".dash-filter").length === 4,
    answer: () =>
      window.__measure.cards().length >= 6 &&
      window.__measure.cards().every((card) => window.__measure.drawn(card)),
  };
  const again = {
    as: "mia",
    async before({ page, installation, settled }) {
      await page.goto(address(installation));
      await cardsAnswered(page);
      await settled();
      await page.getByRole("link", { name: "Our analytics" }).first().click();
      await page.getByRole("link", { name: `Shop overview, ${said}` }).waitFor();
    },
    act: ({ page }) => page.getByRole("link", { name: `Shop overview, ${said}` }).click(),
    marks: shown,
    part: ".dash-card",
  };
  const source = ({ installation }) => installation.sources[engine];
  return [
    {
      name: `dashboard-${engine}`,
      says: `A dashboard of 24 cards and 4 filters on ${engine === "duckdb" ? "DuckDB" : said}, opened in a new browser by someone a row policy limits`,
      as: "mia",
      open: address,
      marks: shown,
      part: ".dash-card",
    },
    {
      ...again,
      name: `dashboard-again-${engine}`,
      says: "The same dashboard, gone back to from its collection",
    },
    // On one engine: what is kept is read from Novi, whatever the source is.
    ...(engine === "postgres"
      ? [
          {
            ...again,
            name: `dashboard-kept-${engine}`,
            says: "The same, with its results kept for as long as a new data source keeps them",
            async before(given) {
              await keepResults(given.people.admin, source(given), DEFAULT_CACHE_TTL_SECONDS);
              await again.before(given);
            },
            after: (given) => keepResults(given.people.admin, source(given), null),
          },
        ]
      : []),
    {
      name: `dashboard-filter-${engine}`,
      says: "One of its filters changed: every card is wired to it",
      as: "mia",
      async before({ page, installation, settled }) {
        await page.goto(address(installation));
        await cardsAnswered(page);
        await settled();
        await page.locator(".dash-filter", { hasText: "Status" }).click();
        await page.getByRole("dialog").getByText("completed").click();
      },
      act: ({ page }) => page.getByRole("dialog").getByRole("button", { name: "Apply" }).click(),
      marks: {
        content: () => document.querySelector(".dash-card [data-stale]") !== null,
        usable: () => window.__measure.cards().some((card) => window.__measure.drawn(card)),
        answer: () => window.__measure.cards().every((card) => window.__measure.drawn(card)),
      },
      part: ".dash-card",
    },
  ];
};

const everyOrder = (engine, said) => {
  const address = ({ everyOrder }) => `/question/${everyOrder[engine]}`;
  return [
    {
      name: `table-${engine}`,
      says: `A question that shows 1,000,000 rows of 12 columns whole, on ${said}`,
      as: "ana",
      open: address,
      marks: {
        content: () => document.querySelector("h1, input") !== null,
        usable: () => document.querySelector(".question-sentence, .question-page") !== null,
        answer: () => document.querySelector(".hg-body [role=row]:not([data-state])") !== null,
      },
      part: ".hg-body [role=row]",
    },
    {
      name: `table-far-${engine}`,
      says: "That table scrolled to the end of its bar, 100,000 rows down",
      as: "ana",
      async before({ page, installation }) {
        await page.goto(address(installation));
        await page.locator(".viz-reading .hg-body [role=row]").first().waitFor();
      },
      from: "now",
      act: ({ page }) =>
        page.evaluate(() => {
          const scroller = document.querySelector(".viz-reading .hg-scroller");
          scroller.scrollTop = scroller.scrollHeight;
        }),
      marks: {
        content: () => document.querySelector(".hg-body [role=row][data-state]") !== null,
        answer: () => {
          const rows = [...document.querySelectorAll(".hg-body [role=row]")];
          const at = Number(rows.at(-1)?.getAttribute("aria-rowindex"));
          return at > 50_000 && rows.every((row) => !row.hasAttribute("data-state"));
        },
      },
    },
  ];
};

/** Every row as CSV, read as fast as it comes. */
async function download({ server, installation, people }, engine) {
  const id = installation.everyOrder[engine];
  const { revision } = await people.ana("GET", `questions/${id}`);
  await server.reset();
  const started = performance.now();
  const response = await fetch(`${server.base}/api/v1/questions/${id}/download`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: server.base,
      "X-Novi-Request": "1",
      Cookie: people.ana.header(),
    },
    body: JSON.stringify({ format: "csv", revision }),
  });
  if (!response.ok) throw new Error(`The download answered ${response.status}.`);
  let content;
  let bytes = 0;
  let rows = -1;
  for await (const chunk of response.body) {
    content ??= performance.now() - started;
    bytes += chunk.length;
    for (const byte of chunk) if (byte === 10) rows++;
  }
  const answer = performance.now() - started;
  const tally = await server.read();
  return {
    read: { found: { content, answer } },
    counts: {
      requests: 1,
      apiRequests: 1,
      wireKb: bytes / 1024,
      decodedKb: bytes / 1024,
      rowsSent: rows,
      ...serverCounts(tally),
    },
    byRoute: tally.byRoute,
  };
}

const downloaded = (engine, said) => ({
  name: `download-${engine}`,
  says: `Those 1,000,000 rows as CSV, from ${said}: content is the first byte, answer the last`,
  measure: (context) => download(context, engine),
});

/**
 * Waits for a data source's sync to end well later than `before`, when
 * the one before it did, asking as its page does; returns how long it took.
 */
async function synced(admin, id, started, before = null) {
  for (;;) {
    const { sync } = await admin("GET", `datasources/${id}`);
    if (sync.status === "ok" && sync.lastSyncedAt !== before) return performance.now() - started;
    if (sync.status === "failed" || sync.status === "incomplete") {
      throw new Error(`The sync ended ${sync.status}: ${sync.lastError}`);
    }
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** One sync's figures: what its job did, without this script's asking after it. */
async function syncFigures(server, answer) {
  const tally = await server.read();
  return {
    read: { found: { answer } },
    counts: serverCounts(tally, { jobs: true, but: ["GET /api/v1/datasources/:id"] }),
    byRoute: tally.byRoute,
  };
}

export const SCENES = [
  {
    name: "start",
    says: "The server's start on this installation: content is that it listens, answer its first answer to someone signed in",
    async measure({ server, people }) {
      await server.stop();
      const started = performance.now();
      await server.start();
      const content = performance.now() - started;
      await people.ana("GET", "me");
      const answer = performance.now() - started;
      const tally = await server.read();
      return {
        read: { found: { content, answer } },
        counts: serverCounts(tally, { jobs: true }),
        byRoute: tally.byRoute,
      };
    },
  },
  {
    name: "first-open",
    says: "Home, opened in a new browser by someone signed in",
    as: "ana",
    open: () => "/",
    marks: {
      content: () => true,
      usable: () =>
        [...document.querySelectorAll("button")].some((one) => /^New/.test(one.textContent)),
      answer: () =>
        document.querySelector("main h1") !== null &&
        document.querySelector("main .ui-skeleton") === null,
    },
    part: "nav a",
  },
  ...dashboard("duckdb", "the file"),
  ...dashboard("postgres", "PostgreSQL"),
  {
    name: "filter-choices",
    says: "A filter's choices opened: 24 cards are wired to it",
    as: "mia",
    async before({ page, installation, settled }) {
      await page.goto(`/dashboard/${installation.dashboards.duckdb}`);
      await cardsAnswered(page);
      await settled();
    },
    act: ({ page }) => page.locator(".dash-filter", { hasText: "Channel" }).click(),
    marks: {
      content: () => document.querySelector("[role=dialog]") !== null,
      answer: () => document.querySelectorAll("[role=dialog] .ui-choice").length > 2,
    },
  },
  {
    name: "builder-open",
    says: "New question in a new browser: the tables to choose from, a data source of 2,000 among them",
    as: "ana",
    open: () => "/question/new",
    marks: {
      content: () => true,
      usable: () => document.querySelector(".question-choices__search input") !== null,
      answer: () =>
        document.querySelectorAll(".question-choices [role=option]").length > 20 &&
        document.querySelector(".question-choices .ui-skeleton") === null,
    },
    part: ".question-choices [role=option]",
  },
  {
    name: "builder-search",
    says: "Part of a table's name typed in that list",
    as: "ana",
    async before({ page }) {
      await page.goto("/question/new");
      await until(page, "document.querySelectorAll('.question-choices [role=option]').length > 20");
    },
    act: ({ page }) => search(page).fill("ledger_10"),
    marks: {
      content: () => document.querySelector(".question-choices .ui-skeleton") !== null,
      usable: () =>
        [...document.querySelectorAll(".question-choices [role=option]")].some((one) =>
          /Ledger 10/.test(one.textContent),
        ),
      answer: () => document.querySelector(".question-choices .ui-skeleton") === null,
    },
    part: ".question-choices [role=option]",
  },
  {
    name: "builder-table",
    says: "A table chosen there: its rows shown",
    as: "ana",
    async before({ page }) {
      await page.goto("/question/new");
      await search(page).fill(LEDGER.name);
      await page.getByRole("option", { name: "Ledger 1001" }).waitFor();
    },
    act: ({ page }) => page.getByRole("option", { name: "Ledger 1001" }).click(),
    marks: {
      content: () => document.querySelector(".question-sentence") !== null,
      usable: () =>
        [...document.querySelectorAll("button")].some((one) => /group by/.test(one.textContent)),
      answer: () => document.querySelector(".hg-body [role=row]:not([data-state])") !== null,
    },
  },
  {
    name: "builder-fields",
    says: "The fields to group it by, opened",
    as: "ana",
    before: openLedger,
    act: ({ page }) => page.getByRole("button", { name: "Add a grouping" }).click(),
    marks: {
      answer: () =>
        [...document.querySelectorAll("[role=dialog] [role=option]")].some((one) =>
          /Account ID/.test(one.textContent),
        ),
    },
  },
  {
    name: "builder-columns",
    says: "One of the columns to show taken off, of a table of 20 and the table it points to",
    as: "ana",
    async before(given) {
      await openLedger(given);
      const { page } = given;
      await page.getByRole("button", { name: "Add to the question" }).click();
      await page.getByRole("option", { name: "Which columns to show" }).click();
      await page.locator(".question-fields__row").nth(3).waitFor();
    },
    act: ({ page }) =>
      page.locator(".question-fields__row").nth(3).locator("input[type=checkbox]").click(),
    marks: {
      answer: () =>
        document.querySelectorAll(".question-fields__row input[type=checkbox]")[3]?.checked ===
        false,
    },
    part: ".question-fields__row",
  },
  {
    name: "builder-run",
    says: "A field chosen: the question runs again and is drawn as a chart",
    as: "ana",
    before: groupByAccount,
    act: ({ page }) => page.getByRole("option", { name: "Account ID" }).first().click(),
    marks: { answer: () => document.querySelector(".viz-chart svg") !== null },
  },
  {
    name: "builder-as-table",
    says: "That answer shown as a table",
    as: "ana",
    async before(given) {
      await groupByAccount(given);
      const { page } = given;
      await page.getByRole("option", { name: "Account ID" }).first().click();
      await page.locator(".viz-chart svg").first().waitFor();
    },
    act: ({ page }) => page.getByRole("button", { name: "Show as table" }).click(),
    marks: {
      answer: () => document.querySelector(".hg-body [role=row]:not([data-state])") !== null,
    },
  },
  {
    name: "answer-at-limit",
    says: "A question whose answer is at the row limit: 10,000 rows of 12 columns",
    as: "ana",
    open: ({ atLimit }) => `/question/${atLimit}`,
    marks: {
      content: () => true,
      usable: () => document.querySelector(".question-sentence") !== null,
      answer: () => document.querySelector(".hg-body [role=row]:not([data-state])") !== null,
    },
  },
  ...everyOrder("duckdb", "DuckDB"),
  ...everyOrder("postgres", "PostgreSQL"),
  downloaded("duckdb", "DuckDB"),
  downloaded("postgres", "PostgreSQL"),
  {
    name: "collection",
    says: "A collection of 2,000 questions, opened in a new browser",
    as: "mia",
    open: ({ largest }) => `/collection/${largest}`,
    marks: {
      content: () => true,
      usable: () => document.querySelector("main h1") !== null,
      answer: () => document.querySelectorAll("main tbody tr").length > 20,
    },
    part: "main tbody tr",
  },
  {
    name: "collection-more",
    says: "The next part of its list, reached by scrolling",
    as: "mia",
    async before({ page, installation }) {
      await page.goto(`/collection/${installation.largest}`);
      await page.locator("main tbody tr").first().waitFor();
      await page.evaluate(() => {
        window.__rows = document.querySelectorAll("main tbody tr").length;
      });
    },
    from: "now",
    act: ({ page }) =>
      page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight)),
    marks: { answer: () => document.querySelectorAll("main tbody tr").length > window.__rows },
    part: "main tbody tr",
  },
  {
    name: "search",
    says: "A word typed in the search over everything",
    as: "mia",
    async before({ page }) {
      await page.goto("/");
      await page.locator("main h1").waitFor();
      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("combobox", { name: "Search and commands" }).waitFor();
    },
    act: ({ page }) => page.getByRole("combobox", { name: "Search and commands" }).fill("revenue"),
    marks: {
      answer: () =>
        [...document.querySelectorAll(".ui-palette [role=option]")].filter((one) =>
          /Revenue/.test(one.textContent),
        ).length > 3,
    },
    part: ".ui-palette [role=option]",
  },
  {
    name: "people",
    says: "Admin's list of 2,000 people, opened in a new browser",
    as: "admin",
    open: () => "/admin/people",
    marks: {
      content: () => true,
      usable: () => document.querySelector("main input[type=search]") !== null,
      answer: () => document.querySelectorAll("main tbody tr").length > 20,
    },
    part: "main tbody tr",
  },
  {
    name: "people-search",
    says: "A name typed in that list",
    as: "admin",
    async before({ page }) {
      await page.goto("/admin/people");
      await page.locator("main tbody tr").first().waitFor();
    },
    act: ({ page }) => page.getByRole("searchbox", { name: "Search people" }).fill("Horvat"),
    marks: {
      answer: () => {
        const rows = [...document.querySelectorAll("main tbody tr")];
        return rows.length > 0 && rows.every((row) => /Horvat/.test(row.textContent));
      },
    },
    part: "main tbody tr",
  },
  {
    name: "groups",
    says: "Admin's list of 100 groups, opened in a new browser",
    as: "admin",
    open: () => "/admin/groups",
    marks: {
      content: () => true,
      usable: () => document.querySelector("main h1") !== null,
      answer: () => document.querySelectorAll("main tbody tr").length > 20,
    },
    part: "main tbody tr",
  },
  {
    name: "model-edit",
    says: "The meaning of one field changed and saved, in a table of 20",
    as: "admin",
    async before({ page, installation }) {
      await page.goto(`/admin/data-model/${installation.sources.catalog}`);
      const tables = page.getByRole("searchbox", { name: "Search tables" });
      // A table no other scene reads.
      await tables.fill("ledger_1700");
      await page.getByRole("link", { name: /Ledger 1700/ }).click();
      await page.getByRole("combobox", { name: "Meaning of Measure 1", exact: true }).click();
      await page.getByRole("option").nth(4).waitFor();
    },
    // One it does not have yet, whichever the pass before chose.
    act: ({ page }) =>
      page
        .getByRole("option", { name: /^(Quantity|Score)$/, selected: false })
        .first()
        .click(),
    marks: {
      answer: () =>
        [...document.querySelectorAll(".ui-toast__title")].some(
          (one) => one.textContent === "Saved",
        ),
    },
    part: ".dm-field",
  },
  {
    name: "data-access",
    says: "Who may use the data source of 2,000 tables: 300 grants, 99 with a row policy",
    as: "admin",
    open: ({ sources }) => `/admin/permissions?source=${sources.catalog}`,
    marks: {
      content: () => true,
      usable: () => document.querySelector("main h1") !== null,
      // Of the first 50 groups, which the page shows before the rest are asked for.
      answer: () => document.querySelectorAll(".perm-exception").length > 40,
    },
    part: ".perm-exception",
  },
  {
    name: "collection-access",
    says: "Who may open each of 300 collections: 400 grants",
    as: "admin",
    open: () => "/admin/permissions/collections",
    marks: {
      content: () => true,
      usable: () => document.querySelector("main h1") !== null,
      answer: () => document.querySelectorAll(".perm-exception").length > 100,
    },
    part: ".perm-exception",
  },
  {
    name: "person-access",
    says: "What one person may do with each of the 2,000 tables",
    as: "admin",
    open: ({ people, sources }) =>
      `/admin/permissions/access?person=${people.mia.id}&source=${sources.catalog}`,
    marks: {
      content: () => true,
      usable: () => document.querySelector("main h1") !== null,
      answer: () => document.querySelectorAll("main tbody tr").length > 20,
    },
    part: "main tbody tr",
  },
  {
    name: "first-sync",
    says: "The first metadata sync of a data source of 2,000 tables and 40,000 fields",
    async measure({ server, installation, people }) {
      const { name, ...source } = installation.catalogSource;
      await server.reset();
      const started = performance.now();
      const { id } = await people.admin("POST", "datasources", {
        ...source,
        name: `${name} again`,
      });
      const figures = await syncFigures(server, await synced(people.admin, id, started));
      await people.admin("DELETE", `datasources/${id}`);
      return figures;
    },
  },
  {
    name: "sync-again",
    says: "The sync after it, with nothing changed",
    async measure({ server, installation, people }) {
      const id = installation.sources.catalog;
      const { sync } = await people.admin("GET", `datasources/${id}`);
      await server.reset();
      const started = performance.now();
      await people.admin("POST", `datasources/${id}/sync`);
      return syncFigures(server, await synced(people.admin, id, started, sync.lastSyncedAt));
    },
  },
];
