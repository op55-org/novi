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
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { freePort, startBuild, startDesk } from "./own-build-run.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SERVER = join(ROOT, "apps/server");
const WEB = join(ROOT, "apps/web");

/** The build's `package.json`, as the guide prints it: what it depends on, each in Novi's checkout. */
const PACKAGE = join(SERVER, "test/support/own-build-package.json");
const manifest = z.object({ dependencies: z.record(z.string(), z.string()) });

/** Makes the build's package under `place`, its web app built; returns its folder. */
async function makeBuild(place: string): Promise<string> {
  const folder = join(place, "ours");
  await cp(join(WEB, "test/own-build"), folder, { recursive: true });
  await cp(join(SERVER, "test/support/own-build"), folder, { recursive: true });
  await cp(PACKAGE, join(folder, "package.json"));
  // As `pnpm install` there does, with this checkout for the one beside the build.
  const { dependencies } = manifest.parse(JSON.parse(await readFile(PACKAGE, "utf8")));
  for (const [name, address] of Object.entries(dependencies)) {
    const link = join(folder, "node_modules", name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(await realpath(address.replace(/^link:\.\.\/Novi\//, () => ROOT)), link);
  }
  // Into the folder its `main.ts` serves, in place of the page that stands in there.
  await promisify(execFile)(process.execPath, ["node_modules/vite/bin/vite.js", "build"], {
    cwd: folder,
    env: { ...process.env, NODE_ENV: "production" },
  });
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
