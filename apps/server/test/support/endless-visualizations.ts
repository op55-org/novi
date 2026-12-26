import { builtinVisualizations, type VisualizationDefinition } from "@novi/viz";

/** A chart whose drawing never ends, beside Novi's own. */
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

export default [...charts, endless];
