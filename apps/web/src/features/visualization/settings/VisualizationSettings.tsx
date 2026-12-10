import "./settings.css";
import type { ResultSet } from "@novi/core";
import {
  isNewerThan,
  type PanelControl,
  type PanelSection,
  type PerColumnControl,
  type PerSeriesControl,
  resolveSettings,
  type SeriesInfo,
  type StoredSettings,
  storedVersionOf,
  upgradeSettings,
  type VisualizationImplementation,
} from "@novi/viz";
import { ChevronRight } from "lucide-react";
import { Collapsible } from "radix-ui";
import { type ReactNode, useMemo, useState } from "react";
import { locale, t } from "../../../i18n/index.ts";
import { ErrorState, SkeletonText } from "../../../ui/index.ts";
import { statsOf, useDrawingModule, useImplementation } from "../loading.ts";
import { useVisualizationRegistry } from "../registry.tsx";
import { isChanged, removeAt, type SettingPath, setAt } from "../sparse.ts";
import { drawnType } from "../state.ts";
import { type PanelContext, resolvedAt } from "./context.ts";
import {
  BandsSetting,
  ChoiceSetting,
  ColorSetting,
  ColumnListSetting,
  ColumnSetting,
  fittingColumns,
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
export function VisualizationSettings({
  result,
  type,
  settings: stored,
  version,
  onChange,
  className,
}: VisualizationSettingsProps) {
  const registry = useVisualizationRegistry();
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
  const resolved = useMemo(
    () =>
      ready === null || result === undefined
        ? null
        : resolveSettings(ready, result.columns, statsOf(result), settings, t),
    [ready, result, settings],
  );
  const hasSeries =
    ready?.panel.sections.some((section) =>
      section.controls.some((control) => control.kind === "per-series"),
    ) ?? false;
  const series = useMemo((): SeriesInfo[] => {
    if (!hasSeries || ready === null || result === undefined || drawn === null) return [];
    if (module.status !== "ready") return [];
    const outcome = module.value.draw(
      ready,
      drawn,
      result,
      settings,
      { ...SERIES_CONTEXT, timeZone: result.timeZone, locale: locale() },
      statsOf(result),
    );
    return outcome.status === "drawn" && outcome.drawn.drawing.kind === "chart"
      ? outcome.drawn.drawing.series
      : [];
  }, [hasSeries, ready, result, drawn, settings, module]);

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
    result,
    stored: settings,
    resolved: resolved.settings,
    series,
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
  };
  return (
    <div className={["viz-panel", className].filter(Boolean).join(" ")}>
      {resolved.issues.length > 0 ? <Issues issues={resolved.issues} /> : null}
      <Sections implementation={ready} context={context} />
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

function Sections({
  implementation,
  context,
}: {
  implementation: VisualizationImplementation;
  context: PanelContext;
}) {
  return (
    <>
      {implementation.panel.sections.map((section, index) => (
        <Section key={`${section.title}-${index}`} section={section} context={context} />
      ))}
    </>
  );
}

/** Whether a control shows: always, or while the setting it depends on has one of some values. */
function visible(control: PanelControl, context: PanelContext): boolean {
  if (!("visibleWhen" in control) || control.visibleWhen === undefined) return true;
  const { key, in: values } = control.visibleWhen;
  const value = resolvedAt(context.resolved, [key]);
  return values.some((allowed) => allowed === value);
}

/** Whether a control has anything to show for this result. */
function hasContent(control: PanelControl, context: PanelContext): boolean {
  if (control.kind === "per-series") return context.series.length > 0;
  if (control.kind === "per-column") {
    return fittingColumns(context.result.columns, control.accepts ?? {}).length > 0;
  }
  return true;
}

function Section({ section, context }: { section: PanelSection; context: PanelContext }) {
  const [open, setOpen] = useState(true);
  const shown = section.controls.filter(
    (control) => visible(control, context) && hasContent(control, context),
  );
  if (shown.length === 0) return null;
  const basic = shown.filter((control) => !("advanced" in control && control.advanced));
  const advanced = shown.filter((control) => "advanced" in control && control.advanced === true);
  const changed = shown.some((control) => isChanged(context.stored, [control.key]));
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} asChild>
      <section className="viz-panel__section">
        <h3 className="viz-panel__heading">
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
            <Control key={control.key} control={control} path={[control.key]} context={context} />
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

/** One control of a definition's panel, by its kind. */
function Control({
  control,
  path,
  context,
  placeholder,
  current,
}: {
  control: PanelControl;
  path: SettingPath;
  context: PanelContext;
  /** Shown in an empty text box: the automatic value. */
  placeholder?: string | undefined;
  /** What the visualization draws with here, where the resolved settings do not say. */
  current?: unknown;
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
    case "color":
      return <ColorSetting control={control} {...props} />;
    case "bands":
      return <BandsSetting control={control} {...props} />;
    case "format":
      // A format is a column's: it is offered in the settings of each column.
      return null;
    case "per-series":
      return <PerSeries control={control} context={context} />;
    case "per-column":
      return <PerColumn control={control} context={context} />;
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

function PerSeries({ control, context }: { control: PerSeriesControl; context: PanelContext }) {
  return (
    <div className="viz-setting">
      <span className="viz-setting__label">{t(control.label)}</span>
      <ul className="viz-entries">
        {context.series.map((series) => {
          const base = [control.key, series.key];
          return (
            <Entry
              key={series.key}
              title={series.label}
              swatch={series.color}
              changed={isChanged(context.stored, base)}
            >
              {control.controls.map((sub) => (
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

function PerColumn({ control, context }: { control: PerColumnControl; context: PanelContext }) {
  const columns = fittingColumns(context.result.columns, control.accepts ?? {});
  return (
    <div className="viz-setting">
      <span className="viz-setting__label">{t(control.label)}</span>
      <ul className="viz-entries">
        {columns.map((column) => {
          const base = [control.key, column.name];
          const title = resolvedAt(context.resolved, [...base, "title"]);
          return (
            <Entry
              key={column.name}
              title={typeof title === "string" && title.trim() !== "" ? title : column.displayName}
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
                    placeholder={sub.key === "title" ? column.displayName : undefined}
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
