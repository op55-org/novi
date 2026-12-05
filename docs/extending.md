# Extending Novi

How to add to Novi through its public contracts. Each section is one kind
of addition: the files to write, the contract of each part, and the tests
that prove it works.

- [Adding a chart type](#adding-a-chart-type)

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
| `visualizations/<id>/definition.ts` | What the picker needs at once: id, name, icon, group, skeleton, fit, and `load`. |
| `visualizations/<id>/implementation.ts` | What is loaded when it is used: the settings panel, `resolve`, and `build`. |
| `test/visualizations/<id>.test.ts` | Its case for the conformance tests (see [Tests](#tests)). |
| `src/definitions.ts` | One import and one entry in `BUILTIN`, in the picker's order within its group. |

Code several visualizations share stays shared: `charts/` holds builders
(`cartesian.ts` draws line, area, bar, row, and combo), `suitability.ts`
the fit helpers, `settings.ts` the settings reader and common sections.

A visualization from outside the package (a build of Novi with its own
charts, a test) writes the same two parts anywhere and registers the
definition:

```ts
const registry = createVisualizationRegistry([...builtinVisualizations(), myChart]);
// or, on a registry already made:
registry.register(myChart);
```

The web app takes its registry from `VisualizationRegistryProvider` at its
root (`apps/web/src/app/App.tsx`).

### The definition

```ts
export const dotPlot: VisualizationDefinition = {
  id: "dot-plot",
  name: "Dot plot",
  icon: [
    ["circle", { cx: "6", cy: "16", r: "2" }],
    ["circle", { cx: "12", cy: "8", r: "2" }],
    ["circle", { cx: "18", cy: "12", r: "2" }],
  ],
  group: GROUPS.distributionAndRelation,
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
};
```

| Member | Contract |
| --- | --- |
| `id` | Stored in questions, so it never changes. Not `"auto"`, which means "choose for me". |
| `name` | The picker's name for it, in English; the app translates it. |
| `icon` | Shapes on a 24 by 24 grid, stroked as Lucide's icons are: `["path", { d }]`, `["circle", { cx, cy, r }]`, `rect`, `line`, `polyline`, `polygon`, `ellipse`; `fill: "currentColor"` for a solid dot. Any Lucide icon is its `node` without the keys (keep Lucide's license notice: `visualizations/ICONS-LICENSE.txt`). The web app draws only shapes and their geometry. |
| `group` | A built-in group (`GROUPS.tables`, `numbers`, `timeAndComparison`, `partOfWhole`, `distributionAndRelation`, `flowAndOther`), or one of its own, `{ id, label }`, which the picker shows after the built-in groups. |
| `skeleton` | The loading skeleton's shape: `"bars"` (the default), `"rows"`, `"number"`, `"round"`, or `"block"`. |
| `suitability(columns, stats)` | `fit(score)` with a score in (0, 1], higher listed first, or `misfit(reason)` with what the result would need, in words a person can act on ("Needs a number to measure."). A fit may also ask to be the automatic choice (below). Light and synchronous: the picker calls every fit when a result arrives. Write it with `shapeOf` (the result's groupings, names, times, measures, numbers, and rows), `distinct`, `zeroOrMore`, `NEEDS_NUMBER`, and `NEEDS_GROUPING`. |
| `load()` | A dynamic `import()` of the implementation, so its code (and Herceg's parts it uses) loads when the visualization is first drawn. |

**The automatic choice.** A question draws as "automatic" until someone
picks a visualization: the registry's `automatic(columns, stats)`, the
fitting visualization that asks most strongly to draw the result (ties in
the picker's order), else the best fit. A fit asks with `automatic`, from
0 to 1 (`fit(score, automatic)`); left out, it never asks. `resultKind`
says what a result is as a person would draw it by hand (`rows`,
`one-number`, `periods`, `few-names`, `many-names`, `crosstab`, `bins`,
`places`, ...; `auto.ts` lists them), and `preferring` asks for kinds:

```ts
suitability: (columns, stats) =>
  preferring(fits(columns, stats), ["few-names"], columns, stats, 0.95),
```

The built-in visualizations ask at `PREFERRED` (0.9) for the kinds they
are drawn for, one each, and the table at `FALLBACK` for everything, so
it is drawn where nothing else asks. A visualization added from outside
is drawn automatically for a kind by asking more strongly than the one
drawing it now; asking less, it is offered in the picker by its fit.

### The implementation

```ts
export const implementation: VisualizationImplementation<DotSettings> = {
  panel: { sections: [dataSection, displaySection, titleSection()] },
  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const settings: DotSettings = {
      ...readCommon(reader),
      label: reader.column("label", (c) => family(c) === "string", () => firstNames(columns)),
      value: reader.column("value", isNumber, () => firstMeasure(columns)),
      large: reader.boolean("large", false),
    };
    return { settings, issues: reader.issues };
  },
  build(input) {
    const { settings, table } = input;
    return {
      kind: "chart",
      options: {
        ...baseOptions(input, settings),
        marks: [point(table, { id: "dots", x: settings.label, y: settings.value })],
      },
      series: [],
      marks: { dots: { table, dimensions: [settings.label], measures: [settings.value] } },
      truncated: input.result.truncated,
    };
  },
};
```

**`panel`** describes the settings panel as sections of controls; the web
app renders it, so a visualization writes no UI for its settings.

| Control `kind` | Stores |
| --- | --- |
| `text`, `number`, `toggle`, `choice` | A string, a number, a boolean, or one of the options' values. A `choice` of up to three short options shows side by side. |
| `column` | A column's name (`max: 1`), or a list of names. `accepts` filters by role, family, and semantic type. |
| `color` | A hex color, or nothing for the palette's. |
| `format` | A Herceg field display: number or time format, missing text, thresholds. |
| `bands` | A list of `{ to, color }`: a gauge's bands. |
| `per-series`, `per-column` | Settings by series key or column name, each with its own controls. |

Any control can say `visibleWhen` (shown while another setting has one of
some values), `advanced` (under "More options"), and `help`: a few words,
only where the format cannot be guessed or a wrong value does harm ("A
share of the whole: 0.02 is 2%."). Name the control well instead of
explaining it ([How much to say](design.md#how-much-to-say)). Shared
sections: `titleSection()`, `axesSection()`, `columnsSection()`,
`legendControl()`.

**`resolve(columns, stats, stored)`** returns complete settings: what was
stored and still makes sense, the rest chosen from the result. It never
throws for stale settings: `SettingsReader` drops a stored column the
result no longer has and adds an issue saying so. `readCommon` reads the
title, description, and per-column settings every visualization has.

**`build(input)`** returns a drawing from the result, its Herceg table
(`input.table`, made once per run), the field rules (`input.fields`, for
formats), the statistics, the resolved settings, and the context (size,
locale, `mode` interactive or static, `theme`, `translate`). It throws a
`NoviError` `"unsupported"` only where this result cannot be drawn this
way; the app shows that as the visualization not fitting.

**Every row is drawn, or the drawing says how many are not and why**
([Missing values](architecture.md#missing-values)). Most of it comes with
the input:

- `input.table` is `chartTable(result)`: a text or boolean column's
  missing value is the empty group's key, `EMPTY`, so a grouping's rows
  with no value are a group Herceg draws. `input.fields` write it
  "(empty)", `colorScale` gives it a neutral color, `categoryValues` lists
  it last, `valueNames(input.fields, column)` names series values as the
  legend does, and `clickedValues` reports a click on it as a missing
  value. Never compare a value with `EMPTY` to leave it out.
- What a mark must place (a time, a number on a number axis, coordinates,
  a size, a part's amount) a row can lack. Count what is left out with an
  `IssueList` and `rowsMeeting(table, needs, issues)` (`needs` say what
  each column must hold: a `value`, a `finite` number or none, `zero-or-more`,
  or `positive`), use `keptRows` where Herceg must not see a row (it
  refuses a negative rectangle of a treemap), and return
  `issues: issues.issues` with the drawing. Give the list to
  `baseOptions(input, settings, { issues })` so the description says it
  too. The page shows the issues under the drawing.
- Words the drawing writes itself go through `wordsOf(input.context)`,
  keyed by their English text; one that counts takes `count` and needs
  its English plural forms in the app's catalog (`VIZ_MESSAGES` are the
  package's own).

| `kind` | Is | Drawn by |
| --- | --- | --- |
| `chart` | Herceg chart options. Start from `baseOptions(input, settings)` for the theme, zone, locale, fields, and description. | Herceg's React chart; `chartToSVG` for exports |
| `grid` | A table of the result's rows | Herceg's grid |
| `pivot` | A crosstab of two groupings | Herceg's pivot grid |
| `tile` | A number, a trend, or a progress bar | Novi |
| `element` | Anything else: the visualization draws itself | Its renderer (below) |

### What a click stands for

Every kind reports clicks through the page's one callback as values of the
result's columns and a place on screen; the page turns them into drills.

| Kind | How a click is read |
| --- | --- |
| `chart` | `marks` names each mark's `dimensions` and `measures` by its `id`; Herceg's click gives the item, and Novi reads its groupings and measure. A mark that reshaped the data gives its own `click(target)`. A time `brush` column lets a brush report a range. |
| `grid`, `pivot`, `tile` | Built in: a cell, or the cell a tile shows. |
| `element` | The renderer calls `input.onClick({ values, at, cause })`. Values of columns the result does not have are dropped. |

### A visualization that draws itself

For what Herceg does not draw, `build` returns
`{ kind: "element", renderer, truncated }`. The renderer is plain DOM, no
framework:

```ts
const renderer: ElementRenderer<RankedSettings> = {
  mount(element: HTMLElement, input) {
    const list = document.createElement("ol");
    element.append(list);
    const draw = (next: ElementInput<RankedSettings>) => list.replaceChildren(...items(next));
    draw(input);
    return { update: draw, destroy: () => list.remove() };
  },
  toSVG(input) {
    return svgOf(input); // optional: for exports
  },
};
```

| Part | Contract |
| --- | --- |
| `mount(element, input)` | Draw into `element`: empty, positioned, the size of the drawing. Return the view. |
| `view.update(input)` | Draw again: the settings, result, size, or colors changed. The page keeps the view while the renderer object is the same, so return the same renderer from every `build`. |
| `view.destroy()` | Take out what was drawn, with listeners and timers. |
| `toSVG(input)` | Optional: a standalone SVG document for exports. Without it, `drawsAsImage` is false and exports say the visualization is drawn in a page only. |
| `input` | `result`, the resolved `settings`, `width` and `height`, `colors` (text, muted, faint, line, background, accent, the series palette, and the font: the page's variables, which follow light and dark mode), `timeZone`, `locale`, and `onClick` where the page takes clicks. |

The rules every drawing keeps hold here too:

- Text from the database is set as text (`textContent`), never as HTML.
  Links are `http`, `https`, or `mailto` only.
- Paint with `input.colors`, so it follows the theme.
- Without `onClick`, nothing looks clickable. With it, clickable parts are
  buttons, reachable by the keyboard, and report `cause: "keyboard"` when
  activated from it.
- Fill the element at any size, from a 240 by 160 card to a page, and
  leave out what does not fit.

The web app gives a self-drawn visualization what it gives the others: the
loading skeleton, the failed, no-rows, cut-short, and not-fitting states,
the table view, the accessible name (on the element, a `figure`), and the
click contract. An error thrown by the renderer shows "Novi could not draw
this visualization" in its place.

### How settings are stored

- A question stores its visualization's `id` (or `"auto"`) and only the
  settings someone changed, by the controls' keys. Putting a setting back
  to automatic removes its key; nothing empty is stored.
- Settings per series or per column are stored under the control's key by
  series key or column name: `{ "seriesSettings": { "Books": { "color": "#e0464f" } } }`.
- `resolve` fills in everything else from the result, so a visualization
  adapts when its question's query changes, and drops (with an issue) a
  setting naming a column that is gone.
- Changing what a stored key means breaks saved questions: add a key
  instead.

### Tests

Every visualization runs the conformance tests in
`packages/viz/test/conformance.ts`. A visualization's test file gives its
case:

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
settings that make sense, and drops a column the result no longer has;
draws with its defaults, the stored settings, and stale ones, as Herceg's
static renderer (or the renderer's `toSVG`) accepts, in the page's colors
and an export's; and accounts for every row. The accounting
(`test/accounting.ts`) draws the result with missing values in each
column in turn, every value of each column missing, infinite, negative,
and zero values in each number column, and one row; reads what each mark
it hands Herceg draws, by Herceg's documented rules (a missing category,
a missing position, a negative slice, a repeated radar spoke...); and
fails where what is drawn and what the issues count do not add up to the
result's rows, or where a key such as `EMPTY` is written as text. A mark
those rules do not cover fails until `accounting.ts` learns what it draws.
`definitions.test.ts` fails if a built-in visualization has no test file.
Fixtures (`@novi/viz/fixtures`) are the sample shop's results.

The web app's tests draw every registered visualization in happy-dom
without console errors or warnings, each on its gallery sample: the one
`EVERY_VISUALIZATION` names, or else the sample it fits best.

```sh
pnpm --filter @novi/viz test     # the conformance tests, and the rest of viz
pnpm --filter @novi/web test     # every visualization drawn, clicks, panel, picker
```

To see it, `pnpm dev` and open `/dev/visualizations`: every registered
visualization at a card's size and a page's, the picker and the settings
panel live, every state, and an added visualization.
`apps/web/scripts/screenshot.mjs --strict` shoots the gallery a section at
a time and fails on console errors and warnings.

### The example

Two visualizations are written outside the package with nothing but the
public API, and registered:

| Where | What it shows |
| --- | --- |
| `apps/web/test/visualization/extending.test.tsx` | A dot plot (Herceg options) and a ranked list (draws itself), in a group of their own: listed by the picker with their icons and reasons, a settings panel from their description with sparse storage and reset, drawing, every state, the table view, and clicks. |
| `packages/viz/test/extending.test.ts` | The ranked list through the conformance tests, ranked and grouped by the registry, drawn as SVG for exports, and its clicks read. |
| `apps/web/src/features/dev/rankedList.ts` | The ranked list in the developer gallery ("An added visualization"). |

### What still takes shared code

- A built-in visualization is one line in `src/definitions.ts`. One added
  from outside registers itself and changes nothing.
- A kind of drawing beyond the five, or a new control kind for the panel,
  changes the contracts and the web app.
