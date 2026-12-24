import { valueAt } from "@novi/core";
import {
  type CommonSettings,
  type ElementInput,
  type ElementRenderer,
  fit,
  isNumber,
  misfit,
  readCommon,
  SettingsReader,
  titleSection,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "@novi/viz";

/** A chart of one's own that draws itself: as many strokes as each row's number. */

const renderer: ElementRenderer<CommonSettings> = {
  mount(element: HTMLElement, input) {
    const list = document.createElement("ul");
    const draw = ({ result }: ElementInput<CommonSettings>) => {
      const [names, numbers] = result.data;
      const items = Array.from({ length: result.rowCount }, (_, row) => {
        const item = document.createElement("li");
        const count = Number(numbers ? valueAt(numbers, row) : 0);
        item.textContent = `${names ? valueAt(names, row) : ""} ${"|".repeat(count)}`;
        return item;
      });
      list.replaceChildren(...items);
    };
    element.append(list);
    draw(input);
    return { update: draw, destroy: () => list.remove() };
  },
};

const implementation: VisualizationImplementation<CommonSettings> = {
  panel: { sections: [titleSection()] },
  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored);
    return { settings: readCommon(reader), issues: reader.issues };
  },
  build: ({ result }) => ({ kind: "element", renderer, truncated: result.truncated }),
};

export const tally: VisualizationDefinition = {
  id: "tally",
  name: "Tally",
  icon: [["path", { d: "M6 5v14M10 5v14M14 5v14M18 5v14" }]],
  group: { id: "own", label: "Ours" },
  skeleton: "rows",
  suitability: (columns) => (columns.some(isNumber) ? fit(0.2) : misfit("Needs a number.")),
  load: async () => implementation as VisualizationImplementation,
};
