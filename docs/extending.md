# Extending Novi

How to add to Novi through its public contracts. Each section but the first
and the last is one kind of addition: the files to write, the contract of each part, and the tests
that prove it works.

- [A build of one's own](#a-build-of-ones-own)
- [Changing a stored document](#changing-a-stored-document)
- [Adding a chart type](#adding-a-chart-type)
- [Adding a data source engine](#adding-a-data-source-engine)
- [Adding a synced source](#adding-a-synced-source)
- [Adding a function](#adding-a-function)
- [Adding a sign-in provider](#adding-a-sign-in-provider)
- [Adding a channel](#adding-a-channel)
- [Adding a tool for agents](#adding-a-tool-for-agents)
- [Checking a web fake against the server](#checking-a-web-fake-against-the-server)

## A build of one's own

What Novi ships is registered in lists of Novi's, a line for each part. A
build with parts of its own leaves those as they are: its entry point
starts the server with `startNovi` of `@novi/server`, in place of
`apps/server/src/main.ts`, and passes Novi's lists with its own parts
after them:

<!-- held by apps/server/test/support/own-build/main.ts -->
```ts
import {
  builtinChannels,
  builtinEngines,
  builtinSignInProviders,
  builtinTools,
  startNovi,
  syncedEngine,
} from "@novi/server";
import { pager } from "./channel.ts";
import { myDialect, myDriver } from "./engine.ts";
import { Ledger, ledgerKind } from "./ledger.ts";
import { badges } from "./sign-in.ts";
import { countRows, whoAmI } from "./tools.ts";
import { functions } from "./written.ts";

await startNovi({
  engines: [
    ...builtinEngines(),
    { driver: myDriver(), dialect: myDialect },
    syncedEngine(ledgerKind(new Ledger())),
  ],
  functions,
  visualizations: new URL("./visualizations.ts", import.meta.url),
  tools: [...builtinTools(), whoAmI, countRows],
  channels: (rules) => [...builtinChannels(rules), pager(rules)],
  signInProviders: [...builtinSignInProviders(), badges()],
  webDist: new URL("./web/", import.meta.url),
});
```

The folder it is in is a package, which depends on Novi's packages and on
what its own files import. Novi's are not on npm: it takes them, and the
one copy of the others that they use, from a checkout of Novi beside it in
which `pnpm install` has run:

<!-- held by apps/server/test/support/own-build-package.json -->
```json
{
  "name": "ours",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "vite build",
    "start": "node main.ts"
  },
  "dependencies": {
    "@novi/connectors": "link:../Novi/packages/connectors",
    "@novi/core": "link:../Novi/packages/core",
    "@novi/query": "link:../Novi/packages/query",
    "@novi/server": "link:../Novi/apps/server",
    "@novi/sql": "link:../Novi/packages/sql",
    "@novi/viz": "link:../Novi/packages/viz",
    "@novi/web": "link:../Novi/apps/web",
    "@vitejs/plugin-react": "link:../Novi/apps/web/node_modules/@vitejs/plugin-react",
    "herceg": "link:../Novi/apps/web/node_modules/herceg",
    "vite": "link:../Novi/apps/web/node_modules/vite",
    "zod": "link:../Novi/apps/web/node_modules/zod"
  }
}
```

After `pnpm install` here too, and once [its web app](#the-web-app-of-a-build)
is built, `pnpm start` serves, and takes the commands and the environment
variables Novi's own entry point does ([Running Novi](running.md)).

| Option | Holds | Left out | How a part is written |
| --- | --- | --- | --- |
| `engines` | The engines. A synced source is one, by `syncedEngine(kind)`. | It is required | [Adding a data source engine](#adding-a-data-source-engine), [Adding a synced source](#adding-a-synced-source) |
| `functions` | The registry `createFunctions([...])` of `@novi/sql` makes: Novi's functions, then those given | Novi's | [Adding a function](#adding-a-function) |
| `visualizations` | The address of a module whose default export lists them: charts in reports are drawn in a thread of their own, which loads the module, since it shares no objects with the server | Novi's | [Adding a chart type](#adding-a-chart-type) |
| `tools` | The tools for agents | Novi's | [Adding a tool for agents](#adding-a-tool-for-agents) |
| `channels` | A function that makes the channels, given what the operator lets them reach (`allowedHosts`) | Novi's | [Adding a channel](#adding-a-channel) |
| `signInProviders` | The kinds of sign-in provider. Novi's own are there whether listed or not. | Novi's | [Adding a sign-in provider](#adding-a-sign-in-provider) |
| `webDist` | The folder of [a web app of its own](#the-web-app-of-a-build), built | Novi's | |
| `jobPollMs` | How often the server looks by itself for background work that is due, in milliseconds; work queued to begin at once is told to it | 5,000 | |

- **A list is the whole of its kind**, in the order people see it, so a
  build spreads Novi's first.
- **A name is one part's.** A part whose id, type, or name is one of
  Novi's own, or another's, stops the start, in words that name both.
  Novi's own are the objects its lists hand out, the same ones each time:
  a copy of one, or one changed, is a part of the build's.
- **Taking a new release of Novi is building again on it.** A release may
  add a part with an id or a name one of the build's has, shown names
  included. Novi then does not start, says which part of the build has
  which name, and changes nothing. The build's own part is the one to
  rename: a new shown name leaves what is saved as it is, and what was
  saved under an id is found by that id alone.
- **What the packages export is what a build may use**: `@novi/server`,
  `@novi/core`, `@novi/query`, `@novi/sql`, `@novi/connectors`,
  `@novi/viz`, and `@novi/web/app`, `@novi/web/public`, and
  `@novi/web/no-eval`. A file inside a package may change without notice.

### What a part must keep

A part is compiled into Novi and trusted as Novi's own source is. The code
around it holds it to what is on the left; the rest is its author's.

| Part | Novi holds it to | Its author keeps |
| --- | --- | --- |
| Any | A name no other part has | |
| Engine | A run's limits of time, rows, and statements at once, and its secrets kept out of whatever it throws or says, at any call | Runs that can only read, every host reached through its `ConnectContext`, and every value bound |
| Function | An infinity it gives read as missing, and being offered only where the engine that runs it has it | Every value bound: SQL written with `` sql`…` `` from its arguments, `raw` for fixed words alone |
| Tool | Its scope, the budgets, its marked fields, and one allowance of rows and bytes for one call | The access module asked first (`context.checker`), and a data source read through `runForCall` alone |
| Channel, sign-in provider | Its secrets kept out of whatever it throws | Every host reached through `outboundSocket`, `sendOutbound`, or `outboundFor`, with the operator's rules |

### The web app of a build

Charts are drawn in the browser, and functions are offered, checked, and
named there, so a build with either has a web app of its own: Novi's,
started by entries of the build's, in the same folder:

| File | Holds |
| --- | --- |
| `visualizations.ts` | The list of visualizations, the module the server is given too |
| `functions.ts` | Its functions' definitions. It imports `@novi/query` alone, so the server's registration and the web app both read it. |
| `main.tsx`, `public.tsx` | What starts the app, and the page a public link opens |
| `index.html`, `public.html` | Copies of the pages in `apps/web`, each naming its entry (`/main.tsx`, `/public.tsx`) |
| `vite.config.ts` | How it is built |

<!-- held by apps/server/test/support/own-build/visualizations.ts -->
```ts
import { builtinVisualizations } from "@novi/viz";
import { dotPlot } from "./dot-plot.ts";

/** Every chart this build draws: the server reads this module for reports, the web app for pages. */
export default [...builtinVisualizations(), dotPlot];
```

<!-- held by apps/web/test/own-build/main.tsx -->
```tsx
// Before anything that builds a schema: the pages forbid what zod would try.
import "@novi/web/no-eval";
import { BUILTIN_FUNCTIONS, createFunctionRegistry } from "@novi/query";
import { createVisualizationRegistry } from "@novi/viz";
import { startApp } from "@novi/web/app";
import { cube, position } from "./functions.ts";
import visualizations from "./visualizations.ts";

startApp({
  visualizations: createVisualizationRegistry(visualizations),
  functions: createFunctionRegistry([...BUILTIN_FUNCTIONS, cube, position]),
});
```

<!-- held by apps/web/test/own-build/public.tsx -->
```tsx
// Before anything that builds a schema: the pages forbid what zod would try.
import "@novi/web/no-eval";
import { createVisualizationRegistry } from "@novi/viz";
import { startPublicPage } from "@novi/web/public";
import visualizations from "./visualizations.ts";

startPublicPage({ visualizations: createVisualizationRegistry(visualizations) });
```

<!-- held by apps/web/test/own-build/vite.config.ts -->
```ts
import { createRequire } from "node:module";
import { dirname } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** Novi's icons and `first.js`, which its pages load by name. */
const assets = dirname(createRequire(import.meta.url).resolve("@novi/web/assets/first.js"));

export default defineConfig({
  plugins: [react()],
  publicDir: assets,
  build: { outDir: "web", rolldownOptions: { input: ["index.html", "public.html"] } },
});
```

`@novi/web/no-eval` is each entry's first import, before anything that
makes a schema: it keeps zod from trying to compile its parsers, which the
[content security policy](architecture.md#content-security-policy)
refuses. A page that tries works all the same, and the browser reports the
refusal in its console each time the page is loaded.

`pnpm build` in the folder writes `web/`, which `main.ts` gives the
server as `webDist`. Give the web app every function the server has: to an app that
does not know one, a question that calls it has a mistake in it.

### What proves it

| Where | What it shows |
| --- | --- |
| `apps/server/test/support/own-build/` | A build with one part of each kind, written with nothing but what the packages export |
| `apps/server/test/own-build.test.ts` | That build started as its operator starts it and used over HTTP: its engine answers a question that calls its functions, its synced source is copied and read, its chart is drawn in a report its channel delivers, its tools are listed and called over MCP, its provider signs someone in, and its web app is served. Holds every block of code in this guide outside [Adding a chart type](#adding-a-chart-type) and [Adding a data source engine](#adding-a-data-source-engine) to the file named over it. |
| `apps/web/test/own-build/` | The web app of a build, with a chart and its functions |
| `apps/web/test/own-build.test.tsx`, `own-build-pages.test.ts` | Its function offered in formulas, named, and run; its chart drawn in the app and on a public page; the folder built by Vite into pages that keep to the content security policy's rule on scripts |
| `apps/web/scripts/walkthroughs/own-build.mjs`, in `pnpm walkthroughs` | The server's half and the web app's as one package in a folder outside Novi's (`apps/server/test/support/own-build-serve.ts` makes it), its web app built and served by its own server, in a browser: someone signs in through its provider, its function is offered in a formula and run, and its chart is drawn in the app and on a public link, with no console error and no report of the content security policy on any page |

## Changing a stored document

Give each stored form a version and refuse unknown versions. A change
to the form also needs a migration in `apps/server/drizzle` and its
journal, even when no table changes. The migration identifies which
servers can safely read and write the database. Test the upgrade from
a saved document and check that an older server refuses to write.

## Adding a chart type

A chart type is a **visualization**: a definition the picker reads at once,
and an implementation loaded when the visualization is first used. The web
app, the settings panel, the states, clicks, and exports know a
visualization from the registry alone; nothing else names it.

### The files to write

A built-in visualization is a folder in `packages/viz/src/visualizations/`
and one line in the list:

| File | Holds |
| --- | --- |
| `visualizations/<id>/definition.ts` | What the picker needs at once: id, name, icon, group, skeleton, fit, `load`, and `example`. Every screen loads it, so it imports nothing that draws: a fit several share is in `suitability.ts`, not in `charts/`. |
| `visualizations/<id>/implementation.ts` | What is loaded when it is used: the settings panel, `resolve`, and `build`. |
| `test/visualizations/<id>.test.ts` | Its case for the conformance tests (see [Tests](#tests)). |
| `src/definitions.ts` | One import and one entry in `BUILTIN`, in the picker's order within its group. |

Code several visualizations share stays shared: `charts/` holds builders
(`cartesian.ts` draws line, area, bar, row, and combo), `suitability.ts`
the fit helpers, `settings.ts` the settings reader and common sections.

A visualization from outside the package writes the same two parts
anywhere and registers the definition, in the list a registry is made with
or later with `registry.register(definition)`:

<!-- held by apps/web/test/visualization/extending.test.tsx -->
```ts
const registry = createVisualizationRegistry([...builtinVisualizations(), dotPlot, rankedList]);
```

The web app, the pages public links open, and the charts in reports each
draw from a registry they are given. [A build of one's own](#a-build-of-ones-own)
lists its visualizations in one module, which all three read. The app says
that whoever is looking is signed in (`SignedInProvider`, in
`apps/web/src/app/create.tsx`): under a root that does not say so, a
drawing that fails says nothing of what it threw.

### The definition

The examples in this section are files of the web app's tests, word for
word: `apps/web/test/visualization/dot-plot/` and `extending.test.tsx`
(see [The example](#the-example)). A test holds each block to its file.

<!-- held by apps/web/test/visualization/dot-plot/definition.ts -->
```ts
export const dotPlot: VisualizationDefinition = {
  id: "dot-plot",
  name: "Dot plot",
  icon: [
    ["circle", { cx: "6", cy: "16", r: "2" }],
    ["circle", { cx: "12", cy: "8", r: "2" }],
    ["circle", { cx: "18", cy: "12", r: "2" }],
  ],
  group: EXPERIMENTS,
  skeleton: "bars",
  suitability(columns, stats) {
    const shape = shapeOf(columns, stats);
    if (shape.names.length === 0 || shape.measures.length === 0) {
      return misfit("Needs a grouping of names and a number for the dots.");
    }
    return fit(0.2);
  },
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByCategory(), "Revenue by category"),
};
```

| Member | Contract |
| --- | --- |
| `id` | Stored in questions, so it never changes. Not `"auto"`, which means "choose for me". |
| `name` | The picker's name for it, in English; the app translates it. |
| `icon` | Shapes on a 24 by 24 grid, stroked as Lucide's icons are: `["path", { d }]`, `["circle", { cx, cy, r }]`, `rect`, `line`, `polyline`, `polygon`, `ellipse`; `fill: "currentColor"` for a solid dot. Any Lucide icon is its `node` without the keys (keep Lucide's license notice: `visualizations/ICONS-LICENSE.txt`). The web app draws only shapes and their geometry. |
| `group` | A built-in group (`GROUPS.tables`, `numbers`, `timeAndComparison`, `partOfWhole`, `distributionAndRelation`, `flowAndOther`), or one of its own, `{ id, label }`, which the picker shows after the built-in groups. |
| `skeleton` | The loading skeleton's shape: `"bars"` (the default), `"rows"`, `"number"`, `"round"`, or `"block"`. |
| `suitability(columns, stats)` | `fit(score)` with a score in (0, 1], higher listed first, or `misfit(reason)` with what the result would need, in words a person can act on ("Needs a number to measure."). A fit may also ask to be the automatic choice (below). Light and synchronous: the picker calls every fit when a result arrives. Write it with `shapeOf` (the result's groupings, names, times, measures, numbers, and rows), `distinct`, `zeroOrMore`, `NEEDS_NUMBER`, and `NEEDS_GROUPING`; `isAdditiveMeasure` and `NEEDS_ADDITIVE` where it adds values up; `axisGrouping` and `covering` for a chart along an axis. It fits only what `build` draws: the [suite](#tests) draws every result each visualization says it fits. One that throws is offered as not fitting, and where a question chose it, fails as one that throws while it draws. |
| `load()` | A dynamic `import()` of the implementation, so its code (and Herceg's parts it uses) loads when the visualization is first drawn. |
| `example()` | A result it draws, a name for it, and settings a person set, loaded only when asked for. The developer gallery and the web app's tests draw every registered visualization on its own example, so adding one changes no shared sample. `shopExample` makes one from the sample shop's results (`@novi/viz/fixtures`). |

**The automatic choice.** A question draws as "automatic" until someone
picks a visualization: the registry's `automatic(columns, stats)`, the
fitting visualization that asks most strongly to draw the result (ties in
the picker's order), else the best fit. A fit asks with `automatic`, from
0 to 1 (`fit(score, automatic)`); left out, it never asks. `resultKind`
says what a result is as a person would draw it by hand (`rows`,
`one-number`, `periods`, `few-names`, `many-names`, `crosstab`, `bins`,
`places`, ...; `auto.ts` lists them), and `preferring` asks for kinds:

<!-- held by apps/web/test/visualization/extending.test.tsx -->
```ts
suitability: (columns, stats) =>
  preferring(fits(columns, stats), ["few-names"], columns, stats, 0.95),
```

A question written by hand (SQL) says what its columns are called and hold,
and not which it grouped by. Its result is `rows`, a table, unless a chart
shows every row and every column of it and adds nothing up:

- one number alone;
- one text column (up to 60 names) or one of times that are the starts of
  periods, no value twice, with one number or several: up to eight, of one
  size beside names and of two beside times, where the second has an axis
  of its own.

Whatever is in doubt stays a table, for the person to choose a chart: two
groupings, places, a number that is a key by its name (`id`,
`customer_id`), a number missing, and an answer cut short.

The built-in visualizations ask at `PREFERRED` (0.9) for the kinds they
are drawn for, one each, and the table at `FALLBACK` for everything, so
it is drawn where nothing else asks. A visualization added from outside
is drawn automatically for a kind by asking more strongly than the one
drawing it now; asking less, it is offered in the picker by its fit.

### The implementation

<!-- held by apps/web/test/visualization/dot-plot/implementation.ts -->
```ts
export const implementation: VisualizationImplementation<DotSettings> = {
  panel,
  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const names = columns.find((column) => family(column) === "string");
    const number = columns.find((column) => column.role === "measure" && isNumber(column));
    const settings: DotSettings = {
      ...readCommon(reader),
      label: reader.column(
        "label",
        (column) => family(column) === "string",
        () => names?.name ?? null,
      ),
      value: reader.column(
        "value",
        (column) => column.role === "measure" && isNumber(column),
        () => number?.name ?? null,
      ),
      large: reader.boolean("large", false),
    };
    return { settings, issues: reader.issues };
  },
  build(input) {
    const { settings, table } = input;
    const x = settings.label ?? "";
    const y = settings.value ?? "";
    // Herceg leaves out a dot with no number: count those rows.
    const issues = new IssueList(input);
    rowsMeeting(table, [{ column: y, need: "value" }], issues);
    return {
      kind: "chart",
      options: {
        ...baseOptions(input, settings),
        marks: [point(table, { id: "dots", x, y, radius: settings.large ? 8 : 4 })],
      },
      series: [],
      marks: { dots: { table, dimensions: [x], measures: [y] } },
      issues: issues.issues,
      truncated: input.result.truncated,
    };
  },
};
```

**`panel`** describes the settings panel as sections of controls; the web
app renders it, so a visualization writes no UI for its settings:

<!-- held by apps/web/test/visualization/dot-plot/implementation.ts -->
```ts
const panel: SettingsPanel = {
  sections: [
    {
      title: "Data",
      controls: [
        {
          kind: "column",
          key: "label",
          label: "Names",
          accepts: { families: ["string"] },
          min: 1,
          max: 1,
        },
        {
          kind: "column",
          key: "value",
          label: "Number",
          accepts: { role: "measure", families: ["number"] },
          min: 1,
          max: 1,
        },
      ],
    },
    { title: "Display", controls: [{ kind: "toggle", key: "large", label: "Large dots" }] },
    titleSection(),
  ],
};
```

| Control `kind` | Stores |
| --- | --- |
| `text`, `number`, `toggle`, `choice` | A string, a number, a boolean, or one of the options' values. A `choice` of up to three short options shows side by side. |
| `column` | A column's name (`max: 1`), or a list of names. `accepts` filters by role, family, semantic type (those it takes, and with `exceptSemanticTypes` those it never takes, such as keys), `additive` (numbers that add up), and `exceptSummed` (never a number a summary has for each of its groups), and by what the result's values allow: `grouped` (times grouped by a unit, not single times), `coarsest` (times grouped by that unit or a finer one, and single times), `minValues` (a grouping of at least that many values), `values` (one of exactly that many), `groupings` (only over results of that many groupings), `rowsPlaced` (a place of its own for each row, `"alone"` or within a split, or a row for each of another grouping's two values, `"pair"`), and `summedAt` (a number that does not add up only where each place of another picker has one row). It offers only what `resolve` takes and the chart draws for this result (`offeredColumns`). `owns` names the settings written for the column it chooses (an axis title, a number's label, `seriesSettings` where its values are the series), which go with that column ([How settings are stored](#how-settings-are-stored)). |
| `member` | One of the columns another picker holds (`of` names the picker): the measure a goal is for. `resolve` reads it with `reader.member` (below). |
| `color` | A hex color, or nothing for the automatic one, which is the palette's first unless `automatic` says another. |
| `format` | A Herceg field display: number or time format, missing text, thresholds. |
| `bands` | A list of `{ to, color }`: a gauge's bands. |
| `per-series`, `per-column` | Settings by series key or column name, each with its own controls. |

Whether a control shows is one rule, `shownWhen`: its `visibleWhen`, and
for a column picker a choice to make over the result (it takes more than
one column, may be left empty, or holds a column stored that is gone); a
picker that can only ever hold the column it holds is not shown; for a
`member`, more than one column in its picker and a value in the
resolved settings (a chart that cannot use the choice resolves it to
nothing, and the control is not shown). Any
control can say `visibleWhen` (shown while another setting has one of
some values, `{ key, in }`, or has any value, `{ key, set: true }`: a
goal's label once there is a goal), `advanced` (under "More options"),
and `help`: a few words,
only where the format cannot be guessed or a wrong value does harm ("A
share of the whole: 0.02 is 2%."). Name the control well instead of
explaining it ([How much to say](design.md#how-much-to-say)). Where the
help depends on the answer, the control says `helpFromDrawing`, and the
drawing gives the words by the setting's key (`settingHelp`). Shared
sections: `titleSection()`, `axesSection()`, `seriesSection()`,
`columnsSection()`, `legendControl()`.

The panel shows its sections in one order for every visualization
(`orderedSections`), read from what each holds: the names and colors of
what is drawn (a section with settings per series) first, then the data
mapping (a section more of column pickers than of anything else), which
stays closed while the automatic mapping stands and opens where the chart
needs a choice or someone changed it, then the rest in the order
declared. Name a section for what a person does there ("Colors and
names"). A section of one field shows that field alone, and a list under
a heading is named by it, so a section never repeats its field's word.

**`resolve(columns, stats, stored)`** returns complete settings: what was
stored and still makes sense, the rest chosen from the result. It never
throws for stale settings: `SettingsReader` leaves out a stored column the
result no longer has, with an issue. Where the setting chose what a part
shows (`gone`), the visualization is not drawn, since drawing another
column would draw something it was not saved as: the page says which and
offers to choose again. Where it was one of a list that keeps the rest
(`columnList` with a minimum of 0), it is `dropped`. What else of a stored
list is not taken, a column chosen twice or those past its most, is said
beside the drawing, as is a list too short for the chart, in whose place
it draws the columns that fit. `readCommon` reads the
title, description, and per-column settings every visualization has.

**A choice among the columns another picker holds** is a `member`
control and one call in `resolve`. A goal, for one of a chart's measures:

<!-- held by packages/viz/src/settings.ts -->
```ts
{
  kind: "member" as const,
  key: "goalFor",
  label: "Goal for",
  of: measures,
  visibleWhen: { key: "goal", set: true as const },
},
```

<!-- held by packages/viz/src/settings.ts -->
```ts
const goalFor = reader.member("goalFor", measures);
const goalMoved = reader.moved("goalFor", measures, title);
```

| Argument | Is |
| --- | --- |
| `key` | The control's key. |
| `names` | The columns the picker resolved to, in its order (its `of` in the control is that picker's key). |
| `title` | What the chart calls a column of the result, so a notice and the chart use one name. |

`member` returns the stored column while the picker holds it, else the
first, or null where the picker holds none. What is stored stays stored,
so the choice holds again once the picker holds its column. `moved`
returns the names of both where another column is read in the stored one's
place, else null. Say it from `build`, where the drawing does read the
other: a chart's `settingIssues` are said beside the drawing, in its
description, and in the settings panel ("The goal was set for {column}; it
is drawn for {instead}."), and a goal that is not drawn has none. Name
measures to people with `measureNames`, which tells those of one name
apart in the chart's order; `moved` numbers what the picker holds first,
as the chart does, and then the result's others.

**`build(input)`** returns a drawing from the result, its Herceg table
(`input.table`, made once per run), the field rules (`input.fields`, for
formats), the statistics, the resolved settings, and the context (size,
locale, `mode` interactive or static, `theme`, `translate`). It throws a
`NoviError` `"unsupported"` only where this result cannot be drawn this
way; the app shows that as the visualization not fitting, with its message
for people signed in. A visitor of a published page reads only that it
does not fit: nothing a definition throws is shown to one, nor the reason
`suitability` gives. Every Herceg
mark of a chart has an `id`: one drawn of the result's rows is in `marks`
with its table; any other (a goal line, values written on marks, a
donut's total) is named in `annotations`, since it stands for no row.
One that says something of the whole chart (a goal) also gives its words
in `lines`, and is left out of both where the chart cannot show it: the
description, the keyboard's reading, a picture, and a report say what
`lines` holds and nothing else.

**`variations(columns, stats)`** (optional) lists settings worth drawing
a result with besides the panel's choices and toggles, which the
[suite](#tests) tries on its own: each number of the panel with values
that fit the result (an end inside its values, one past them all, one its
scale cannot have; `endsToTry` and `spanOf` make these), and settings that
change one another (a stack with each way to treat missing periods, a
measure moved to the other axis). Every number of the panel must be in
one of them.

**Every row is drawn, or the drawing says how many are not and why**
([Missing values](architecture.md#missing-values)). Most of it comes with
the input:

- `input.table` is `chartTable(result)`: a text or boolean column's
  missing value is the empty group's key, `EMPTY`, so a grouping's rows
  with no value are a group Herceg draws. `input.fields` write it
  "(empty)", `colorScale` gives it a neutral color, `categoryValues` lists
  it last, `valueNames(input.fields, column)` names series values as the
  legend does, and `clickedValues` reports a click on it as a missing
  value. Never compare a value with `EMPTY` to leave it out. A text is
  held as its key (`chartKey`: one beginning with `MARK`, the private
  character Novi's own keys begin with, takes another), and `input.fields`
  write it as itself; a key a chart makes of its own (a pie's "Other")
  begins with `MARK` once, so no text reads as it.
- A column a chart adds beside the result's (where a bar ends, an amount
  written) takes its name from `ownFields(result)`, since SQL gives a
  result's column any name: a plain `"start"` may be one of them, and would
  be overwritten. `test/given-names.test.ts` gives each chart's example a
  column of every name it adds; a chart that adds some only for another kind
  of result brings that result there.
- What a mark must place (a time, a number on a number axis, coordinates,
  a size, a part's amount) a row can lack. Count what is left out with an
  `IssueList` and `rowsMeeting(table, needs, issues)` (`needs` say what
  each column must hold: a `value`, a `finite` number or none, `zero-or-more`,
  or `positive`), use `keptRows` where Herceg must not see a row (it
  refuses a negative rectangle of a treemap), and return
  `issues: issues.issues` with the drawing. `drawWith` says them, with
  the settings it could not use as saved, beside the drawing, at the end
  of a chart's description, and in its exports, from one list
  (`Drawn.notices`).
- The browser never combines rows of a measure that does not add up: no
  sum, share of a whole, stack, "Other", or total. Offer such a part only
  for measures that add up (`accepts: { additive: true }`,
  `isAdditiveMeasure`), and refuse others in `build` (`"unsupported"`
  with `NEEDS_ADDITIVE`); draw them side by side. Comparing two values of
  one measure combines nothing and is allowed for any measure: the change
  between two periods, a value against a goal.
- No mark covers another: rows that would share a place are refused
  with the reason `covering` gives, or stacked where they add up.
- A column, a series, or an axis can have any name, one every object
  answers to (`constructor`, `__proto__`) included. Make a record of what
  each is given with `recordByName()`, and read one from elsewhere with
  `ownValue(record, name)`.
- Words the drawing writes itself go through `wordsOf(input.context)`,
  keyed by their English text; one that counts takes `count` and needs
  its English plural forms in the app's catalog (`VIZ_MESSAGES` are the
  package's own).

| `kind` | Is | Drawn by |
| --- | --- | --- |
| `chart` | Herceg chart options. Start from `baseOptions(input, settings)` for the theme, zone, locale, fields, and description. One whose view zooms or pans takes `MOVABLE_VIEW` as its `interaction`, which leaves a finger's drag to the page. | Herceg's React chart; `chartToSVG` for exports |
| `grid` | A table of the result's rows | Herceg's grid |
| `pivot` | A crosstab of two groupings | Herceg's pivot grid |
| `tile` | A number, a trend, or a progress bar | Novi |
| `element` | Anything else: the visualization draws itself | Its renderer (below) |

A grid or pivot drawing may supply `reading` for an answer the row
limit cut. Set `allowed` from `result.readsOn` and the requirements of
the drawing, and `notice` to what differs while reading. The page
decides whether it has a window route and a current answer. Keep the
bounded drawing usable without a route. The source, refusals and
translation of a grid query to a view live in `packages/viz`. See
[Large tables](architecture.md#large-tables).

### What a click stands for

Every kind reports clicks through the page's one callback as values of the
result's columns and a place on screen; the page turns them into drills.
A click the page offers nothing for (it asks `canDrill` about the clicked
values) is not reported, and a chart's target shows no pointer.

| Kind | How a click is read |
| --- | --- |
| `chart` | `marks` names each mark's `dimensions` and `measures` by its `id`; Herceg's click gives the item, and Novi reads its groupings and measure, and from its `table` which rows of the result its number is of ([below](#the-rows-a-number-counts)). A mark that draws a time by a coarser unit than its column's (a day, of orders by the hour), or by the unit of plain dates, says so in `drawnBy`, and its items stand for that whole period. A mark that reshaped the data gives its own `click(target)`. A time `brush` column lets a brush report a range. |
| `grid`, `pivot`, `tile` | Built in: a cell, or the cell a tile shows. |
| `element` | The renderer calls `input.onClick({ values, at, cause })`. Values of columns the result does not have are dropped. |

#### The rows a number counts

A click on a number opens the rows it counts, or nothing. So a mark says
which rows of the result each row of its table is drawn from:

| The mark's table | Say it by |
| --- | --- |
| The result's (`input.table`), or some of its rows (`keptRows`, `rowsOf`) | Nothing: the table knows |
| Rows in an order or of columns of your own, each one row of the result | `tableOf(columns, source, rows)`, with the source's row of each, undefined for one you filled in |
| Rows that each combine several: a sum, a day of hours, a pie's "Other", the two rows an arrow goes between | `members` of the mark, the result's rows of each. `summedRows` gives them with its table |
| Neither | A click on a number of several rows opens none |

The click then names the groups themselves (`ClickedValue.of`), and the
query library keeps the drill to them, under the measure's own condition.
In a question of rows, which has no groups, it lists its rows' numbers where
the mark leaves out other rows of the same name.

A mark that hands Herceg a second table of its own (a network's things,
beside its links) reads a click on that one as on a mark of its own:
`clickedValues` over that table and its `members`.

A mark's own `click(target)` and an element's clicks are read by no shared
rule, so they need cases of their own: click each kind of mark the
visualization draws, over results with an empty group, a missing value,
and time buckets and bins, and check each click against the rows the mark
was drawn from.

### A visualization that draws itself

For what Herceg does not draw, `build` returns
`{ kind: "element", renderer, truncated }`. The renderer is plain DOM, no
framework:

<!-- held by apps/web/test/visualization/extending.test.tsx -->
```ts
const rankedRenderer: ElementRenderer<RankedSettings> = {
  mount(element: HTMLElement, input) {
    const list = document.createElement("ol");
    element.append(list);
    const draw = (next: ElementInput<RankedSettings>) => list.replaceChildren(...items(next));
    draw(input);
    return { update: draw, destroy: () => list.remove() };
  },
  toSVG(input) {
    return svgOf(input); // optional: for pictures and exports
  },
};
```

| Part | Contract |
| --- | --- |
| `mount(element, input)` | Draw into `element`: empty, positioned, the size of the drawing. Return the view. |
| `view.update(input)` | Draw again: the settings, result, size, or colors changed. The page keeps the view while the renderer object is the same, so return the same renderer from every `build`. |
| `view.destroy()` | Take out what was drawn, with listeners and timers. |
| What either throws | Takes the drawing's place, with its message for people signed in and none of it for a visitor of a published page. |
| `toSVG(input)` | Optional: a standalone SVG document for pictures and exports, with text written through `escapeText` and nothing that runs or loads (a picture holding a script, an event attribute, HTML, or a link elsewhere is refused). Without it, `drawsAsPicture` is false: the page offers no picture of it, and exports say it is drawn in a page only. |
| `input` | `result`, the resolved `settings`, `width` and `height`, `colors` (text, muted, faint, line, background, accent, the series palette, and the font: the page's variables, which follow light and dark mode), `timeZone`, `locale`, and `onClick` where the page takes clicks. |

The rules every drawing keeps hold here too:

- Text from the database is set as text (`textContent`), never as HTML.
  Links are `http`, `https`, or `mailto` only.
- Paint with `input.colors`, so it follows the theme.
- Draw what the panel offers: a title or a description it offers is
  written in its drawing, `toSVG` too. The suite fails a control that
  changes nothing drawn.
- Without `onClick`, nothing looks clickable. With it, clickable parts are
  buttons, reachable by the keyboard, and report `cause: "keyboard"` when
  activated from it.
- Fill the element at any size, from a 240 by 160 card to a page, and
  leave out what does not fit.

The web app gives a self-drawn visualization what it gives the others: the
loading skeleton, the failed, no-rows, cut-short, and not-fitting states,
the table view, the accessible name (on the element, a `figure`), the
click contract, and a picture where it writes SVG. An error thrown by the
renderer shows "Novi could not draw this visualization" in its place.

What the suite takes on trust from it: it cannot read a drawing it does
not know, so it counts the rows shown as the result's rows less the
element's own count of what it left out (its `issues`). Its own tests are
what hold what it draws, and what each click stands for.

### How settings are stored

- A question stores its visualization's `id` (or `"auto"`) and only the
  settings someone changed, by the controls' keys. Putting a setting back
  to automatic removes its key; nothing empty is stored.
- Settings per series or per column are stored under the control's key by
  series key or column name: `{ "seriesSettings": { "Books": { "color": "#e0464f" } } }`.
  A built-in picker that owns series settings stores version 2. It uses
  the data's value, including private characters. A generated group has
  a tagged key such as `[null,"(empty)"]`. Text starting with a bracket
  is stored in a one-element JSON array, a pair as the measure and
  value. Version 1 drawing keys are decoded when read. Field mappings
  always refer to raw values.
- `resolve` fills in everything else from the result, so a visualization
  adapts when its question's query changes, and drops (with an issue) a
  setting naming a column that is gone.
- What is written for a column a picker chose belongs to that column: the
  picker `owns` it. Choosing another column in the picker removes it;
  writing it while the picker chooses automatically stores the column
  chosen; and `resolveSettings` reads it only while the picker draws the
  column it stored. A setting several pickers own, such as the title of
  what a comparison goes from and to, belongs to every one of them that
  holds a column: writing it stores them all, and choosing another in any
  removes it. Settings saved with nothing stored for the picker belong to
  the column it chooses.
- Settings are stored with the version of their shape: an
  implementation's `settingsVersion`, 1 where it says nothing, left out
  of what is stored for 1. Changing what a stored key means raises it,
  with a step from the version before in `upgrades` and settings stored
  at that version for the tests:

  <!-- held by apps/web/test/visualization/versions.test.tsx -->
  ```ts
  settingsVersion: 2,
  upgrades: {
    1: {
      step: ({ valueTitle, ...rest }) =>
        valueTitle === undefined ? rest : { ...rest, yTitle: valueTitle },
      examples: [{ stored: { valueTitle: "Orders" }, upgraded: { yTitle: "Orders" } }],
    },
  },
  ```

  Older settings are brought up step by step before they are drawn or
  edited, and the panel stores them at the new version. Settings of a
  newer version than the implementation reads are not drawn: the chart
  says a newer version of Novi made them and offers its table, which
  draws without them; the panel offers nothing to change.

Whose each setting keyed by a value or a name is:

| Setting | Keyed by | Belongs to |
| --- | --- | --- |
| An axis' title, a number's label | | The column its picker chose (`owns`) |
| A before and after's axis title, and whether its sides are swapped | | The columns it compares, and the grouping it compares by (`owns`) |
| `seriesSettings` of a line, area, bar, or row split by a grouping | The grouping's values | "Split by" (`owns`) |
| `seriesSettings` of a scatter or a map | Values of "Color by" | "Color by" (`owns`) |
| `seriesSettings` of a radar | Values of "A shape for each" | "A shape for each" (`owns`) |
| `seriesSettings` of a pie: its slices, "Other" among them | Values of "Slices for" | "Slices for" (`owns`) |
| `seriesSettings` of a treemap or sunburst | Values of the outermost group | The groups chosen (`owns`): another list, even one more level, removes them |
| `seriesSettings` where the series are measures: no split, a combo, a scatter not colored | Measures' column names | Each measure's own column |
| `columns` (a column's title and format), a table's `widths`, `order`, `hidden`, and `bars` | Column names | Each column; dropped when it is gone |
| A gauge's `bands` | Their ends along the dial | The dial, as its ends are: they stay when its number changes |
| A map's regions | | Nothing is set for one: the countries are the ground the points stand on |

### What stored settings draw

`packages/viz/test/corpus/` keeps, for each built-in visualization,
settings as a question stores them (none, its example's, and each option
of its panel's choices and toggles) and the suite's account of what each
draws on the visualization's own example. The account includes the
drawing, the notices in their words and the settings set aside. For each
table passed to Herceg it records the row count and each field's kind
and values. A column or typed array of up to 16 values is kept in full.
Longer ones use the SHA-256 digest of their JSON representation. The
reading tests check the geometry of the marks in the rendered drawing.

A change that draws a stored document otherwise fails
`test/corpus/corpus.test.ts`, naming the document and the first place
its account parts from the one kept. When the change is meant, either:

- step the visualization's `settingsVersion`, with an upgrade, so that
  settings stored before still draw as they did; or
- write the corpus again, and say in the commit which stored settings
  draw otherwise, and why:

  ```sh
  pnpm --filter @novi/viz corpus
  ```

A visualization added gets its corpus the same way; one without a file
fails until it has one.

### Tests

Every visualization in a registry is held to one suite without a test of
its own: `describeEveryVisualization(registry)` in
`packages/viz/test/every.ts`. The built-in ones run in eight parts
(`PARTS`, one file each: `test/accounting*.test.ts`) so test workers
share the run: each part every eighth of the registry's visualizations,
so a chart added falls in one with no list to edit.

Every result is drawn with no settings, and each setting over results that
have, between them, every trait the results have: each grouping, each set
of measures, and each thing wrong with a measure that adds up and one that
does not, by one grouping and two, and along each kind of axis
(`test/plan.ts`). A setting that a chart treats differently where two other
things meet needs a trait of the two in `test/cross.ts`. A chart whose drawings are
few has all of them, and a result of 5,000 groups, which takes a second to
draw and read, is drawn with no settings alone. To draw every setting over every result, for a chart
you change much or another build of Herceg (about twenty minutes of the
processor's time):

```sh
NOVI_TEST_DRAWINGS=all pnpm --filter @novi/viz test
```

**What is drawn.** Every result a visualization says it fits, of:

- the fixtures (`@novi/viz/fixtures`, the sample shop's results);
- a cross of what goes wrong (`test/cross.ts`): names, times, numbers,
  and bins as groupings, alone and in pairs, two times among them; one or
  two measures, both adding up, one, or neither; a value missing in each
  column in turn, at the end, and in every row of one series; negative
  and zero values; 1e-12 beside 1e18; both signs in every stack; a group
  on two rows; a group of no value beside groups named "(empty)" and
  "null"; names alike but for case or a trailing space; one row, and
  none; a row left out, so series do not cover the same positions; a
  period with no rows; a result cut short; and places named two ways,
  with where each lies;
- results hard by their size or their times, each once: 5,000 groups,
  200 series, a grouping of dates, days and hours across New York's clock
  change in its own zone, weeks from a Sunday with one missing, and one
  week;
- every registered visualization's own `example`, its own drawn with the
  settings the example gives.

Each is drawn with no settings, with each option of the panel's choices
and toggles, with the visualization's `variations`, and with settings
the suite makes from the drawing with none: text in every text setting;
for every series a title, a color of the suite's, and each option of
each choice; for every column a title and a format, and a format alone;
every column it chose saved, with a title for each; each picker moved to
another column it offers, a list reversed and grown by one, two pickers
that offer each other's column traded, and a picker it leaves empty
given its first column, with the settings for each series that draws.

**Every control moves.** A control counts as tried only where a setting
gives it a value other than the drawing it is seen against resolved, and
the drawing then differs as that value says: a column chosen is read by
a mark, a list's columns are each read, a text is shown or labels a
field Herceg is handed, a color saved is drawn, and any other value
changes what is drawn as the one value changed. A control no setting
moves is tried again over a setting that held it less its value, then
over each variation; one still left fails, naming it.

**What a drawing holds.** Drawn so, a visualization:

- draws, as Herceg's static renderer (or its renderer's `toSVG`) accepts;
- draws every row or counts it in its issues (`test/accounting.ts`, by
  what each mark hands Herceg and Herceg's documented rules);
- leaves out nothing Herceg reports leaving out unless its issues count
  it (`test/omissions.ts`, from `renderToSVG(options, { report: true })`).
  Marks Herceg reports as `unreported` (gauges) are listed in
  `test/omissions.test.ts` with what holds them instead;
- hands Herceg the result's values exactly (`test/prepared.ts`), read
  from what Herceg was given: each mark's own table and channels, which a
  built mark gives (`mark.table`, `mark.spec`; `test/handed.ts`).
  Every row of every data mark's table is a row of the result, each field
  holding its value digit for digit; a row filled in holds no amount; a
  pie's "Other" holds the sum of what it gathers; a bin the query made
  may stand anywhere in its bin; a place of several rows of a measure
  that adds up (a radar's spoke, a heatmap's cell) is summed;
- reads the columns its settings choose (`test/roles.ts`): which column
  each picker holds is worked out by the suite from the result and the
  stored settings, by the panel's own filters; a mark that reads a column
  no setting chose fails, as does a choice nothing reads. Where a chart
  places its marks by fields of its own (a timeline's bars, on the lines
  of their lanes), the columns those fields are labelled as count as
  read, and so do those its tooltip names the mark by; of an arrow
  between two rows, the number and the groupings those rows tell
  (`test/compared.ts`);
- draws what the numbers are (`test/read.ts`): each mark is read back
  from the SVG Herceg draws (`test/drawn.ts`) and compared, row by row,
  with the result's own values. Each value not counted as left out has
  its mark (a bar's length, a point's place in any of Herceg's symbols,
  an area's thickness, a slice's share, a heatmap cell's place, size, and
  color on its scale, a cell's text); nothing stands for no value; along
  a number or time axis, no bar covers another, crowded places are read
  in the pixel columns Herceg draws them in (each series' lane from zero
  to the nearest end of its rows there, then on to the farthest), and only
  stacks of places closer than a stack's least width (2 pixels) share
  pixels;
  no bar passes the plot's edge; a line follows its axis' order; every
  mark is declared; each issue is in the chart's description;
- draws each row where it belongs (`test/placed.ts`): a bar in the band
  the axis names for its place, from its bottom to its top in a stack
  (pairs that stack, each measure apart); each series' marks in that
  series' color; each legend entry naming the series drawn in its
  swatch's color; every pair in its mark's color scale by its parts;
- writes what its rows are (`test/texts.ts`): value labels, the names
  along a category axis and their order (the result's, rising, or
  falling, as set), legend entries, a pie's and a funnel's labels, a
  tile's number, and every tooltip Herceg writes as a title (up to the
  5,000 it writes in one SVG): those of bars, lines, points, areas,
  heatmap cells, a calendar's days, segments, a map's countries, sectors,
  funnel stages, and waterfall steps word for word, each held to the result through the column's display, and any
  other chart's for the numbers they write, each one its rows say (a
  value, a group's total, a share, a scale's ends that hold what is
  drawn, or what Herceg reckons of rows within their extent); its text alternative writes a bar's, a line's, an
  area's, or a point's values as their columns do, and where a value
  axis writes its ticks short ("48.2K") no tooltip or text alternative
  does;
- ticks a value axis whose measures are whole at whole numbers, each
  where it stands (`test/whole.ts`);
- draws the items Herceg lists of it, and stands for their rows when
  clicked (`test/clicks.ts`): Herceg's list of what a static render
  drew (`renderToSVG(options, { report: "items" })`: each item's key,
  series, rows, and box) is held to the suite's own working-out of each
  mark's items (each listed item's rows are an expected item's, inside
  the plot; an expected item not listed fails unless rows were cut off;
  a bin Herceg made holds the rows its interval does, the last closed),
  and each is clicked with Herceg's key, series, and rows, and read as
  the page reads it: the values a click names select, among the rows
  the mark draws, exactly the item's rows, and name a measure only of
  its one row; a Sankey node and a hexagon name nothing, and an item
  whose rows no grouping it draws tells from others (a network's thing, a
  density's cell of several of a summary's rows) says the groups of its
  number. Only a mark Herceg names unlisted is clicked through items
  of the suite's own making; `test/items.test.ts` records which marks
  those are, and why. A table's cells, a pivot's, and a tile are
  clicked too;
- says what a set end cuts off, counted by the suite's own arithmetic,
  and is read the same with its value axis hidden;
- says each of its notices in its export and in its picture
  (`drawPicture`, whose notices are its drawing's, no more and no fewer),
  and nothing the table of notices (`test/notices.ts`) does not hold;
- writes no key, such as the empty group's, as text;
- is refused naming the column, or drawn without it in a list, when a
  column it was saved with is gone; never drawn with another, or under a
  title written for the one gone.

And every result draws as its automatic choice. A visualization that
takes series is also drawn at a phone's width and in the smallest card,
240 by 160 (`test/sizes.ts`), where every series is named by the suite's
own naming, no bar or point stands past the plot's edge, and no word is
written over another.

For all that, a definition declares:

| Declare | So the suite can |
| --- | --- |
| Each Herceg mark's `id`, and in `marks[id]` its `table`, `dimensions`, and `measures`; other marks in `annotations`, and the words of those across the chart in `lines` | Read what each mark draws, and of which rows; any other mark fails, and any words on the chart that are not a value, a name, or a line's |
| Rows left out, in `issues` (`IssueList`) | Count them, and find them in the description, the export, and the picture |
| `truncated` from the result | See a result cut short said |
| Column pickers in `panel`, with what each `owns` | Move each, save each chosen column with a title and each series with a name, then take the column away |
| `variations` covering every number and band list of the panel, and a choice of a column that draws series where the suite's first choice cannot (a map colored by its one grouping) | Draw each result with the settings that change it |
| An element's own count in `issues` | Account for it: the suite cannot read a drawing it does not know, so an element's own test checks what it draws |

The suite reads Herceg's bars, histograms, lines, areas, points (and
points that each stand for a group of rows), pies, funnels, treemaps,
sunbursts, gauges, candles, waterfalls, level spans from one time or number
to another (Herceg's segments, bars or arrows by their dots and heads, and
bars a chart draws itself as a `custom` mark of two fields along x on a line
of y, read by the end its tooltip names, `test/spans.ts`), a map's
countries, heatmaps (in bands, or between edges) and calendars of up to
4,096 cells, and tiles, tables, and pivots. What it knows of a kind of
Herceg mark is registered once, in `MARK_KINDS` (`test/read.ts`): read, or
why not (a box plot's quartiles need Herceg's method; a violin's outline is
an estimate its own test holds to one worked out apart; a hexagon is held to
the rows nearest its center, not to its shape; a network's things and links
are held by the items Herceg lists, not by where they stand; a Sankey's
flows, a radar's spokes, and where a map's points stand are not measured). A
chart drawing a kind of mark not registered fails, whichever chart it is; a
chart adds nothing to the list. Marks not read still have their rows
accounted for and their values held by what they hand Herceg. A
visualization that draws itself is named, with why, in the `unread` list the
suite is given; one named there that draws Herceg marks fails, as does one
not named that draws itself.

**Known faults.** A fault the suite finds that is not mended yet is
listed in `test/known.ts` (and `KNOWN_SMALL` in `test/sizes.ts`) with
why it is left and an example that shows it. A listed fault is left out
of its visualization's failures, under the results and settings its
`where` names if it names any. One that is mended is taken out:
`test/known.test.ts` fails once its example does not show it, and the
suite, where it draws every setting, once no drawing does.

**Too small for any screen.** A part a billionth or less of the largest
its axis or mark draws (a bar of 1e-12 beside one of 1e18) is drawn true
to its size, short of a pixel at any size: the suite neither looks for
it nor refuses it where Herceg lists it.

**The checker is tested** by charts made to be wrong
(`test/mutants.test.ts`), each failing for its own reason: one that
scales its values, draws nothing, drops a row, covers a bar with
another, covers a month's bar with another, draws its rows in another
order, clips its bars unsaid, or draws a mark it does not declare; one
whose axis names A's bar B, B's C, and C's A; one whose legend swaps
two series' names; one that hands Herceg 100 for 100.4; one that
doubles its values and says a row is cut off, or only with its value
axis hidden; a heatmap, a box plot, a violin, a density, a network, a
tree, a Sankey, a radar, and a map that double theirs; bars of Cost
under Revenue; a heatmap colored by another column, or handing Herceg
another table than it declares, or with a color scale past its values;
value labels and tooltips of 999; an axis that names A, B, C as X, Y,
Z; a line that runs A, C, B; a line whose issues blame the wrong column
for the row Herceg leaves out; points drawn as diamonds and in every
symbol; a table whose order and bars whose Show values change nothing;
clicks that stand for nothing, or all for one team; pairs over each
other, or in one stack; a heatmap that averages a cell and a radar that
shows a spoke's last row of a sum; a pivot that adds up a measure that
does not; and a line that drops its legend on a phone.

A visualization registered from outside the package runs the suite in one
line, as `test/extending.test.ts` does:

<!-- held by packages/viz/test/extending.test.ts -->
```ts
describeEveryVisualization(registry, {
  only: ["ranked-list"],
  unread: { "ranked-list": "It draws itself; the tests below read what it draws." },
});
```

Each built-in visualization also has a case for the conformance tests
(`test/conformance.ts`), which `definitions.test.ts` requires:

<!-- held by packages/viz/test/visualizations/pie.test.ts -->
```ts
import * as fixtures from "../../src/fixtures.ts";
import { pie } from "../../src/visualizations/pie/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(pie, {
  fits: fixtures.revenueByCategory,
  misfits: { result: () => fixtures.revenueByMonth(), reason: /grouping of names/ },
  stored: { dimension: "product__category", value: "sum_total", style: "pie" },
  resolvesTo: { dimension: "product__category", value: "sum_total", style: "pie" },
  gone: { value: GONE },
});
```

They check that it fits the result it is for and says why it does not fit
another; resolves complete settings from none without issues, keeps stored
settings that make sense, and refuses a stored column the result no longer
has; draws with its defaults and the stored settings, in the page's colors
and an export's; and accounts for every row over its own result with
missing, infinite, negative, and zero values in each column in turn, and
one row.

The web app's tests draw every registered visualization in happy-dom
without console errors or warnings, each on its own example; save its
picture where it draws one, holding its title and notices as text; and
read every panel for the order and words above. `packages/viz`'s
picture tests write every registered visualization as a picture in both
modes, and its version tests hold each implementation's steps to the
settings stored at each older version.

```sh
pnpm --filter @novi/viz test     # the suite, the conformance tests, and the rest of viz
pnpm --filter @novi/web test     # every visualization drawn, clicks, panel, picker
```

To see it, `pnpm dev` and open `/dev/visualizations`: every registered
visualization on its example at a card's size and a page's, the picker
and the settings panel live, every state, the cases drawn exactly
("Drawn exactly"), and an added visualization. `apps/web/scripts/screenshot.mjs --strict` shoots the
gallery a section at a time and fails on console errors and warnings.

### The example

Two visualizations are written outside the package with nothing but the
public API, and registered:

| Where | What it shows |
| --- | --- |
| `apps/web/test/visualization/dot-plot/` | The dot plot of this guide: its definition and its implementation, each in its own file. |
| `apps/web/test/visualization/extending.test.tsx` | The dot plot (Herceg options) and a ranked list (draws itself, asks to draw a few names automatically), in a group of their own: listed by the picker with their icons and reasons, a settings panel from their description with sparse storage and reset, drawing, the rows the dot plot leaves out said beside it, every state, the table view, and clicks. |
| `apps/web/test/visualization/guide.test.ts` | Holds every block of code in this section to the file it names. |
| `packages/viz/test/extending.test.ts` | The ranked list through the conformance tests and the suite, ranked and grouped by the registry, drawn as SVG for exports with a bar for each number it can draw and the other rows counted, and its clicks read. |
| `apps/web/src/features/dev/rankedList.ts` | The ranked list in the developer gallery ("An added visualization"). |

### What still takes shared code

- A built-in visualization is one line in `src/definitions.ts`. One added
  from outside registers itself and changes nothing.
- A kind of drawing beyond the five, or a new control kind for the panel,
  changes the contracts and the web app.

## Adding a data source engine

An engine is a **driver** (`packages/connectors`) that connects, lists
tables, and runs statements, and, when it speaks SQL, a **dialect**
(`packages/sql`) that writes the compiler's SQL for it. The server, the
query pipeline, sync, and the web app know an engine from the registry
alone; nothing else names it. One rule decides what an engine offers:
**the same meaning on every engine, or not offered.** A function the
dialect cannot write with the meaning its definition states is left out,
and the builder does not offer it there.

### The files to write

| File | Holds |
| --- | --- |
| `packages/connectors/src/drivers/<id>/driver.ts` | The driver: id, display name, whether it is experimental, connection form, capabilities, statement limits, and `connect`. Helpers of its own sit beside it (ClickHouse's `types.ts` reads its type names). |
| `packages/connectors/src/index.ts` | One export. |
| `packages/sql/src/dialects/<id>.ts` | The dialect. |
| `packages/sql/src/dialects/index.ts` | One export. |
| `apps/server/src/engines.ts` | One entry in `builtinEngines()`: `{ driver: clickhouseDriver(), dialect: clickhouse }`. |
| `packages/connectors/test/engines/<id>.ts`, and one line in `engines/index.ts` | The engine's descriptor for the drivers' tests: how to start it with the conformance fixture, and what it can show ([The tests' descriptors](#the-tests-descriptors)). |
| `packages/sql/test/engines/<id>.ts`, and one line in `engines/index.ts` | The engine's descriptor for the compiler's tests: how to open it, its types, its SQL for times, and its differences. |
| `packages/connectors/test/<id>.test.ts`, `packages/sql/test/<id>.test.ts` | Its own behaviour, and what must hold in its statements as text: parameter types, quoting, declared settings. |
| `scripts/<id>-test-server.mjs` | For an engine tested on a server of its own: what starts it, and which suites it is started for ([The suites and how to run them](#the-suites-and-how-to-run-them)). |
| `apps/web/scripts/walkthroughs/<id>.steps`, `sources/<id>.mjs` | A walkthrough that adds a data source on it, where one shows what the others do not, and the list of its walkthroughs, each naming the one it runs `after` and what it is served by (`serve`). |
| `packages/sql/test/engines/registered.json`, `packages/connectors/test/support/registered.json`, `apps/web/test/admin/engines.json` | Written by `pnpm fixtures` from the server's engine list, never by hand: the engines the tests must describe, their dialects, their languages' syntax, and the time types their dialects classify; the web app's tests fill in and test the engine's form. `pnpm test` fails while one is out of date. |

No shared test names an engine: each reads what the descriptors declare.
The registry tests (`registry.test.ts` in both packages) hold the
descriptors to `registered.json`, so an engine the server registers and
the tests do not describe fails there, not passes with fewer cases.

An engine must hand over complete text on both sides of a comparison.
Test a key with an embedded NUL beside its prefix, including a bound key,
a SQL question, a group and a continuation. If the client library reads
only a prefix, provide a lossless representation at the driver boundary
and undo it before metering or decoding a row. SQLite declares this in
its driver's `wholeText` projection. Its dialect keeps checked text
inside the database until then. Never let shared code guess by engine id.

What is sent must be what is run, too. A run's values and its SQL may
hold U+0000
([Text the database can hold](architecture.md#text-the-database-can-hold)),
and a library that takes C strings, or a protocol that ends them with a
zero byte, reads a statement only up to it: a filter written after it is
gone, and the answer is another query's. Call `checkWholeText` on the
statement's text there. Bind a value whole, or let the engine refuse it as
`query-failed`; neither is ever `datasource-unavailable`. The conformance
suite sends both.

An engine that speaks another's protocol builds on that driver's shared
module instead of copying it: Redshift's driver is a `WireEngine` (its
preamble, reset, types, errors, how it stops a statement, and how large a
row can be) given to `WirePool`, plus its own catalog. A dialect shares
pieces the same way (`dialects/common.ts`, `dialects/case.ts`).

Import the engine's client in `connect`, not at the top of the module
(`const { default: client } = await import("mysql2")`): every server
registers every engine, and [loads a package at its first
use](architecture.md#extension-points). Its types come from `import type`.

What a driver is built from is exported from `@novi/connectors` and
supported (`packages/connectors/src/driver-kit.ts`), so an engine written
outside the repository needs no import by source path:

| For | Exported |
| --- | --- |
| A run and its stops | `RunControl`, `untilStopped`, `runLabel`, `stoppedError`, `CONFIRMED`, `unconfirmed`, `waitedOut` |
| Rows | `BatchStream`, `BatchSource`, `COMPLETE`, `cutBy`, `ByteMeter`, `BATCH_BYTES`, `READ_SLACK`, `valueBytes`, `rowBytes`, `droppedRow`, `binaryText`, `Lines`, `JsonRows`, `UnreadableAnswer`, `TOO_LONG`, `NO_ROOM` |
| Room | `RunRoom`, `unboundedRoom` |
| Statements | `checkStatement` (one statement, reading only, read by the language's declared syntax), `checkWholeText` (no U+0000, where the library or the protocol would end the text there), `lex`, `leadingKeyword`, `hasWord` |
| PostgreSQL's protocol | `WirePool`, `WireEngine`, `POSTGRES_WIRE` (PostgreSQL's own differences, to spread), `postgresTypeParser`, `postgresTypeName`, `postgresBaseType`, `postgresTemporalStorage` |
| Servers and their forms | `serverForm`, `readServerSettings`, `ServerSettings`, `tlsOptions`, `connectChecked`, `checkedSocket`, `checkedAgent`, `ResourcePool` |
| Addresses a service gives | `prepareOutbound`, `openOutbound` (an answer read as it arrives), `sendOutbound` (one held whole), `STORAGE_CALLER`, `OutboundError`, `trustedBeside` (an authority trusted beside those Node and its operator already trust) |
| Settings and errors | `textSetting`, `requiredText`, `secretSetting`, `certificatesSetting`, `integerSetting`, `choiceSetting`, `queryFailed`, `numberOverflow`, `resourcesExhausted`, `isExhausted`, `strayValue`, `unavailable`, `invalidSetting`, `multipleStatements`, `notReadOnly`, `emptyStatement`, `networkMessage`, `tlsMessage`, `TLS_REFUSED`, `redact`, `messageOf`, `errorField` |
| Limits | `DEFAULT_STATEMENT_LIMIT` |

A dialect is built from `@novi/sql`'s entry point. The engine's two parts
are written anywhere, and [a build of one's own](#a-build-of-ones-own)
passes them to the server together, after Novi's:

<!-- held by apps/server/test/support/own-build/main.ts -->
```ts
engines: [
  ...builtinEngines(),
  { driver: myDriver(), dialect: myDialect },
```

`apps/server/test/support/own-build/engine.ts` holds that engine whole, in
one file: a driver over a database in memory and a dialect. The server
started with it adds a data source on it, reads its tables, and answers
questions (`own-build.test.ts`). `apps/server/test/engines.test.ts` takes
others the same way inside a test. [The example](#the-engines-example) is
an engine run through both packages' suites.

### Running an engine in a child process

For an embedded engine, register the object returned by
`hostedDriver(description, hosting)`. The description is the driver
without `connect`. Keep the binding and all engine work in a separate
module whose default export is `serveDriver(settings => ({ connect }))`.
Both helpers come from `@novi/connectors`. The entry must be a file Node
can import directly, including when deployed.

- Set `hosting.entry` to the module URL relative to the registration
  (`new URL("./engine.ts", import.meta.url)`). List the dialect's
  language ids in `languages`.
- `configure(config, context)` validates the form and returns the engine's
  native memory allowance in MiB (`nativeMb`, default zero) and any
  serializable driver-specific `settings`. The driver in the host
  validates the form again, uses the supplied context for every file
  and host check, and applies the session it receives.
- Set `exclusive` in that return value to the maximum number of hosts
  for a pool if stopping one statement requires killing its process.
  Otherwise statements normally share a process. The server may run
  statements in separate hosts after an unexpected exit. Each opens
  the same source for reading and has its own work folder. Each must
  interrupt individual statements and confirm them through `lingering`.
  Make each `batches.next()` and listing page advance only on demand and release
  the cursor on return. A stopped read must settle before releasing its
  connection.
- Where a shared host works on only so many operations at once (its
  engine's connections), return that number as `atOnce`. This bounds
  all the pool's operations together, including hosts running apart.
  More then wait at the server for one to end, where a run that waits
  holds no room and no request to the host runs out its time. Nothing
  sent to a host may wait there for another operation to end; the
  drivers' suite checks it ("takes no room while its run waits for a
  connection").
- Keep values in the driver contract's plain shapes. Child process
  advanced serialization preserves bigint. Translate binding errors
  inside the host into bounded `NoviError`s. Neither stacks nor native
  exceptions go to the server. See [engine hosts](running.md#engine-hosts)
  for process and memory limits.

### The driver

The contract and its rules are written beside its types
(`packages/connectors/src/types.ts`); the conformance suite checks them.
In short:

- **One statement, reading only.** Refuse a second statement and what
  writes, where the driver can tell. `capabilities.readOnly` says how the
  engine itself keeps a run from writing: a rolled-back read-only
  transaction, a read-only connection, the engine's read-only mode per
  statement (ClickHouse's `readonly = 2`), or none.
- **Values are bound, never written into text.** An engine with typed
  parameters takes each value's type from `RunRequest.kinds`.
- **A run has an identity in the engine**: `RunOptions.runId` as the
  statement's id, label, or comment, and `RunHandle.engineId` saying what
  the engine called it.
- **How many statements at once.** `defaultStatementLimit` is how many
  statements a source of the engine runs at once, all servers together,
  unless an administrator sets another number: `DEFAULT_STATEMENT_LIMIT`
  (16), or fewer for an engine with a fixed number of slots (a
  warehouse's queue). `statementLimitPerServer` is true only where each
  server reads its own copy of the data (a synced source's), so the limit
  holds on each server instead of being divided among them.
- **A change in what a value reads as is a new revision.** Raise
  `readingRevision` (1 where left out) with any change that makes a stored
  value arrive as another text, number, time, or type, or as missing where
  it was not. Saved results are known by it, so none read the old way is
  served, or joined with values read the new way.
- **Limits are stated, and the engine enforces what it can**, never
  cutting a result short of what Novi's own limit keeps. Novi's measure is
  what cuts a result; an engine's limit is a backstop that fails the run
  with an error the driver recognizes, or ends the rows saying they were
  cut. A limit that cuts silently is either one whose cut the driver can
  infer exactly (a row limit that always returns at least its rows: fewer
  rows means the end was reached) or is not set, and a profile's own is
  overridden.
- **The rows end saying how.** `BatchSource.read` returns a batch or a
  `RunEnd`: `COMPLETE` only when the engine said there are no more rows,
  `cutBy("rows")` or `cutBy("bytes")` otherwise. There is no silent early
  end: rows that end without a `RunEnd` are taken as cut.
- **Cancelling works at every point, answers at once, and is accounted
  for.** `capabilities.cancellation` says how firmly: `confirmed` only
  when the engine is told to stop the statement and every stop is
  confirmed or reported as not. The caller is answered as soon as it
  cancels; the stop goes on to the engine. Hand every stop you send the
  engine (a cancel, the time limit, the caller stopping early, `close`)
  to `RunOptions.lingering`, once, as a promise that never rejects and
  settles with a `StopOutcome`: `CONFIRMED` when the engine said the
  statement ended, `unconfirmed(reason)` otherwise, waited out to the
  engine's own time limit for the statement (`waitedOut`). An engine with
  no time limit of its own that cannot confirm a stop (InfluxDB) waits
  out the run's own instead (`RunControl.engineLimit` from the run's
  start), and says why in the reason. The request to
  stop goes on a connection of its own, not one a statement holds, and
  of a fixed number the source's form or docs state.
- **The run's room bounds what the driver holds** (`RunOptions.room`, a
  `RunRoom`). Take what the statement runs on (a connection, a thread)
  through `RunControl.leased(acquire, giveBack)`, and send the engine
  nothing before it resolves. It takes the run's first room at the moment
  you hold the connection (`room.first()`, which never waits); where the
  room is not there it hands the unused connection to `giveBack`, waits
  for the run's turn holding nothing (`room.turn()`), and acquires again.
  So a run waiting for memory holds no connection, and a run waiting for
  a connection holds no memory. An engine reached by requests, with no
  connection to hold, takes a slot of a `ResourcePool` as large as its
  form's connections the same way (ClickHouse, InfluxDB). Count every
  row you take in from the engine with `room.take(bytes)`, rows read
  ahead of the reader included, and give it back as you hand it over (a
  negative count; `BatchStream` does it for a batch); report what you
  hold with `RunHandle.readAhead`.
  Beyond what you count, hold `READ_SLACK` at most of your own (what
  your client library buffers beneath you is its own: say it in the
  [running guide's table](running.md#statements-at-once-and-memory)), the
  first `MESSAGE_BYTES` of a message that is not a row, and one row your
  client library hands over whole before you can measure it, until you
  measure it. Where you can see a row's size before taking it in, and
  leave it at the engine by not reading on (a protocol's header, an HTTP
  stream, a native chunk), ask for its room with `room.ask(bytes)` and
  wait, then take that row in without measuring it against the room
  again (a room is granted only as far as the result's limit, and past
  it a take is counted all the same); a row already in hand that `take`
  refuses is dropped and handed over as an `OversizeValue`, its size kept
  (`droppedRow`), and the rows end. Never hold a row through a wait, and
  keep nothing of a run once it is released: what lives with a connection
  (a gate, a parser, a cursor's last read) lets go of the run's rows and
  callbacks. `ByteMeter.rowLimit` says how
  much of one row the reader may take in now (what the run may still
  read, or `RunOptions.maxRowBytes` where that is less: a download reads
  a gigabyte in all and no row of more than 64 MB): a row past it is not built
  (stop reading, and end the rows with `cutBy("bytes")`), or is handed
  over as an `OversizeValue` where its size is known without holding it.
  What arrives in pieces is scanned once, not joined and split again.
  Watch a client library's stream where it reads whole messages
  (`row-gate.ts`, `packet-gate.ts`), or measure where the engine keeps a
  value (DuckDB's vectors), and say what is left that the driver cannot
  bound, in its row of [Statements at once and
  memory](running.md#statements-at-once-and-memory). The conformance
  suite measures this with a 16 MB value and a 1 KB budget, and with a
  room that records what it is asked, told, and given.
- **An error after rows began ends the result with that error**, never as
  a complete result.
- **What a run read is reported however it ends** (`RunOptions.reportRead`),
  where the engine says: progress as it arrives, and the totals with
  `final: true` once the statement has ended, whether its rows were
  complete, cut, stopped, or failed. Where the engine records totals only
  after the statement ended, ask its record then, by the run's label, and
  report them late: the pipeline updates the run's record. Say nothing
  where the engine does not.
- **Errors come from the protocol's own error messages**, never from
  searching rows or text for words that look like one. Keep only the first
  `MESSAGE_BYTES` of each diagnostic as it arrives (`MessageHead` or
  `readMessage`), counting what is dropped. Pass the original length and
  the connection's secrets to `queryFailed`, `resourcesExhausted`, or
  `databaseDetails`. A parser failure ends its connection and fails the
  statement. An exception thrown from a socket listener must be caught
  there, before it can leave the event loop.
- **Keys as the engine keeps them**: `primaryKey` only when the engine
  enforces it; a key it only declares is `declaredPrimaryKey`, and a
  foreign key it does not check has `enforced: false`; a sort key that is
  not unique is `sortKey`.
- **The main time column is one the engine keeps the table by**: `mainTime`
  names the date or date and time a table is partitioned by, or else
  sorted by; `timeOfKeys(columns, partitionKey, sortKey)` finds it. Where
  a part of a key is an expression, give the columns it names
  (`[["at"], "site"]`), read as the engine writes them: whole names, in
  the key's order, and no word of the engine's own that a column is also
  called (`EXTRACT(YEAR FROM placed)` names `placed`, not `year`). A part
  that names two times is passed over. It is
  null where the engine keeps the table by no time or does not say: never
  a guess from a column's name, since a large table opens on a recent
  period of it ([Large data](architecture.md#large-data)) and a filter on
  a column the engine does not keep the table by reads all of it. A time
  the engine keeps as a number or text is an administrator's to name.
- **Estimates come from the engine's own statistics**: `rowEstimate` is
  null where it keeps none, and never a count. A table made of partitions
  has its partitions' together.
- **One table that cannot be read does not end the listing.** List it with
  `unread`, saying why in the engine's words (through `databaseDetails`, as
  an error's) or your own, and go on: a sync keeps what it has of it. Never
  list it without columns, which says they were dropped, nor leave it out,
  which says the table was, nor with some of its columns, where a row of the
  catalog lacks a name or a type. Reject where the catalog, a schema of it,
  or the way there fails: before you hold a table to be at fault, see that
  one that was read still can be.
- **What a service names is text it supplied.** A table's name is told as it
  is where it is a table's name. In an error, a warning, or a state, it goes
  through `engineText` with the connection's secrets, as a message does: a
  service may echo a key as a name. The server does so for a sync's state with
  the secrets as they were saved, so use a secret as it was saved: refuse a key
  or a token with blanks around it, and do not trim it on its way. Where a
  secret holds several (a key's file, with a private key and its name in it),
  the driver looks for each in what the service says beside its rows, and
  refuses the answer.
- **A listing reads no rows.** Where the engine's catalog can name a type
  that says nothing of a column's values, the driver sets `typeAssumed` on
  the column and declares `resumesListing`, and the dialect declares the
  statement that tells what the values are (`Dialect.readKinds`). The sync
  runs it through the pipeline, as upkeep, before it records the table.
- **No connection is left behind**, and none returns to the pool with
  session state.
- **Every connection goes through the `ConnectContext`**: `resolveHost`
  for every address it connects to (so `NOVI_ALLOWED_HOSTS` and the
  refused ranges hold on each new socket), `resolveFile` for files, and the
  dialect's `session` applied exactly.
- **Errors in words a person can act on**: a `NoviError` with a code, a
  message that says what to do, and the database's own message in
  `details`, never a password. Of what `connect` and `test` throw, Novi
  takes the form's secrets out before anyone or the log is told.

#### One run, from request to last batch

For an engine whose client streams rows from a cursor and stops a
statement by its label; the helpers are exported from `@novi/connectors`.

1. **Start.** `new RunControl(options)` watches the cancel signal and the
   time limit. The statement is labelled `runLabel(options.runId)`, and
   the connection is taken with `untilStopped(acquire, control)`, so a
   cancel while waiting answers at once. Every stop is handed over as it
   is sent: `control.onStop(() => options.lingering?.(stop(label)))`,
   where `stop` settles with `CONFIRMED` when the engine says the
   statement ended, or with `unconfirmed(reason)` through
   `waitedOut(deadline, …)` at the engine's own limit for the statement
   (`RunControl.engineLimit`), and never rejects.
2. **Columns.** The statement is sent and its columns awaited. A failure
   here gives the connection back and throws
   `control.settle(translate(error))`: the stop's error if the run was
   stopped, the engine's otherwise.
3. **Batches.** `batches` is a `BatchStream` over a `BatchSource` whose
   `read` frames rows by bytes and returns how they ended once they have
   (`packages/connectors/test/batches.test.ts` runs it):

   <!-- held by packages/connectors/test/example/batches.ts -->
   ```ts
   const meter = new ByteMeter(options.maxBytes, options.maxRowBytes);
   let end: RunEnd | null = null;
   async function read(): Promise<DriverValue[][] | RunEnd> {
     if (end !== null) return end;
     meter.begin();
     const rows: DriverValue[][] = [];
     for (;;) {
       // The client takes in no row longer than the run may still read, or than a row may be.
       const row = await cursor.next(meter.rowLimit);
       if (row === null || row === TOO_LONG) {
         // Null: the engine said there are no more.
         end = row === null ? COMPLETE : cutBy("bytes");
         return rows.length > 0 ? rows : end;
       }
       rows.push(row);
       // False once the batch holds about BATCH_BYTES, or a value was replaced
       // by an OversizeValue: the stream then ends cut by bytes.
       if (!meter.add(row)) return rows;
     }
   }
   ```

   Where the engine's row limit is set at `maxRows`, rows that reach it
   end with `cutBy("rows")`. A batch you counted in the room as you built
   it can be returned as `control.counted(rows, meter.batchBytes)`, so the
   stream does not measure it again as it hands it over; a row measured
   already goes to `meter.add(row, bytes)` with its size.
4. **End.** `BatchStream` calls `release(complete)` once, whatever ended
   the rows: the cursor closes, a statement still running is stopped (and
   that stop handed to `lingering`), and the connection goes back, or is
   destroyed if it cannot be reset.
5. **Usage.** `reportRead` gets the engine's progress with `final: false`
   while rows arrive, and its totals with `final: true` once the
   statement has ended, however it ended. An engine that records totals
   only afterwards is asked then, by the label.

| The rows end by | `batches` ends with | `lingering` gets | The last `reportRead` |
| --- | --- | --- | --- |
| The last row | `{ complete: true }` | nothing | the totals |
| `maxBytes` or `maxRows` | `{ complete: false, cut: "bytes" }` or `"rows"` | the stop of what still runs | the totals |
| The caller's `return()` | `{ complete: false, cut: "stopped" }` | the stop of what still runs | the totals |
| A cancel or the time limit | the error `query-cancelled` or `query-timeout` | the stop | the totals, once the engine has them |
| An error from the engine | that error, translated | nothing | the totals, where the engine records them for failed statements |

An error the engine gives because a statement needed more than it gives
one (memory, or the disk its sorts may write) is `resourcesExhausted`,
not `queryFailed`: the server reads that kind, never the engine, and a
window of a large table that skips rows and fails so is told as the
reading's own refusal (sort or filter to reach those rows), with none of
the engine's words. Each driver names its engine's codes: PostgreSQL's
and Redshift's class 53 (but too many connections), ClickHouse's 241 and
243, the MySQL family's 1021, 1037, 1038, 1041, and 1114, DuckDB's and
InfluxDB's messages.

An engine that lets a column hold values of another kind than its
declared type can refuse an answer over one with `strayValue`, where the
request says that the text is a person's own (`RunRequest.byHand`). The
driver gives the column's place, its label and the two kinds; the server
words the refusal with what the person can do in the SQL. In a statement
Novi compiled, hand the value over as it is.

The connection form has a label for each setting and a placeholder where
the format helps. Help under a control is the exception, a few words
where a wrong value does harm; settings most people never change are
`advanced`. Sections group settings by space alone: leave out their
`title` and `description`, since a form has no headings inside it. What each setting means goes in the engine's section of
`docs/running.md`.

A setting that holds certificates is a `secret` control with
`certificates: true`, read with `certificatesSetting`: any other text, a
private key above all, is refused with words when the form is sent, before
anything is stored.

A secret the service may repeat in an error, as part of its own words,
declares the fewest characters it has (`minLength`), at least
`HIDDEN_FROM` (`message.ts`): fewer are not hidden in those words, since
they would take ordinary ones apart. A shorter one is refused with words
when the form is sent, before anything is stored.

### Offering names on a form

A connection form can offer names as soon as the person has filled in
enough to ask the service. The same control works on a synced kind or a
sign-in provider.

<!-- held by apps/server/test/form-choices.test.ts -->
```ts
{
  kind: "listed",
  key: "book",
  label: "Book",
  list: "books",
  requires: ["address", "token"],
  multiple: false,
  required: true,
},
```

- `list` is the owner's name for the list. Only visible controls in
  `requires` must have values. A saved secret counts until it is replaced
  or removed, unless the server cannot read it. A driver that offers schemas for the sync filter declares
  `schemaChoices: { list: "schemas", requires: [...] }` beside its form.
- `multiple: false` stores one name as text. Several are lines of text.
  `commas: true` also reads comma-separated names. Use `ignoreCase: true`
  if names differing only in case refer to the same thing. For one extra
  field per name, give its `detailLabel`. Each line then holds `name: detail`.
  The first colon and one optional space separate the fields. The rest
  of the detail is exact. Both formats trim the name before comparing it.
  Use `listedRows` from `@novi/core` for the same reading as the form, or
  `listedRow` per line to check for duplicates yourself. The sync filter
  keeps its own array of exact schema names, including commas and blanks.
- Implement `listChoices(config, context, { list, search, limit, signal, heldSecret })`.
  Read only the connection details you need from this partial form. Use
  the driver's usual checked connection, a synced kind's `context.fetch`,
  or the provider's second argument (its checked fetch). Pass the signal,
  report any credentials obtained with `heldSecret`, and release resources
  on every exit. Bound the number of pages even when a service returns
  empty ones. Ask for the search at the service where possible, otherwise
  filter the bounded page locally.
- Return `{ choices: string[], more }` with at most `limit` names. Give
  the number left out, zero for a complete list or null when the total
  is unknown. See [Security](architecture.md#security) for the limits.
  The person can type another name even if listing fails. Validate names
  on the connection test as usual.

### The dialect

The contract is `Dialect` in `packages/sql/src/dialect.ts`, and
[Architecture: The compiler](architecture.md#the-compiler) lists what a dialect
covers. What most often needs care:

- **Stored column comparisons** (`keyTypes`). Declare the exact pairs
  and how to write them as described [below](#stored-column-comparisons).
- **Functions** (`functions`): each one written with the meaning its
  definition states, including what a missing argument gives. One it
  cannot write that way is left out, and one it can write that way for
  some types only names the others in `withheld`: the listings, `resolve`,
  the planner, and the compiler all read it there, and no screen has a
  rule of its own.
- **Time** (`time`): how each way of storing time reads (`time.read`),
  which of them sort as their times do (`time.ordered`, so filters stay
  ranges of the stored column), truncation and arithmetic in a zone, and
  `instantAs` when a column of a type without a zone holds instants and an
  instant must be bound as its reading to compare with it as stored.
  Opt into `time.readableWithinCalendar` only if every ordered storage
  reads every value between two bounds in years 1 through 9999.
  Open ranges still check whether the reader can display the value,
  and so do counts and groups ("Times that show blank" in
  [Time](architecture.md#time)): write the check so the engine works its
  constants out once, not for each row.
  The shared tests allow the declared presence checks beside the bounds
  and require the bounds themselves to compare the bare column.
- **Columns of SQL questions** (`nativeColumns`). Set `reference` to
  `qualified` when the engine reads the table alias and quoted column
  separately. Use `unqualified` when the engine reads a qualification
  as part of a name and refuses an unknown quoted word. Check both
  `x` and `d0.x` together with `c0` and `c1`. Give quoted names that
  the engine treats alike the same `key`. Given the folded output keys,
  `shadowed` returns those the engine could give to duplicates when
  renaming a subquery. Set `uniqueRequired` if the engine rejects a
  subquery with any duplicates. Both limitations refuse affected reads
  by name. Use `canPosition` for limits on reading by position. Where a `WITH`
  takes no column list, write how outputs are renamed by place (`byPlace`).
  An engine that adds
  a qualifier to the second output of a repeated name needs
  `unqualifiedName` to recover the possible original spelling. One that
  names an output itself, by a name nothing in the statement can say
  (Trino's `_col0`), or that renames the second of two alike in the result
  alone (BigQuery's `x_1`, whose first then means either), marks such names
  (`unnamed`): the column is read by its place.
  An engine that keeps the rows of a common table expression named twice
  gives in `again` the words that have it read each time instead.
  The compiler reserves aliases across all the embedded SQL, folding
  case and applying `key`. Match the compiled outputs by position. Even
  `c0` can have a prefix. The compiler accounts for SQL Unicode escapes and, when
  `identifierBackslash` is set, hex escapes in quoted identifiers.
  Use the alias fragment passed to `describe`
  for any derived table it needs. A driver must preserve the statement's
  scope when planning it.
  `describe` must give the original column names in order, including
  duplicates, and the same base and database types as an ordinary run,
  without reading result rows. Preserve the rendered bindings. A driver
  that already plans each statement to learn its columns may take
  `describeOnly` and stop there. The pipeline compares full descriptions
  before and after running. A saved display label without a recorded
  name must match the description in its place. The compiler quotes it
  by name if unique and nonblank, even beside blank or repeated outputs.
  Whitespace alone counts as blank. A blank or repeated output requires
  a position in a checked list with the same SQL and ordered layout.
  A key belongs to one output for the life of the question. A
  missing or ambiguous name retires its key, as does a SQL or layout
  change for a position. A name that stays single can change owners
  without detection, as can two positions with identical labels and
  kinds in an unchanged layout. Keep the question's generation and its
  reservations across edits, restores and changes to a builder. Only
  a direct selection of the same table field can reclaim its reserved
  name. A chart's columns are checked against the question when it is
  saved and carried to the keys they have there. Past
  4,096 reserved names every ordinary name is reserved, and SQL can
  still issue keys in a fresh generation. Drivers return the source
  labels exactly, regardless of reserved keys.
  Declare `compatible` only for database types
  of one base type that compute and decode alike. If a type is unknown
  or unenforced, provide `checkValue` to check the value at its first
  use in SQL. It receives the database type too, so it can pass through
  values that need no check. The compiler calls it for a column of
  unknown kind only where something is computed from the column, and it
  must then refuse every value present. Bind the expected kind and identify the source and column
  by compiler indices. Check the engine's own `names` in the compiler
  tests and exercise changed names and kinds in the server's table of
  paths (`support/sql-columns.ts`, run by `sql-columns-others.test.ts`).
- **Time types of hand-written questions** (`nativeTimes`): every
  date-and-time type the driver reports for a column of a statement's
  result, as a pattern of its name, and whether it holds instants or
  wall-clock times. A column of a type the list does not classify is
  refused where it is used as a time, naming the type: nothing is
  guessed. The conformance suite holds every such type a driver reports
  for the fixture to its dialect's list.
- **Settings the meaning depends on** (`session.settings`): the driver
  sends them with every statement or sets them on every connection, so a
  user's profile cannot change what an answer means. The driver knows the
  names it can set and refuses any other, in `test` and in `run`.
- **Text stored as something else** (`storedText`): a type the driver
  offers as text whose values do not behave as text (an enum sorts by its
  declaration, a UUID or an address by its bits, padded text keeps its
  padding, and text functions may refuse it). Read it as text, so sorting,
  smallest and largest, comparison, and text functions mean what they
  mean for text. Keep equality on the stored column where text converts
  to it exactly, guarded so text the type cannot hold is unequal rather
  than an error; say which columns stored alike compare as stored (`key`)
  so joins on them stay on the stored columns. Add the engine's types to
  `packages/sql/test/stored-text.test.ts`, which works out every answer
  from the values' text.
- **Stored values read as something else** (`storedRead`): given a
  column and what is known of it (`StoredFacts`), say how it is read, as
  it is or through an expression, and how a comparison with a constant is
  written on the column as stored so the engine can still skip data. A double type that
  can hold infinity or not a number is read with those as missing
  (`finiteRead`); a number offered as true or false is read as "not
  zero"; a time the engine holds that names no day is missing, with
  `present` saying so on the stored column for filters; a blank in a
  column of numbers is missing where the engine keeps text there, as
  SQLite does, except in a column that holds none (`complete`). Text can
  be read here too, as the MySQL family does, with `compare` for one value and
  `key` for joins. The compiler applies it on every path a column is
  read, times included (before `time.read`). Where `present` is given,
  give `absent` too: where the column as read is missing, written as
  ranges the engine's index or sort key reads (`finiteRead` writes both),
  so a sort by the column can read its missing rows apart as cheaply as
  its finite ones.
- **An order that costs nothing** (`freeOrder`): from what the driver
  reports of a table (its primary key's columns, `RelationInfo.sortKey`),
  the columns the engine reads the table in at no more cost than in no
  order: the order it keeps the rows in, or an index it reads in that
  order and stops at a limit. Some rows of the table (a step with no sort
  under a limit) are taken in that order, so a small table with a key
  answers with the same rows each time; elsewhere they are taken in none.
  Cite the engine's documentation in a comment, and give null where
  every order is a sort of every row read (DuckDB, Redshift, Databricks,
  InfluxDB, Trino, Athena),
  or where the metadata does not say which order is kept (a key of
  several columns, whose order the metadata does not give:
  `singleKeyOrder`). A sort by a stored double the table is kept in order
  of reads its finite values in that order, a range the key serves, and
  its missing ones apart (`absent`); so does a grouping by such a double
  that is the table's key of one column, sorted by it.
- **Placeholders** (`bind`, `namesParams`): set `namesParams` where a
  placeholder names its parameter by number, so a value bound more than
  once is sent once. State the transport's real limits (`maxParams`,
  `maxInList`, `maxStatementBytes`), so a question past them is refused
  before it is sent; the driver refuses the same before sending. Where
  the engine takes a list as one parameter, `bindList` binds the choices
  of `in` and `not-in` as one value (`listParam`), so a list of any length
  counts once against `maxParams`. It is told what the choices are
  compared with (a stored column's own type, or for a stored time the
  column as stored), and must match what comparing with each choice
  would: where the engine would read a choice as another value (wrapping
  a whole number past its type, cutting places, clamping a day), leave it
  out, since it matches nothing. `listParam` takes the engine's own name
  of the values' type where the dialect writes it from the column's.
- **A page of rows** (`limit`, `offset`, `offsetFirst`): how a stage's
  limit and the rows it passes over are written. Set `offsetFirst` where
  the engine takes `OFFSET` before `LIMIT` alone (Trino, Athena).
- **Conditions** (`definite`): where the engine takes `IS TRUE` only in a
  `WHERE` clause (Redshift), say how a condition is made true or false for
  every row; null elsewhere.
- **Subqueries** (`fence`): null when the engine computes a subquery's
  columns once. A fence that makes the engine gather rows in
  one place (a `LIMIT` on a distributed engine) costs more than it saves.
- **Native text** (`syntax`, a `NativeSyntax` in `packages/core`): how
  the language writes strings (each quote, whether a backslash escapes
  in it, and whether three of it open a string only three more end,
  `triple`), escape strings (`E'…'`), raw strings (`r'…'`, where nothing
  escapes: `rawStrings`), quoted names (`"`, `` ` ``, `[ ]`, and
  whether a backslash escapes in them), whether its schemas are kept in
  catalogs, so a table's name has three parts (`catalogs`), or a dot parts
  any name into a path whose parts are each quoted by themselves
  (`identifierPaths`), dollar
  quoting, its own placeholders (whether a `:` after a value reads a part
  of it, `placeholders.paths`, and which `:name` numbers a value in Novi's
  own statements, `placeholders.numbered`) and the values its server
  keeps under a name that looks like one (`placeholders.serverValues`,
  T-SQL's `@@VERSION`), comments (`--` and whether it
  needs a space after it, `#`, nested `/* */`, and comments the server
  runs, `/*! … */`), how it reads a name without quotes
  (`identifierCase`: as written, in small letters, in capitals, or in any
  case), and what its text may hold beside (`optionalClauses`, `tagKinds`, `regexes`). It is
  plain data, one declaration for each language, read by everything that
  reads the language's text: the template reader of `@novi/query`, which
  finds tags outside strings, names, and comments; the driver's statement
  gate (`checkStatement`, `lex`), which refuses a second statement and
  what writes, given the declaration by the server through
  `ConnectContext.syntax(language)`; and the app's SQL editor, which reads
  it from each data source's languages in `GET /api/v1/datasources`
  (`SourceLanguage.syntax`). No reader names an engine.
- **Errors** (`mapError`): codes for timeouts, cancellation, missing
  objects, and refused access. The server does not call it: what
  people read is the driver's translation, so an error the dialect can
  cause (Redshift's rule for medians) is explained by the driver too.
- **No infinity inside a statement** (`finite`, `overflow`, `divide`):
  name how a double is made missing where it is not finite, and whether
  the engine's arithmetic gives infinity past the largest double
  (`overflow: "infinity"`), a missing value, because the dialect writes
  every step with functions that do (`"missing"`), or fails (`"error"`). The compiler marks each
  value that may not be finite and passes it through `finite` only where a
  later use would tell it apart; it leaves arithmetic for each row to the
  engine. `divide` makes a quotient missing for a divisor of zero or one
  that is not finite (`Compiled.nonFinite` says which may be). An engine
  that fails names `double`, the cast to its double type, and writes `+`,
  `-`, `*`, and `/` through `groupArithmetic` in `dialects/doubles.ts`, so
  arithmetic computed once for each group is guarded and never fails;
  where one of its aggregates of doubles fails on values in range, write it
  as a formula of others (`expansions`: PostgreSQL's `avg` is `sum` over
  `count`). Median and percentile go through `quantileOf`, and a variance
  that squares its values through `varianceOf`. Bind an exact number as
  written or refuse it with `numberOutOfRange`, never saturate or round
  it, and map the engine's error for a number past its range to
  `numberOverflow`. `packages/sql/test/cost.test.ts` holds the plans and
  the size of the statements, and `doubles.test.ts` and `numbers.test.ts` to IEEE 754.
- **Another shape of a select** (`truth`, `window`, `applies`, `heldValue`, `neverFails`,
  `orderByInputs: "always"`, `count64`, `textConstant`,
  `nativeColumns.plainSubqueries`): most engines need none. T-SQL needs
  them all, and [the compiler](architecture.md#the-compiler) says what
  each changes. Mark a writer's own predicates (`condition: true`) if
  another dialect with `truth` may use it, and wrap a value it reads
  several times in `once`, which such an engine computes one time and any
  other reads as written. Read a plan, or time a chain, before trusting a
  name to be computed once: `heldValue` is for a planner that copies it. It
  computes the value for every row, so name in `neverFails` only the calls
  that, as the dialect writes them, fail for no values: what is made of any
  other is copied. Write out what the planner expands by itself
  (`COALESCE`, `NULLIF`), or its copies are not counted.
- **An engine whose zones are not the zone database's**: ask it for none.
  `clockChanges` of core gives a zone's changes from 1800 to 2128, whose
  last 28 years show every kind of year there is after them, to write into
  the statement as the dialect can: SQL Server's as a `CASE`, or as tables
  of bytes bound with the kind `zone`
  (`dialects/sqlserver-zones.ts`). Give `bucketStart` and `betweenZones`
  where each can then be one lookup.
- **A type of wall-clock times coarser than milliseconds**
  (`storedReading`): give the constant as the type's own first value that
  is shown as the constant or later, so the column is compared as stored
  (`datetime`'s three-hundredths of a second, `smalldatetime`'s minutes).
- **Exact decimals by an engine's rules** (`dialects/exact.ts`): work out
  the digits its products, sums, and totals are declared with, and refuse
  what would lose one before it runs (`tooManyDigits`); `exactResults`
  keeps the digits of what the other functions give. MySQL and MariaDB
  (`mysql-exact.ts`), Databricks, and SQL Server do so.
- **Subqueries merged back** (`mergesSubqueries`): set it where the
  planner merges a subquery into the query around it and no `fence` stops
  it, so a statement that would grow past what the planner can hold is
  refused before it runs. Where an aggregate over one row stops it, what
  a writer repeats can be held by that (`heldValue`), and is counted once.
- **Clock changes** (`fromLocal`, `shownLocal`): read a wall-clock time as
  R2 says for a change of any size, checking a candidate instant by the
  reading it shows rather than assuming an hour; where the engine does not
  document what it gives at a change, use conversions from UTC alone. Give
  `shownLocal` where the reading can be written with the time once, so a
  time moved several times grows the statement by a step a move, not a
  multiple. `packages/sql/test/zones.test.ts` holds both to core in zones
  whose changes are two hours, half an hour, and a day.
- **A move in one call** (`moveInstant`): where the zone's conversions are
  functions Novi gives the engine (SQLite's), give one function that moves
  an instant by days or months on the zone's clock and reads the reading
  it lands on by R2, so a move is one call and not three. Leave it out
  where the engine converts natively.
- **Times finer than milliseconds** (`finerThanMilliseconds`): say which
  stored types hold instants or wall-clock readings finer than Novi
  carries, cut to the millisecond (PostgreSQL's and DuckDB's microseconds,
  a `DateTime64(6)`, a `DATETIME(6)`, InfluxDB's nanoseconds). A
  comparison of such a column as stored with a constant then compares the
  millisecond the constant names, so a click on a shown time selects every
  row it stands for and a day holds its last nanosecond
  (`packages/sql/test/fine-times.test.ts`). True is never wrong, only a
  range where an equality would do, so a column whose type Novi was not
  told is compared so too wherever this is given. Where the engine reads
  such a type wider than Novi's instants, read it cut to the millisecond
  too (`storedRead`, as InfluxDB does). A decimal or a double that counts
  seconds or milliseconds since 1970 is one of these types too where it is
  read finer than the millisecond.
- **Sort keys the select does not output** (`orderByInputs`): where the
  engine finds an output's name ambiguous beside a column of the input
  with that name which `ORDER BY` reads (DataFusion), `subquery` computes
  such keys in a select of their own, which the statement sorts by.
- **A conversion range** (`zoneRange`): where the engine converts with a
  zone only within a range of instants and reads a time outside it as
  missing, name the range, so a filter on a bucket or a day rewritten to a
  range of the stored column keeps it as bounds, and a bucket that starts
  before the range but holds its first instant keeps its first moment.
  Null where every instant converts.
- **Exact numbers never wrap or narrow silently.** An engine that keeps
  arithmetic in the operands' type fails where others give the number, or
  wraps; one that leaves whole numbers for doubles (SQLite past 64 bits,
  `FLOOR` of a `bigint` in PostgreSQL) loses digits. Compute in a type
  that holds the result, or in one whose arithmetic fails past its range;
  where neither exists, refuse with `context.unsupported`. A column's
  database type (`Compiled.databaseType`) says its width; record what you
  worked out on your own results (`Compiled.digits`). Add the engine's
  number types to `packages/sql/test/typed-vectors.test.ts`, which runs
  every number function over real columns at each type's smallest and
  largest values, around zero, and at halves.

#### What a dialect and a driver must say

A member whose default could be wrong for an engine without a test
noticing is required: the engine says what it is, `null` where it has
none of it. Required beside the obvious ones: `fence`,
`mergesSubqueries`, `maxStatementBytes`, `aggregateConflict`,
`orderByOutputs`, `orderByInputs`, `definite`, `freeOrder`, `session`,
`nativeTimes`, `finite`, and in `time` `finerThanMilliseconds`,
`storedInstant`, and `zoneRange`; a driver's `experimental`,
`defaultStatementLimit`, and `statementLimitPerServer`. What is left optional is held by a shared test
on every engine, or its default is never wrong, only slower:

| Member | Left out | What holds it |
| --- | --- | --- |
| `storedText` | Text types read as stored | `stored-text.test.ts`, on the engine's `textTypes` |
| `storedRead` | Every column read as it is | `nonfinite.test.ts` (doubles that are not finite), `typed-vectors.test.ts` (numbers offered as true or false, `flagTypes`), `sqlite.test.ts` (blanks among numbers) |
| `isBytes` | A column of text is taken to hold text alone, as on every engine that checks a column's type | `sqlite-types-by-values.test.ts` in `apps/server` (SQLite, which does not) |
| `double` | No cast to a double | `doubles.test.ts` |
| `expansions` | Each aggregate as written | `aggregates.test.ts`, `numbers.test.ts` |
| `time.instantAs` | An instant bound as an instant | `storage.test.ts`, `clock.test.ts`, `zones.test.ts` |
| `time.shownLocal` | The general reading of a wall clock | `cost.test.ts`: a time moved several times grows by a step a move |
| `bindList` | Each choice bound as its own value | Never wrong: more parameters |
| `quotient` | Every division guarded (`divide`) | Never wrong: a guard where none was needed |
| `remainder` | The `%` operator | An engine without one refuses the statement: `bins.test.ts`, and the day of the week in `time.test.ts` |
| `nativeColumns.byPlace` | A column list on the `WITH` | An engine without one refuses the statement: `native-columns.test.ts` |
| `outsideStar` | `SELECT *` gives every column the driver lists | Nothing on an embedded engine: a driver that lists a pseudo-column names it here, or whoever reads the table under a row policy is offered a column their statements fail on |
| `time.moveInstant` | A move as three calls | Never wrong: a longer statement |
| `keyAbsent` | The first groups by a time, and the first rows of a step after such a summary, read every row | Never wrong: slower on a large table. Where given, it must be true exactly where the time reads as missing and false elsewhere: `postgres.test.ts` shows how to hold it to every limit. An engine that keeps the rows of a common table expression read twice needs `nativeColumns.again` beside it |
| `valuesLook` | A list of values to filter by is `SELECT DISTINCT` with a limit over the whole table | Never wrong: slower on a large table where the engine reads every row before it gives the first value, which its plan or its count of rows read shows. Where given, `value-lists.test.ts` holds the lists to those without it |
| A driver's `readingRevision` | 1 | Never wrong until a release changes what a value reads as, which must raise it |

### Stored column comparisons

Declare `Dialect.keyTypes` as a list of comparison groups. Each entry
specifies a base type, a pattern for the **whole** type name as the driver
reports it (case insensitive), and a group. The first matching entry wins.
Unlisted types cannot be keys. An engine with no exact comparison declares
`[]`. A shared group promises an exact, error-free comparison across every
width and combination in it, in either direction. Use `identical: true`
to require the same type including its parameters. The first capture, if
present, is the part to compare, for example the type inside a nullable
wrapper. Mark plain text with `text: true`. Run `pnpm fixtures` so the web
app's tests use the engine's declarations.

Declare `losesKeyOnGrouping` for a type whose displayed value can
merge distinct keys, such as nanoseconds read as milliseconds or an
integer read as true or false. This includes DISTINCT. For text, prove
that grouping uses exact equality from the declared collation or from
the dialect's grouping expression. If this depends on the column, set
`losesKeyOnGrouping` to `"collation"` and report `exactGrouping: true`
on each introspected column whose own collation proves it. No proof
ends the link. Sync keeps this alongside the field's other catalog
details. After an upgrade, those details can lack evidence until the
next sync. When the driver already reads a schema revision for each
statement, it can report that revision as a string in `exactGrouping`
and check `groupingRevisions` before running a statement that relies on
it. Set `Combiner.exactTextGrouping` only for input tables whose
text always groups exactly. Test A, a and B with three labels
under a folding collation. Group by the code alone with a count, then
repeat the grouping through a saved question. Check the counts and
that no lookup, join suggestion or drill attributes a merged count to
one label. Repeat with a deterministic order and compare the groups
and counts with and without a lookup. Test an identity alias and a
direct match as controls. Change just the collation, sync again and
check that the column follows the changed declaration.

Set `keepsKeyOnTransfer` to true if storage, decoding and loading always
preserve equality. Leave it out or use false when they cannot. For a
conditional guarantee, give the name of a check in the dialect's
`transferChecks`. Use `timeChecks` by storage for configured times.
Use the same check name for two time readers only when they encode a
stored key the same way.

The collector calls `accepts` for each non-null value of each requested
key on the ordinary read. If decoding itself can merge two keys, supply
`project` to preserve the evidence in that output of the same statement.
If that adds to the text, declare it as the check's `marker`: the most
UTF-8 bytes it adds to one value and how to `remove` it. A person's byte
limit is then charged for their text alone. If equality depends on a
single representation, `accepts` can return the value to keep and a
`spelling` identifying its format. Each present value on both sides
must use that same spelling. A side with no present value has none to
compare, which the keeper records itself. Preserve nulls. Test a
genuine replacement character, invalid bytes that decode alike and an
embedded zero. For dynamic SQL outputs supply `nativeColumns.checkValue`
and `checkedTransfer`, preserving bytes until they have been checked.
A combining engine supplies `Combiner.inputType` for the estimate and
reports physical types on loading.

SQLite accepts a day as `YYYY-MM-DD` or with a fixed ` 00:00:00` or
`T00:00:00` suffix. For an ISO instant it accepts a date followed by
`T` or a space, hours, minutes and seconds, optionally one to three
fractional digits, then `Z`, a signed `HH:MM` offset or no offset.
Both inputs must agree on the separator, number of digits and offset
or source zone. A local time skipped by a clock change is refused.
Values written differently can describe the same instant.

Test both directions directly, through a saved target, through a saved
combined question, in a subsequent join on its answer and back to
the first source. Change which column is the key, change one value
between loads and compare the byte cap and the number of checks with
and without a key.

The compiler tests configured ISO and epoch readings with `time.read`
and the result clock's limits. The target's `keyPresent` also receives
the checked reference. A dialect can omit a redundant check only when
its equality and the two readings prove the target is present. SQLite
does this for plain integers, since numeric equality preserves finiteness
and equal text has identical bytes. Use `keyPresent` when the engine needs
a different test or can do it directly on the stored column. Reuse
the limits and parsers in `RESULT_READERS`. For times, `readableCalendar` gives the first and
last millisecond a zone can read. Check both columns unless stored equality alone
guarantees identical readings. Test the projected value beside its
label in both directions, including malformed text, an out-of-range
number and each storage choice on the same physical type. The shared
`key-readers.test.ts` exercises each descriptor. Supply `keys.blankEpoch`
where non-null counts can produce a blank, in seconds and milliseconds.
Use `keys.blankCalendar` for missing days, local times and instants the
source can store. Both entries are required. Where an engine cannot
store such a value, supply the reason as a string. Name in
`keys.blankEnds` each type of time that keeps two such values, as either
infinity. The shared
`presence.test.ts` holds every filter, list, count, and group of these
values to the rows the engine shows. If the usual text fixture is not a
time key, supply its declared type in `keys.clockType`.
A count past the engine's calendar reads as missing: where the engine
fails on one, or shows an end of its calendar for it, give the reader the
count through `countWithin` (`dialects/common.ts`).

Use `keyGuard` to check live types where the engine can do so cheaply.
Check its plan with both a single reference and a large join. For
example, on PostgreSQL a target filter keeps a same-kind merge ordered.
When conversion calls for hashing, a join filter can check the type
of matching candidates without testing the entire target.
Use `keyText` for exact text equality if the dialect's `textBytes` is
unsuitable. A shared `storedRead.key` allows raw text equality when both
columns already use the same exact order. Use `keyEquality` to avoid a
lossy or unindexed implicit conversion, keeping the target key bare where
possible. Reject pairs without a safe form. An index must use the order
of the comparison. A function of both columns can require a scan or a
hash join instead of a lookup by an ordinary index.

| Engine | Examples of exact pairs and limits |
| --- | --- |
| PostgreSQL | Whole numbers and numerics. A decimal referencing an integer must be integral and fit a bigint before casting. Text and varchar use the deterministic database default, overriding both column orders. UUID matches UUID. Timestamps match within one zone kind. |
| DuckDB | Integers through HUGEINT, with UHUGEINT separate. Identical decimals and timestamp types. VARCHAR under explicit binary order, UUID by value. |
| SQLite | Integer with integer, text under BINARY, dates by stored value. A NOCASE or RTRIM index cannot serve the BINARY comparison. |
| ClickHouse | Separate signed and unsigned widths through 128 bits, 256-bit types separately. Identical decimals and datetimes. String by bytes, UUID by value. |
| InfluxDB | Int64 and UInt64 separately. Strings and tags by value. Identical time types at nanosecond precision. No floating keys because the total order separates the two signs of zero. |
| MariaDB | Whole numbers and decimals. Text and varchar in the same unpadded binary collation compare directly. Other text compares as binary after conversion to utf8mb4. DATETIME and TIMESTAMP stay separate, including precision. |
| MySQL | Whole numbers of like sign, identical decimals, VARBINARY, matching BIT(1) or TINYINT(1). Text and varchar require known utf8mb4 on both ends. No temporal keys. |
| SQL Server | Whole numbers together, `money` with `smallmoney`, `datetime` with `smalldatetime`. Identical decimals, `datetime2`, `datetimeoffset`, and `time`. Text by its characters and its length, since trailing blanks are not compared; under one collation the stored columns are compared too. `uniqueidentifier` by value. No floating keys. |
| Redshift | Whole numbers, booleans, dates, identical decimals with specified precision and scale, and timestamps of the same zone kind. No text or floating keys. |
| BigQuery | Whole numbers and both decimal types with one another, exactly. Text without a collation of its own, booleans, dates, times, binary values, and timestamps of the same zone kind. No floating keys. |
| Snowflake | Whole numbers, identical decimals, text by its bytes whatever its collation, UUID by value, booleans, dates, and timestamps of the same zone kind. No floating keys. |
| Databricks | Whole numbers, booleans, dates, identical decimals, timestamps of the same zone kind, and `STRING` of the default collation, which compares by bytes. No text of another collation, `CHAR`, or `VARCHAR`, and no floating keys. |
| Trino, Amazon Athena | Whole numbers, like doubles, booleans, dates, varchar by value, UUID by value, and identical decimals and timestamps. |

For both MariaDB and MySQL a common UTF-8 character set and collation
let ordinary equality serve the index alongside the byte comparison.

Only like 64-bit doubles on PostgreSQL, DuckDB, SQLite, ClickHouse, Trino and
Athena qualify as floating keys. The field must be finite. A day against a date and time, mixed numeric and floating types, and JSON are excluded.
Redshift, Snowflake, BigQuery, Databricks, Trino, Athena and SQL Server declarations need verification against those servers.

Give the engine independent expectations in its test descriptor. The
shared `packages/sql/test/keys.test.ts` makes two tables and tries the
cross product through both kinds of join, checking the SQL and the rows.
The descriptor's `catalog` reads the fixture's column types. Give
alternate spellings in `spellings`, each with its base type and expected
fixture group or `null` for refusal. Include the names the driver reports
for query outputs and deliberate exclusions such as PostgreSQL's OID.
A dialect with no comparisons sets `keys.none` in its test descriptor.
Omit `keys.text` when refusing text. The compiler must refuse that lookup
even when resolved under another engine's text rules. For engines with a lookup
index, declare how `key-plans.test.ts` can recognize it.
Cover the driver's type spellings, wrappers, collations, numeric limits,
values that become equal when rounded, blanks, and missing values. Add
a row even for a type whose every pair must be refused.

### An engine that does not speak SQL

The SQL compiler keeps the rules with means of its own: markers on the
times it computes (`shown`, `ordered`), subqueries for steps and custom
columns with a `fence` between them, guards written around arithmetic.
An engine compiled another way (a search engine's query language, an API)
needs none of these, and must meet what they are for:

- The rules R1 to R7 in [Queries](architecture.md#structured-queries) and
  [Time](architecture.md#time), held by the same suites: a time it
  computes is read by R2 before it is compared, sorted, or grouped; times
  sort by their instants; a bucket's filter selects exactly its rows.
- Each custom column and each step means what its definition says once
  per row, and the work grows with the question, not with the number of
  times one part is used.
- Where a limit cuts rows, the order is complete as
  [A complete order](architecture.md#structured-queries) says.
- Values reach the engine as values, never as text of the query.
- A filter on a stored column reaches the engine as a condition on that
  column, so the engine can skip data.

### A language of the engine's own

An engine's hand-written questions may be in more than its SQL. It lists
them as `languages` beside its driver and dialect, its SQL first
(`sqlLanguage(dialect)`). A question always names its language; one saved
naming none (every question saved before languages) is in `sql`, so the
order of the list decides only what a new question starts in:

<!-- held by apps/server/src/engines.ts -->
```ts
{
  driver: influxdbDriver(),
  dialect: influxdb,
  languages: [sqlLanguage(influxdb), influxql],
},
```

A `NativeLanguage` (`packages/sql/src/native/language.ts`) is the id a
question stores (`language`), the name people see, the `NativeSyntax` its
text is read with (data, in `packages/core`, which the server's renderer
and the app's SQL editor both read with `@novi/query`'s lexer), and a
render target: how names are quoted and values bound. Only the engine's
SQL has a `dialect`: the data source's summary calls a language SQL by
that, and only SQL is built on. The driver runs a request whose `kind`
is the language's id, with `text`, `params`, and `kinds` as for SQL. An
engine with no dialect at all lists its own languages, the first what a
new question starts in, and runs native questions only, each naming its
language (one naming none is in `sql`, which it does not take).

What its text may hold is declared in its `NativeSyntax`, and read by the
server, the editor, and the agents' tools alike:

| Declaration | Says | InfluxQL |
| --- | --- | --- |
| `optionalClauses` | Whether `[[ … ]]` around a tag is a clause kept only when its tags have values. Without them every `[[` is the text's own (a language whose text is JSON). With them, `[[ … ]]` with no tag between is still the text's own. | yes |
| `tagKinds` | The kinds of tags its text may hold: `value`, bound apart from the text; `field-filter`, a condition only a dialect writes, so only the engine's SQL declares it. Empty for a language whose engine binds nothing: a tag there is refused, saying to write the value in the text. | `value` |
| `regexes` | Where `/…/` is a regular expression, so a `{{` inside it is the text's own: after the words and signs it names, where its grammar lets an operand begin. Absent where `/` always divides. | where an operand may begin (below) |

Shared code refuses what a language does not take, in words that say so,
and the editor does not offer it; the registry refuses a declaration the
engine cannot keep (field filters without a dialect, tags on an engine
that binds nothing). No driver or binder refuses a tag by itself.

Things to settle for a language, as InfluxQL did:

| Question | InfluxQL's answer |
| --- | --- |
| What hides `{{` from the lexer | `'…'` and `"…"` with backslash escapes, `--` and `/* */` comments, and regular expressions `/…/` wherever its grammar lets an operand begin (`NativeSyntax.regexes`: at the start, after `SELECT`, `FROM`, `WHERE`, `BY`, `AND`, `OR`, and after `(`, `,`, a qualified measurement's `.`, and every operator); after an operand `/` divides |
| How values are bound | Named parameters `$1`, `$2`, … in the request's body; the engine's own placeholders in the text are refused |
| What a value may be | Text, numbers, true or false, and times as text; a number the language cannot hold exactly and a missing value are refused |
| What the columns are | A run's types from the engine (InfluxQL: the plan's schema from `EXPLAIN VERBOSE`; a `SHOW` statement's, its answer's, held by the driver for each class the server answers, since a plan may name others); a result whose columns cannot be told apart is refused |
| What only reads | Statements the driver lets through (`SELECT`, `SHOW`), with the server the second lock |
| Built on | Never: only SQL is embedded in SQL |

**What the contract cannot say.** Two kinds of language
need the contract extended, not only a new page:

- A language whose request has parts outside its text, as PromQL's range
  and step: a language would declare those parts (name, type, and whether
  a dashboard's time range fills them), the native query would store
  their values beside `text` and `tags`, and the request the driver gets
  would carry them apart from the text, as values are.
- A language whose answer is series, not rows: the driver would say how a
  series becomes rows (one row per sample, its labels as columns), and the
  result would keep which columns name a series, so a chart draws one line
  for each.

### Differences to look for

What ClickHouse taught: each row is a question to ask of a new engine,
with ClickHouse's answer and what Novi does about it.

| Ask | ClickHouse | Novi |
| --- | --- | --- |
| What fills the missing side of an outer join? | The type's default (0, empty text) | `join_use_nulls = 1` |
| What does an aggregate give over no rows? | 0 for a sum | The `-OrNull` forms, and `aggregate_functions_null_for_empty = 0` so the profile cannot change it |
| Do integers wrap? | Every whole-number and decimal type wraps, `Decimal` too (`decimal_check_overflow` does not help); `%` is wrong for decimals | Each result is computed in the narrowest of `Int64`, `Int128`, `Int256` or `Decimal64` to `Decimal256` that holds every value it can have, worked out from the operands' digits (`clickhouse-exact.ts`); past 76 digits it is refused |
| How are halves rounded? | Floats half to even | Floats rounded through `Decimal128`, half away from zero |
| What does dividing by zero give? | Infinity or an error | `divide` returns missing |
| Does `NULL` match in `IN`? | Depends on `transform_null_in` | Set to 0 |
| Which case mappings? | `upperUTF8` differs from Unicode's simple mappings on some letters | `translateUTF8` with a table built from Unicode's simple mappings |
| Is length in bytes or characters? | `length` counts bytes | `lengthUTF8`, `substringUTF8` |
| Is every type offered as text text? | An enum sorts by its numbers, a UUID and an address by their bits, a `FixedString` keeps its zero bytes, and text functions refuse all but the last; an enum compared with text it does not name gives no rows, a UUID or address fails | Read as text (`storedText`); one value compared as stored: an enum directly, a UUID or IPv4 address through its `-OrNull` conversion after its text is checked, a `FixedString` padded to its size |
| Which text parses as a number? | `toFloat64OrNull` takes forms other engines refuse | The grammar checked with `match` first |
| Is variance numerically stable? | `varSamp` is not | `varSampStable`, missing below two values |
| Is an exact distinct count exact? | `count(DISTINCT)` follows `count_distinct_implementation` | `uniqExact` for exact, `uniq` for approximate |
| Which types hold instants, which wall-clock times? | `DateTime` holds instants whatever its zone; nothing holds a wall clock | Local columns read as their wall clock in UTC |
| Does the session's zone change answers? | Parsing and printing follow it | `session_timezone = 'UTC'`, and every conversion names its zone |
| What happens to wall-clock times a clock change skips? | `toUTCTimestamp` reads them differently from other engines | Corrected in the dialect |
| Can a setting turn a failure into part of the data? | `*_overflow_mode = 'break'`, `skip_unavailable_shards`, `limit` | All set so a statement fails instead |
| Do aliases leak into other clauses? | Yes, and a duplicate alias is refused | Pinned with `prefer_column_name_to_alias = 0`; compiled aliases (`c0`, `c1`) never meet a column, which is always qualified |
| How are parameters written? | `{p1:Type}`, with `Nullable(T)` for a missing value | `kinds` gives each its type |
| How are names quoted and escaped? | Backticks, with backslash escapes | `quoteIdentifier` escapes both, and refuses NUL |
| What does U+0000 do in a value, and in a statement? | A value holds it; in a statement it is text inside a string or a comment, and a syntax error elsewhere | Both are sent as they are |
| Which comments and placeholders does native text have? | `#`, nested `/* */`, `{name:Type}` | Declared in `syntax` |
| Can an error arrive after rows? | Yes, inside a successful response: the format's `exception` object, or a block framed by the tag in the response's `X-ClickHouse-Exception-Tag` header (25.11 and later) | The driver reads it from that framing, never from a row's text, and fails the result |
| How is a statement stopped? | `KILL QUERY … SYNC` by query id answers once the statement ended, one row each; `NOTHING_TO_KILL` (785) when none runs | Sent on every stop, on one connection of its own; the query id is the run's id and a part of the statement's own, since a run may send its statement again while the first is being stopped |
| What does a read-only account allow? | `readonly = 1` forbids settings; `readonly = 2` allows them | `readonly = 2`, and `test()` explains a user at 1 |
| Which limits cut silently? | Result limits with `break`; its byte count cannot be related to Novi's (a `FixedString`'s padding) | The row limit with `break`, which returns at least its rows, so fewer means the end was reached; no byte limit; the profile's are overridden |
| Where are keys and estimates? | `system.tables`: sorting and partition keys, `total_rows` | Read from there, never `COUNT(*)` |
| Which time is a table kept by? | The partition key's (`toYYYYMM(day)`), or the sort key's, which may read it through a function (`toStartOfHour(at)`) | `is_in_partition_key` and `is_in_sorting_key` in `system.columns` say which columns each key reads: the first that is a time is `mainTime` |

What Redshift taught, beside ClickHouse's answers:

| Ask | Redshift | Novi |
| --- | --- | --- |
| Do some functions run only in one place? | Leader-node functions (`SUBSTR`, `LOG`, `NOW`, `GENERATE_SERIES`) fail with a table | Not used: `SUBSTRING … FROM … FOR`, `DLOG10`, `GETDATE()` |
| Where may `IS TRUE` appear? | Only in a `WHERE` clause | `COALESCE(condition, FALSE)` (`definite`) |
| Do integers overflow? | `SMALLINT + SMALLINT` is a `SMALLINT`, and fails past it | Whole-number arithmetic in `BIGINT` |
| What is `AVG` of whole numbers? | A whole number | `AVG` of the value as a double |
| What does dividing whole numbers give? | Whole-number division; there is no `DIV()` | `divide` casts to doubles; `intDivide` to `BIGINT`s |
| Do trailing spaces count? | Not when text is compared, grouped, or sorted | Documented |
| Does the collation change answers? | A database or column may be `CASE_INSENSITIVE` | Matching and case mapping do not depend on it; equality and sorting follow it, documented |
| Are backslashes escapes? | In every string | The dialect writes no backslash; the lexer reads them as escapes |
| What does a time zone conversion give at a clock change? | Not documented from a zone; from UTC it is a reading | Conversions from UTC only, checked a day before and after |
| What is `TEXT`? | `VARCHAR(256)`, lengths in bytes | Bound values are `VARCHAR(65535)` |
| How are doubles written as text? | 15 significant digits (`extra_float_digits = 0`), which do not read back as the stored double | `extra_float_digits = 2`, so a double arrives as stored; `round` rounds its 15 significant digits, worked out by magnitude, as Redshift shows it |
| Is a decimal cast to an integer rounded? | Truncated unless `enable_numeric_rounding` | Set on |
| Are keys enforced? | Primary, unique, and foreign keys are declared only | `declaredPrimaryKey`, foreign keys `enforced: false` |
| Is variance stable? | No promise; results vary between clusters | Not offered |
| How are rows streamed? | Amazon says a `DECLARE` cursor's whole result is gathered on the leader first; whether the protocol's portals do the same is not established | Read a few at a time through the protocol's portal; what the driver holds is bounded by the run's budget |
| What may share a statement with a median? | Only sort-based aggregates of the same value, and no distinct count | Refused before it runs, naming both measures (`aggregateConflict`) |
| How is a statement stopped? | The protocol's cancel request; `statement_timeout` counts queue time | Cancel request, waited on; `statement_timeout` above the run's limit |
| How is a statement found? | `query_group`, as `query_label` | The run's label as its query group |
| Which interface? | The PostgreSQL protocol, or the Data API (polled, capped, text parameters) | The protocol |

What MySQL and MariaDB taught, first run against a server:

| Ask | MySQL, MariaDB | Novi |
| --- | --- | --- |
| Is one dialect enough for two products on one protocol? | No: functions (`REGEXP_LIKE`), limits (a `DECIMAL`'s 30 or 38 places), case tables, the range of `CONVERT_TZ`, and error numbers differ | One family module; each product its own file, dialect, and driver; the connection test refuses the other product's server |
| Does a version string say which product it is? | Not always: a proxy may report none or its own, a build may leave "MariaDB" out, and forks look like MySQL | Probes only one product answers, of what its dialect writes; the version only as a second opinion |
| Where may an alias appear in `ORDER BY`? | MariaDB reads an alias inside an expression (`(c0 IS NULL)`) as the input's column of that name, and refuses an aggregate's | Outputs by their expressions (`orderByOutputs`) |
| Is a grouping's expression known again in `ORDER BY`? | MariaDB: yes. MySQL: only alone, and not with a bound value in it; `(expression IS NULL)` is refused | By the output's name alone, and `ANY_VALUE` inside an expression (`groupingKey`) |
| How is a comparison's result sent? | MariaDB: as a 32-bit number. MySQL: as a 64-bit one, which the client hands over as text (`"1"`) | Read by the declared type, never by comparing with 1 (`RESULT_READERS.flag`) |
| Does a change of case keep the rest of the text? | MySQL cuts a result at the bytes the text had, so a letter whose other case is longer loses what follows | Those letters replaced first (`growing`) |
| What character set has a bound value? | MySQL gives it the one the statement converts it to, and refuses the statement where that cannot hold it | Converted from `utf8mb4` by the statement |
| Can a difference of a date's parts be negative? | `YEAR` is unsigned: MySQL 8.4 fails, 8.0.28 does not | The year cast to a signed number |
| What is a time before year 1? | MySQL gives `0000-00-00` for one computed, without an error | Missing below year 1 |
| Can a password be sent without TLS? | MySQL's `caching_sha2_password` needs a key from the server, which the client would have to trust | Refused, saying which encryption to choose |
| What does a pattern's `$` match? | The end, or just before a final newline (PCRE, ICU) | `(?!(?s:.))` in its place |
| Does a regular expression keep case? | MariaDB's follows the collation | `(?-i)` before the pattern |
| What does a column's collation change? | Equality, grouping, sorting, trailing spaces, case tables; mixing character sets is an error | Text read as `utf8mb4` under a binary collation, the session's the same; for the stored comparison the value is converted to the column's character set |
| Can the shared case tables be written into the statement? | No `TRANSLATE`; nested `REPLACE` overflows MariaDB's stack near 500 levels, and costs about 45 ms a level for a million rows | The case tables of a collation fixed by name, documented |
| What does a conversion give outside its range? | Its input, unchanged | Missing, checked once on the instant so moved times grow by a step |
| How is a statement's time limited? | MySQL's `max_execution_time` in milliseconds; MariaDB's `max_statement_time` in seconds | Each product's setting, beside the dialect's |
| Does the process list say what a statement read? | MariaDB 10.6 updates `EXAMINED_ROWS` only when it ends | The tests check that a stopped statement has left the process list |
| How many small rows fit a read-ahead bounded by bytes? | Hundreds of thousands, and taking each from the front of an array moved the rest | The read-ahead bounded by rows too, taken by index |
| What is a zero date? | `0000-00-00`, a zero month or day, and with `ALLOW_INVALID_DATES` a day the month does not have, where the SQL mode lets them be stored; the server orders them among real days and compares them in ranges | Missing, by the column's type, in the driver and in SQL (`storedRead`, with the day checked beside each range); text is never looked at |
| Is a `BOOLEAN` a boolean? | `TINYINT(1)`: any small number, and the server treats any but 0 as true in a condition, but groups and compares the numbers | Read as "not zero" (`storedRead`), so -1, 1, and 2 are one true |
| How does the client check a certificate for an address? | `mysql2` names no server to TLS for an IP address, so checks against "localhost" | Verified TLS needs a host name |
| Which catalog reads open tables? | MariaDB scans a whole schema for a list of names, and opens each table's definition for its kind and comment, and the table itself for its keys and `TABLE_ROWS` | Names a page at a time after the last page's, by code point (`Skip_open_table`), then one `SELECT` a table by equality, joined by `UNION ALL`, for that page's kinds, columns, keys, partitions, and row estimates |
| What does an estimate of rows cost, and how good is it? | `TABLE_ROWS` reads no rows of the table: InnoDB answers from the statistics it holds (sampled again first, a few pages of each index, where `innodb_stats_on_metadata` is on and a table's statistics are not kept on disk; it is off by default), and MySQL 8 from a copy up to a day old. InnoDB's is often off by up to half, and far off for a table changed much since it was sampled; MyISAM's and Aria's are exact. FEDERATED and Spider ask another server, and CONNECT may read a file | Read for InnoDB, MyISAM, Aria, and RocksDB tables, after the keys, which open the same tables; none said where it is 0. `ANALYZE TABLE` mends one that is far off |
| How is a partition key read? | `information_schema.PARTITIONS` gives an expression (``to_days(`at`)``), not columns | The columns it names, in its order; the first that is a time is `mainTime` |
| Does cancelling reach a statement waiting for a connection? | The pool's wait knows nothing of it | The wait ends with the cancel, a connection that arrives later is given back, and the read says it was cancelled |

What SQL Server taught, from its documentation and from runs on it:

| Ask | SQL Server | Novi |
| --- | --- | --- |
| Is a predicate a value? | No: `SELECT a = b` names a column, and `WHERE flag` is an error | A `CASE` around a predicate read as a value, `= 1` after a value read as a condition (`truth`) |
| Can a step group by its columns' places? | No, nor by an expression that reads no column | Groupings are named by a `CROSS APPLY`, and grouped by name (`applies`) |
| May a subquery sort, or have a `WITH`? | Neither, but for a sort with a limit | A question's `WITH` goes to the head of the statement, and its order ends in `OFFSET 0 ROWS` (`plainSubqueries`) |
| What does a result past the most digits become? | Rounded: a product that needs more than 38 digits loses places, without an error | Worked out from the operands' digits and refused before it runs |
| What does a total of whole numbers hold? | What its operand's type does: a sum of `int`s fails past 32 bits, and `COUNT(*)` too | Totals as `bigint` or `decimal(38, 0)`, `COUNT_BIG` |
| Whose time zones? | Windows', by its own names, with the operating system's rules and little history | None of them: the zone database's changes, written into the statement |
| How fine is a time? | `datetime` holds three-hundredths of a second; `datetime2` to 100 nanoseconds | Shown to the millisecond; a constant is compared as the type's own value (`storedReading`) |
| Do trailing blanks count? | Never in a comparison, whatever the collation, and `LEN` leaves them out | `text-equality` declared; lengths compared beside a key; blanks kept when a length is taken; a group shown without them, or it would be named by any of its texts (`groupName`) |
| Is a value given a name computed once? | No: the planner copies it into each use, and a copy of copies is past what it plans | Named by an aggregate over the one row that has it (`heldValue`), where it fails for no row (`neverFails`): the aggregate computes it also for a row a condition keeps from it |
| What does it copy by itself? | The argument of a `COALESCE` and a `NULLIF`, which it makes a `CASE` of: a chain of 16 `COALESCE`s is past what it plans | Written as that `CASE`, so its copies are counted; text is joined by `CONCAT`, which copies nothing |
| Does `TRANSLATE` take any character? | Under a binary collation it replaces UTF-16 halves: with Deseret's letters in the table, a rat (U+1F400) in lower case is a koala | Letters past U+FFFF are left out of the tables, and `case` declared |
| Can any text be given a collation? | Once: a `COLLATE` over an expression that has one is an error, and so are two in one comparison | It is written where text is read or bound, never around what was made from it; the tests' stand-in reads every statement for it (`sqlserver-rules.ts`) |
| What does a cast to `varchar` keep? | The characters of the collation's code page; the rest become `?` | A value is given the column's collation before it is cast to the column's type |
| How long may a pattern be? | `LIKE` takes 8,000 bytes | A longer one is refused in words before it is sent |
| Which offsets does an instant take? | `datetimeoffset` stops at 14:00; Novi's grammar at 14:59 | The offset is read as minutes, and taken from the time |
| Does a client read every value exactly? | `tedious` reads `decimal` and `money` into doubles, and `varchar` in an `sql_variant` by the wrong collation | The driver reads those types from their bytes itself (`exact-values.ts`) |
| Is a result what was described? | A view changed in between sends other columns, or the same in another order | The columns that arrive are compared with the description, by name, order, and type, before a row is handed on; a difference ends the run, and so does a type Novi does not know |
| Which time is a table kept by? | Its partitioning column, or its clustered index: `sys.index_columns` numbers both. A clustered columnstore index keeps rows in no order of its columns | A time that partitions it is `mainTime`, else the first in the clustered index of rows |
| Can a run be made to read only? | By no session and no transaction | `readOnly: "none"`, a gate that knows T-SQL needs no `;` between statements, a transaction rolled back, and an account that may only read |
| Which words may follow a `SELECT` without a semicolon? | Any statement's: `SELECT 1 DROP TABLE t` is two | Reserved words that start one that writes are refused wherever they stand unquoted |
| Can a library open connections of its own? | `tedious` can: a name's lookup, a named instance over UDP, sign-in services | It is given `connector`, which returns Novi's checked socket, the port always, and a user name and password only; a test holds every other way to connect shut and counts none |
| Does the server send a client elsewhere? | Azure and an availability group's listener do, while signing in, and the client signs in there with the same password | Followed once, to a host under the source's own domain or one its settings name; the next host is checked like the first, and one deadline covers both |
| Is a lost connection a statement's end? | Not by the server's word | The statement keeps its place as one whose stop was not confirmed |
| Which of its errors say it is busy? | Azure's for workers and sessions name a limit, as one for memory does | Those are told apart: busy is to be tried again, a statement too large is not |

What InfluxDB taught, beside the others' answers:

| Ask | InfluxDB 3 (DataFusion) | Novi |
| --- | --- | --- |
| Do whole numbers and sums wrap? | Yes, both, without an error; decimals fail past 38 digits, and their sums wrap past what their type holds | Whole numbers computed as `DECIMAL(38, 0)`, sums as `DECIMAL(76, s)` |
| How do doubles compare? | By IEEE 754's total order: `-0` is below `0`, not a number equals itself and sorts above infinity | Made finite with zero's sign dropped where used (`finite`); stored doubles compared with constants by value, never as keys or with lists as stored; division tests the divisor with `abs` |
| What is a double beside a decimal? | Both become `DECIMAL(38, 15)` in comparisons, `COALESCE`, and `CASE`, which fails on a large double | The decimal is cast to a double there |
| Does the planner compute every branch of a `CASE`? | Over constants, yes, so a cast in an untaken branch fails the statement | `TRY_CAST` in such branches |
| Which case mappings? | Unicode's full ones; `TRANSLATE` replaces grapheme clusters | One character to one around them |
| Which escape does `LIKE` take? | Only a backslash | `strpos`, `starts_with`, `ends_with`: no pattern |
| Can a zone be a parameter? | Not in `AT TIME ZONE` | Its name checked and written as a literal |
| What does a conversion from a zone give at a clock change? | An error for a reading skipped or shown twice | Conversions from UTC only, a day before and after |
| Can an interval be multiplied? | No | Read from text |
| How fine are times? | Nanoseconds, from 1677 to 2262 | Read cut to milliseconds; filters as ranges of the stored column; constants outside refused |
| Is variance stable? | `var_samp` loses digits far from zero | Not offered |
| Is an output's alias ambiguous? | Beside an input column of its name that `ORDER BY` reads | `orderByInputs: "subquery"` |
| How deep may a statement be? | 50 levels (the parser's limit) | The writers stay shallow; deeper is refused by the server with its own message |
| How do rows arrive? | JSON lines named by column, nulls left out, numbers as written, no types | `DESCRIBE` for the types; numbers kept as text (`JSON.rawJSON`); two columns of one name refused |
| Can an error arrive after rows? | Yes: the chunked response ends without its last chunk, and the error is only in the server's log | A response that ends so fails the result |
| How is a statement stopped? | By closing its request, which the server notices; nothing confirms it, and there is no time limit | Held to the run's own time limit (`StopOutcome` not confirmed) |
| What does a read-only token allow? | Core has administrator tokens only; Enterprise has tokens for reading a database | The query API plans reads only, whatever the token |
| Where are keys and estimates? | `information_schema`; files in `system.parquet_files`, partitioned by time and sorted by tags | Partition key and main time column `time`, sort key the tags and `time`; row estimates from the files |
| How does a deleted table look? | Listed as `name-YYYYMMDDTHHMMSS` until removed, which a table may be named too; marked `deleted` in `_internal`'s `system.tables` | Left out by the catalog's mark, never by its name; listed where the token may not read `_internal` |

What Snowflake taught, from its documentation alone, beside the others'
answers:

| Ask | Snowflake | Novi |
| --- | --- | --- |
| Which interface can a service speak without a client library? | The SQL API: JSON over HTTPS, one host for statements and rows. It sets only a dozen session parameters | The SQL API; the dialect relies on `timezone` alone |
| Can a statement be stopped before it answered? | By its handle, which the API gives once a statement is submitted to run on its own | `async=true` always, then asked after with growing waits and no connection held |
| What if the request that submits it is lost? | A `requestId` sent again with `retry=true` does not run it twice | One id a statement, sent again a few times |
| Does refusing to cancel mean it still runs? | It does not say: a statement that ended is refused as one that is not there | Its status is asked for, and decides where it names this statement as over; otherwise the place is held until the statement's own time limit |
| How is a large result sent? | In partitions of one JSON document each, all but the first compressed | Read by a scanner a row at a time (`answer.ts`), up to the run's own limits, and held until the partition has said whose it is (`rows.ts`) |
| Can an answer of status 200 be wrong? | It names the statement, a code, and the rows of each partition, the first two after the rows | All three are checked, and nothing may be given twice or follow the end (`result.ts`): a mismatch is a refusal, not a result. Every part is parsed, one nothing is made of too, so that none hides what follows it |
| Can a partition be the wrong one? | A later one describes nothing, by one page, and the whole result, by another's example | Asked for by number, each once; one that does describe the result has to have its columns, and rows that none before it had |
| What does "not found" say of a statement? | That it is not known, be it over, or accepted and not yet started | Nothing: it is asked for again until the statement's own time limit |
| What does a name without quotes mean? | The name in capitals | `identifierCase: "upper"`, so completion and `{{table}}` write quotes where a name needs them |
| Are names compared alike everywhere? | The API's `role`, `warehouse`, and `database` are case-sensitive, where `USE` is not | The form lists them; a connection is refused until its session is seen to have the ones it names |
| Can a setting change what quotes mean? | `QUOTED_IDENTIFIERS_IGNORE_CASE` | Seen by a column's own name before a connection is used, and refused |
| Does the role bound all a statement can read? | Not the results of the user's own earlier statements, kept for 24 hours (`RESULT_SCAN`) | A user for each reach, documented; a statement naming it is refused as a first lock |
| Do strings end where others' do? | A backslash escapes; `$$…$$` has no tag, so `$a$ … $a$` is no string | Declared; a tagged dollar quote and `//` are refused, since Novi and Snowflake could read them differently |
| How does a result write its times? | Described two ways, as seconds and as nanoseconds, which near 1970 look alike; a statement may set the format | One form asked for with every statement, and no other read (`TIME_FORMATS`) |
| Can one statement hold another that writes? | `->>` pipes one into the next; `WITH … AS PROCEDURE … CALL` | Both refused |
| What do products of decimals keep? | At most 12 places, or the larger operand's, rounded | Computed as `DECFLOAT` where they would lose any |
| What does a quotient of decimals keep? | Six places more than the dividend has, up to 12 | Both cast to doubles, constants too, which are bound as `NUMBER`s |
| Does its widest exact type fail past its digits? | `NUMBER` does; `DECFLOAT` rounds to 38 | Sums, differences, products, and totals of a `DECFLOAT` column are refused before they run |
| What is a number bound as? | `FIXED` holds 38 digits; `REAL` takes an exponent | By the kind the compiler gave it: a double is a `REAL` though it is whole |
| What type has a choice among numbers of different places? | Not documented; `ROUND` to two places gives a number of two | Each is cast to the most places of any before one is chosen |
| How does it round a double? | "A floating point number might not round as expected" | As its 15 significant digits, a small one's too (`shown-doubles.ts`) |
| Do session parameters change functions? | `WEEK_START` changes `DATE_TRUNC('week')` and `DAYOFWEEK`; `TIMESTAMP_TYPE_MAPPING` changes what `TIMESTAMP` is | ISO days; full type names |
| Which `CONVERT_TIMEZONE`? | Two arguments give a `TIMESTAMP_TZ`; three convert readings, undocumented at a clock change | Three arguments, from UTC only |
| Does a collation change answers? | A column may have one that sets aside case, accents, or blanks; many text functions then refuse it; and the catalog does not say which have one (`COLLATION_NAME` is "not applicable") | Every text column is read through `COLLATE(column, '')` (`storedRead`), so no row policy lets through a value it does not name |
| Are keys enforced? | In hybrid tables only | `primaryKey` there, `declaredPrimaryKey` elsewhere |
| Does listing tables cost anything? | `INFORMATION_SCHEMA` needs a running warehouse and refuses unselective queries; `SHOW` needs none, and stops at 10,000 rows without a word | Views by schema and page; `SHOW` for keys, left out where it may have stopped; the cost documented |
| How is a listing known to be whole? | An answer may say it holds only part (`391908`) | Refused, as is a page that does not follow the last: what a sync does not see it takes to be gone. One table whose columns cannot be read is found by halves and listed as `unread` |
| What is a foreign key of several columns? | A row for each column, numbered within the key | No link: one of its columns alone joins rows the key keeps apart |
| What does a warehouse bill? | Time, a minute at least | `billsByRead: false`; the bounds are the warehouse's own, documented |

What Databricks' documentation taught, none of it run against a warehouse:

| Ask | Databricks SQL | Novi |
| --- | --- | --- |
| Can a statement ask for its settings? | No: the API takes none, and an administrator may have set the session's zone and `ANSI_MODE` | The SQL depends on neither: instants are compared and counted, never converted; whole numbers are decimals; casts are `TRY_CAST` |
| How is a name written? | Catalog, schema, table | `NativeSyntax.catalogs`: a schema is `catalog.schema`, each part quoted apart, and completion offers both |
| What happens past a decimal's digits? | Not documented for sums and products, whose type has at most 38; an overflow is an error, or missing where `ANSI_MODE` is off | The operands of `+`, `-`, and `*` give up digits before the point, never after it, until the type of the result has room (`TRY_CAST`, missing in either mode for a value that does not fit), and the statement raises the error for what went missing (`RAISE_ERROR`). Refused before it runs where a factor would keep fewer than 8 (`databricks-exact.ts`) |
| Does comparing round? | A common type past 38 digits drops places | A constant beside one column brought to the column's own places, and the column never cast to a type it may not fit; any other numbers that need more (two columns, a constant looked for among columns, constants alone) refused |
| Do whole numbers wrap? | Where `ANSI_MODE` is off | Computed as decimals |
| Is a doubled quote a quote? | No: two strings joined; a backslash escapes, but in raw strings (`r'…'`) | No constant of Novi's holds either; `NativeSyntax.rawStrings` |
| Is `:name` always a placeholder? | Not after a value, where it is a path into it (`doc:owner`) | `placeholders.paths`: the template reader looks at what stands before it, for a language that says so |
| How is a time written in a result? | Not documented | Novi's own statements ask for text; a hand-written one's is read with its offset, and refused without: what another statement says of its session's zone says nothing of this one's |
| Is a percentile's fraction a value? | A literal only | A checked literal |
| Is variance stable? | No promise | Not offered |
| How do rows arrive? | As links to cloud storage, each a credential of 15 minutes, or from the API up to 25 MiB | `openOutbound` under the storage's own rules (`STORAGE_CALLER`), part after part; the API where the source is set so |
| How are rows framed? | Arrays in one JSON document | `JsonRows`: a row at a time, the rest of the document around them |
| What says a result is whole? | An answer names its statement and its state, which may stand after the rows; the manifest lists every part with where it begins and its rows, and each part says the same of itself, with the part after it | All of it held to the statement and the part asked for, and each part to its place in the manifest's list and to the counts of the whole, one of no rows too, which may leave its place out and may not give another; what a later answer, or a link, says beside its part to what the first one said; a part asked for by its number, never by the path an answer gives; no two parts read from one object in storage; anything else fails the result |
| Is a value always one of its column's type? | Values are text | Text that is no number, no date, or neither `true` nor `false` fails the result; it is never read as a value |
| Does a run hold a connection? | Not where it is started without waiting (`wait_timeout` `0s`) | Asked for its state after longer and longer waits, up to 5 s |
| How is a statement stopped? | A cancel request whose answer says only that it was received | Its state asked for until it is a documented end of this statement, in an answer read to its end; a 404, an unknown state, and an answer that names its state or its statement twice confirm nothing; bounded by the run's own limit |
| What if the answer that names a statement is lost? | It runs until the warehouse's own limit; the query history lists it, under a scope of its own | Found there by the label its text begins with and cancelled; where Novi may not read the history, its place held until the run's own limit, reported as not confirmed |
| What says a statement was not started? | The API's own error, JSON whose `error_code` is one the reference has for a refusal, under that code's status; it warns that what was away (503), aborted, or out of time may have been done, and a server in between may answer for the API after it took the statement | Such a refusal, and a 401. After any other answer (one without a code, with an empty one, a number, or one nobody knows, and any 503) the statement may be running: it is looked for as one whose answer was lost, and not sent again |
| What does a read-only credential allow? | A scope exists; its list leaves out reading a state or a result | Grants that only read; the driver's gate reads what follows a `WITH` |
| What does listing cost? | A filter on catalog and schema is used, a `LIMIT` is not | Schemas first, then their tables, columns, and keys by equality on both; names in pages of a fixed size, by their order. Each page is checked before any of it is given on: its rows are of the catalogs and schemas the statement names, each comes after the one before it and after the page before, the last page's too, and what the reference says is never missing is there. Any other answer fails the sync, which keeps what it knew |
| Are keys enforced? | Never | `declaredPrimaryKey`, foreign keys `enforced: false`, those of one column alone |

What Trino's documentation and source say, beside the others' answers:

| Ask | Trino | Novi |
| --- | --- | --- |
| How are values bound? | By no typed parameter: `EXECUTE IMMEDIATE '…' USING` takes an expression for each `?` | One function writes each value as a constant, held by a test of every kind and of text that tries to end one; the statement casts it |
| Does a cast between times round? | To the digits kept: `23:59:59.9999` becomes the next day | Cut with `DATE_TRUNC` before every cast |
| What does a zone conversion give at a clock change? | Not documented from a zone (`with_timezone`); from UTC it is a reading | Conversions from UTC only, checked a day before and after |
| Do narrow whole numbers overflow? | `tinyint + tinyint` is a `tinyint`, and fails past it | Whole-number arithmetic in `bigint` |
| What does `TRIM` take away? | Every kind of white space | Spaces alone, by a regular expression |
| What does a pattern's `$` match? | The end, or just before a final line's end | `\A` and `\z` |
| Is there an exact median? | `approx_percentile` alone | Not offered |
| Is variance stable? | `var_samp` loses digits far from zero (`VarianceState`, a running mean of doubles) | Not offered |
| How large a count does `date_add` take? | A `bigint`, which it narrows to 32 bits before version 480, and fails past them | Hours and the rest apart, each within 32 bits |
| Which text functions take an interval? | None: it is cast to `varchar` | Cast where text is asked for |
| Which way round are `LIMIT` and `OFFSET`? | `OFFSET` first | `offsetFirst` |
| Which host does a page's address name? | The one the coordinator knows itself by, which may not be the one Novi reached | Its path alone, on the host the form names |
| When does a statement start? | Once its first page is asked for, so one posted twice runs once | Requests a load balancer lost are sent again |
| Can a statement change its own limits? | `WITH SESSION query_max_run_time = … SELECT` | Refused before it is sent |
| How is a statement stopped? | `DELETE` of its next page: answered 204 once an executing statement is cancelled, but at once for a queued one, which is cancelled when it was created; 404 and 410 say only that the page is not known, be it another coordinator's | Stopped by a page that names no other, or by the 204 for a page Trino's own address says is executing; nothing else confirms it, and until then the run keeps its place |
| Can a page lead back? | Pages are numbered upwards | One asked for before is refused, and so is one that describes other columns than the first |
| How long may a statement be? | 1,000,000 characters (`query.max-length`) | Checked on the whole of what is sent |
| What does a listing say of a table whose metadata cannot be read? | Nothing, as a rule: Iceberg's and Hive's connectors leave its columns out of `information_schema`, as Iceberg's does those of a metastore's tables that are not Iceberg's; what Hive's does not expect fails the statement | Listed as `unread`. A statement that fails for a page of tables is asked again for a table read before, whose failure ends the listing, and then for the page by halves |
| Where does a listing start? | Anywhere in the order, but each statement about a schema reads all its names; up to a hundred tables are looked up by name | Names five thousand at a time, columns a hundred tables at a time |

What AWS's documentation and its published model of the API say of Amazon
Athena, whose SQL is the same:

| Ask | Athena | Novi |
| --- | --- | --- |
| How are values bound? | `ExecutionParameters`: an expression for each `?`, of 1 to 1,024 characters | Trino's constants; a longer value is refused before it is sent |
| Can a request be sent twice? | `ClientRequestToken`: the same token starts one query | A token for each run; a start whose answer was lost is sent again |
| Is there a limit of time, or of what is read, for one query? | For the account and for the workgroup alone | Neither is declared (`limits`); Novi stops the query itself, by what Athena says it scanned |
| How do rows arrive? | As text, a thousand a page, once the query has succeeded; a missing value has no text | Read a row at a time from each page |
| Where is the header? | The first row of a `SELECT`'s result, and of no other statement's; `StatementType`, which tells them apart, may be left out | Read past where it is `DML`, refused if it is not the columns' names, and no result read without a `StatementType` |
| What was scanned? | `DataScannedInBytes`, which may be left out | Missing then, not 0; the limit is checked again on the last word, before any row |
| Do a page's columns come before its rows? | Not said | Asked for first, with a page of one row |
| How is a nested value written? | As text that is not JSON (`{a=1, b=[x, y]}`) | Cast to JSON by the dialect; given as text, with the type of one, in a hand-written question |
| What does a listing say of an Iceberg table? | What AWS Glue keeps: Iceberg's library writes dropped columns among the others, and `timestamptz` as `timestamp` | Its columns are asked of `information_schema`, a page of tables in one query, by halves where it fails; a table Athena gives none of is `unread` |
| In what order are tables listed? | Not said | `resumesListing` is false |
| How is a query stopped? | `StopQueryExecution`, answered before the query ends | Asked how it is doing until it says it ended; an answer about another query is refused |

An engine whose SQL cannot write (InfluxDB's query API) loads the tests'
tables another way: its test engine gives `append`, and suites that load
a table with `INSERT` give it the rows instead. An engine whose tables
cannot hold the conformance fixture's shape (every table has a time; no
views, keys, decimals, or columns that cannot be missing) gives the
conformance suite a statement that makes `types_demo` (`typesDemo`) and
its own check of the listing (`listing`); the suite's checks of what
every listing must be still run.

An engine that cannot start here runs the compiler's suites on another
with stand-ins: Redshift's run on PGlite with SQL functions that imitate
the Redshift functions PostgreSQL lacks, each linked to the documentation
of the one it imitates, and a rewrite of the syntax PostgreSQL cannot
parse (`packages/sql/test/redshift-stand-ins.ts`). SQL Server's run on PGlite too
(`packages/sql/test/engines/sqlserver-stand-ins.ts`), and Trino's and
Snowflake's on DuckDB the same way (`trino-stand-ins.ts`,
`snowflake-stand-ins.ts`). Such an
engine's descriptor (`engines/redshift.ts`, `engines/trino.ts`) marks it
`standIn`, so suites that measure a planner leave it out, and it runs on a
real server when a URL is given. What only the real engine can show goes in
the dialect's list of assumptions.

A driver whose server cannot start here is run against one written in the
tests that speaks its protocol: SQL Server's speaks TDS
(`packages/connectors/test/support/tds-standin.ts`), down to its packets,
TLS inside them, redirects, and the attention signal. It is as strict as
the protocol's specification, refuses what the server refuses, and
answers statements it knows by their text. It is a second instance in the
conformance suite's descriptor, beside the live one, so every case of the
suite says which of the two it ran on.

### The tests' descriptors

An engine is described to each package's tests once, in a file of its
own, and registered with one line; every shared test reads what it needs
from there. Where an engine cannot do or show something a test looks
for, the descriptor gives the reason instead of the means (`{ lacking:
"…" }`): the case is skipped saying so, or runs and says what it could
not observe, and the run's summary (`scripts/engine-cases-reporter.mjs`)
lists, for each engine, the cases run, failed, and skipped, each reason,
and what was not observed.

**The compiler's tests** (`packages/sql/test/engines/<id>.ts`, an
`EngineDescriptor` from `descriptor.ts`):

| Member | Says |
| --- | --- |
| `id`, `dialect`, `languages`, `schema` | The dialect, the languages the server registers for it (its SQL first), and the schema the tests' tables are made in. |
| `instances` | The engines the tests run statements on, each opened empty: one, or several (PostgreSQL on a server and on PGlite): the shared suites run on the first that can start here, the engine's own file on each (`every`). One that cannot start here says why, and its cases are skipped with that reason. |
| `types` | The engine's type for each kind of column the shared tests make (`ColumnTypes`): whole numbers, doubles, text, short text, true or false, days, instants, wall-clock times, the widest ranges. |
| `keys` | Expected comparison groups, additional types, and the exact SQL for stored keys. |
| `asDouble`, `nullable`, `asText` | SQL a person writes: a number read as a double, the type a driver reports for a nullable column, a cast to text. |
| `decimals`, `numberTypes`, `nonFinite`, `sequence` | Its exact decimals, its number types tested at their extremes, how a double that is not finite is written, and how it makes many rows; or why it has none. |
| `textTypes`, `flagTypes` | Types offered as text that are not text, and numbers offered as true or false, each with values; or why it has none. |
| `times`, `fineInstant`, `fineLocal` | SQL for times made from whole numbers, read, and moved; its types of times finer than milliseconds, or why its times stop there. |
| `rangeIndex`, `orderedTable`, `statistics`, `plan` | How to make an index and a table kept in order, refresh statistics, and read a statement's plan; or why the test cannot. |
| `differences` | Where its answers differ from the others' and why: functions it lacks or withholds from some types, case mappings, rounding, refused numbers, a range of zones, costs by question. |

The open engine (`Engine`) runs a statement and gives its rows as the
engine's own client hands them over (`raw(text, params, kinds)`, the
values bound by the compiled request's kinds, as the driver binds them),
and makes a table from columns and rows (`create`), the rows' values
bound as parameters: times as ISO 8601 text in UTC, which `create` writes
as the engine reads them. An engine whose SQL cannot write (InfluxDB) adds
rows with `append`. The harness (`engines.ts`) decodes each value as the
result normalizer does, by the decoding the compiler returns: numbers as
numbers, times as epoch milliseconds (text cut to the millisecond, read
on UTC or the source's zone as the column is), so answers are compared
value by value. `forEachEngine` runs a block of cases on each instance;
`expectAgreed` holds an answer asked on every engine to the first
engine's.

**The drivers' tests** (`packages/connectors/test/engines/<id>.ts`, a
`ConformanceDescriptor` from `support/conformance.ts`): an id and the
instances to start, each giving an `Engine` with its driver, a config
that reaches the fixture with one connection at most, and its connect
context (`contextFor(id)`, the languages the server registers for it).
The fixture is the same everywhere, in the engine's `schema`:

| Table | Holds |
| --- | --- |
| `customers` | `id` (the key), `name` (text, never missing); three rows, one whose name holds a quote and a semicolon. Comments: "People who buy", "Full name". |
| `orders` | `id`, `customer_id` (a reference to `customers.id`), `total` (a decimal of 12 digits, 2 places), `created_at` (a time); three rows. |
| `big_orders` | A view of the orders over 100. |
| `types_demo` | One column of each base type (`small_int`, `big_int` past 2^53, `ratio`, `amount`, `wide` past a double, `flag`, `day`, `local_ts`, `instant`, `clock`, `doc`, `bytes`, `label`), a row of values and a row of missing ones. A column the engine has no type for is left out, saying why (`lacks`). |

The rest of `Engine` is the means for each check, or the reason it
cannot be observed: `param` (its placeholder), `slowQuery`, `manyRows`,
`wideRows`, `denseRows`, `engineLimit` (how to read its own time limit,
or why no statement can),
`comments`, `wideDecimals`, `createdAt` (how `orders.created_at` is
stored), `declaresKeys`, `typesDemo` and `listing` (for a fixture of
another shape), `failures` (settings that fail, with the code and words
the message must hold), `stopWithinMs`, `confirmsStops`,
`failsAfterReading` (a statement that reads and then fails, for what a
run read), `readIn` (that the engine counts a read in bytes and says no
rows), and `running` (how far a run has got, as the engine says apart
from the driver: its process list).

### The suites and how to run them

Every suite runs on every engine it can start. The SQLite and DuckDB
drivers start hosts. Compiler fixtures and PGlite run in the test
process. A PostgreSQL
server starts from its programs (`scripts/postgres-test-server.mjs`),
found at `NOVI_TEST_POSTGRES` or where Homebrew or the system put them,
and the PostgreSQL cases run on it, or on PGlite where there is none;
PostgreSQL's own (`postgres.test.ts`) run on both. ClickHouse
starts from its single-file binary (`scripts/clickhouse-test-server.mjs`),
found at `NOVI_TEST_CLICKHOUSE` or `tmp/engines/clickhouse`. MariaDB
starts from an unpacked installation (`scripts/mariadb-test-server.mjs`),
found at `NOVI_TEST_MARIADB` or `tmp/engines/mariadb`, with a data
directory of its own under `tmp/`, the time zone tables loaded, and a
certificate for TLS. InfluxDB 3 Core starts from its binary
(`scripts/influxdb-test-server.mjs`), found at `NOVI_TEST_INFLUXDB` or
`tmp/engines/influxdb3/influxdb3`, with an administrator token of its
own; Core holds five databases, so the compiler's suites share one and
each test process prefixes its tables. Without one of these, its tests
are skipped with a message saying so. MySQL runs on a server named by
`NOVI_TEST_MYSQL_URL`, and SQL Server on one named by
`NOVI_TEST_SQLSERVER_URL`
([Checking Novi against a server](running.md#sql-server-and-azure-sql-database)).
Redshift runs on a cluster named by `NOVI_TEST_REDSHIFT_URL`
([Connecting Redshift](running.md#amazon-redshift)), and otherwise on
PGlite with stand-ins; its conformance suite is skipped without one.
Snowflake runs on an account named by `NOVI_TEST_SNOWFLAKE_URL`
([Connecting Snowflake](running.md#snowflake)), and otherwise on DuckDB
with stand-ins. Its conformance suite runs on a stand-in for its SQL API
(`packages/connectors/test/support/snowflake-standin.ts`), which checks
each request as the service's reference says and answers from a script,
on a thread of its own: the suite measures what the driver's thread
holds.
Trino's compiler suites run on a server named by `NOVI_TEST_TRINO_URL`
([Trino](running.md#trino)), and otherwise on DuckDB with stand-ins. Its
conformance suite runs on a stand-in for its coordinator
(`support/trino-standin.ts`), which is as strict as the protocol and runs
statements on DuckDB (`support/trino-engine.ts`). Athena's does the same on
a stand-in for its API (`support/athena-standin.ts`).
Databricks runs on a warehouse named by `NOVI_TEST_DATABRICKS_URL`
([Connecting Databricks](running.md#databricks)); without one, its suites
are skipped, its SQL is asserted as text, its driver runs on a
stand-in for its API (`packages/connectors/test/support/databricks-standin.ts`),
and what its sums and products give is worked out from the reference, with
`ANSI_MODE` on and off (`scripts/databricks-test-decimals.ts`).
A live suite works in somebody's account: both of Databricks' ask
`scripts/databricks-test-warehouse.ts` for their schema, which makes one
nobody else can have and drops only that. A package's tests may import
such a file from `scripts/` (`*-test-*`), and nothing else outside their
package.
BigQuery's suites run in the project of the service account whose key
`NOVI_TEST_BIGQUERY_KEY` names
([Connecting BigQuery](running.md#google-bigquery)); without it they are
skipped, its SQL is tested as text and some of its expressions on DuckDB
with stand-ins (`packages/sql/test/engines/bigquery-stand-ins.ts`), and its
driver, and a sync of it, run on a stand-in for its REST API
(`scripts/bigquery-test-service.ts`). Both suites reach the account through
`scripts/bigquery-test-account.ts`, which signs in, sends, and reads through
the driver's own code.

Each script provides the server's address to the tests, or why there is
none (`setup`), and stops what it started (`teardown`). It says which tests
it is started for (`export const startedFor`); the packages' Vitest
configurations name one global setup, `scripts/engine-test-servers.mjs`,
which starts each script for those:

| `startedFor` | The tests |
| --- | --- |
| `packages/connectors`, `packages/sql` | The drivers' and the compiler's tests |
| `apps/server` | The server's tests |
| `apps/server:engines` | The server's tests that put several engines side by side, whose servers start only when one of them runs |

A script that names none of these, or another, fails the run.

The type of what a script provides is declared where a package's tests
read it, in the engine's descriptor (`declare module "vitest"`).

| Suite | File | Holds the engine to |
| --- | --- | --- |
| Driver conformance | `packages/connectors/test/support/conformance.ts`, run by `test/conformance*.test.ts` on every descriptor in `test/engines/index.ts` | Types and nulls, binary values, batch sizes, bound values, introspection (with `declaresKeys`, keys the fixture declares are reported as declared; only the schemas asked for; and, where it declares `resumesListing`, a listing begun after any table it listed gives exactly the rest), one statement, no writes, cancelling at every point, limits, what a run read, closing, connection failures. `checkCapabilities` checks the declaration. |
| Function vectors | `packages/sql/test/vectors.test.ts` | Each function's expected results. |
| Typed-column vectors | `packages/sql/test/typed-vectors.test.ts` | Every number function over real columns of each engine's number types, at their extremes, around zero, and at halves: the expected value, a failure only past 64 bits, never another number. |
| Missing values | `packages/sql/test/missing.test.ts` | Each function with a missing argument in each place, against its `missing` rule. |
| Text | `packages/sql/test/text.test.ts` | Case, matching that ignores case, and variance, alike everywhere. |
| Time | `packages/sql/test/time.test.ts`, `clock.test.ts` | Buckets on the report zone's calendar, every way of storing time, week starts, and clock changes against `time.ts`. |
| Storage | `packages/sql/test/storage.test.ts` | Filters on stored times stay ranges of the column; the engine's plan shows them used, where the test can read it. |
| Queries | `packages/sql/test/queries.test.ts` | Joins, stages, saved questions, row policies, sorting, limits. |
| Differential | `packages/sql/test/differential.test.ts` | Generated queries: the columns `describe()` promises, and every engine's values agreeing. |
| Injection | `packages/sql/test/injection.test.ts` | Names and values cannot change a statement's structure. |
| Native queries | `packages/sql/test/native.test.ts` | The lexer, template tags, optional clauses, field filters. |
| SQL text | `packages/sql/test/compile.test.ts`, `<id>.test.ts` | The SQL as text. |
| Times finer than milliseconds | `packages/sql/test/fine-times.test.ts` | A filter on a time as shown selects the rows shown at it, instants and wall-clock readings. |
| Times kept as numbers | `packages/sql/test/counted-times.test.ts` | A number read as seconds or milliseconds since 1970 is its time within the times the engine's descriptor names (`countedTimes`) and missing past them, at both ends of every number type; filters and orders agree with what is shown, a fraction's too. |
| The tests' engines | `registry.test.ts` in `packages/sql` and `packages/connectors` | The descriptors are the engines the server registers (`registered.json`), each once. |
| The guide | `packages/connectors/test/guide.test.ts` | Every block of code in this section is in the file named over it; its commands name packages and files that exist. |
| Registration | `apps/server/test/engines.test.ts` | An engine added from outside goes the whole way, in SQL and in a language of its own, with and without a dialect. |

```sh
export NOVI_TEST_CLICKHOUSE=/path/to/clickhouse    # optional: ClickHouse's suites
export NOVI_TEST_MARIADB=/path/to/mariadb          # optional: MariaDB's, from an unpacked installation
export NOVI_TEST_INFLUXDB=/path/to/influxdb3       # optional: InfluxDB's, from its release archive
export NOVI_TEST_MYSQL_URL=mysql://…               # optional: MySQL's, on a server
export NOVI_TEST_SQLSERVER_URL=mssql://…           # optional: SQL Server's, on a server
export NOVI_TEST_REDSHIFT_URL=postgres://…         # optional: Redshift's, on a cluster
export NOVI_TEST_BIGQUERY_KEY=/path/to/key.json    # optional: BigQuery's, in the key's project
export NOVI_TEST_BIGQUERY_LOCATION=EU              # optional: where, US unless it says
export NOVI_TEST_SNOWFLAKE_URL=snowflake://…       # optional: Snowflake's, on an account
export NOVI_TEST_DATABRICKS_URL=https://…          # optional: Databricks', on a warehouse
export NOVI_TEST_TRINO_URL=http://…                # optional: Trino's, on a server
pnpm --filter @novi/connectors test                # the drivers
pnpm --filter @novi/sql test                       # the dialects, on every engine
pnpm --filter @novi/connectors exec vitest run test/clickhouse.test.ts   # one driver
pnpm --filter @novi/server exec vitest run test/engines.test.ts          # registration
```

An engine that cannot run here is checked as SQL text, through the code
it shares with one that runs (Athena, through Trino's), or on stand-ins
(Redshift's functions, Databricks' API, Snowflake's, BigQuery's, Trino, Athena), and declares
`experimental: true` until its suites have run against a server: the form that offers it then says **Experimental** beside
its name. A synced kind declares the same until it has read its service.

### The engines' example

An engine written in the tests with nothing but the packages' entry
points, as the charts' example is. Its driver is registered in the
connectors' tests and runs through every suite there; its dialect writes
PostgreSQL's statements, which the compiler's suites run:

| Where | What it shows |
| --- | --- |
| `packages/connectors/test/example/driver.ts` | A driver for an engine of PostgreSQL's protocol: `WirePool` with PostgreSQL's differences (`POSTGRES_WIRE`) under a name of its own, the form from `serverForm`, and a listing of its own from the catalog, in one page, without foreign keys. |
| `packages/connectors/test/example/batches.ts` | The cursor reader of [One run](#one-run-from-request-to-last-batch), run by `test/batches.test.ts`. |
| `packages/connectors/test/engines/example.ts` | Its descriptor: on PostgreSQL's PGlite fixture, through the conformance suite. |
| `packages/sql/test/example/dialect.ts` | Its dialect: PostgreSQL's, under an id of its own. |
| `test/example.test.ts` in both packages | Holds the example's files to the entry points: they import nothing else of Novi's. In `packages/sql`, that its statements are PostgreSQL's, whatever its id. |
| `apps/server/test/support/own-build/engine.ts` | An engine whole, in one file, in [a build of one's own](#a-build-of-ones-own). |

### What still takes shared code

- An engine's own: one export of its driver
  (`packages/connectors/src/index.ts`), one of its dialect
  (`packages/sql/src/dialects/index.ts`), one entry in `builtinEngines()`,
  one line registering each of its two test descriptors, and the fixtures
  `pnpm fixtures` writes. Nothing else names it: its test server and its
  walkthroughs are found by where their files are.
- The sample data source is a SQLite file, and its module names SQLite
  (`apps/server/src/datasources/sample.ts`): the sample is that module's
  own, not something an engine provides.

### What to document

- `docs/architecture.md`: its row in the drivers table with its status;
  what it needs of the server in the engine requirements (version,
  settings, functions, and every difference the dialect works around);
  its column in the table of filters that reach the storage.
- `docs/running.md`: a subsection of "Connecting data sources" with the
  version and ports, each setting of its form with its default and
  meaning, the exact statements that make an account that can only read,
  what the account's settings must allow, and how to store times in it.

## Adding a synced source

A synced source is a service Novi copies into a DuckDB file of the
source's own and queries there: one that cannot answer Novi's questions
itself (no joins, few functions, an allowance of requests).
[Synced sources](architecture.md#synced-sources) says how the copy, the
sync, and the questions work; a kind writes only how its service is read.
Nothing outside its files names it.

### The files to write

| File | Holds |
| --- | --- |
| `packages/connectors/src/synced/kinds/<id>/` | The kind (`kind.ts`: id, display name, whether it is experimental, form, limits, `scope`, `connect`) and what reads the service, in as many files as it needs. Azure DevOps Boards has `odata.ts` (signing in, paging, refusals), `model.ts` (its tables), and `pulls.ts` (how each is read); Amazon DynamoDB has `aws.ts` (the SDK over `context.fetch`, credentials, refusals), `scan.ts` (a parallel scan under a read ceiling), and `items.ts` (items to rows and typed columns). |
| `packages/connectors/src/synced/kinds/<id>/index.ts` | Its export. |
| `packages/connectors/src/index.ts` | One export. |
| `apps/server/src/engines.ts` | One entry in `builtinSyncedKinds()`. |
| `packages/connectors/test/<id>.test.ts` | The kind against a stand-in for its service: a local HTTP server on port 0 serving the documented shapes. |
| `packages/connectors/test/<id>.live.test.ts` | The same against the real service, skipped without its `NOVI_TEST_<ID>_*` variables. |
| `packages/connectors/test/support/<id>-serve.ts` | The stand-in served on its own, for a walkthrough: it prints the `export` lines the server needs (`NOVI_SYNC_LOOPBACK_HTTP`), then `ready`. |
| `apps/web/scripts/walkthroughs/<id>-source.steps`, `sources/<id>.mjs` | A walkthrough that adds the source against that stand-in, syncs, and asks a question; and its entry in the list `pnpm walkthroughs` runs, naming the one it runs `after`. |
| `apps/web/test/admin/engines.json` | Written by `pnpm fixtures`. |
| `docs/running.md` | A section for administrators (see [What to document](#what-to-document-1)). |

### The contract

`packages/connectors/src/synced/types.ts` holds it, with the rules every
kind keeps. In short:

- `form`: the connection form. Controls of kind `secret` are encrypted,
  never returned, never logged.
- `limits`: the default interval between syncs, and the shortest an
  administrator may choose (what the service's allowance bears).
- `scope(config)`: what the copy's data depends on (the account and what
  it reads, never credentials). When it changes, the copy starts over.
- `endsRound`: the controls (not secrets) outside the scope whose change
  ends the round in progress: how the source signs in, whose access it
  reads with, or what the kind handles in its marks (Azure DevOps' way of
  signing in, tenant, client, and days of board history; DynamoDB's way of
  signing in, key ID, role, and external ID). Anything that can name
  another account or another person's access is here or in the scope,
  never in `readsAlike`. A replaced secret always ends the round.
- `readsAlike`: the controls (not secrets) that change nothing of what is
  read (DynamoDB's read ceiling): the round goes on.
- `connect(config, context)`: a connection. Every request goes through
  `context.fetch`, which keeps the operator's host rules, `https`, no
  redirects, bounded bodies, and the service's requests to wait. A kind
  built on a service's SDK gives the SDK a request handler that sends
  through `context.fetch` (the AWS SDK for JavaScript v3 takes one as
  `requestHandler`); nothing else of a kind opens a connection. A
  service that says "wait" in an answer's body rather than its status
  (DynamoDB's `400 ThrottlingException`) says how to read it with the
  request's `waitFor`, and the fetch waits as for a `429`. A wait
  learned another way is reported by throwing `throttled(seconds,
  message)`. `context.serverCredentials` says whether the operator lets
  a source sign in as the server (`NOVI_SYNC_SERVER_CREDENTIALS`).
- `connection.test(signal)`: signs in and says what it reached; failures
  are `NoviError`s of code `datasource-unavailable` saying what to check.
- `connection.tables(signal)`: the tables as the service has them now.
  Names are lower case words joined by `_`; keys are declared; relations
  name the table and key they refer to (`owner: true` when the row goes
  with the one it refers to); a column may be a `lookup` the store fills
  from a related table. `openColumns` for items of several shapes: a
  full read keeps the columns it found holding a value. `splitBy` keeps
  a table of several kinds of row as one table of the copy per value of
  a column, made by the store when a full read ends.
- `connection.pull(table, request)`: what its rows replace, and batches.
  Each batch carries `resume`, written with its rows: given it back, the
  pull goes on from there with the same `replaces`. The pull ends with a
  `mark`, given back to the next pull. Marks and resume points are the
  kind's own JSON.

| A service that | Pulls with |
| --- | --- |
| Says what changed and what was deleted | `{ kind: "rows" }`, `rows` and `deletes` |
| Says what changed, not what was deleted | `{ kind: "rows", sweep: true }`, `rows`, and every key it still has in `keys` |
| Has no change feed (a DynamoDB scan, a spreadsheet) | `{ kind: "table" }`: a full read each time |
| Gives days (snapshots, counts by day) | `{ kind: "from", column: "day", value }`: the days from `value` on |
| Is made of files that are only added to | `{ kind: "nothing" }`: the files after those its mark names (below) |

Given no mark (a first pull, or one whose columns changed), a pull reads
in full.

**Full pulls from files.** A table with fixed columns and no key can
declare `allRows: true` and `key: []` to keep duplicates. A pull of it
replaces the whole table, or adds files' rows to it
(`{ kind: "nothing" }`), and is told how many `rows` the copy holds. A
kind whose pulls add says so of the published copy's marks in `addsTo`:
where it leaves a table out, the next copy is a new file with only the
other tables' rows copied into it. The table cannot split, discover
columns or have lookups. A batch with `rows: []` can give a `file` with an opaque `id` and a
versioned `FileReading`. Give no keys, deletes or column changes in that
batch. The server alone supplies the mapping of ids to immutable local
files in `WorkingCopyOptions.files`. The kind has no way to name a path.

The writer reads the file one native DuckDB chunk at a time, orders its
columns by the declaration, and commits its rows and the batch's
`resume` together. Each file is one batch. A stopped pass can resume
between files. A row count or conversion inconsistent with the reading
ends the round. To handle files sent by people, the installation's
single kind declaring `managedFiles` receives the ordered inputs through
`SyncedContext.files`. The server includes their identities in the round
settings and commits the change under the publication claim. Other
kinds need no file access.

### What the machinery holds every kind to

Each of these is done by the machinery around a kind, not by the kind,
and a test holds it (`packages/connectors/test/synced-contract.test.ts`,
`synced-bounds.test.ts`, and the server's `synced-*.test.ts`):

| Rule | Where | What a kind must do |
| --- | --- | --- |
| The network only through `context.fetch` | Every kind's tests run with TCP connections refused outside it (`test/support/no-network.ts`: `closeNetwork()` in the file, `throughFetch(context)` around the fetch the kind is given) | Nothing else; an SDK gets a request handler over `context.fetch` |
| Credentials from the form only | The kind's own code; its tests give every credential in the form, and one has the server's own credentials in the environment and an empty form refused | Never fall back to the server's environment, its instance role, or an SDK's default credential chain because a field was left empty; using the server's role is a choice the form names, refused unless `context.serverCredentials` |
| Every setting placed | `checkScope`, run by `syncedDriver` and the registry: a control that is not a secret either changes the scope (tried where the form shows it), or is named in `endsRound` or `readsAlike`; a kind with one in none, a secret named in either, a scoped setting said to read alike, or a scope that changes with a secret is refused when registered | Put every setting that changes what is read in `scope`; name how the source signs in in `endsRound`; name in `readsAlike` only what changes nothing read |
| A round goes on with what it was begun with | The server keeps a keyed digest of every setting and secret but those that read alike with the working copy (`roundSettings`); a pass begun with any other ends the round, and the next begins from the published copy | Nothing |
| Batches, tables, and places bounded | The store (`MAX_BATCH_VALUES` given, `MAX_BATCH_CELLS`, `MAX_BATCH_BYTES`, `MAX_COLUMNS`, `MAX_PARTS`, `checkPlace`), naming the table | Ask the service for pages of a size of its own, and treat an answer with more as the service's failure |
| Columns never narrow | The store widens a column a batch gives with another type to one that holds both (`widerType`), and keeps it wider when a pull that went on from a `resume` gives it narrower | Give each value in the form of the type the batch gives, or as text |
| A pull that goes in circles stops | The store refuses a `resume` given twice in one pull | Make each batch's `resume` say where the next one starts |
| Names people's SQL can use | The store maps every table and column name (`names.ts`) and keeps the service's as the label | Give the service's names as they are |
| Waits at most a day | `throttled` and the shared fetch clamp them; a wait that is not a number is a minute | Nothing |
| No secret in what is kept, logged, or shown | Every error of a connection test and a sync has the form's secrets, and the values the kind told of (`heldSecret`), taken out as an honest echo writes them, with or without the blanks and line ends around them (as sent, URL-encoded once or twice, JSON-escaped, base64 whole or inside a longer text), and is at most 1,000 characters (`errorWithoutSecrets`). With a secret shorter than 8 characters, none of the service's words are kept: the error says what Novi did and the last status it got | Write errors a person can act on; never put a token in one on purpose; call `context.heldSecret` with any value it holds as secret as the form's (a token it exchanged a credential for, a role's temporary key, secret, and session token) as soon as it has it |
| A round ends | After a day, or a pass that wrote nothing; and when the copy outgrows its largest size or the disk is nearly full | Nothing |
| Publishing, and what follows it, is the sync's that holds the claim | The server (`apps/server/src/datasources/synced.ts`): every write to the copy's row is conditional on what its writer read there, and a file is removed only by a decision made holding the row | Nothing |

### The example

A kind made from this guide, a ledger in memory. [A build of one's
own](#a-build-of-ones-own) passes it to the server with the engines, as
`syncedEngine(ledgerKind(ledger))`:

<!-- held by apps/server/test/support/own-build/ledger.ts -->
```ts
export const ledgerKind = (ledger: Ledger): SyncedKind => ({
  id: "ledger",
  displayName: "Ledger",
  experimental: true,
  form: {
    sections: [
      {
        controls: [
          { key: "book", kind: "text", label: "Book", required: true },
          { key: "key", kind: "secret", label: "Key", required: true },
        ],
      },
    ],
  },
  limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
  scope: (config) => ({ book: String(config.book ?? "") }),
  async connect() {
    return {
      test: async () => ({ version: "ledger 1" }),
      tables: async () => [ENTRIES],
      async pull(_table, request) {
        const since = typeof request.mark === "number" ? request.mark : null;
        const changed = ledger.changedSince(since);
        const version = ledger.version;
        async function* batches() {
          yield { rows: changed, resume: version };
          return { mark: version };
        }
        return {
          replaces: since === null ? { kind: "table" } : { kind: "rows" },
          batches: batches(),
        };
      },
      async close() {},
    };
  },
});
```

`apps/server/test/synced.test.ts` takes a kind like it the whole way:
listed with its form, added, synced by the job queue, queried through the
pipeline with the copy's age in the result, stopped, made to wait, and
removed with its copies.

A real kind yields a batch per page the service sends, never a whole
table, and resumes from the page `request.resume` names.

### How DynamoDB fits

Amazon DynamoDB is the second kind, and shows what a service without a
change feed needs:

- **Tables.** Each table is declared with its partition and sort keys
  and `openColumns`, with no other columns: they are found from the
  items, a batch at a time (`columns`), and a full read keeps those it
  found holding a value. A batch gives each attribute in the type its
  values share; values of another kind in a later batch widen it.
- **A full read each time.** A pull is `{ kind: "table" }`: a parallel
  `Scan` of up to 8 segments, one request in flight for each, under a
  ceiling of read units a second that the pages' consumed capacity is
  paid against. The `resume` is each segment's `LastEvaluatedKey`, so a
  table larger than a pass reads goes on in the next.
- **Several kinds of item in one table.** `splitBy` names the attribute
  that tells them apart; the store makes the parts when the read ends,
  so the kind reads the table once.
- **The SDK.** The AWS SDK's clients get a request handler over
  `context.fetch`, and every setting they would read from the
  environment is given: the endpoint, one attempt (the fetch waits),
  and a credential provider that refuses. Credentials are the form's
  access key, or the server's own through the SDK's chain when the form
  chooses it and the operator allows it; a role named in the form is
  assumed through STS, by the same fetch.
- **Throttling.** DynamoDB says "wait" in a `400` answer's body, so the
  scan's requests carry a `waitFor` that reads it.

An export to S3 would replace the scan for a table too large to read
whole at each sync: it needs point-in-time recovery on the table,
`dynamodb:ExportTableToPointInTime` and the S3 bucket's read and write
for the account, a pull that starts an export and resumes on its id
across passes, and a reader of the export's gzipped DynamoDB JSON from
S3, through the same fetch.

### Tests

- The kind against a stand-in that answers as the documentation shows,
  refuses what the service refuses, pages, and can ask Novi to wait or
  fail; tests wait for events, not for clocks. The test file closes the
  network (`afterAll(closeNetwork())`) and gives the kind its fetch
  through `throughFetch`.
- A hostile service: a page larger than asked for, a link back to the
  page it is on, names of every odd kind, a description of its data that
  never ends; each fails in words, in work and memory bounded by what was
  asked for.
- A first sync, a sync of changes, a sync after a stop, one asked to
  wait, and the copy asked questions (`test/support/copy-harness.ts`).
- Its refusals: a wrong token, a missing project, a link that leads away
  from the service.

### What to document

In `docs/running.md`: what an administrator needs (the account, the
scopes, where to find each value), what the token decides (Novi reads
everything it can read; the service's own permissions do not carry over
to Novi's grants), the zone times are in, and how to try the kind
against the real service.

## Adding a function

A function is an operator, a scalar function, or an aggregate of the
[expression language](architecture.md#structured-queries): a definition,
which says how it is called, typed, named, and treated, and its SQL for
each engine, or its expansion into other functions. Resolving a question,
the builder, formulas, warnings, drills, questions over several data
sources, and the compiler read the definition; nothing else names the
function, and `pnpm boundaries` fails where shared code does. A function
is offered where it can be written with the meaning its definition states,
and nowhere else.

### The files to write

| File | Holds |
| --- | --- |
| `packages/query/src/functions/<group>.ts` | The definition, in its group's list (`comparison.ts`, `scalar.ts`, `time.ts`, `aggregate.ts`), which is the order the builder lists them in. |
| `packages/sql/src/compile/functions.ts` | Its SQL in `STANDARD_FUNCTIONS`, where engines write it alike, or differ only by what their dialects already say. |
| `packages/sql/src/dialects/<id>.ts` | Its SQL in the `functions` of a dialect that writes it otherwise; `without` leaves it out of one that cannot. |
| `packages/sql/test/vectors.test.ts` | Its expected results, which every engine is held to. |
| `packages/sql/test/engines/<id>.ts` | Why an engine lacks it (`differences.lacks`), where one does. |

A function with an expansion needs no SQL: it is written through the
functions it expands into wherever they can be.

A build's own function is the same two halves, registered together with
`createFunctions` of `@novi/sql` and passed to the server
([A build of one's own](#a-build-of-ones-own)). The definitions are in a
file that imports `@novi/query` alone, which the web app reads too:

<!-- held by apps/server/test/support/own-build/functions.ts -->
```ts
export const cube = define({
  name: "cube",
  category: "math",
  displayName: "Cube",
  description: "A number times itself, three times.",
  params: [param("value", "number")],
  returns: "same",
  expand: ({ args: [value] }, build) => build.call("*", value ? [value, value, value] : []),
  expandsTo: ["*"],
  format: ([value]) => `cube of ${value}`,
});
```

<!-- held by apps/server/test/support/own-build/functions.ts -->
```ts
export const position = define({
  name: "position",
  category: "text",
  displayName: "Position",
  description: "Where a piece of text first is in another, counting from 1; 0 where it is not.",
  params: [param("text", "string"), param("piece", "string")],
  returns: "integer",
  textRules: onText("text-equality"),
  format: ([text, piece]) => `position of ${piece} in ${text}`,
});
```

<!-- held by apps/server/test/support/own-build/written.ts -->
```ts
import { createFunctions, type FunctionWriter, sql } from "@novi/sql";
import { cube, position } from "./functions.ts";

const instr: FunctionWriter = ({ args: [text, piece], unsupported }) =>
  text && piece
    ? { sql: sql`instr(${text.sql}, ${piece.sql})`, type: "integer" }
    : unsupported("Position needs a text and a piece of it.");

export const functions = createFunctions([
  { definition: cube },
  { definition: position, writers: { till: instr, sqlite: instr, duckdb: instr } },
]);
```

### The definition

`define({ ... })` fills in what most functions share: a scalar function,
described by its name, missing when an argument is.

| Member | Says |
| --- | --- |
| `name` | Its name in expressions. Questions store it, so it never changes. Lower-case words joined by hyphens, or a sign. Formulas call it by the same words (`countDistinct` for `count-distinct`; a sign by its `displayName`), and registering one whose word another function has, or formulas read as something else (`add`, `date`), throws. |
| `kind`, `category` | `scalar` or `aggregate`; the group it belongs to (`math`, `text`, `time`, `aggregate`, …). |
| `displayName`, `description` | What people read of it. |
| `format`, `infix` | The words of a call, given its arguments' ("Sum of Total"); without it a call reads `Name(a, b)`. `infix` when it puts a sign or words between the arguments, so one call inside another is bracketed. |
| `params` | The arguments: `param(name, type, extra)`, with a type (`number`, `string`, `boolean`, `temporal`, `ordered`, `any`, or `same`, of the first one's family), and whether one is `optional`, repeats (`variadic`), or must be a constant (`literal`). |
| `options` | A zod schema of what it takes besides its arguments: a unit, a width. |
| `returns` | Its result's type: a type, `same` (the first argument's), `common` (one that holds every argument), or a function of the call. |
| `missing` | When its result is missing, on every engine ([the rules](architecture.md#structured-queries)): `any` argument is, `all` are, `never`, `no-values` in the group, or as `described`. |
| `check(call)` | What is wrong with a call its types let through, in words for the person who wrote it. |
| `expand`, `expandsTo` | The same computation in other functions, and which ones. |
| `operator` | Offered as a filter: the families of column, the words between the column and its values, how many values, and for which families it is among those listed first (`listedAt`). |

**What shared code needs to know of it.** What Novi would otherwise have
to know of a function by name, it declares. Left out, each means what is
safe to assume of any function:

| Member | Says | Left out |
| --- | --- | --- |
| `nonFinite` | What it does with a double that is infinite or not a number: whether it is given one as it is, and whether its result may be one. One of `NON_FINITE`: `finite`, `overflowing`, `arithmetic`, `carrying`; for an aggregate whose answer over whole numbers is always in range, `totalling` and `stepping`. | It is given none, and one it makes is read as missing |
| `conditionArguments` | The arguments that are conditions it only tells holding from not holding, so a missing one may reach its SQL, and SQL Server's is given them as conditions | A condition is made true or false first, which SQL Server's SQL reads with `= 1` |
| `textRules` | The [rules for text](architecture.md#structured-queries) its answer depends on, asked of each call: `onText(...)`, with none when engines agree. A question over several data sources runs a filter at its source only where the text it reads is judged alike there. | It depends on every rule |
| `timeDetail` | How finely it reads a time: whether it is there (`presence`), to the `microsecond`, or so only beside `constants` | Every digit counts |
| `readsInstants` | For a time function, that it reads its times as instants or on the report zone's clock, so one it reads twice is converted once | It is given the column as it is |
| `pairwise` | That it computes two operands at a time (`a + b + c`), so it is written in pairs | It is written with every operand |
| `valueArguments` | The arguments whose values, or parts of them, its answer may reveal: `none` for a count or a condition, or their positions for a call. Whoever shares a page is shown which columns' values it gives away by this. | It may reveal every one |
| `presence` | That it asks only whether its argument is there, as a count does, so it can be given a column whose values are of no one kind | It refuses such a column |
| `takesBlankTimes` | That its SQL is given a time no result shows, which reads as blank, as it is kept, because it tests for one itself (`Compiled.present`) or computes from it as from any other | Such a time is made missing before the call |
| `neverFails` | That no value of a column makes the engine fail in it: true of a count, a smallest, or a comparison, not of a sum, which can overflow, or a conversion | It is not computed for a row a filter would have dropped |
| `unsteady` | That the same arguments can give another value each time: the time now, a random number, a sample. Say it of any function whose SQL does. | An answer that calls it may be [kept for as long as its copy is](architecture.md#running-a-query), and show a value that has moved |

An aggregate says more:

| Member | Says | Left out |
| --- | --- | --- |
| `additive` | Its values over several groups add up to its value over all of them, so charts may draw totals of it. (A scalar says it when it keeps this of its arguments, as a sum of two does.) | No totals |
| `mergedBy` | Which of `sum`, `min`, and `max` makes its value over several groups from theirs | It is computed from the rows |
| `changedByRepeats` | Whether a row counted twice changes it, for the warning about a join that repeats rows | The warning says it may be |
| `keepsMeaning` | Its value is an amount of the kind its column holds (a sum of prices is a price), so it keeps the column's format | It does not |
| `rowsWhere` | The argument that is the condition its rows meet, so the rows behind its value are those | The rows behind it are the group's |
| `ofRows` | What it is called with no argument ("Count of rows") | It is offered over a column only |
| `listedAt` | Its place among the summaries listed first | After them, in the registry's order |

### The SQL

A writer is given the call with its arguments written (`args`, each with
its `sql` and type), the dialect, and conversions of time (`time`), and
returns SQL and a type. Values are bound and names quoted by what it is
given: SQL is built with the `sql` tag of `@novi/sql`, never as text.
`unsupported(message)` refuses a call it cannot write.

The dialect's own writer comes first, then one the function was registered
with under the dialect's id, then the expansion. A dialect with none of
these does not offer the function: the builder leaves it out, and a
question that calls it is refused, saying so. A question over several data
sources is combined in DuckDB, so a function without SQL for `duckdb` is
not offered there.

### Tests

| Suite | Holds a function to |
| --- | --- |
| `packages/sql/test/vectors.test.ts` | Its expected results on every engine that has it; it fails while a function has none |
| `packages/sql/test/missing.test.ts` | Its `missing` rule, with an argument missing in each place. One with options it cannot be called without gets them there. |
| `packages/sql/test/typed-vectors.test.ts`, `aggregates.test.ts` | Numbers at their types' extremes, and an aggregate's values that are not finite |
| `function-properties.test.ts` in `packages/query` and `packages/sql` | What a function declares, and what is assumed of one that says nothing; and that Novi's own say what the safe assumption would cost |
| `packages/sql/test/extension.test.ts` | One added by registration, on every engine |
| `apps/server/test/own-build.test.ts`, `apps/web/test/own-build.test.tsx` | A build's own, in a question answered and in the builder |
| `scripts/check-function-names.mjs` (`pnpm boundaries`) | That shared code names none, but for the forms questions are made of (conditions, comparisons, time and number buckets) |

### What to document

`docs/architecture.md`: its place in the tables of when a result is
missing and, for an aggregate, of values that are not finite; and where
engines write it differently, what makes the answer the same.

## Adding a sign-in provider

A kind of sign-in provider is a settings form, the rules of its settings,
and what its shape asks for:

| Shape | For | Its own operations |
| --- | --- | --- |
| `RedirectProvider` | One that sends the browser away and back (OpenID Connect, SAML) | `begin`, `complete` |
| `CredentialsProvider` | A name and a password typed on Novi's page and checked elsewhere (LDAP) | `authenticate` |
| `PerRequestProvider` | One that every request says by itself who it is from (a trusted proxy's header) | `read` |

The routes, the transactions, the limits, sessions, who gets in, groups
and attributes, trials, requiring single sign-on, and every screen are
shared and know a kind from the registry alone; nothing outside the kind's
own folder names it. Read [Sign-in](architecture.md#sign-in) first.

### The files to write

| File | Holds |
| --- | --- |
| `apps/server/src/identity/<kind>/provider.ts` | The provider, of one of the three shapes. |
| `apps/server/src/identity/<kind>/...` | Whatever the protocol needs: parsing, signatures, classifying failures. |
| `apps/server/test/<kind>-*.test.ts` | Its tests, against a provider of its own in `test/support/` (see [Tests](#tests-3)). |
| `apps/server/src/identity/builtin.ts` | One entry in `builtinSignInProviders()`. |

`provider.ts` imports what needs the protocol's package with `import()`,
in the operation that uses it and outside what turns the library's errors into
a `SignInError`: a server [loads a package at its first
use](architecture.md#extension-points).

Then `pnpm fixtures` writes its form into the web app's test fixture
(`apps/web/test/admin/sign-in-kinds.json`), and the admin screens offer it.
The sign-in page draws a redirect or a per-request kind as "Continue with",
and a credentials one as a name and a password.

[A build of one's own](#a-build-of-ones-own) passes a kind written
anywhere instead:

<!-- held by apps/server/test/support/own-build/main.ts -->
```ts
signInProviders: [...builtinSignInProviders(), badges()],
```

`apps/server/test/support/own-build/sign-in.ts` is one whole: a desk that
says whose badge it was shown.

### The contract

Every kind (`ProviderKind` in `identity/providers.ts`):

| Member | Does |
| --- | --- |
| `shape` | `redirect`, `credentials`, or `per-request`. |
| `type` | The kind's id, stored on each provider an administrator adds; also the first one's name in addresses (`/auth/<type>/callback`). Lowercase letters, digits, and `-`. |
| `displayName` | The kind's name on the admin screens. |
| `form` | A `FormSpec` (`core`'s `form.ts`), drawn by the admin screen as a data source's form is. Secrets are `secret` controls: sealed, never sent back, kept when left out. Rarely changed settings are `advanced`. |
| `identifies` | The keys of `form` whose values say whose subjects the provider's identities are (OpenID Connect: `issuer` and `clientId`; SAML: `issuer` and `subjectAttribute`). While anyone has an identity at a provider, a change to any of them is refused: another issuer's subject of the same text is another person. |
| `resetOn` | Optional: the keys of `form` that decide where its secrets are sent, and how safely. A change to any of them asks for the stored secrets again. |
| `cannotUse(services, settings)` | Optional: why this server cannot use a provider with these settings, in words that say what to do. Asked as one is turned on, as its settings are saved, at every sign-in and every request a per-request kind reads, and by every count of who can sign in, so it reads the settings and the configuration and nothing slower. It answers for settings saved while the operator's were others: what `normalize` refused by them then, it judges by them now. **Check** says it too. A kind that `answers` by a form has one: `cannotPostBack` (`identity/cookies.ts`) says why none could come back from the provider's page over plain `http`. |
| `verifiesAddresses` | Whether the provider itself says that an address it gives is verified. Who is told they would be shut out by requiring single sign-on is worked out from it: false where nothing it sends has a word for it, and addresses then count only where the provider's rules vouch for them. |
| `registration(addresses)` | Optional: what an administrator registers at the provider, as labels and values shown to copy, in order. `addresses` are Novi's for this provider: `callback` and `metadata`. A `RedirectProvider` always has it: the callback at the least. |
| `problems` | Optional: what a trial can find wrong with what the provider said, or doubtful in a good answer: a name for the log, and words that tell an administrator what to change. |
| `normalize(services, value, secrets)` | The value as it is kept (`settings`), checked and tidied; throws a `NoviError` (`invalid-request`, `details.field` naming the control) in words that say what to enter: what must not be saved, it refuses. What it finds that may be saved and could still keep everyone out (something the provider asks for that Novi does not do), it answers as `doubt`, which **Check** says. It deletes from `secrets` one its settings have no use for. |
| `check(services, settings, secrets)` | Asks the provider about itself, with the secrets typed or stored, once `normalize` has read the settings; answers `{ ok: true }` or `{ ok: false, problem }` in words for an administrator: not reachable, refused by the host rules and what to set, not this kind of provider, no keys. |

A `RedirectProvider`:

| Member | Does |
| --- | --- |
| `answers` | How the provider's answer reaches the callback: `{ by: "query" }`, a redirect whose query holds it and Novi's `state`; or `{ by: "form", state }`, a form a page of the provider's posts, `state` naming the field that returns Novi's. For a form the binding cookie is `SameSite=None`, so signing in needs `https`, which the kind says by its `cannotUse`. |
| `begin(services, provider, attempt)` | Where to send the browser, given the attempt's `state`, `nonce`, and PKCE `verifier`, and the provider's `addresses`. The server keeps all of them in the attempt's transaction. |
| `complete(services, provider, answer, attempt)` | Checks what came back (`answer`: the callback's `url`, the posted `form`, and `at`, when it came on the database's clock) against the attempt, and returns an `ExternalIdentity`: the subject, the address and whether the provider says it is verified, a name, and every claim; `once`, where the answer is good for one use by itself (its id, and until when it is good at all: past that the shared code refuses it, however long it waited), which is required for one without an attempt; `endsAt`, the instant the provider's own session ends, which Novi's never outlives; and `warnings`, names of `problems` a trial shows beside a good answer. Throws `SignInError` with a failure kind and the name of one of its `problems`. |
| `startsThere(settings)` (optional) | Whether an administrator lets sign-ins start at the provider. When it answers false, or is absent, an answer nobody here asked for is refused; when true, `complete` is given one with no attempt. |
| `metadata(addresses)` (optional) | A document about Novi's side, served to anyone at `addresses.metadata` (`/auth/<slug>/metadata`), also at the address the kind's next provider would get. |

A `CredentialsProvider`:

| Member | Does |
| --- | --- |
| `nameLabel` | What the sign-in page calls the name people type. |
| `refusalTakesMs` | Refusals are answered after a whole number of these, so that one with less to do is not answered sooner. Longer than a refusal usually takes. |
| `authenticate(services, provider, { name, password }, guess)` | Whose they are, as an `ExternalIdentity`. Before it sends a password on, it asks `guess.at(person, most)`, with the provider's own id for the person: null when it may not, or the guess, now counted, on which it calls `answered("right" \| "wrong" \| "not-judged")` before it asks the provider anything else. `wrong` is for an answer that says so of the password; a refusal for anything else (a locked account, a rule, a failure) is `not-judged` and counts nothing. Nobody, more than one, a password not to be tried, and a wrong one all throw `refused`, having asked the provider for as much. |

An empty password, and one that could be taken for empty, never reaches
`authenticate` (`core`'s `canSendPassword`); the limits by name and address
are counted before it. A kind with an account of its own at the provider
holds that account's password to the same function, as it is saved
(`normalize`) and before it connects.

A `PerRequestProvider`:

| Member | Does |
| --- | --- |
| `read(settings, arrival)` | Who the request says it is from; null when it says nothing the kind may believe; throws `SignInError` when it says it in a way that cannot be believed. Runs at every request of a session begun through it, so it reads the request and nothing else. `arrival.fromSignInProxy` says whether the connection came from an address in `NOVI_SIGN_IN_PROXIES`, and `arrival.header(name)` gives a header once for each time it was sent. |

What every kind must hold to:

- **Every connection to a checked address**: a request through
  `outboundFor` (`identity/outbound.ts`), another protocol's client on
  a socket from `outboundSocket` (`packages/connectors`). Both meet the
  operator's host rules and go to the address they checked. Every exchange
  has a time and a size limit, and no redirect or referral is followed. A
  client library must be unable to open a connection of its own.
- **Nothing the provider sent leaves it** except the identity: not in an
  error's message, a log line, or storage. Failures are `SignInError`s
  named by `SIGN_IN_FAILURES` (in `core`; add to it only for a failure no
  existing name covers) and by the kind's `problems`. What no fixed words
  say (they hold a number, or a setting's name) goes in the error's
  `said`. An administrator's trial shows both, the sign-in page neither.
  The server takes the provider's secrets, the attempt's, what the callback
  was sent, and a password typed out of a `SignInError`'s and a
  `NoviError`'s words (`services/parts.ts`): a net under this rule, since a
  secret Novi was not given is not one it can find.
- **Whatever it keeps between calls is by the `services` that asked**
  (`WeakMap<Services, …>`, as OpenID Connect's discovered settings are).
  Novi's own kinds are one object for a process, and two apps in it may
  hold a provider of the same ID.
- **What a person types is a value, never part of a query's text** or of
  a name; a password is held for the request alone.
- **The subject is stable and the provider's own**: the same person
  always has the same one, and no one else is ever given it. It is an id,
  not a user name or an address, wherever the provider has one (a header
  often has not). Whatever settings it depends on are in `identifies`. One
  that Novi's database cannot hold is refused as a malformed answer,
  whatever the kind.
- **An address is what the provider says, and whether it is verified is
  what it says too**: `email` held to `core`'s `emailSchema` (null when it
  refuses it), `emailVerified` true or false only when the provider says
  so, null when it says nothing. Who gets in, vouching, and joining are
  shared; a kind never decides them. The table in
  `sso-requirement.test.ts` holds the preview of requiring single sign-on
  to what a sign-in does; add the kind to it.
- **Numbers stay exact**: claims are parsed so a whole number a double
  cannot hold keeps its digits (`identity/oidc/exact.ts` shows how).
- **A provider whose answer is not proved is refused**: signatures checked
  against keys the provider publishes, the answer bound to the attempt
  (its state or relay state, its nonce or request id), its audience this
  client, its time window held. Who the person is comes from what was
  verified, and from nothing beside it; what a request says of itself is
  believed by where it came from alone.
- **Settings are checked where they are entered** (`normalize`) and again
  where they are used; a web address is `https` unless it is a loopback
  address the operator allows over `http`.

The routes hold every kind, a build's own too, to the attempt, to who
gets in, and to what is logged and sent back; the points above are the
kind's to keep, with `outboundFor` and `SignInError` of `@novi/server`
and `outboundSocket` of `@novi/connectors`.

### Tests

- A provider of the protocol's own in `test/support/`, as strict as a real
  one, that can be made to misbehave in each way the kind must refuse (see
  `test/support/oidc-provider.ts`, `saml-provider.ts`, and
  `ldap-directory.ts`). What it signs, it signs without the library the
  kind verifies with.
- The shared suites run a kind through the routes: `sso-flow.test.ts`
  (each attack and failure refused, with the right words, leaving nothing
  behind), `sso-admission.test.ts` (who gets in), and `sso-admin.test.ts`
  (checks, trials, requiring, access, and what reaches logs). Copy what
  they do for the new kind with its own provider. For the other shapes,
  start from `ldap-security.test.ts` and `proxy-sign-in.test.ts`.
- Nothing it is sent appears in logs, audit events, or answers: the leak
  test in `sso-admin.test.ts` shows how to look. `saml-answers.test.ts`
  shows a table of answers, each refused by the check it is there for.

### What to document

- `docs/architecture.md`: its name where [Sign-in](architecture.md#sign-in)
  lists the kinds, and what it checks of an answer.
- `docs/running.md`: under [Single sign-on](running.md#single-sign-on),
  each setting of its form, what to register at the provider, and where
  common providers put groups.

## Adding a channel

Write a module under `apps/server/src/channels/` implementing `Channel`
from `registry.ts`. Add one entry to `builtinChannels`. Use a stable id
and a name people will recognize. Shared forms, settings, subscriptions
and workers read the registry.

Import what the channel sends with where it sends, not at the top of the
module: a server [loads a package at its first
use](architecture.md#extension-points).

[A build of one's own](#a-build-of-ones-own) passes a channel written
anywhere, made with the operator's rules for what channels may reach:

<!-- held by apps/server/test/support/own-build/main.ts -->
```ts
channels: (rules) => [...builtinChannels(rules), pager(rules)],
```

`apps/server/test/support/own-build/channel.ts` is one whole, for a pager
gateway. Its connections go through `outboundSocket` of
`@novi/connectors`, the outbound module, and its texts through
`messageText` of `@novi/server`.

- Declare a core `FormSpec`. Use secret controls for credentials. Include
  every field capable of changing the destination or account in
  `resetOn`. The settings service encrypts secrets, supplies unchanged
  ones and refuses to move them to a different destination. It asks for
  one again by its label in the form.
- In `check`, parse the whole form, apply defaults and refuse invalid
  combinations with an actionable `NoviError`. Return only the declared
  fields. The successful test saves exactly that configuration.
- In `destination`, choose a reachable destination from the identity
  facts access supplies. Return null if the evidence is insufficient.
  Use the same rule in `test` for the administrator testing the form.
- In `open`, create one sending. Its `send` receives a destination and
  the authorized report. Format its parts, escape untrusted text, size
  the finished message and offer a way to stop using the supplied
  token. Use the delivery id for retries. Its `close` releases resources.
  Use the outbound module for every connection, including upgrades.
  Honor the signal, bound silence and total time, and verify the
  original host on a secured socket.
- A sending may declare `budget`, the room one message has. The report
  reader calls it with the address of the item for each copy, and gives the
  counter it returns each part in reading order as soon as it is read. A
  counter that answers false ends the reading: the part is replaced by an
  `omitted` one, with `rest` set when more was to follow, and no later
  question runs or is drawn. Charge what your format makes of a part, and
  leave room for what surrounds the parts. Without a budget, every part is
  read and `send` has to deal with the size.
- A chart that cannot be drawn arrives as a `table` with the chart's own
  `title` and `description`. Show them with it: they may be all that
  tells two charts apart.
- Report text arrives through `messageText` in `subscriptions/text.ts`.
  Use it for text the channel adds too. It removes C0 controls except
  tabs and intentional line feeds, DEL and C1. It turns carriage returns,
  U+2028 and U+2029 into spaces or, for multiline text, line feeds.
  Keep subjects, labels and picture alternatives on one line. Escape
  text for the destination format after this step. Write the parsed
  address and isolate the label's writing direction from its destination.
- Return after acceptance. Translate failures to a `NoviError` with a
  message that says what to do and a fixed failure kind
  (`details.kind`). Give the kind `unknown` when the message may have
  been taken without an answer, also when the signal ended the wait: any
  other failure lets a server that takes the sending over send the copy
  again. Its form's secrets, and the unsubscribe token it was
  given, are taken out of the words; anything else thrown is told as "Delivery failed.", its class alone in
  the log. Keep addresses, protocol replies and bodies out of both. Test against a local stand-in with refusal, time
  limit, cancellation, credential changes and a repeated delivery.

The [report reader](architecture.md#subscriptions) supplies the view a
person may receive. A destination with no installation user needs a
separate decision about what was published to it. Never substitute the
subscription owner as the reader.

## Adding a tool for agents

A tool is one definition and one registration. The MCP endpoint, the
budgets, the audit, refusals, and the scopes' and results' rules are
shared and read what the tool declares; nothing outside the tool's file
names it. Read [Agents](architecture.md#agents) first.

### The files to write

| File | Holds |
| --- | --- |
| `packages/core/src/agent-tools.ts` | Its input and output as zod schemas, beside the others. |
| `apps/server/src/agents/tools/<name>.ts` | The definition: `defineTool({ ... })`. |
| `apps/server/src/agents/builtin.ts` | One entry in `builtinTools()`. |
| `apps/server/test/agents-*.test.ts` | Its rows in the access table, and its own tests. |

[A build of one's own](#a-build-of-ones-own) writes the definition
anywhere, its schemas with it, and passes it:

<!-- held by apps/server/test/support/own-build/main.ts -->
```ts
tools: [...builtinTools(), whoAmI, countRows],
```

<!-- held by apps/server/test/support/own-build/tools.ts -->
```ts
export const whoAmI = defineTool({
  name: "who_am_i",
  title: "Who am I",
  description: "Says whom this token acts for, and what it may do.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  input: z.strictObject({}),
  output: z.strictObject({
    data: z.strictObject({
      name: holds("name", z.string()),
      scopes: holds("structure", z.array(z.string())),
    }),
  }),
  async handler(context) {
    return {
      data: { name: context.subject.name, scopes: [...context.subject.invocation.scopes] },
    };
  },
});
```

### The definition

| Member | Says |
| --- | --- |
| `name` | Stable: clients and people name it. Lower-case words joined by underscores. |
| `title`, `description` | A title for people; what it does and how to use it, for a model: what to call first, what to pass, what to do with the answer. |
| `scope` | The scope a token needs to call it. |
| `composes(input, { services, checker })` | For a tool whose input holds queries: the queries it composes. One that also takes queries as they are stored answers those that are not, by what its save asks (`draft_dashboard`, through `queriesComposed`). One written by hand needs `data:sql` as well; the checker decides that at the call, and from this an app is told to [ask its person](architecture.md#connecting-by-signing-in) for it. Left out by every other tool. |
| `discloses` | `rows` when its answers hold rows or anything made from them (profiles, values, a database's text): it is offered only where results may hold rows. |
| `effects` | Whether it changes nothing, and whether calling it twice does what once does; sent to clients as annotations. |
| `input`, `output` | zod schemas. The input is parsed before the handler runs, and text in it that Novi's database cannot hold is refused before that ([the rule](architecture.md#text-the-database-can-hold)); a tool that saves nothing of its input marks the schema `textUse("unsaved", …)`; the answer is checked against the output before it is sent, and one that does not match is a refusal and a log line. |
| `handler(context, input)` | The work. |

`context` holds the services, the subject (the person with the
invocation), an `actor` for audit events, a `checker` that decides for this
call, the call's `signal`, what results may hold (`results`), the rows per
answer and what is left of them (`allowance`), the site's origin for
links, one `now`, `takeStatements()`, which
takes the statements a call is about to run from the budgets, all or
none, and `used()`, which tells the budgets what the call returned and
read (rows, bytes).

What every tool must hold to:

- **Everything through the services and `context.checker`**: list, read,
  and save with the functions routes use, passing the checker. A tool
  tests no scope, role, or limit itself; the checker has narrowed by them,
  writes included (an agent writes only with `content:publish`, and only
  where [publishing may](architecture.md#drafts-and-publishing)), and the endpoint has
  counted the request and the call before the tool runs.
  `agents-extending.test.ts` adds a tool as this guide does and holds it
  to all of this without a line of its own.
- **Every read of a data source through the pipeline**, by
  `runForCall(context, asked, read)`: it runs a query document or a saved
  question as the person, takes its statements from the budgets, stops
  with the call, and tells the budgets what was read and returned. `read`
  is given what the result is and the rows the call may still answer
  with: one call has one allowance of rows and of `ROW_BYTES_PER_CALL`,
  so a tool that reads twice gives each read a `limit`.
- **Others' words under `data`**: names, descriptions, queries, rows, and
  values go in the answer's `data` (whose description is `DATA_FIELD`);
  `note` and refusals are Novi's own words. Throw `refuse(code, message)`
  for a refusal whose message holds nothing anyone else wrote; any other
  error is answered in Novi's words, with its message under `data.reason`.
- **Every field marked with what it holds**: wrap each field of the
  output that can hold text in `holds(kind, …)` (a name, structure, a
  query, content, rows, or Novi's own words) and answer in full. Where
  results may hold names and structure alone, the registry leaves out
  what [the rule](architecture.md#what-results-hold) says before the
  answer is checked and sent, and names it in the note; a tool never
  decides it. A tool with a field that can hold text and is not marked,
  or with content that is not nullable, is refused when registered.
- **Changes are drafts**: a tool that makes or changes content saves a
  draft (`saveDraft`) and answers with its link. Saving for the person is
  `publish_draft`'s alone.
- **Bounded answers**: a list a part at a time with a cursor, rows as
  `runForCall` gives them, saying what was left out. An answer past
  `ANSWER_BYTES_PER_CALL` is refused, ending in the tool's `askForLess`:
  how to ask it for less, in ways its input has. A tool that answers with
  one whole thing kept in Novi, with no smaller part to ask for, declares
  `whole: true` and has `WHOLE_BYTES_PER_CALL`; one that can give a part
  where the whole does not fit asks `context.room` what an answer takes.

Around every tool the endpoint checks the scope, counts the call, and
writes the audit event, and the registry holds its fields to their marks
and its answer to its size; the rest is the tool's to keep. `runForCall`
keeps the second and, for rows, the last, so a tool that reads a data source is its schemas and its
question:

<!-- held by apps/server/test/support/own-build/tools.ts -->
```ts
export const countRows = defineTool({
  name: "count_rows",
  title: "Count rows",
  description: "Counts the rows of a table the person may query.",
  scope: "data:read",
  discloses: "rows",
  effects: { readOnly: true, idempotent: true },
  input: z.strictObject({ datasourceId: idSchema, table: z.string() }),
  output: z.strictObject({
    data: z.strictObject({ rows: holds("rows", z.number().nullable()) }).describe(DATA_FIELD),
    note: toolNoteSchema,
  }),
  async handler(context, { datasourceId, table }) {
    if (table === "") throw refuse("invalid-request", "Name the table to count.");
    return runForCall(
      context,
      {
        query: {
          type: "structured",
          version: 1,
          datasourceId,
          source: { type: "table", schema: null, table },
          stages: [{ aggregations: [{ name: "rows", expr: call("count", []) }] }],
        },
      },
      ({ rows: [row] }) => ({ data: { rows: Number(row?.[0] ?? 0) }, note: "Counted." }),
    );
  },
});
```

A tool from outside has its `context` and `runForCall`. The functions
routes list and save content with are not exported, so a tool that needs
one is added in Novi's source.

### Tests

- Its rows in the access table of `agents-access.test.ts`, the refusals
  included, and a case in the property that an agent never gets more than
  its person, where it reads data or content.
- `agents-disclosure.test.ts`: what it leaves out with names and
  structure alone, and that the hostile text that test plants appears
  only under `data`.
- `agents-mcp.test.ts`: offered to the scopes it needs and to no others.

### What to document

- `docs/architecture.md`: a row in [Tools](architecture.md#tools).

## Checking a web fake against the server

Use `runRequests` in `apps/web/test/requests.ts` on both sides. Each
step gives an actor, method and path, with a JSON body or the text of
a binary part when needed. A capture such as `{ $draft: "id" }` binds
the response's id for later paths and bodies. Only the placeholders,
status, error code, null replies and selected state are recorded. Keep
credentials and private data out of the steps.

1. Give a test server and the fake the same starting state. Write the
   requests once in a script like `scripts/upload-fixtures.mjs`. Its send
   function chooses a session for each actor.
2. Register the returned recording in `scripts/engine-fixtures.mjs` and
   run `pnpm fixtures`. Commit the JSON alongside the web tests.
3. Parse the recording with `recordedRequests`. Run it with the fake's
   fetch function and compare all replies, as in `uploads.test.ts`.
   `pnpm fixtures:check` repeats the server side and fails if the
   recording is stale.
