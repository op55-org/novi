import { parentPort, workerData } from "node:worker_threads";
import { draw } from "./draw.ts";
import type { DrawingSetup, PictureRequest } from "./pictures.ts";
import { loadVisualizations } from "./visualizations.ts";

const { coverage, visualizations }: DrawingSetup = workerData;
const registry = loadVisualizations(new URL(visualizations));
// A module that does not load fails each drawing that awaits it, not the thread.
registry.catch(() => {});

parentPort?.on("message", async (request: PictureRequest) => {
  try {
    parentPort?.postMessage(await draw(await registry, request, coverage));
  } catch {
    parentPort?.postMessage(null);
  }
});
