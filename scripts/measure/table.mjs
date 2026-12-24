// The table `pnpm measure` prints: a row for each scene, what is counted
// and then what is timed. docs/running.md ("Measuring") says what each
// column means.

const whole = (value) =>
  value === undefined || value === null ? "" : Math.round(value).toLocaleString("en-US");
/** A median with its spread: "240 (210-900)". */
const timed = (value) =>
  value === null || value === undefined
    ? ""
    : `${whole(value.median)} (${whole(value.least)}-${whole(value.most)})`;

const COLUMNS = [
  ["scene", ({ name }) => name],
  ["requests", ({ counts }) => whole(counts.requests)],
  ["API", ({ counts }) => whole(counts.apiRequests)],
  ["wire KB", ({ counts }) => whole(counts.wireKb)],
  ["whole KB", ({ counts }) => whole(counts.decodedKb)],
  ["app SQL", ({ counts }) => whole(counts.statements)],
  ["data SQL", ({ counts }) => whole(counts.sourceStatements)],
  ["rows read", ({ counts }) => whole(counts.sourceRows)],
  ["rows sent", ({ counts }) => whole(counts.rowsSent)],
  ["heap MB", ({ counts }) => whole(counts.heapPeakMb)],
  ["grew MB", ({ counts }) => whole(counts.heapGrowthMb)],
  ["CPU ms", ({ counts }) => whole(counts.serverCpuMs)],
  ["script KB", ({ counts }) => whole(counts.scriptKb)],
  ["run KB", ({ counts }) => whole(counts.evaluatedKb)],
  ["used KB", ({ counts }) => whole(counts.usedKb)],
  ["renders", ({ counts }) => whole(counts.renders)],
  [
    "of its parts",
    ({ counts }) => (counts.part ? `${whole(counts.part.renders)} / ${counts.part.parts}` : ""),
  ],
  ["long tasks", ({ longTasks }) => whole(longTasks?.median)],
  ["content ms", ({ times }) => timed(times.content)],
  ["usable ms", ({ times }) => timed(times.usable)],
  ["answer ms", ({ times }) => timed(times.answer)],
];

/** The figures of `walker.walk`, as text in columns. */
export function table(figures) {
  const rows = [
    COLUMNS.map(([title]) => title),
    ...figures.map((figure) => COLUMNS.map(([, cell]) => cell(figure))),
  ];
  const widths = COLUMNS.map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  const lines = rows.map((row) =>
    row
      .map((cell, column) =>
        column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]),
      )
      .join("  ")
      .trimEnd(),
  );
  lines.splice(1, 0, widths.map((width) => "-".repeat(width)).join("  "));
  return lines.join("\n");
}
