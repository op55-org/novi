import { writeFileSync } from "node:fs";
import { builtinVisualizations, type VisualizationDefinition } from "@novi/viz";

/**
 * A table whose drawing never ends, one that fails once it is drawn, and one
 * that then writes the file `?drawn=` names, beside Novi's own charts.
 */
const charts = builtinVisualizations();
const [first] = charts;
if (!first) throw new Error("No charts.");
const endless: VisualizationDefinition = {
  ...first,
  id: "endless",
  name: "Endless",
  load: async () => ({
    ...(await first.load()),
    resolve: () => {
      for (;;);
    },
  }),
};

/** Its drawing is sent, and then its thread does the work. */
const working = (id: string, work: () => void): VisualizationDefinition => ({
  ...first,
  id,
  name: id,
  load: async () => {
    const implementation = await first.load();
    return {
      ...implementation,
      resolve: (...given) => {
        setImmediate(work);
        return implementation.resolve(...given);
      },
    };
  },
});

const leaving = working("leaving", () => {
  throw new Error("Work left behind.");
});
const telling = working("telling", () => {
  writeFileSync(new URL(import.meta.url).searchParams.get("drawn") ?? "", "");
});

export default [...charts, endless, leaving, telling];
