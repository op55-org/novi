import { globSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseSync } from "vite";
import { describe, expect, it } from "vitest";

/**
 * A dialog with a button that shows it is working holds (`held` of
 * `ui/Dialog.tsx`), so nothing in it can be changed while what it said is
 * being done. No screen is asked, since nobody remembers to add one: every
 * dialog in the source is read, with what is drawn in it, wherever that is
 * written, and each button there that can show it is working.
 */

const SOURCE = resolve(import.meta.dirname, "../../src");

/** Buttons that show they are working and send nothing of what a dialog holds, by where they are. */
const READING: Readonly<Record<string, string>> = {
  "ui/States.tsx: retrying": "reads again what could not be read",
  "ui/LoadMore.tsx: loading": "reads the next part of a list",
  "features/subscriptions/Recipients.tsx: read.isFetchingNextPage": "reads the next part of a list",
  "features/filters/values.tsx: read.busy": "reads a filter's values again",
  "features/collections/CollectionPicker.tsx: tops.isFetching": "reads the collections again",
  "features/collections/PublicLinks.tsx: list.isFetching": "reads the links again",
  "features/collections/PublicLinks.tsx: result.isFetching": "reads what would be public again",
  "features/collections/CopyAddress.tsx: asking.busy": "reads an address to copy it",
  "features/collections/PublicLinks.tsx: checking":
    "reads what would be public with the values chosen, which take no change meanwhile",
  "features/account/Tokens.tsx: start.leaving !== null || again.busy":
    "leaves for a provider, and whoever stops the browser must get out; asking one holds",
};

interface Node {
  type: string;
  start: number;
  end: number;
  [key: string]: unknown;
}

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as Node).type === "string";

/** A node's own nodes, in order. */
const within = (node: Node): Node[] =>
  Object.values(node).flatMap((value) => (Array.isArray(value) ? value : [value]).filter(isNode));

/** A node and everything in it, but for what `stop` says to leave out. */
function* walk(node: Node, stop: (node: Node) => boolean = () => false): Generator<Node> {
  yield node;
  for (const each of within(node)) if (!stop(each)) yield* walk(each, stop);
}

interface Source {
  text: string;
  /** Module-level functions and values by name, and what a name imported from another file is. */
  defined: Map<string, Node>;
  imported: Map<string, { file: string; name: string }>;
  passedOn: { file: string; names: Map<string, string> | null }[];
  program: Node;
}

const drawsSomething = (node: Node): boolean => {
  for (const each of walk(node)) if (each.type === "JSXElement") return true;
  return false;
};

/** What is drawn that a function keeps in a name of its own first: `let primary = <Button … />`. */
function keptIn(around: Node): Map<string, Node[]> {
  const kept = new Map<string, Node[]>();
  for (const each of walk(around)) {
    const [name, value] =
      each.type === "VariableDeclarator"
        ? [each.id, each.init]
        : each.type === "AssignmentExpression"
          ? [each.left, each.right]
          : each.type === "FunctionDeclaration" && each !== around
            ? [each.id, each.body]
            : [null, null];
    const called = nameOf(name);
    if (called === null || !isNode(value) || !drawsSomething(value)) continue;
    kept.set(called, [...(kept.get(called) ?? []), value]);
  }
  return kept;
}

/** What a dialog is, as far as holding goes. */
interface Found {
  /** File and title, as the source writes it. */
  dialog: string;
  /** Buttons that send something and show they are working, with where and by what. */
  working: string[];
  holds: boolean;
}

const nameOf = (node: unknown): string | null =>
  isNode(node) && (node.type === "Identifier" || node.type === "JSXIdentifier")
    ? String(node.name)
    : null;

/** Reads each dialog of these files, by path. */
function dialogsIn(files: ReadonlyMap<string, string>): Found[] {
  const sources = new Map<string, Source>();
  for (const [file, text] of files) {
    const { program, errors } = parseSync(file, text);
    if (errors.length > 0) throw new Error(`${file}: ${JSON.stringify(errors[0])}`);
    const source: Source = {
      text,
      defined: new Map(),
      imported: new Map(),
      passedOn: [],
      program: program as unknown as Node,
    };
    const from = (node: Node) => {
      const path = String((node.source as Node | null)?.value ?? "");
      return path.startsWith(".") ? join(dirname(file), path) : null;
    };
    for (const statement of source.program.body as Node[]) {
      const inner = isNode(statement.declaration) ? statement.declaration : statement;
      if (inner.type === "FunctionDeclaration") {
        const name = nameOf(inner.id);
        if (name) source.defined.set(name, inner);
      }
      if (inner.type === "VariableDeclaration") {
        for (const each of inner.declarations as Node[]) {
          const name = nameOf(each.id);
          if (name && isNode(each.init)) source.defined.set(name, each.init);
        }
      }
      const path = isNode(statement.source) ? from(statement) : null;
      if (path === null) continue;
      if (statement.type === "ImportDeclaration") {
        for (const each of statement.specifiers as Node[]) {
          const local = nameOf(each.local);
          if (local && each.type === "ImportSpecifier")
            source.imported.set(local, { file: path, name: nameOf(each.imported) ?? local });
        }
      }
      if (statement.type === "ExportAllDeclaration")
        source.passedOn.push({ file: path, names: null });
      if (statement.type === "ExportNamedDeclaration") {
        const names = (statement.specifiers as Node[]).map(
          (each) => [nameOf(each.exported) ?? "", nameOf(each.local) ?? ""] as const,
        );
        source.passedOn.push({ file: path, names: new Map(names) });
      }
    }
    sources.set(file, source);
  }

  /** Where a name of a file is defined: there, or in a file it comes from. */
  const find = (file: string, name: string): { file: string; name: string; node: Node } | null => {
    const source = sources.get(file);
    if (!source) return null;
    const node = source.defined.get(name);
    if (node) return { file, name, node };
    const imported = source.imported.get(name);
    if (imported) return find(imported.file, imported.name);
    for (const { file: from, names } of source.passedOn) {
      const inner = names === null ? name : names.get(name);
      const found = inner === undefined ? null : find(from, inner);
      if (found) return found;
    }
    return null;
  };

  const frames = new Set(["Dialog"]);
  const attribute = (element: Node, name: string): Node | undefined =>
    ((element.openingElement as Node).attributes as Node[]).find(
      (each) => each.type === "JSXAttribute" && nameOf(each.name) === name,
    );
  const written = (file: string, node: Node | undefined): string => {
    const value = isNode(node?.value) ? node.value : undefined;
    const inner = value?.type === "JSXExpressionContainer" ? (value.expression as Node) : value;
    return inner ? (sources.get(file)?.text ?? "").slice(inner.start, inner.end) : "";
  };
  const isFrame = (node: Node): boolean =>
    node.type === "JSXElement" && frames.has(nameOf((node.openingElement as Node).name) ?? "");
  // A confirmation holds by itself, and its button is not the dialog's around it.
  const isDialog = (node: Node): boolean =>
    isFrame(node) ||
    (node.type === "JSXElement" && nameOf((node.openingElement as Node).name) === "ConfirmDialog");

  /** The buttons that can show they are working in what is drawn by `node`, wherever it is written. */
  function working(
    file: string,
    node: Node,
    kept: ReadonlyMap<string, Node[]>,
    seen: Set<Node>,
  ): [string, string][] {
    const found: [string, string][] = [];
    const drawn = (each: Node) =>
      !isDialog(each) &&
      // What a press does is not drawn.
      !(each.type === "JSXAttribute" && /^on[A-Z]/.test(nameOf(each.name) ?? "")) &&
      !each.type.startsWith("TS");
    for (const each of walk(node, (inner) => !drawn(inner))) {
      if (each.type === "JSXElement") {
        const loading = attribute(each, "loading");
        if (loading) found.push([file, written(file, loading)]);
      }
      const name = nameOf(each);
      if (name === null) continue;
      const local = kept.get(name);
      for (const value of local ?? []) {
        if (seen.has(value)) continue;
        seen.add(value);
        found.push(...working(file, value, kept, seen));
      }
      const there = local ? null : find(file, name);
      if (!there || seen.has(there.node) || !drawsSomething(there.node)) continue;
      seen.add(there.node);
      found.push(...working(there.file, there.node, keptIn(there.node), seen));
    }
    return found;
  }

  const components = [...sources].flatMap(([file, { defined }]) =>
    [...defined].flatMap(([name, node]) => {
      const elements = [...walk(node)].filter((each) => each.type === "JSXElement");
      return elements.length === 0 ? [] : [{ file, name, node, elements }];
    }),
  );
  // Dialogs, and what is one around what it is given: both are told to hold where they are used.
  for (let before = 0; before !== frames.size; ) {
    before = frames.size;
    for (const { name, elements } of components) {
      const given = (frame: Node) => [...walk(frame)].some((each) => nameOf(each) === "children");
      if (!frames.has(name) && elements.filter(isFrame).some(given)) frames.add(name);
    }
  }

  return components.flatMap(({ file, node, elements }) =>
    (file === "ui/Dialog.tsx" ? [] : elements.filter(isFrame)).flatMap((frame) => {
      const kept = keptIn(node);
      const buttons = (frame.children as Node[])
        .flatMap((child) => (isDialog(child) ? [] : working(file, child, kept, new Set())))
        .filter(([where, by]) => READING[`${where}: ${by}`] === undefined);
      if (buttons.length === 0) return [];
      const held = written(file, attribute(frame, "held"));
      const by = (where: string, loading: string) =>
        // In the same file, it holds while that very button works.
        where !== file || held.includes(/[\w.]+(\([^)]*\))?/.exec(loading)?.[0] ?? loading);
      return [
        {
          dialog: `${file}: ${written(file, attribute(frame, "title"))}`,
          working: buttons.map(([where, loading]) => `${where}: ${loading}`),
          holds: held !== "" && buttons.every(([where, loading]) => by(where, loading)),
        },
      ];
    }),
  );
}

const webApp = () =>
  new Map(
    globSync("**/*.{ts,tsx}", { cwd: SOURCE }).map((path) => {
      const file = join(SOURCE, path);
      return [relative(SOURCE, file), readFileSync(file, "utf8")] as const;
    }),
  );

describe("a dialog with a button that shows it is working", () => {
  it("holds while it works, wherever in the app it is", () => {
    const found = dialogsIn(webApp());
    // Of every kind there is: its own button, one of a component, one kept in a name.
    expect(found.map(({ dialog }) => dialog)).toEqual(
      expect.arrayContaining([
        'features/collections/dialogs.tsx: t("New collection")',
        'features/collections/dialogs.tsx: t("Rename collection")',
        "app/saving.tsx: conflict.title",
        'features/collections/ShareDialog.tsx: t("Share “{name}”", { name })',
      ]),
    );
    expect(found.filter(({ holds }) => !holds)).toEqual([]);
  });

  it("is found however its button is written, and only then", () => {
    const button = "<Button loading={save.busy}>Save</Button>";
    const files = (held: string) =>
      new Map([
        ["ui/index.ts", 'export { Button } from "./Button.tsx";'],
        ["ui/Button.tsx", "export function Button({ loading }) { return <button />; }"],
        [
          "parts.tsx",
          `import { Button } from "./ui/index.ts";
           export const Row = () => <div>{${button}}</div>;
           export function rows() { return <Row />; }`,
        ],
        [
          "app.tsx",
          `import { Button } from "./ui/index.ts";
           import { Row, rows } from "./parts.tsx";
           function Frame({ children, ...props }) { return <Dialog {...props}>{children}</Dialog>; }
           export function Own() { return <Dialog title="own" ${held}>${button}</Dialog>; }
           export function Part() { return <Dialog title="part" ${held}><Row /></Dialog>; }
           export function Called() { return <Dialog title="called" ${held}>{rows()}</Dialog>; }
           export function Kept() {
             let act = null;
             act = ${button};
             return <Frame title="kept" ${held}>{act}</Frame>;
           }
           export function Quiet() { return <Dialog title="quiet"><Button>Close</Button></Dialog>; }
           export function Asks() {
             return <Dialog title="asks"><ConfirmDialog>${button}</ConfirmDialog></Dialog>;
           }`,
        ],
      ]);
    const said = (held: string) =>
      Object.fromEntries(dialogsIn(files(held)).map(({ dialog, holds }) => [dialog, holds]));
    const all = (holds: boolean) => ({
      'app.tsx: "own"': holds,
      'app.tsx: "part"': holds,
      'app.tsx: "called"': holds,
      'app.tsx: "kept"': holds,
    });
    expect(said("")).toEqual(all(false));
    expect(said("held={save.busy}")).toEqual(all(true));
    // One that holds for something else does not hold for its own button.
    expect(said("held={other.busy}")).toEqual({
      ...all(true),
      'app.tsx: "own"': false,
      'app.tsx: "kept"': false,
    });
  });
});
