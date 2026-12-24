import { builtinVisualizations } from "@novi/viz";
import { dotPlot } from "./dot-plot.ts";

/** Every chart this build draws: the server reads this module for reports, the web app for pages. */
export default [...builtinVisualizations(), dotPlot];
