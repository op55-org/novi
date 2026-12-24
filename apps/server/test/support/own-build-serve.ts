/**
 * Serves a build of one's own until it is stopped, for the walkthrough of
 * it in a browser (`own-build.mjs`):
 *
 *   node test/support/own-build-serve.ts
 *
 * It makes the build as whoever writes one has it: one package in a folder
 * outside Novi's, with the server's half (`own-build/`), the web app's
 * (`apps/web/test/own-build/`; the chart and the functions are the same
 * files in both), and Novi's packages among its own. It builds the web app
 * there with `vite build`, and starts `main.ts` there, which serves it.
 * Beside it runs the badge desk its sign-in provider sends people to.
 *
 * Once the build listens (on `NOVI_WALKTHROUGH_BUILD_PORT`, or a free port)
 * this prints the variables the walkthrough reads, as `export NAME=value`
 * lines, and then `ready`.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { freePort, startBuild, startDesk } from "./own-build-run.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SERVER = join(ROOT, "apps/server");
const WEB = join(ROOT, "apps/web");

/** What the build's package depends on: Novi's packages, and what its own files import. */
const DEPENDENCIES = [
  "@novi/connectors",
  "@novi/core",
  "@novi/query",
  "@novi/server",
  "@novi/sql",
  "@novi/viz",
  "@novi/web",
  "@vitejs/plugin-react",
  "herceg",
  "vite",
  "zod",
];

/** Where a dependency is installed in this repository. */
async function installed(name: string): Promise<string> {
  if (name === "@novi/server") return SERVER;
  if (name === "@novi/web") return WEB;
  const places = [SERVER, WEB].map((app) => join(app, "node_modules", name));
  const place = places.find((path) => existsSync(path));
  if (place === undefined) throw new Error(`${name} is not installed.`);
  return realpath(place);
}

/** Makes the build's package under `place`, its web app built; returns its folder. */
async function makeBuild(place: string): Promise<string> {
  const folder = join(place, "ours");
  await cp(join(WEB, "test/own-build"), folder, { recursive: true });
  await cp(join(SERVER, "test/support/own-build"), folder, { recursive: true });
  await writeFile(join(folder, "package.json"), '{ "name": "ours", "type": "module" }\n');
  for (const name of DEPENDENCIES) {
    const link = join(folder, "node_modules", name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(await installed(name), link);
  }
  // Into `web/`, which its `main.ts` serves, in place of the page that stands in there.
  await promisify(execFile)(
    process.execPath,
    ["node_modules/vite/bin/vite.js", "build", "--outDir", "web", "--emptyOutDir"],
    { cwd: folder, env: { ...process.env, NODE_ENV: "production" } },
  );
  return folder;
}

await mkdir(join(ROOT, "tmp"), { recursive: true });
const place = await mkdtemp(join(ROOT, "tmp/own-build-"));
const deskKey = randomBytes(18).toString("base64url");
const desk = await startDesk(deskKey);
let stop = async () => {
  desk.close();
  await rm(place, { recursive: true, force: true });
};
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => void stop().then(() => process.exit(0)));
}
try {
  const folder = await makeBuild(place);
  const port = Number(process.env.NOVI_WALKTHROUGH_BUILD_PORT) || (await freePort());
  const siteUrl = `http://localhost:${port}`;
  const build = await startBuild(folder, { dataDir: join(place, "data"), port, siteUrl });
  const rest = stop;
  stop = async () => {
    await build.stop();
    console.log(build.log());
    await rest();
  };
  console.log(`export NOVI_WALKTHROUGH_BUILD=${siteUrl}`);
  console.log(`export NOVI_WALKTHROUGH_BUILD_TOKEN=${build.token}`);
  console.log(`export NOVI_WALKTHROUGH_DESK=${desk.address}`);
  console.log(`export NOVI_WALKTHROUGH_DESK_KEY=${deskKey}`);
  console.log("ready");
} catch (error) {
  await stop();
  throw error;
}
