#!/usr/bin/env node
// Renders the PNG icons in public/ from the SVG drawings in scripts/icons/,
// so they can be made again when a drawing changes. Uses the system's Chrome
// through playwright-core (no browser is downloaded).
//
//   node scripts/icons.mjs
//
// The mark is drawn in three files that must keep the same shape:
// src/ui/Logo.tsx, public/favicon.svg, and scripts/icons/app-icon.svg.
// docs/design.md ("Logo") has its construction.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = dirname(fileURLToPath(import.meta.url));
const drawings = join(here, "icons");
const publicDir = resolve(here, "../public");

/**
 * Each PNG: the drawing it is rendered from, its width and height in pixels,
 * and `radius`, the share of its width rounded off each corner (the cut
 * corners are transparent).
 */
const ICONS = [
  // The tab icon for browsers that do not draw favicon.svg: on a tile, so it
  // reads on a light and a dark tab alike. 32 px is two pixels for each of its 16.
  { file: "favicon.png", drawing: "favicon-tile.svg", size: 32 },
  // iOS rounds the corners itself and paints transparency black: a full square.
  { file: "apple-touch-icon.png", drawing: "app-icon.svg", size: 180 },
  { file: "icon-192.png", drawing: "app-icon.svg", size: 192, radius: 0.22 },
  { file: "icon-512.png", drawing: "app-icon.svg", size: 512, radius: 0.22 },
  // Android cuts this one to its own shape: a full square, the mark in the safe zone.
  { file: "icon-maskable-512.png", drawing: "app-icon.svg", size: 512 },
];

async function main() {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    for (const { file, drawing, size, radius = 0 } of ICONS) {
      const svg = readFileSync(join(drawings, drawing)).toString("base64");
      // A page of its own, as large as the icon: a window resized between
      // shots is not always redrawn whole before the next one.
      const page = await browser.newPage({
        viewport: { width: size, height: size },
        deviceScaleFactor: 1,
      });
      await page.setContent(
        `<!doctype html>
        <style>
          html, body { margin: 0; background: transparent; }
          img { display: block; width: ${size}px; height: ${size}px; border-radius: ${radius * size}px; }
        </style>
        <img src="data:image/svg+xml;base64,${svg}" alt="">`,
      );
      await page.locator("img").evaluate((image) => image.decode());
      const path = join(publicDir, file);
      await page.screenshot({ path, omitBackground: true });
      await page.close();
      console.log(path);
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
