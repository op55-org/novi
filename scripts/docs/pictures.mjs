import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

/** What every PNG begins with. */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Puts a set of pictures in the place of the one there. All of it is found,
 * read, and measured first: with one missing, not a picture, or too much
 * together, nothing is touched, and the pictures there stay.
 *
 * @param {object} set
 * @param {string} set.made the folder a walkthrough left its pictures in
 * @param {readonly string[]} set.names what the pictures are called
 * @param {string} set.place the folder of the set, which holds nothing else
 * @param {string} set.work a folder on the same disk to put the new set together in
 * @param {number} set.most the most bytes they may come to together
 * @returns {{ name: string, bytes: number }[]}
 */
export function replacePictures({ made, names, place, work, most }) {
  const files = readdirSync(made);
  const pictures = names.map((name) => {
    const file = files.find((each) => each.endsWith(`-${name}-guide-light.png`));
    if (file === undefined) throw new Error(`The walkthrough made no picture named ${name}.`);
    const from = join(made, file);
    const data = readFileSync(from);
    if (!data.subarray(0, PNG.length).equals(PNG)) throw new Error(`${file} is not a picture.`);
    return { name, from, bytes: data.length };
  });
  const total = pictures.reduce((sum, { bytes }) => sum + bytes, 0);
  if (total > most) {
    throw new Error(
      `The pictures come to ${Math.round(total / 1000)} kB, more than ${most / 1000} kB: crop closer, or keep fewer.`,
    );
  }

  const [ready, old] = [join(work, "ready"), join(work, "old")];
  for (const folder of [ready, old]) rmSync(folder, { recursive: true, force: true });
  mkdirSync(ready, { recursive: true });
  for (const { name, from } of pictures) copyFileSync(from, join(ready, `${name}.png`));
  mkdirSync(place, { recursive: true });
  renameSync(place, old);
  renameSync(ready, place);
  rmSync(old, { recursive: true });
  return pictures.map(({ name, bytes }) => ({ name, bytes }));
}
