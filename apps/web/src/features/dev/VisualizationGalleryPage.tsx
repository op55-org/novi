import "./gallery.css";
import "./visualizationGallery.css";
import { NoviError, type ResultSet } from "@novi/core";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  type StoredSettings,
  type VisualizationDefinition,
} from "@novi/viz";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useDocumentTitle } from "../../app/shell/Page.tsx";
import { themeOptions } from "../../app/shell/UserMenu.tsx";
import { type ThemePreference, useThemePreference } from "../../app/theme.ts";
import { t } from "../../i18n/index.ts";
import { Button, Logo, SegmentedControl, Select } from "../../ui/index.ts";
import {
  preloadDrawing,
  useVisualizationRegistry,
  Visualization,
  type VisualizationClickEvent,
  VisualizationPicker,
  VisualizationRegistryProvider,
  type VisualizationRendered,
  type VisualizationRun,
  VisualizationSettings,
} from "../visualization/index.ts";
import { useExample } from "./examples.ts";
import { rankedList } from "./rankedList.ts";
import { AWKWARD, EXACT, LARGE, SHOP, sample } from "./visualizationSamples.ts";

const SECTIONS = [
  ["live", "Picker and settings"],
  ["every", "Every visualization"],
  ["awkward", "Awkward results"],
  ["exact", "Drawn exactly"],
  ["states", "States"],
  ["large", "Large results"],
  ["added", "An added visualization"],
] as const;

/** Runs that are done, one per result, so cards are given the same run each render. */
const runs = new WeakMap<ResultSet, VisualizationRun>();
function done(result: ResultSet): VisualizationRun {
  let run = runs.get(result);
  if (run === undefined) {
    run = { status: "done", result };
    runs.set(result, run);
  }
  return run;
}

/** What the gallery shows of the last click: what any card reported. */
function describeClick(event: VisualizationClickEvent): string {
  const values = event.values
    .map((value) =>
      "value" in value
        ? `${value.column} = ${JSON.stringify(value.value)}`
        : "from" in value
          ? `${value.column} in [${String(value.from)}, ${String(value.to)})`
          : `${value.column} of ${value.of.length} groups`,
    )
    .join(", ");
  const { x, y, width, height } = event.anchor;
  return `${event.kind} (${event.cause}) at ${Math.round(x)},${Math.round(y)} ${Math.round(width)}×${Math.round(height)}: ${values}`;
}

/**
 * Every visualization on the sample results, at a dashboard card's size and
 * a page's, with the picker and the settings panel live beside one of them,
 * the awkward results, every state, and timings of large results. Light and
 * dark follow the theme chosen at the top (the screenshot script takes both).
 */
export function VisualizationGalleryPage() {
  useDocumentTitle("Visualization gallery");
  const [theme, setTheme] = useThemePreference();
  const [click, setClick] = useState<string | null>(null);
  const onClick = useCallback(
    (event: VisualizationClickEvent) => setClick(describeClick(event)),
    [],
  );
  return (
    <main className="gallery vgallery">
      <div className="gallery__top">
        <span className="gallery__title">
          <Logo showName={false} />
          Visualization gallery
        </span>
        <SegmentedControl
          label={t("Theme")}
          size="compact"
          value={theme}
          onValueChange={(value) => setTheme(value as ThemePreference)}
          options={themeOptions()}
        />
      </div>
      <nav className="gallery__toc" aria-label="Sections">
        {SECTIONS.map(([id, title]) => (
          <a key={id} href={`#${id}`} className="ui-link">
            {title}
          </a>
        ))}
      </nav>
      <LiveSection onClick={onClick} />
      <EverySection onClick={onClick} />
      <AwkwardSection onClick={onClick} />
      <ExactSection onClick={onClick} />
      <StatesSection />
      <LargeSection />
      <AddedSection onClick={onClick} />
      <output className="vgallery__click" aria-live="polite">
        {click === null
          ? "Click a bar, a cell, or a tile, or brush a time axis."
          : `Clicked ${click}`}
      </output>
    </main>
  );
}

function Section({
  id,
  title,
  intro,
  children,
}: {
  id: string;
  title: string;
  intro?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="gallery__section" id={id} aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>{title}</h2>
      {intro ? <p>{intro}</p> : null}
      {children}
    </section>
  );
}

/** A visualization in a box of a size: a dashboard card's, or a page's. */
function Frame({
  size,
  title,
  note,
  children,
  rendered,
}: {
  size: "card" | "page";
  title: string;
  note?: string;
  children: React.ReactNode;
  rendered?: string | null;
}) {
  return (
    <figure className="vgallery__frame" data-size={size} data-rendered={rendered ?? undefined}>
      <figcaption>
        <span className="vgallery__frame-title">{title}</span>
        {note ? <span className="vgallery__frame-note">{note}</span> : null}
      </figcaption>
      <div className="vgallery__box">{children}</div>
    </figure>
  );
}

/** A visualization drawn in a frame, marking the frame once it is on screen. */
function Drawn({
  size,
  title,
  note,
  result,
  type,
  settings = EMPTY,
  onClick,
  onEditSettings,
}: {
  size: "card" | "page";
  title: string;
  note?: string;
  result: ResultSet;
  type: string;
  settings?: StoredSettings;
  onClick?: (event: VisualizationClickEvent) => void;
  onEditSettings?: () => void;
}) {
  const [rendered, setRendered] = useState<string | null>(null);
  const onRender = useCallback(
    (drawn: VisualizationRendered) =>
      setRendered((current) => current ?? `${drawn.type}:${drawn.kind}`),
    [],
  );
  return (
    <Frame size={size} title={title} note={note} rendered={rendered}>
      <Visualization
        run={done(result)}
        type={type}
        settings={settings}
        label={title}
        onClick={onClick}
        onRender={onRender}
        onEditSettings={onEditSettings}
      />
    </Frame>
  );
}

const EMPTY: StoredSettings = {};

function LiveSection({ onClick }: { onClick: (event: VisualizationClickEvent) => void }) {
  const [key, setKey] = useState("revenue-by-month-category");
  const [type, setType] = useState("auto");
  const [settings, setSettings] = useState<StoredSettings>(EMPTY);
  const [view, setView] = useState("chart");
  const result = sample(key)?.result();
  const samples = [...SHOP, ...AWKWARD].map((entry) => ({ value: entry.key, label: entry.title }));
  return (
    <Section
      id="live"
      title="Picker and settings"
      intro="The picker lists visualizations by group, best fit first; the panel is rendered from the chosen one's description. Changes apply as they are made; what is stored stays sparse."
    >
      <div className="vgallery__toolbar">
        <Select
          aria-label="Results"
          value={key}
          onValueChange={(next) => {
            setKey(next);
          }}
          options={samples}
        />
        <SegmentedControl
          label="View"
          size="compact"
          value={view}
          onValueChange={setView}
          options={[
            { value: "chart", label: "Visualization" },
            { value: "table", label: "Table" },
          ]}
        />
      </div>
      <div className="vgallery__live">
        <div className="vgallery__picker">
          <VisualizationPicker result={result} value={type} onValueChange={setType} />
        </div>
        <div className="vgallery__stage">
          <div className="vgallery__stage-box">
            {result ? (
              <Visualization
                run={done(result)}
                type={type}
                settings={settings}
                showTable={view === "table"}
                label="The live visualization"
                onClick={onClick}
                onTypeChange={setType}
                onDownload={() => undefined}
              />
            ) : null}
          </div>
          <pre className="gallery__value vgallery__stored">
            {JSON.stringify({ type, settings }, null, 2)}
          </pre>
        </div>
        <div className="vgallery__panel">
          <VisualizationSettings
            result={result}
            type={type}
            settings={settings}
            onChange={setSettings}
          />
        </div>
      </div>
    </Section>
  );
}

function EverySection({ onClick }: { onClick: (event: VisualizationClickEvent) => void }) {
  const registry = useVisualizationRegistry();
  return (
    <Section
      id="every"
      title="Every visualization"
      intro="Each registered visualization on its own example, at a dashboard card's size (240 by 160) and a page's."
    >
      <div className="vgallery__every" data-check="every">
        {registry.list().map((definition) => (
          <Example key={definition.id} definition={definition} onClick={onClick} />
        ))}
      </div>
    </Section>
  );
}

/** A visualization drawn on the example it brings (`VisualizationDefinition.example`). */
function Example({
  definition,
  onClick,
}: {
  definition: VisualizationDefinition;
  onClick: (event: VisualizationClickEvent) => void;
}) {
  const example = useExample(definition);
  if (example.status === "loading") return null;
  if (example.status === "none") {
    return (
      <div className="vgallery__pair">
        <Frame size="card" title={definition.id} note="brings no example">
          {null}
        </Frame>
      </div>
    );
  }
  const { title, result, settings } = example.example;
  return (
    <div className="vgallery__pair">
      <Drawn
        size="card"
        title={definition.id}
        note={title}
        result={result}
        type={definition.id}
        settings={settings}
        onClick={onClick}
      />
      <Drawn
        size="page"
        title={`${definition.id}: ${title}`}
        note={settings ? "with settings" : "as chosen automatically"}
        result={result}
        type={definition.id}
        settings={settings}
        onClick={onClick}
      />
    </div>
  );
}

function AwkwardSection({ onClick }: { onClick: (event: VisualizationClickEvent) => void }) {
  return (
    <Section
      id="awkward"
      title="Awkward results"
      intro="One row, no rows, many series, long labels, negative and missing values, a result cut short, times across a clock change, and integers too large for a double."
    >
      {AWKWARD.map((entry) => {
        const result = entry.result();
        return (
          <div key={entry.key} className="vgallery__awkward">
            <h3>{entry.title}</h3>
            <div className="vgallery__row">
              {entry.types.map((type) => (
                <Drawn
                  key={`card-${type}`}
                  size="card"
                  title={type === "auto" ? "Automatic" : type}
                  result={result}
                  type={type}
                  onClick={onClick}
                />
              ))}
              <Drawn
                size="page"
                title={entry.types[1] ?? "Automatic"}
                note="at a page's size"
                result={result}
                type={entry.types[1] ?? "auto"}
                onClick={onClick}
              />
            </div>
          </div>
        );
      })}
    </Section>
  );
}

function ExactSection({ onClick }: { onClick: (event: VisualizationClickEvent) => void }) {
  return (
    <Section
      id="exact"
      title="Drawn exactly"
      intro="Results of shapes a drawing can get wrong, drawn as they once were drawn wrong: every row is drawn or counted, and what is drawn is what the numbers are."
    >
      <div className="vgallery__row" data-check="exact">
        {EXACT.map((entry) => (
          <Drawn
            key={entry.key}
            size="page"
            title={entry.title}
            note={entry.type === "auto" ? "Automatic" : entry.type}
            result={entry.result()}
            type={entry.type}
            settings={entry.settings}
            onClick={onClick}
            onEditSettings={() => undefined}
          />
        ))}
      </div>
    </Section>
  );
}

const running: VisualizationRun = { status: "running" };
const failed: VisualizationRun = {
  status: "failed",
  error: new NoviError(
    "query-failed",
    'The database refused the query: column "totl" does not exist. Check the question\'s columns, or ask an administrator to sync the data source.',
    { details: { engine: "postgres", position: 8 } },
  ),
};

function StatesSection() {
  const byMonth = sample("revenue-by-month")?.result();
  const orders = sample("truncated")?.result();
  const noRows = sample("no-rows")?.result();
  const [retried, setRetried] = useState(0);
  if (!byMonth || !orders || !noRows) return null;
  return (
    <Section
      id="states"
      title="States"
      intro="Loading shows a skeleton of the visualization's shape after 200 ms; a failed run says what failed with Retry and details; a result cut short says so; a visualization that does not fit says why and offers one that does."
    >
      <div className="vgallery__row">
        {(["auto", "table", "number", "pie"] as const).map((type) => (
          <Frame key={type} size="card" title={`Loading: ${type}`}>
            <Visualization run={running} type={type} settings={EMPTY} />
          </Frame>
        ))}
      </div>
      <div className="vgallery__row">
        <Frame size="card" title="Failed">
          <Visualization
            run={failed}
            type="auto"
            settings={EMPTY}
            onRetry={() => setRetried((count) => count + 1)}
          />
        </Frame>
        <Frame
          size="page"
          title="Failed"
          note={retried > 0 ? `Retried ${retried} times` : undefined}
        >
          <Visualization
            run={failed}
            type="auto"
            settings={EMPTY}
            onRetry={() => setRetried((count) => count + 1)}
          />
        </Frame>
      </div>
      <div className="vgallery__row">
        <Frame size="card" title="No rows">
          <Visualization run={done(noRows)} type="auto" settings={EMPTY} />
        </Frame>
        <Frame size="page" title="No rows, with the filters that caused it">
          <Visualization
            run={done(noRows)}
            type="auto"
            settings={EMPTY}
            emptyDescription="Filtered by Status is Refunded and Created at is today."
          />
        </Frame>
      </div>
      <div className="vgallery__row">
        <Frame size="card" title="Does not fit: a pie of months">
          <Visualization run={done(byMonth)} type="pie" settings={EMPTY} />
        </Frame>
        <Frame size="page" title="Does not fit, and the page can store another">
          <Visualization
            run={done(byMonth)}
            type="pie"
            settings={EMPTY}
            onTypeChange={() => undefined}
          />
        </Frame>
      </div>
      <div className="vgallery__row">
        <Frame size="page" title="Cut short, with a download">
          <Visualization
            run={done(orders)}
            type="table"
            settings={EMPTY}
            onDownload={() => undefined}
          />
        </Frame>
        <Frame size="page" title="Running again: the last result stays, quieter">
          <Visualization
            run={{ status: "running", result: byMonth }}
            type="auto"
            settings={EMPTY}
          />
        </Frame>
      </div>
    </Section>
  );
}

/** Timings of one large result, in milliseconds. */
interface Timing {
  first: number | null;
  resize: number | null;
  setting: number | null;
}

type Phase = "first" | "resize" | "setting" | "done";

/**
 * Draws each large result in turn and times what a person waits for: the
 * first draw, a redraw after the box is resized, and a redraw after a
 * setting changes. Each time runs from the change to the next frame the
 * drawing reports. The code is loaded first, so only drawing is timed.
 */
function LargeSection() {
  const registry = useVisualizationRegistry();
  const [index, setIndex] = useState<number | null>(null);
  const [timings, setTimings] = useState<Record<string, Timing>>({});
  const run = () => setIndex(0);
  const entry = index === null ? undefined : LARGE[index];
  return (
    <Section
      id="large"
      title="Large results"
      intro="A 200,000-point time series, a 50,000-point scatter, and a 10,000-row table of 30 columns, each timed from a change to the frame that shows it."
    >
      <div className="vgallery__toolbar">
        <Button variant="primary" onClick={run} disabled={index !== null && entry !== undefined}>
          Draw and time them
        </Button>
        <span
          data-check="timings"
          data-done={index !== null && entry === undefined ? "" : undefined}
        >
          {index === null ? "Not run yet." : entry ? `Timing ${entry.title}…` : "Done."}
        </span>
      </div>
      <table className="ui-table vgallery__timings">
        <thead>
          <tr>
            <th>Result</th>
            <th>First draw</th>
            <th>After a resize</th>
            <th>After a setting</th>
          </tr>
        </thead>
        <tbody>
          {LARGE.map((large) => {
            const timing = timings[large.key];
            const ms = (value: number | null | undefined) =>
              value === null || value === undefined ? "–" : `${Math.round(value)} ms`;
            return (
              <tr key={large.key} data-timing={large.key}>
                <td>{large.title}</td>
                <td className="tabular">{ms(timing?.first)}</td>
                <td className="tabular">{ms(timing?.resize)}</td>
                <td className="tabular">{ms(timing?.setting)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {entry ? (
        <Timed
          key={entry.key}
          entry={entry}
          registry={registry}
          onTimed={(timing) => {
            setTimings((current) => ({ ...current, [entry.key]: timing }));
            setIndex((current) => (current === null ? null : current + 1));
          }}
        />
      ) : null}
    </Section>
  );
}

function Timed({
  entry,
  registry,
  onTimed,
}: {
  entry: (typeof LARGE)[number];
  registry: ReturnType<typeof useVisualizationRegistry>;
  onTimed: (timing: Timing) => void;
}) {
  const [ready, setReady] = useState<ResultSet | null>(null);
  const [phase, setPhase] = useState<Phase>("first");
  const [narrow, setNarrow] = useState(false);
  const [settings, setSettings] = useState<StoredSettings>(EMPTY);
  const since = useRef(0);
  const timing = useRef<Timing>({ first: null, resize: null, setting: null });

  // Make the result and load the code, then start the clock and draw.
  useEffect(() => {
    let live = true;
    const result = entry.result();
    void preloadDrawing(registry, entry.type).then(() => {
      if (!live) return;
      since.current = performance.now();
      setReady(result);
    });
    return () => {
      live = false;
    };
  }, [entry, registry]);

  const onRender = useMemo(
    () => () => {
      const took = performance.now() - since.current;
      if (phase === "first" && timing.current.first === null) {
        timing.current.first = took;
        requestAnimationFrame(() => {
          since.current = performance.now();
          setPhase("resize");
          setNarrow(true);
        });
      } else if (phase === "resize" && timing.current.resize === null) {
        timing.current.resize = took;
        requestAnimationFrame(() => {
          since.current = performance.now();
          setPhase("setting");
          setSettings(entry.change);
        });
      } else if (phase === "setting" && timing.current.setting === null) {
        timing.current.setting = took;
        setPhase("done");
        onTimed({ ...timing.current });
      }
    },
    [phase, entry, onTimed],
  );

  if (ready === null) return null;
  return (
    <div className="vgallery__large" data-narrow={narrow ? "" : undefined}>
      <Visualization
        run={done(ready)}
        type={entry.type}
        settings={settings}
        label={entry.title}
        onRender={onRender}
      />
    </div>
  );
}

/** The app's visualizations and the example added from outside (`rankedList.ts`). */
const withExample = createVisualizationRegistry([...builtinVisualizations(), rankedList]);

/**
 * A visualization defined outside `@novi/viz` and registered, which draws
 * itself: the picker, the panel, the drawing, its states, and its clicks
 * know it from the registry alone.
 */
function AddedSection({ onClick }: { onClick: (event: VisualizationClickEvent) => void }) {
  const [type, setType] = useState(rankedList.id);
  const [settings, setSettings] = useState<StoredSettings>(EMPTY);
  const result = sample("revenue-by-product")?.result();
  return (
    <Section
      id="added"
      title="An added visualization"
      intro="A ranked list defined in the web app's developer code (rankedList.ts), not in @novi/viz, and registered into a registry of its own. It draws itself into an element; nothing else in the app knows it."
    >
      <VisualizationRegistryProvider registry={withExample}>
        <div className="vgallery__live">
          <div className="vgallery__picker">
            <VisualizationPicker result={result} value={type} onValueChange={setType} />
          </div>
          <div className="vgallery__stage">
            <div className="vgallery__stage-box">
              {result ? (
                <Visualization
                  run={done(result)}
                  type={type}
                  settings={settings}
                  label="An added visualization"
                  onClick={onClick}
                  onTypeChange={setType}
                />
              ) : null}
            </div>
            <pre className="gallery__value vgallery__stored">
              {JSON.stringify({ type, settings }, null, 2)}
            </pre>
          </div>
          <div className="vgallery__panel">
            <VisualizationSettings
              result={result}
              type={type}
              settings={settings}
              onChange={setSettings}
            />
          </div>
        </div>
        {result ? (
          <div className="vgallery__row">
            <Drawn
              size="card"
              title="Ranked list"
              note="at a card's size"
              result={result}
              type={rankedList.id}
              onClick={onClick}
            />
            <Frame size="card" title="Ranked list, loading">
              <Visualization run={running} type={rankedList.id} settings={EMPTY} />
            </Frame>
            <Drawn
              size="card"
              title="Ranked list"
              note="does not fit months"
              result={sample("revenue-by-month")?.result() ?? result}
              type={rankedList.id}
            />
          </div>
        ) : null}
      </VisualizationRegistryProvider>
    </Section>
  );
}
