import { parentPort, workerData } from "node:worker_threads";
import { draw } from "./draw.ts";
import type { PictureRequest } from "./pictures.ts";

parentPort?.on("message", async (request: PictureRequest) => {
  try {
    parentPort?.postMessage(await draw(request, workerData));
  } catch {
    parentPort?.postMessage(null);
  }
});
