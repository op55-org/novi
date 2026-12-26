import "./settings.css";
import type { Json, ResultSet } from "@novi/core";
import { choiceLabels } from "@novi/query";
import {
  isNewerThan,
  orderedSections,
  type PanelControl,
  type PanelSection,
  type PerColumnControl,
  type PerSeriesControl,
  resolveSettings,
  type SettingIssue,
  type StoredSettings,
  sectionPurpose,
  shownWhen,
  storedVersionOf,
  upgradeSettings,
  type VisualizationImplementation,
} from "@novi/viz";
import { ChevronRight } from "lucide-react";
import { Collapsible } from "radix-ui";
import { type ReactNode, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { sameValue } from "../../../app/drafts.ts";
import { locale, t } from "../../../i18n/index.ts";
import { ErrorState, SkeletonText } from "../../../ui/index.ts";
import { DrawBoundary } from "../drawing/DrawBoundary.tsx";
import { statsOf, useDrawingModule, useImplementation } from "../loading.ts";
import { useVisualizationRegistry, VizResourcesContext } from "../registry.tsx";
import { isChanged, putBackAt, removeAt, type SettingPath, setAt, storedAt } from "../sparse.ts";
import { drawnType } from "../state.ts";
import { type PanelContext, panelState, resolvedAt } from "./context.ts";
import {
  BandsSetting,
  ChoiceSetting,
  ColorSetting,
  ColumnListSetting,
  ColumnSetting,
  fittingColumns,
  MemberSetting,
  NumberSetting,
  TextSetting,
  ToggleSetting,
} from "./controls.tsx";
import { FormatSetting } from "./FormatSetting.tsx";
import { keepOwnedWithColumns } from "./owned.ts";

export interface VisualizationSettingsProps {
  /** The result the settings are resolved against; none while the first run goes. */
  result: ResultSet | undefined;
  /** The stored visualization: a registered id, or "auto". */
  type: string;
  /** The stored settings: sparse. */
  settings: StoredSettings;
  /** The version the settings were stored at (`Visualization.version`): 1 where left out. */
  version?: number | undefined;
  /**
   * The settings after a change, as they are made (no Apply): still sparse,
   * a setting put back to automatic has no key; and the version to store
   * them at, undefined for 1. Settings of an older version come back
   * brought up to the visualization's own, so the page stores both.
   */
  onChange: (settings: StoredSettings, version: number | undefined) => void;
  className?: string;
}

/** The size series are read at: they do not depend on the size drawn. */
const SERIES_CONTEXT = { width: 640, height: 400, mode: "interactive", theme: "auto" } as const;

/**
 * The settings of the visualization a result is drawn as, rendered from
 * its definition's `panel`: sections of controls, each showing what the
 * visualization draws with now, marked where someone changed it, with a
 * way back to automatic one by one.
 */
export function VisualizationSettings(props: VisualizationSettingsProps) {
  const registry = useVisualizationRegistry();
  const { result, type, settings, version, className } = props;
  // What a failure is of: with another answer, type, or settings it is tried again.
  const asked = useMemo(() => ({}), [registry, result, type, settings, version]);
  return (
    <DrawBoundary
      guarding={asked}
      title={t("Novi could not show these settings")}
      frame={(failure) => (
        <div className={["viz-panel", className].filter(Boolean).join(" ")}>{failure}</div>
      )}
    >
      {() => <Panel {...props} />}
    </DrawBoundary>
  );
}

/** The panel inside its guard: a definition is code that can throw as it reads its settings. */
function Panel({
  result,
  type,
  settings: stored,
  version,
  onChange,
  className,
}: VisualizationSettingsProps) {
  const registry = useVisualizationRegistry();
  const resources = useContext(VizResourcesContext);
  const drawn = result === undefined ? null : drawnType(registry, type, result);
  const implementation = useImplementation(registry, drawn);
  const module = useDrawingModule();

  const ready = implementation.status === "ready" ? implementation.value : null;
  // The settings as the visualization reads them: brought up from an older version; none from a newer.
  const newer = ready !== null && isNewerThan(ready, version);
  const settings = useMemo(
    () => (ready === null || newer ? stored : upgradeSettings(ready, stored, version)),
    [ready, newer, stored, version],
  );
  const latest = useRef({ onChange, settings });
  latest.current = { onChange, settings };
  const resolved = useMemo(
    () =>
      ready === null || result === undefined
        ? null
        : resolveSettings(ready, result.columns, statsOf(result), settings, t),
    [ready, result, settings],
  );
  const needsDrawing =
    ready?.panel.sections.some((section) =>
      section.controls.some(
        (control) =>
          control.kind === "per-series" ||
          ("requires" in control && control.requires) ||
          ("helpFromDrawing" in control && control.helpFromDrawing),
      ),
    ) ?? false;
  const example = useMemo(() => {
    if (!needsDrawing || ready === null || result === undefined || drawn === null) return;
    if (module.status !== "ready") return;
    const outcome = module.value.draw(
      ready,
      drawn,
      result,
      settings,
      { ...SERIES_CONTEXT, ...resources, timeZone: result.timeZone, locale: locale() },
      statsOf(result),
    );
    return outcome.status === "drawn" ? outcome.drawn : undefined;
  }, [needsDrawing, ready, result, drawn, settings, module, resources]);

  const drawing = example?.drawing.kind === "chart" ? example.drawing : undefined;

  if (implementation.status === "failed") {
    return (
      <div className={className}>
        <ErrorState
          size="compact"
          title={t("Novi could not load these settings")}
          error={implementation.error}
          onRetry={implementation.retry}
        />
      </div>
    );
  }
  if (newer) {
    return (
      <div className={["viz-panel", className].filter(Boolean).join(" ")}>
        <div className="viz-panel__issues" role="note">
          <p className="viz-panel__issues-title">
            {t("These settings were made by a newer version of Novi. Update Novi to change them.")}
          </p>
        </div>
      </div>
    );
  }
  if (ready === null || resolved === null || result === undefined || drawn === null) {
    return (
      <div className={["viz-panel", className].filter(Boolean).join(" ")} aria-busy="true">
        <SkeletonText lines={6} />
      </div>
    );
  }

  const context: PanelContext = {
    resources,
    result,
    labels: choiceLabels(result.columns),
    stats: statsOf(result),
    panel: ready.panel,
    stored: settings,
    resolved: resolved.settings,
    series: drawing?.series ?? [],
    settingHelp: drawing?.settingHelp,
    // What was written for a column stays with it (`ColumnControl.owns`).
    set: (path, value) =>
      onChange(
        keepOwnedWithColumns(
          ready.panel,
          settings,
          setAt(settings, path, value),
          path,
          resolved.settings,
        ),
        storedVersionOf(ready),
      ),
    reset: (path) =>
      onChange(
        keepOwnedWithColumns(
          ready.panel,
          settings,
          removeAt(settings, path),
          path,
          resolved.settings,
        ),
        storedVersionOf(ready),
      ),
    hold: (path, part) => {
      const written = part?.written ?? storedAt(settings, path);
      const before = written === undefined ? settings : setAt(settings, path, written);
      const putBack = (now: StoredSettings, from: StoredSettings, at: SettingPath) =>
        (putBackAt(now as Json, from as Json, at) ?? {}) as StoredSettings;
      return () => {
        const now = latest.current;
        let next = now.settings;
        for (const value of part?.values ?? [[]]) next = putBack(next, before, [...path, ...value]);
        // Whole again, it takes the form it was stored in, or is not stored.
        if (sameValue(storedAt(next, path), written)) next = putBack(next, settings, path);
        // With nothing else set since, all is as the page stored it, not brought up to this version.
        if (sameValue(next, settings)) now.onChange(stored, version);
        else now.onChange(next, storedVersionOf(ready));
      };
    },
  };
  // Drawing decides some of them, such as whose goal is drawn.
  const issues = example?.issues ?? resolved.issues;
  return (
    <div className={["viz-panel", className].filter(Boolean).join(" ")}>
      {issues.length > 0 ? <Issues issues={issues} /> : null}
      <Sections implementation={ready} context={context} issues={issues} />
    </div>
  );
}

function Issues({ issues }: { issues: readonly { key: string; message: string }[] }) {
  return (
    <div className="viz-panel__issues" role="note">
      <div>
        <p className="viz-panel__issues-title">{t("Some settings no longer apply")}</p>
        <ul>
          {issues.map((issue, index) => (
            <li key={`${issue.key}-${index}`}>{issue.message}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** The panel's sections in the order every panel shows them (`orderedSections`). */
function Sections({
  implementation,
  context,
  issues,
}: {
  implementation: VisualizationImplementation;
  context: PanelContext;
  issues: readonly SettingIssue[];
}) {
  return (
    <>
      {orderedSections(implementation.panel).map((section, index) => (
        <Section
          key={`${section.title}-${index}`}
          section={section}
          context={context}
          issues={issues}
        />
      ))}
    </>
  );
}

/** Whether a control shows, by the one rule every panel follows (`shownWhen`). */
function visible(control: PanelControl, context: PanelContext): boolean {
  return shownWhen(control, panelState(context));
}

/** Whether a control has anything to show for this result. */
function hasContent(control: PanelControl, context: PanelContext): boolean {
  if (control.kind === "per-series") return context.series.length > 0;
  if (control.kind === "per-column") {
    return fittingColumns(context.result.columns, control.accepts ?? {}).length > 0;
  }
  return true;
}

/**
 * One section of the panel. The data mapping is closed while the
 * automatic mapping stands, and opens where the chart needs a choice (a
 * column it was saved with cannot be used, or a part has none) or someone
 * changed it. A section of one field is that field: a list is named by the
 * section's heading alone, and any other field by its own label, with no
 * heading over it.
 */
function Section({
  section,
  context,
  issues,
}: {
  section: PanelSection;
  context: PanelContext;
  issues: readonly SettingIssue[];
}) {
  const shown = section.controls.filter(
    (control) => visible(control, context) && hasContent(control, context),
  );
  const changed = shown.some((control) => isChanged(context.stored, [control.key]));
  const needed = needsChoice(shown, context, issues);
  const mapping = sectionPurpose(section) === "mapping";
  const [open, setOpen] = useState(!mapping || changed || needed);
  // A choice the chart comes to need opens the mapping, however it was left.
  useEffect(() => {
    if (needed) setOpen(true);
  }, [needed]);
  const headingId = useId();
  if (shown.length === 0) return null;
  const only = shown.length === 1 ? shown[0] : undefined;
  if (only !== undefined && !isList(only)) {
    return (
      <section className="viz-panel__section viz-panel__section--single">
        <Control control={only} path={[only.key]} context={context} />
      </section>
    );
  }
  const basic = shown.filter((control) => !("advanced" in control && control.advanced));
  const advanced = shown.filter((control) => "advanced" in control && control.advanced === true);
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} asChild>
      <section className="viz-panel__section">
        <h3 className="viz-panel__heading" id={headingId}>
          <Collapsible.Trigger className="viz-panel__toggle">
            <ChevronRight aria-hidden />
            <span>{t(section.title)}</span>
            {changed ? <span className="viz-setting__mark" aria-hidden /> : null}
          </Collapsible.Trigger>
        </h3>
        <Collapsible.Content className="viz-panel__controls">
          {section.description ? (
            <p className="viz-setting__help">{t(section.description)}</p>
          ) : null}
          {basic.map((control) => (
            <Control
              key={control.key}
              control={control}
              path={[control.key]}
              context={context}
              namedBy={only !== undefined ? headingId : undefined}
            />
          ))}
          {advanced.length > 0 ? (
            <More>
              {advanced.map((control) => (
                <Control
                  key={control.key}
                  control={control}
                  path={[control.key]}
                  context={context}
                />
              ))}
            </More>
          ) : null}
        </Collapsible.Content>
      </section>
    </Collapsible.Root>
  );
}

function More({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="viz-panel__more">
      <Collapsible.Trigger className="viz-panel__toggle viz-panel__toggle--small">
        <ChevronRight aria-hidden />
        {t("More options")}
      </Collapsible.Trigger>
      <Collapsible.Content className="viz-panel__controls">{children}</Collapsible.Content>
    </Collapsible.Root>
  );
}

/** Whether a control is a list of entries (per series, per column), which a section's heading can name. */
function isList(control: PanelControl): boolean {
  return control.kind === "per-series" || control.kind === "per-column";
}

/**
 * Whether the chart needs a choice among a section's controls: a stored
 * setting of theirs it could not use as saved, or a column picker that
 * must choose one and has none.
 */
function needsChoice(
  controls: readonly PanelControl[],
  context: PanelContext,
  issues: readonly SettingIssue[],
): boolean {
  const keys = new Set(controls.map((control) => control.key));
  if (issues.some((issue) => keys.has(issue.key) && issue.reason !== "dropped")) return true;
  return controls.some((control) => {
    if (control.kind !== "column" || control.min === 0) return false;
    const chosen = resolvedAt(context.resolved, [control.key]);
    return (
      chosen === null || chosen === undefined || (Array.isArray(chosen) && chosen.length === 0)
    );
  });
}

/** One control of a definition's panel, by its kind. */
function Control({
  control,
  path,
  context,
  placeholder,
  current,
  namedBy,
}: {
  control: PanelControl;
  path: SettingPath;
  context: PanelContext;
  /** Shown in an empty text box: the automatic value. */
  placeholder?: string | undefined;
  /** What the visualization draws with here, where the resolved settings do not say. */
  current?: unknown;
  /** The id of the heading that names a list in place of its own label. */
  namedBy?: string | undefined;
}) {
  const now = current ?? resolvedAt(context.resolved, path);
  const props = { path, current: now, placeholder, context };
  switch (control.kind) {
    case "text":
      return <TextSetting control={control} {...props} />;
    case "number":
      return <NumberSetting control={control} {...props} />;
    case "toggle":
      return <ToggleSetting control={control} {...props} />;
    case "choice":
      return <ChoiceSetting control={control} {...props} />;
    case "column":
      return control.max === 1 ? (
        <ColumnSetting control={control} {...props} />
      ) : (
        <ColumnListSetting control={control} {...props} />
      );
    case "member":
      return <MemberSetting control={control} {...props} />;
    case "color":
      return <ColorSetting control={control} {...props} />;
    case "bands":
      return <BandsSetting control={control} {...props} />;
    case "format":
      // A format is a column's: it is offered in the settings of each column.
      return null;
    case "per-series":
      return <PerSeries control={control} context={context} namedBy={namedBy} />;
    case "per-column":
      return <PerColumn control={control} context={context} namedBy={namedBy} />;
  }
}

/** One entry of settings repeated per series or column: a row that opens to its controls. */
function Entry({
  title,
  swatch,
  changed,
  children,
}: {
  title: string;
  swatch?: string | undefined;
  changed: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} asChild>
      <li className="viz-entry" data-changed={changed ? "" : undefined}>
        <Collapsible.Trigger className="viz-entry__toggle">
          <ChevronRight aria-hidden />
          {swatch !== undefined ? (
            <span className="viz-swatch__dot" style={{ background: swatch }} aria-hidden />
          ) : null}
          <span className="viz-entry__title">{title}</span>
          {changed ? (
            <>
              <span className="viz-setting__mark" aria-hidden />
              <span className="visually-hidden">{t(", changed")}</span>
            </>
          ) : null}
        </Collapsible.Trigger>
        <Collapsible.Content className="viz-entry__controls">{children}</Collapsible.Content>
      </li>
    </Collapsible.Root>
  );
}

function PerSeries({
  control,
  context,
  namedBy,
}: {
  control: PerSeriesControl;
  context: PanelContext;
  namedBy: string | undefined;
}) {
  const labelId = useId();
  return (
    <div className="viz-setting">
      {namedBy === undefined ? (
        <span className="viz-setting__label" id={labelId}>
          {t(control.label)}
        </span>
      ) : null}
      <ul className="viz-entries" aria-labelledby={namedBy ?? labelId}>
        {context.series.map((series) => {
          const base = [control.key, series.settingKey ?? series.key];
          return (
            <Entry
              key={series.key}
              title={series.label}
              swatch={series.color}
              changed={isChanged(context.stored, base)}
            >
              {control.controls
                .filter((sub) => series.controls === undefined || series.controls.includes(sub.key))
                .map((sub) => (
                  <Control
                    key={sub.key}
                    control={sub}
                    path={[...base, sub.key]}
                    context={context}
                    placeholder={sub.key === "title" ? series.label : undefined}
                    current={sub.kind === "color" ? series.color : undefined}
                  />
                ))}
            </Entry>
          );
        })}
      </ul>
    </div>
  );
}

function PerColumn({
  control,
  context,
  namedBy,
}: {
  control: PerColumnControl;
  context: PanelContext;
  namedBy: string | undefined;
}) {
  const columns = fittingColumns(context.result.columns, control.accepts ?? {});
  const labelId = useId();
  return (
    <div className="viz-setting">
      {namedBy === undefined ? (
        <span className="viz-setting__label" id={labelId}>
          {t(control.label)}
        </span>
      ) : null}
      <ul className="viz-entries" aria-labelledby={namedBy ?? labelId}>
        {columns.map((column) => {
          const base = [control.key, column.name];
          const label = context.labels.get(column.name) ?? column.displayName;
          const title = resolvedAt(context.resolved, [...base, "title"]);
          return (
            <Entry
              key={column.name}
              title={typeof title === "string" && title.trim() !== "" ? title : label}
              changed={isChanged(context.stored, base)}
            >
              {control.controls.map((sub) =>
                sub.kind === "format" ? (
                  <FormatSetting
                    key={sub.key}
                    label={t(sub.label)}
                    help={sub.help ? t(sub.help) : undefined}
                    path={[...base, sub.key]}
                    column={column}
                    context={context}
                  />
                ) : (
                  <Control
                    key={sub.key}
                    control={sub}
                    path={[...base, sub.key]}
                    context={context}
                    placeholder={sub.key === "title" ? label : undefined}
                  />
                ),
              )}
            </Entry>
          );
        })}
      </ul>
    </div>
  );
}
