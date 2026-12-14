import type { Parameter, ParameterValues } from "@novi/core";
import type { Dispatch, SetStateAction } from "react";
import { FilterBar } from "../dashboards/filterbar/FilterBar.tsx";
import { useReportZone } from "../filters/index.ts";

/** Values belong only to the preview. A saved filter's value route would read today's wires. */
export function VersionFilters({
  parameters,
  values,
  setValues,
}: {
  parameters: Parameter[];
  values: ParameterValues;
  setValues: Dispatch<SetStateAction<ParameterValues>>;
}) {
  const zone = useReportZone(undefined);
  return (
    <FilterBar
      parameters={parameters}
      values={values}
      timeZone={zone}
      editing={false}
      opened={null}
      onChange={(parameter, value) =>
        setValues((current) => {
          const changed = { ...current };
          if (value === undefined) delete changed[parameter.id];
          else changed[parameter.id] = value;
          return changed;
        })
      }
      onReset={() => setValues({})}
      sourceFor={(parameter) => {
        if (parameter.values?.source !== "list") return null;
        const { options } = parameter.values;
        return {
          key: ["history-values", parameter.id, options],
          whole: true,
          list: async (text, limit) => {
            const matches = options.filter(
              (item) =>
                !text ||
                (item.label ?? String(item.value)).toLowerCase().includes(text.toLowerCase()),
            );
            return {
              values: matches.slice(0, limit),
              truncated: matches.length > limit,
              timedOut: false,
              someFailed: false,
            };
          },
        };
      }}
    />
  );
}
