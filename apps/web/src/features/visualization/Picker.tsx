import "./picker.css";
import type { ResultSet } from "@novi/core";
import {
  type Suitability,
  VISUALIZATION_GROUPS,
  type VisualizationDefinition,
  type VisualizationGroup,
} from "@novi/viz";
import { Sparkles } from "lucide-react";
import { type KeyboardEvent, useId, useMemo, useRef } from "react";
import { t } from "../../i18n/index.ts";
import { cx, Tooltip } from "../../ui/index.ts";
import { VisualizationIcon } from "./icons.tsx";
import { statsOf } from "./loading.ts";
import { useVisualizationRegistry } from "./registry.tsx";
import { automaticType } from "./state.ts";

export interface VisualizationPickerProps {
  /** The result the visualizations are ranked for; none while the first run goes. */
  result: ResultSet | undefined;
  /** The stored type: a registered id, or "auto". */
  value: string;
  /** Called with the type chosen; settings are the page's to keep. */
  onValueChange: (type: string) => void;
  className?: string;
}

/** The picker's groups, named as people would. */
function groupTitle(group: VisualizationGroup): string {
  switch (group) {
    case "tables":
      return t("Tables");
    case "numbers":
      return t("Numbers");
    case "time-and-comparison":
      return t("Time and comparison");
    case "part-of-whole":
      return t("Part of a whole");
    case "distribution-and-relation":
      return t("Distribution and relation");
    case "flow-and-other":
      return t("Flow and other");
  }
}

interface Entry {
  definition: VisualizationDefinition;
  suitability: Suitability | null;
}

/**
 * The visualizations, by group, the groups and their members best fit for
 * the result first. "Automatic" comes first and is the default; it says
 * what it draws now. One that does not fit is still listed, quieter, with
 * why on hover and focus. Arrow keys move within a group, Tab between
 * groups, and typing a name's first letters finds it.
 */
export function VisualizationPicker({
  result,
  value,
  onValueChange,
  className,
}: VisualizationPickerProps) {
  const registry = useVisualizationRegistry();
  const root = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const id = useId();

  const { groups, automatic } = useMemo(() => {
    if (result === undefined) {
      const byGroup = new Map<VisualizationGroup, Entry[]>();
      for (const group of VISUALIZATION_GROUPS) byGroup.set(group, []);
      for (const definition of registry.list()) {
        byGroup.get(definition.group)?.push({ definition, suitability: null });
      }
      return {
        groups: [...byGroup].filter(([, entries]) => entries.length > 0),
        automatic: null,
      };
    }
    const stats = statsOf(result);
    const ranked = registry.ranked(result.columns, stats);
    // Groups in the order of their best member; members in ranked order.
    const byGroup = new Map<VisualizationGroup, Entry[]>();
    for (const { definition, suitability } of ranked) {
      const entries = byGroup.get(definition.group) ?? [];
      entries.push({ definition, suitability });
      byGroup.set(definition.group, entries);
    }
    return {
      groups: [...byGroup],
      automatic: registry.get(automaticType(registry, result, stats)) ?? null,
    };
  }, [registry, result]);

  /** Every item of the picker, in order: Automatic, then each group's. */
  const items = () => [...(root.current?.querySelectorAll<HTMLButtonElement>("[data-item]") ?? [])];

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const current = event.currentTarget;
    const group = current.closest("[data-group]");
    const inGroup = [...(group?.querySelectorAll<HTMLButtonElement>("[data-item]") ?? [])];
    const at = inGroup.indexOf(current);
    const list = current.parentElement;
    const columns =
      list === null
        ? 1
        : Math.max(1, getComputedStyle(list).gridTemplateColumns.split(" ").filter(Boolean).length);
    const go = (index: number) => {
      event.preventDefault();
      inGroup[(index + inGroup.length) % inGroup.length]?.focus();
    };
    switch (event.key) {
      case "ArrowRight":
        return go(at + 1);
      case "ArrowLeft":
        return go(at - 1);
      case "ArrowDown":
        return go(Math.min(inGroup.length - 1, at + columns));
      case "ArrowUp":
        return go(Math.max(0, at - columns));
      case "Home":
        return go(0);
      case "End":
        return go(inGroup.length - 1);
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      // Type to find: the next item whose name starts with what was typed.
      const now = event.timeStamp;
      const text =
        (now - typed.current.at < 700 ? typed.current.text : "") + event.key.toLowerCase();
      typed.current = { text, at: now };
      if (text.trim() === "") return;
      const all = items();
      const from = all.indexOf(current);
      const order = [...all.slice(from + (text.length === 1 ? 1 : 0)), ...all.slice(0, from + 1)];
      const found = order.find((item) => item.dataset.name?.toLowerCase().startsWith(text));
      if (found) {
        event.preventDefault();
        found.focus();
      }
    }
  };

  const chosen = value;
  return (
    <div className={cx("viz-picker", className)} ref={root}>
      <fieldset className="viz-picker__group" data-group aria-label={t("Automatic")}>
        <div className="viz-picker__items viz-picker__items--single">
          <button
            type="button"
            className="viz-picker__item viz-picker__item--auto"
            data-item
            data-name={t("Automatic")}
            aria-pressed={chosen === "auto"}
            tabIndex={0}
            onClick={() => onValueChange("auto")}
            onKeyDown={onKeyDown}
          >
            <Sparkles aria-hidden />
            <span className="viz-picker__name">{t("Automatic")}</span>
            {automatic ? (
              <span className="viz-picker__now">
                <VisualizationIcon name={automatic.icon} />
                {automatic.name}
              </span>
            ) : null}
          </button>
        </div>
      </fieldset>
      {groups.map(([group, entries]) => {
        const titleId = `${id}-${group}`;
        const focusable =
          entries.find((entry) => entry.definition.id === chosen)?.definition.id ??
          entries[0]?.definition.id;
        return (
          <fieldset key={group} className="viz-picker__group" data-group aria-labelledby={titleId}>
            <h3 className="viz-picker__title" id={titleId}>
              {groupTitle(group)}
            </h3>
            <div className="viz-picker__items">
              {entries.map(({ definition, suitability }) => (
                <Item
                  key={definition.id}
                  definition={definition}
                  suitability={suitability}
                  selected={definition.id === chosen}
                  focusable={definition.id === focusable}
                  onChoose={() => onValueChange(definition.id)}
                  onKeyDown={onKeyDown}
                />
              ))}
            </div>
          </fieldset>
        );
      })}
    </div>
  );
}

function Item({
  definition,
  suitability,
  selected,
  focusable,
  onChoose,
  onKeyDown,
}: {
  definition: VisualizationDefinition;
  suitability: Suitability | null;
  selected: boolean;
  focusable: boolean;
  onChoose: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const reasonId = useId();
  const misfit = suitability !== null && !suitability.fits ? suitability.reason : null;
  const button = (
    <button
      type="button"
      className="viz-picker__item"
      data-item
      data-name={definition.name}
      data-fits={misfit === null ? "" : undefined}
      aria-pressed={selected}
      aria-describedby={misfit === null ? undefined : reasonId}
      tabIndex={focusable ? 0 : -1}
      onClick={onChoose}
      onKeyDown={onKeyDown}
    >
      <VisualizationIcon name={definition.icon} />
      <span className="viz-picker__name">{definition.name}</span>
    </button>
  );
  if (misfit === null) return button;
  // The reason describes the button, outside it, so it is not read as part of its name.
  return (
    <>
      <Tooltip content={misfit} side="bottom">
        {button}
      </Tooltip>
      <span id={reasonId} className="visually-hidden">
        {t("Does not fit: {reason}", { reason: misfit })}
      </span>
    </>
  );
}
