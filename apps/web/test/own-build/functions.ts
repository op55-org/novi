import { define, onText, param } from "@novi/query";

/** Functions of one's own. This file imports `@novi/query` alone, so the web app reads it too. */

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

export const position = define({
  name: "position",
  category: "text",
  displayName: "Position",
  description: "Where a piece of text first is in another, counting from 1; 0 where it is not.",
  params: [param("text", "string"), param("piece", "string")],
  returns: "integer",
  textRules: onText("text-equality"),
  format: ([text, piece]) => `position of ${piece} in ${text}`,
});
