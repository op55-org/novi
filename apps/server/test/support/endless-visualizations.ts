import { builtinVisualizations, type VisualizationDefinition } from "@novi/viz";

/** A table whose drawing never ends, and one that fails once it is drawn, beside Novi's own charts. */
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

const leaving: VisualizationDefinition = {
  ...first,
  id: "leaving",
  name: "Leaving",
  load: async () => {
    const implementation = await first.load();
    return {
      ...implementation,
      resolve: (...given) => {
        setImmediate(() => {
          throw new Error("Work left behind.");
        });
        return implementation.resolve(...given);
      },
    };
  },
};

export default [...charts, endless, leaving];
