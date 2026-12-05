/**
 * PGlite behind its wire-protocol server, in a process of its own, for the
 * PostgreSQL driver's tests. PGlite runs a statement on the thread that owns
 * it, so in the test process a slow statement would stop the test's own
 * timers; here it only blocks this process, as a real server would.
 *
 * Usage: node pglite-server.ts <fixture SQL>. Prints `{"port": n}` once
 * listening, and stops on SIGTERM.
 */
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

const db = await PGlite.create();
const fixture = process.argv[2] ?? "";
if (fixture !== "") await db.exec(fixture);
// More than one connection, as a server has: the driver's cancel requests and
// the connection that replaces a destroyed one arrive while another is open.
// PGlite still runs one statement at a time.
const server = new PGLiteSocketServer({ db, port: 0, host: "127.0.0.1", maxConnections: 4 });
await server.start();
const port = Number(server.getServerConn().split(":").pop());
process.stdout.write(`${JSON.stringify({ port })}\n`);
process.on("SIGTERM", () => {
  void server
    .stop()
    .then(() => db.close())
    .finally(() => process.exit(0));
});
