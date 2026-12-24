import { builtinVisualizations } from "@novi/viz";
import { tally } from "./tally.ts";

export default [...builtinVisualizations(), tally];
