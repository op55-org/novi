import { define, param } from "@novi/query";

/** A function of one's own, as the server's build has it too. */
export const cube = define({
  name: "cube",
  category: "math",
  displayName: "Cube",
  description: "A number times itself, three times.",
  params: [param("value", "number")],
  returns: "same",
  expand: ({ args: [value] }, build) => build.call("*", value ? [value, value, value] : []),
  expandsTo: ["*"],
  format: ([value]) => `cube of ${value}`,
});
