import { valueAt as plainValueAt } from "@novi/core";
import { type HeldData, plainData } from "../../src/index.ts";

/** The value at `row` of a collected column's data, however it is held. */
export const valueAt = (data: HeldData, row: number) => plainValueAt(plainData(data), row);
