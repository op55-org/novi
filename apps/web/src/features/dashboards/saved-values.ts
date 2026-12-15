import { type Parameter, type ParameterValues, runRoutes } from "@novi/core";
import { call } from "../../api/index.ts";
import type { ValuesSource } from "../filters/index.ts";

/** The field's list is constrained by the other filters in the same draft. */
export function savedValuesSource(
  dashboardId: string,
  parameter: Parameter,
  values: ParameterValues,
): ValuesSource | null {
  if (!parameter.values) return null;
  const others = Object.fromEntries(Object.entries(values).filter(([id]) => id !== parameter.id));
  return {
    key: ["dashboard-values", dashboardId, parameter.id, others],
    whole: true,
    list: (text, limit, signal) =>
      call(
        runRoutes.parameterValues,
        {
          params: { id: dashboardId, parameterId: parameter.id },
          body: { ...(text ? { search: text } : {}), limit, parameters: others },
        },
        { signal },
      ),
  };
}
