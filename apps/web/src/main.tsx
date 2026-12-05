import "@fontsource-variable/atkinson-hyperlegible-next";
import "@fontsource-variable/atkinson-hyperlegible-mono";
import "./ui/tokens.css";
import "./ui/base.css";
import { Bar, Chart, Line } from "@herceg/react";
import { table, time } from "herceg";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

// A placeholder page that proves the pieces fit: the tokens, the bundled
// typeface, and a Herceg chart following the theme. The app replaces it.

const months = Array.from({ length: 12 }, (_, i) => Date.UTC(2026, i, 1));
const categories = ["Outdoor", "Kitchen", "Books"];
const revenue = table({
  month: time(categories.flatMap(() => months)),
  category: categories.flatMap((category) => months.map(() => category)),
  revenue: categories.flatMap((_, c) =>
    months.map((_, m) => Math.round(4200 + c * 1800 + m * (260 + c * 90) + Math.sin(m + c) * 700)),
  ),
});

const theme = {
  extends: "auto",
  tokens: {
    background: "transparent",
    text: "var(--ink, #10262b)",
    muted: "var(--ink-2, #51666b)",
    grid: "var(--line, #d8dfde)",
    axis: "var(--line, #d8dfde)",
  },
  style: { text: { font: "'Atkinson Hyperlegible Next Variable', system-ui, sans-serif" } },
} as const;

function Specimen() {
  return (
    <main
      style={{ maxWidth: 960, margin: "0 auto", padding: "48px 24px", display: "grid", gap: 24 }}
    >
      <h1 style={{ font: "var(--text-display)" }}>
        <mark
          style={{ background: "none", color: "inherit", borderBottom: "3px solid var(--mimosa)" }}
        >
          Sum of Revenue
        </mark>{" "}
        from Orders by{" "}
        <mark
          style={{ background: "none", color: "inherit", borderBottom: "3px solid var(--mimosa)" }}
        >
          Month
        </mark>{" "}
        and{" "}
        <mark
          style={{ background: "none", color: "inherit", borderBottom: "3px solid var(--mimosa)" }}
        >
          Category
        </mark>
      </h1>
      <section
        style={{
          background: "var(--stone-1)",
          border: "1px solid var(--line)",
          borderRadius: "var(--radius-card)",
          padding: 16,
        }}
      >
        <Chart theme={theme} height={320} y={{ title: "Revenue" }}>
          <Line data={revenue} x="month" y="revenue" color="category" />
        </Chart>
      </section>
      <section
        style={{
          background: "var(--stone-1)",
          border: "1px solid var(--line)",
          borderRadius: "var(--radius-card)",
          padding: 16,
        }}
      >
        <Chart theme={theme} height={260}>
          <Bar data={revenue} x="month" y="revenue" color="category" />
        </Chart>
      </section>
      <p style={{ color: "var(--ink-2)" }} className="tabular">
        0O 1lI 5S 8B — 1,234,567.89
      </p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Specimen />
  </StrictMode>,
);
