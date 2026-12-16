// A joined field can carry the join alias before the issued key.
const generated =
  /(?:^|__)__novi_(?:[a-f0-9]{64}|(?:join_|[a-f0-9]{32}_(?:g\d+p\d+_)?)[a-f0-9]{32}_([\s\S]*))$/;

/** A SQL output key in Novi's namespace, including keys saved without a label. */
export function generatedName(name: string): boolean {
  return generated.test(name);
}

/** A label for a lost reference. A hint is for display only, never for binding. */
export function columnHint(name: string): string | null {
  const match = generated.exec(name);
  if (!match) return name;
  const hint = match[1];
  return hint && !generatedName(hint) ? hint : null;
}

/** The words for an output the query can no longer find. */
export function missingLabel(name: string): string {
  const hint = columnHint(name);
  return hint ? `${hint} (missing)` : "Missing column";
}
