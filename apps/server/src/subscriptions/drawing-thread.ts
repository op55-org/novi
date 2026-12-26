import { parentPort, workerData } from "node:worker_threads";
import { draw } from "./draw.ts";
import { DRAWING_BEGINS, type DrawingSetup, type PictureRequest, type Said } from "./pictures.ts";
import { loadVisualizations } from "./visualizations.ts";

const { coverage, visualizations }: DrawingSetup = workerData;
const registry = loadVisualizations(new URL(visualizations));
// A module that does not load fails each drawing that awaits it, not the thread.
registry.catch(() => {});

const say = (said: Said) => parentPort?.postMessage(said);

parentPort?.on("message", async (request: PictureRequest) => {
  try {
    say(await draw(await registry, request, coverage, () => say(DRAWING_BEGINS)));
  } catch {
    say(null);
  }
});
