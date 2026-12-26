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
    const charts = await registry;
    // Loaded before the drawing's time begins. What is wrong with it, the drawing says.
    await charts.load(request.choice.type).catch(() => {});
    say(DRAWING_BEGINS);
    say(await draw(charts, request, coverage));
  } catch {
    say(null);
  }
});
