// Runs in each page before its own scripts (walker.mjs): notes when the
// parts a scene waits for are first on screen, the long tasks, and, when
// `count` is set, every render React makes. Plain script: the page's
// content security policy allows nothing evaluated from text.
//
// `begin(marks, from)` starts a scene. `marks` are functions by name, each
// tried once a frame, in order: one is looked for only once those before
// it were found. `from` is where time starts: "navigation", "now", or
// "input", the next press, key, or typing.
window.__measure ??= (() => {
  const state = { from: null, marks: [], found: {}, tasks: [], commits: 0, renders: new Map() };

  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) state.tasks.push([entry.startTime, entry.duration]);
  }).observe({ type: "longtask", buffered: true });

  const watch = () => {
    while (state.marks.length > 0) {
      const [name, seen] = state.marks[0];
      if (!seen()) break;
      state.found[name] = performance.now() - state.from;
      state.marks.shift();
    }
    if (state.marks.length > 0) requestAnimationFrame(watch);
  };

  const start = (at) => {
    if (state.from !== null) return;
    state.from = at;
    requestAnimationFrame(watch);
  };

  // React reports each commit to this hook, in production builds too. A fiber's flag 1
  // (PerformedWork) says its component ran in this render; a child that is the same object as
  // before the render was passed over, with everything under it.
  const FUNCTION_TAGS = new Set([0, 1, 11, 14, 15]);
  const countRenders = (root) => {
    state.commits++;
    const visit = (fiber) => {
      const before = fiber.alternate;
      if (FUNCTION_TAGS.has(fiber.tag) && (fiber.flags & 1) !== 0) {
        state.renders.set(fiber.type, (state.renders.get(fiber.type) ?? 0) + 1);
      }
      if (before !== null && before.child === fiber.child) return;
      for (let child = fiber.child; child !== null; child = child.sibling) visit(child);
    };
    visit(root.current);
  };

  /** What a visualization has drawn: a tile, a chart, or a table's rows. */
  const DRAWN = ".viz-tile, .viz-chart svg, .hg-body [role=row]:not([data-state])";
  const inWindow = (element) => {
    const { top, bottom, height } = element.getBoundingClientRect();
    return height > 0 && bottom > 0 && top < innerHeight;
  };

  return {
    /** Whether an answer is drawn in `element`, and is the answer to what the page asks now. */
    drawn: (element) =>
      element !== null &&
      element.querySelector(DRAWN) !== null &&
      element.querySelector("[data-stale]") === null &&
      element.closest("[data-stale]") === null,
    /** The dashboard's cards in the window. */
    cards: () => [...document.querySelectorAll(".dash-card")].filter(inWindow),
    count() {
      window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        renderers: new Map(),
        supportsFiber: true,
        inject: () => 1,
        onCommitFiberRoot: (_, root) => countRenders(root),
        onCommitFiberUnmount() {},
        onPostCommitFiberRoot() {},
        checkDCE() {},
      };
    },
    begin(marks, from) {
      state.marks = Object.entries(marks);
      state.found = {};
      state.commits = 0;
      state.renders.clear();
      state.from = null;
      if (from === "navigation") start(0);
      else if (from === "now") start(performance.now());
      else {
        for (const type of ["pointerdown", "keydown", "input"]) {
          addEventListener(type, () => start(performance.now()), { capture: true, once: true });
        }
      }
    },
    /** Whether everything looked for was found. */
    done: () => state.from !== null && state.marks.length === 0,
    /** What is still looked for, for saying what a scene waited for in vain. */
    missing: () => state.marks.map(([name]) => name),
    read() {
      const tasks = state.tasks.filter(([at, length]) => at + length > state.from);
      return {
        found: state.found,
        longTasks: tasks.length,
        longTaskMs: tasks.reduce((sum, [, length]) => sum + length, 0),
        commits: state.commits,
        renders: [...state.renders.values()].reduce((sum, count) => sum + count, 0),
      };
    },
    /**
     * How often the parts `selector` finds were rendered, in all: the
     * renders of the component that draws them, the nearest around a part
     * or, of several with no element between them, the one that rendered
     * most. Parts drawn in one component's loop count its renders.
     */
    renders(selector) {
      const parts = [...document.querySelectorAll(selector)];
      const types = new Set();
      for (const part of parts) {
        const key = Object.keys(part).find((name) => name.startsWith("__reactFiber$"));
        let fiber = key === undefined ? null : part[key].return;
        let found = false;
        while (fiber !== null && !(found && fiber.tag === 5)) {
          if (FUNCTION_TAGS.has(fiber.tag)) {
            types.add(fiber.type);
            found = true;
          }
          fiber = fiber.return;
        }
      }
      const most = Math.max(0, ...[...types].map((type) => state.renders.get(type) ?? 0));
      return { parts: parts.length, renders: most };
    },
  };
})();
