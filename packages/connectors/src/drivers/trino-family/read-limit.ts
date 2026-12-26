import type { FormControl, FormValue } from "@novi/core";
import { invalidSetting } from "../../errors.ts";

/** The most a statement of the data source may read, in the connection form. */
export const READ_LIMIT: FormControl = {
  key: "maxReadGigabytes",
  kind: "number",
  label: "A query reads at most (GB)",
  placeholder: "No limit",
  min: 0.001,
  max: 1_000_000,
};

const GIGABYTE = 1_000_000_000;

/** That limit in bytes, where the form gives one. */
export function readLimit(config: FormValue): number | undefined {
  const value = config[READ_LIMIT.key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !(value >= 0.001 && value <= 1_000_000)) {
    throw invalidSetting("The most a query reads must be a number of gigabytes from 0.001 up.");
  }
  return Math.round(value * GIGABYTE);
}
