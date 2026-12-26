import { columnHint, type Json, type ResultColumn } from "@novi/core";
import {
  acceptsColumn,
  type ColorControl,
  type ColumnControl,
  type ColumnFilter,
  holdersOf,
  type MemberControl,
  measureNames,
  membersOf,
  offeredColumns,
  PALETTE_SIZE,
  type PanelControl,
  paletteColor,
  SERIES_PALETTE,
} from "@novi/viz";
import { ArrowDown, ArrowUp, Check, Plus, RotateCcw, X } from "lucide-react";
import { useId } from "react";
import { locale, t } from "../../../i18n/index.ts";
import {
  Button,
  Combobox,
  IconButton,
  NumberField,
  SegmentedControl,
  Select,
  Switch,
  TextArea,
  TextField,
} from "../../../ui/index.ts";
import { isChanged, type SettingPath, storedAt } from "../sparse.ts";
import { type PanelContext, panelState, token } from "./context.ts";
import { SettingRow } from "./SettingRow.tsx";

/** What every control is given: where its setting is, what it draws with now, and the panel. */
export interface ControlProps<C> {
  control: C;
  path: SettingPath;
  /** The resolved value: what the visualization draws with while nothing is stored. */
  current: unknown;
  /** Shown in an empty text box: the automatic value where `current` has none. */
  placeholder?: string | undefined;
  context: PanelContext;
}

type Basic<K extends PanelControl["kind"]> = Extract<PanelControl, { kind: K }>;

/** A definition's words, translated as the app's own are; none where it gives none. */
function translated(text: string | undefined): string | undefined {
  return text === undefined ? undefined : t(text);
}

/**
 * A row's common props: its name, help (what the drawing says of the
 * setting for this answer, else the control's own), changed mark, and reset.
 */
function rowProps(
  control: { label: string; help?: string | undefined },
  path: SettingPath,
  context: PanelContext,
) {
  const [key] = path;
  const own = path.length === 1 && typeof key === "string" ? context.settingHelp?.[key] : undefined;
  return {
    label: t(control.label),
    help: translated(own ?? control.help),
    changed: isChanged(context.stored, path),
    onReset: () => context.reset(path),
  };
}

export function TextSetting({
  control,
  path,
  current,
  placeholder,
  context,
}: ControlProps<Basic<"text">>) {
  const stored = storedAt(context.stored, path);
  const value = typeof stored === "string" ? stored : typeof current === "string" ? current : "";
  return (
    <SettingRow {...rowProps(control, path, context)}>
      {(ids) =>
        control.multiline ? (
          <TextArea
            {...ids}
            rows={2}
            value={value}
            placeholder={placeholder ?? translated(control.placeholder)}
            onChange={(event) => context.set(path, event.target.value)}
          />
        ) : (
          <TextField
            {...ids}
            value={value}
            placeholder={placeholder ?? translated(control.placeholder)}
            autoComplete="off"
            onChange={(event) => context.set(path, event.target.value)}
          />
        )
      }
    </SettingRow>
  );
}

export function NumberSetting({
  control,
  path,
  current,
  placeholder,
  context,
}: ControlProps<Basic<"number">>) {
  const stored = storedAt(context.stored, path);
  const value = typeof stored === "number" ? stored : typeof current === "number" ? current : null;
  return (
    <SettingRow {...rowProps(control, path, context)}>
      {(ids) => (
        <NumberField
          {...ids}
          value={value}
          min={control.min}
          max={control.max}
          integer={control.integer}
          hold={() => context.hold(path)}
          placeholder={placeholder ?? translated(control.placeholder) ?? t("Automatic")}
          // Emptied: back to automatic.
          onValueChange={(next) => (next === null ? context.reset(path) : context.set(path, next))}
        />
      )}
    </SettingRow>
  );
}

export function ToggleSetting({ control, path, current, context }: ControlProps<Basic<"toggle">>) {
  const stored = storedAt(context.stored, path);
  const checked = typeof stored === "boolean" ? stored : current === true;
  const row = rowProps(control, path, context);
  return (
    <div className="viz-setting viz-setting--toggle" data-changed={row.changed ? "" : undefined}>
      <div className="viz-setting__head">
        <Switch
          checked={checked}
          onCheckedChange={(next) => context.set(path, next)}
          description={row.help}
        >
          {row.changed ? <span className="viz-setting__mark" aria-hidden /> : null}
          {row.label}
          {row.changed ? <span className="visually-hidden">{t(", changed")}</span> : null}
        </Switch>
        {row.changed ? (
          <IconButton
            size="compact"
            icon={<RotateCcw />}
            label={t("Put “{label}” back to automatic", { label: row.label })}
            tooltipSide="left"
            onClick={row.onReset}
          />
        ) : null}
      </div>
    </div>
  );
}

/** Choices whose options fit side by side in the panel show as a segmented control. */
function fitsSideBySide(options: readonly { label: string }[]): boolean {
  return (
    options.length <= 3 && options.reduce((length, option) => length + option.label.length, 0) <= 26
  );
}

export function ChoiceSetting({ control, path, current, context }: ControlProps<Basic<"choice">>) {
  const stored = storedAt(context.stored, path);
  const value =
    typeof stored === "string" || typeof stored === "number" || typeof stored === "boolean"
      ? stored
      : typeof current === "string" || typeof current === "number" || typeof current === "boolean"
        ? current
        : null;
  const options = control.options.map((option) => ({
    value: token(option.value),
    label: t(option.label),
    description: option.help ? t(option.help) : undefined,
  }));
  const choose = (picked: string) => {
    const option = control.options.find((candidate) => token(candidate.value) === picked);
    if (option) context.set(path, option.value);
  };
  const row = rowProps(control, path, context);
  if (value !== null && fitsSideBySide(options)) {
    return (
      <SettingRow {...row} labelAs="group">
        {() => (
          <SegmentedControl
            label={row.label}
            size="compact"
            value={token(value)}
            onValueChange={choose}
            options={options}
            className="viz-setting__segments"
          />
        )}
      </SettingRow>
    );
  }
  return (
    <SettingRow {...row}>
      {(ids) => (
        <Select
          id={ids.id}
          value={value === null ? null : token(value)}
          onValueChange={choose}
          options={options}
          placeholder={t("Automatic")}
        />
      )}
    </SettingRow>
  );
}

/** The columns of the result a column picker offers. */
export function fittingColumns(
  columns: readonly ResultColumn[],
  filter: ColumnFilter,
): ResultColumn[] {
  return columns.filter((column) => acceptsColumn(filter, column, columns));
}

/**
 * One of the columns a picker holds (`MemberControl`), each under the name
 * the chart shows it by: its series' where the chart draws it as one, else
 * the column's, and namesakes numbered as their axes are. A stored name the
 * picker no longer holds shows as the one the chart reads in its place.
 */
export function MemberSetting({ control, path, current, context }: ControlProps<MemberControl>) {
  const names = membersOf(control, panelState(context));
  const stored = storedAt(context.stored, path);
  const value =
    typeof stored === "string" && names.includes(stored)
      ? stored
      : typeof current === "string"
        ? current
        : null;
  const labels = measureNames(
    names,
    (name) =>
      context.series.find((series) => (series.settingKey ?? series.key) === name)?.label ??
      context.labels.get(name) ??
      columnHint(name) ??
      t("Missing column"),
  );
  const options = names.map((name) => ({ value: name, label: labels.get(name) ?? name }));
  return (
    <SettingRow {...rowProps(control, path, context)}>
      {(ids) => (
        <Select
          {...ids}
          value={value}
          onValueChange={(name) => context.set(path, name)}
          options={options}
          placeholder={t("Choose…")}
        />
      )}
    </SettingRow>
  );
}

/** Pickers of more columns than this search as they are typed in. */
const SEARCH_FROM = 8;

/** The token of "no column" in a picker of one that may be left empty. */
const NONE = "\u0000none";

export function ColumnSetting({ control, path, current, context }: ControlProps<ColumnControl>) {
  const stored = storedAt(context.stored, path);
  const chosen =
    typeof stored === "string"
      ? stored
      : stored === null
        ? null
        : typeof current === "string"
          ? current
          : null;
  const columns = offeredColumns(control, panelState(context));
  const options = [
    ...(control.min === 0 ? [{ value: NONE, label: t("None") }] : []),
    ...columns.map((column) => ({
      value: column.name,
      label: context.labels.get(column.name) ?? column.displayName,
    })),
  ];
  const choose = (value: string) => context.set(path, value === NONE ? null : value);
  const value = chosen === null ? (control.min === 0 ? NONE : null) : chosen;
  return (
    <SettingRow
      {...rowProps(control, path, context)}
      need={needOf(control, current, columns.length, context)}
    >
      {(ids) =>
        options.length > SEARCH_FROM ? (
          <Combobox
            {...ids}
            value={value}
            onValueChange={choose}
            options={options}
            searchLabel={t("Search columns")}
          />
        ) : (
          <Select
            {...ids}
            value={value}
            onValueChange={choose}
            options={options}
            placeholder={t("Choose…")}
          />
        )
      }
    </SettingRow>
  );
}

/**
 * What a picker that must hold a column and holds none says under itself
 * (its chart cannot be drawn until it does): to choose one there, or,
 * where it offers none because pickers apart from it hold every column it
 * takes (a choice there moved its automatic one off), to choose another
 * column for one of those, named as the panel names them.
 */
function needOf(
  control: ColumnControl,
  current: unknown,
  offered: number,
  context: PanelContext,
): string | undefined {
  if (control.min === 0) return undefined;
  const holds = typeof current === "string" || (Array.isArray(current) && current.length > 0);
  if (holds) return undefined;
  if (offered > 0) return t("Choose a column here to draw the chart.");
  const holders = holdersOf(control, panelState(context)).map((picker) => t(picker.label));
  const [only] = holders;
  if (only === undefined) return t("No column of these results fits here.");
  if (holders.length === 1) {
    return t("{setting} holds what fits here: choose another column for {setting}.", {
      setting: only,
    });
  }
  return t("{settings} hold what fits here: choose another column for one of them.", {
    settings: new Intl.ListFormat(locale(), { type: "conjunction" }).format(holders),
  });
}

/**
 * Several columns, in order: each can be moved up or down or taken out,
 * and the columns that fit and are not chosen can be added.
 */
export function ColumnListSetting({
  control,
  path,
  current,
  context,
}: ControlProps<ColumnControl>) {
  const stored = storedAt(context.stored, path);
  const names = (Array.isArray(stored) ? stored : Array.isArray(current) ? current : []).filter(
    (name): name is string => typeof name === "string",
  );
  const columns = offeredColumns(control, panelState(context));
  const chosen = names.filter((name) => context.labels.has(name));
  const rest = columns.filter((column) => !chosen.includes(column.name));
  const put = (next: string[]) => context.set(path, next satisfies Json);
  const move = (from: number, to: number) => {
    const next = [...chosen];
    const [name] = next.splice(from, 1);
    if (name === undefined) return;
    next.splice(to, 0, name);
    put(next);
  };
  const row = rowProps(control, path, context);
  return (
    <SettingRow {...row} need={needOf(control, current, columns.length, context)} labelAs="group">
      {() => (
        <div className="viz-columns">
          {chosen.length > 0 ? (
            <ol className="viz-columns__list">
              {chosen.map((name, index) => {
                const label = context.labels.get(name) ?? t("Missing column");
                // What cannot act is not shown: no order for one column, no way out below the least.
                return (
                  <li key={name} className="viz-columns__item">
                    <span className="viz-columns__name">{label}</span>
                    {chosen.length > 1 ? (
                      <>
                        <IconButton
                          size="compact"
                          icon={<ArrowUp />}
                          label={t("Move {name} up", { name: label })}
                          disabled={index === 0}
                          onClick={() => move(index, index - 1)}
                        />
                        <IconButton
                          size="compact"
                          icon={<ArrowDown />}
                          label={t("Move {name} down", { name: label })}
                          disabled={index === chosen.length - 1}
                          onClick={() => move(index, index + 1)}
                        />
                      </>
                    ) : null}
                    {chosen.length > control.min ? (
                      <IconButton
                        size="compact"
                        icon={<X />}
                        label={t("Take {name} out", { name: label })}
                        onClick={() => put(chosen.filter((other) => other !== name))}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="viz-setting__help">{t("None chosen.")}</p>
          )}
          {rest.length > 0 && chosen.length < control.max ? (
            <AddColumn
              label={row.label}
              options={rest.map((column) => ({
                value: column.name,
                label: context.labels.get(column.name) ?? column.displayName,
              }))}
              onAdd={(name) => put([...chosen, name])}
            />
          ) : null}
        </div>
      )}
    </SettingRow>
  );
}

function AddColumn({
  label,
  options,
  onAdd,
}: {
  label: string;
  options: { value: string; label: string }[];
  onAdd: (name: string) => void;
}) {
  return (
    <Combobox
      value={null}
      onValueChange={onAdd}
      options={options}
      size="compact"
      placeholder={t("Add a column")}
      searchLabel={t("Search columns")}
      aria-label={t("Add a column to {label}", { label })}
    />
  );
}

/** The palette's colors by name, slot for slot (see `SERIES_PALETTE`). */
export function paletteNames(): string[] {
  return [
    t("Cobalt"),
    t("Persimmon"),
    t("Viridian"),
    t("Violet"),
    t("Red"),
    t("Sky"),
    t("Saffron"),
    t("Orchid"),
  ];
}

/** The palette slot a stored color is, in either mode's shade; -1 for another color. */
export function slotOf(color: unknown): number {
  if (typeof color !== "string") return -1;
  const lower = color.toLowerCase();
  const light: readonly string[] = SERIES_PALETTE.light;
  const dark: readonly string[] = SERIES_PALETTE.dark;
  return light.includes(lower) ? light.indexOf(lower) : dark.indexOf(lower);
}

/**
 * Swatches of Herceg's palette, one chosen, or the automatic color (by
 * value). A palette color keeps its hue in light and dark, so it is shown
 * and stored as its slot's color, drawn in the page's mode.
 */
export function ColorSetting({
  control,
  path,
  current,
  context,
}: ControlProps<Pick<ColorControl, "kind" | "label" | "help" | "automatic">>) {
  const name = useId();
  const stored = storedAt(context.stored, path);
  const slot = slotOf(stored);
  const names = paletteNames();
  const automatic =
    control.automatic ?? (typeof current === "string" ? current : paletteColor(0, "auto"));
  const row = rowProps(control, path, context);
  return (
    <SettingRow {...row} labelAs="group">
      {() => (
        <div className="viz-swatches" role="radiogroup" aria-label={row.label}>
          <label className="viz-swatch viz-swatch--auto" title={t("Automatic")}>
            <input
              type="radio"
              name={name}
              checked={stored === undefined}
              onChange={() => context.reset(path)}
            />
            <span className="viz-swatch__color" style={{ background: automatic }} aria-hidden />
            <span className="viz-swatch__text">{t("Auto")}</span>
            <span className="visually-hidden">{t("Automatic")}</span>
          </label>
          {Array.from({ length: PALETTE_SIZE }, (_, index) => (
            <label key={index} className="viz-swatch" title={names[index]}>
              <input
                type="radio"
                name={name}
                checked={slot === index}
                onChange={() => context.set(path, SERIES_PALETTE.light[index] ?? "")}
              />
              <span
                className="viz-swatch__color"
                style={{ background: paletteColor(index, "auto") }}
                aria-hidden
              >
                {slot === index ? <Check /> : null}
              </span>
              <span className="visually-hidden">{names[index]}</span>
            </label>
          ))}
          {stored !== undefined && slot === -1 && typeof stored === "string" ? (
            <span className="viz-swatch viz-swatch--other" title={stored}>
              <span className="viz-swatch__color" style={{ background: stored }} aria-hidden>
                <Check />
              </span>
              <span className="visually-hidden">
                {t("Another color, {color}", { color: stored })}
              </span>
            </span>
          ) : null}
        </div>
      )}
    </SettingRow>
  );
}

/** A color picked from the palette for one entry of a list (a band, a threshold), or none. */
export function PaletteSelect({
  value,
  onChange,
  label,
  automaticLabel,
  id,
}: {
  value: unknown;
  onChange: (color: string | null) => void;
  label: string;
  automaticLabel: string;
  id?: string;
}) {
  const names = paletteNames();
  const slot = slotOf(value);
  const options = [
    { value: "auto", label: automaticLabel },
    ...Array.from({ length: PALETTE_SIZE }, (_, index) => ({
      value: String(index),
      label: names[index] ?? "",
      icon: (
        <span
          className="viz-swatch__dot"
          style={{ background: paletteColor(index, "auto") }}
          aria-hidden
        />
      ),
    })),
  ];
  return (
    <Select
      size="compact"
      id={id}
      aria-label={label}
      value={slot >= 0 ? String(slot) : "auto"}
      onValueChange={(picked) =>
        onChange(picked === "auto" ? null : (SERIES_PALETTE.light[Number(picked)] ?? null))
      }
      options={options}
    />
  );
}

/** A band of a gauge as stored: up to a value, in a color or the automatic one. */
interface Band {
  to: number;
  color?: string | undefined;
}

function readBands(value: unknown): Band[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): Band[] => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
    const { to, color } = entry as { to?: unknown; color?: unknown };
    return [
      {
        to: typeof to === "number" ? to : 0,
        color: typeof color === "string" ? color : undefined,
      },
    ];
  });
}

/** Bands as they are stored. */
const storedBands = (bands: readonly Band[]): Json =>
  bands.map((band) => ({
    to: band.to,
    ...(band.color !== undefined ? { color: band.color } : {}),
  }));

/** Colored ranges of a dial, each up to its end, in order. */
export function BandsSetting({
  control,
  path,
  current,
  context,
}: ControlProps<{ kind: "bands"; label: string; help?: string | undefined }>) {
  const stored = storedAt(context.stored, path);
  const bands = readBands(stored ?? current);
  const write = (next: Band[]) => {
    if (next.length === 0) {
      context.reset(path);
      return;
    }
    context.set(path, storedBands(next));
  };
  const row = rowProps(control, path, context);
  return (
    <SettingRow {...row} labelAs="group">
      {() => (
        <div className="viz-bands">
          {bands.map((band, index) => (
            <div key={index} className="viz-bands__row">
              <NumberField
                size="compact"
                aria-label={t("Band {number} ends at", { number: index + 1 })}
                needed
                value={band.to}
                hold={() =>
                  context.hold(path, {
                    values: [[String(index), "to"]],
                    written: storedBands(bands),
                  })
                }
                onValueChange={(to) =>
                  write(bands.map((other, at) => (at === index ? { ...other, to } : other)))
                }
              />
              <PaletteSelect
                label={t("Band {number}'s color", { number: index + 1 })}
                automaticLabel={t("Automatic")}
                value={band.color}
                onChange={(color) =>
                  write(
                    bands.map((other, at) =>
                      at === index ? { to: other.to, ...(color ? { color } : {}) } : other,
                    ),
                  )
                }
              />
              <IconButton
                size="compact"
                icon={<X />}
                label={t("Remove band {number}", { number: index + 1 })}
                onClick={() => write(bands.filter((_, at) => at !== index))}
              />
            </div>
          ))}
          <Button
            size="compact"
            variant="quiet"
            icon={<Plus />}
            onClick={() => write([...bands, { to: (bands.at(-1)?.to ?? 0) + 1 }])}
          >
            {t("Add a band")}
          </Button>
        </div>
      )}
    </SettingRow>
  );
}
