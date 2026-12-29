import { syncEach } from "./on-disk.ts";

/** The process `syncAll` starts: it syncs the folder it is given, and ends. */
await syncEach(process.argv[2] ?? "");
