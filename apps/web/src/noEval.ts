import { config } from "zod";

/*
 * Zod compiles a parser for each object schema with `new Function` where it
 * may, and finds out whether it may by trying once, as it builds the first
 * one. The content security policy forbids it (`script-src 'self'`), so
 * that try is a violation the browser reports on every page, and zod parses
 * without compiling anyway. Zod is told not to try. Imported before any
 * other module of the app, so it runs before any schema is built; the entry
 * of a build of one's own, whose other imports build schemas too, imports
 * it first (`@novi/web/no-eval`).
 */
config({ jitless: true });
