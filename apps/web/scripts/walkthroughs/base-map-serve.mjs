// An XYZ service on the viewer's machine. A checkpoint requires a fresh
// view since the last, with the chosen theme and only the site's origin.
import { createServer } from "node:http";
import { crc32, deflateSync } from "node:zlib";

const base = process.argv[process.argv.indexOf("--base") + 1];
const origin = "http://127.0.0.1:3186";

/** A 256 px PNG with a grid of streets, in the requested colors. */
function tile(land, street) {
  function chunk(name, data) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(name), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(256, 0);
  header.writeUInt32BE(256, 4);
  header[8] = 8;
  header[9] = 2;
  const pixels = Buffer.alloc(256 * 769);
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const road = x % 64 < 3 || y % 64 < 3 || (x + y) % 256 < 7;
      pixels.writeUIntBE(road ? street : land, 769 * y + 1 + 3 * x, 3);
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const tiles = { light: tile(0xdfeadf, 0xffffff), dark: tile(0x23363b, 0x40555b) };
let served = 0;
let problem;
const server = createServer((req, res) => {
  const match = /^\/(light|dark|probe|broken)\/\d+\/\d+\/\d+\.png$/.exec(req.url);
  if (req.method === "GET" && match) {
    const theme = match[1];
    if (req.headers.cookie || req.headers.authorization)
      problem = "A tile request carried credentials.";
    if ((theme === "light" || theme === "dark") && theme !== process.env.NOVI_WALKTHROUGH_THEME)
      problem = `Unexpected ${theme} tiles: ${req.url} of ${served}`;
    if (req.headers.origin !== base || req.headers.referer !== `${base}/`) {
      problem = `Expected CORS and a site-only referrer, got ${req.headers.origin} and ${req.headers.referer}`;
    }
    served++;
    res.writeHead(200, {
      "Access-Control-Allow-Origin": "*",
      "Content-Type": "image/png",
      "Cache-Control": "no-store",
    });
    res.end(theme === "broken" ? "not a tile" : (tiles[theme] ?? tiles.light));
    return;
  }
  // The driver, outside the page, checks counts and stops the stand-in.
  if (req.method === "POST" && !req.headers.origin && ["/check", "/stop"].includes(req.url)) {
    if (!served) problem = "The service received no tiles for this view.";
    res.writeHead(problem ? 400 : 200);
    res.end(problem ?? `Served ${served} ${process.env.NOVI_WALKTHROUGH_THEME} tiles.`);
    served = 0;
    if (req.url === "/stop") server.close();
    return;
  }
  res.writeHead(404).end();
});
server.listen(3186, "127.0.0.1", () => {
  console.log(`export NOVI_WALKTHROUGH_STAND_IN=${origin}`);
  console.log("ready");
});
