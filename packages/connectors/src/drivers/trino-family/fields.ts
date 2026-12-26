/** What is at `key` of an answer's object, unknown until it is looked at; undefined where there is no object. */
export const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null
    ? (value as Readonly<Record<string, unknown>>)[key]
    : undefined;
