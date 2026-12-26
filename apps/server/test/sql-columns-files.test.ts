import { activity, columnsHeldOn, reportedOtherwise } from "./support/sql-columns.ts";

activity(["duckdb", "upload"]);
columnsHeldOn("duckdb", reportedOtherwise);
// Read by DuckDB as its files are: what differs is that the source is made again with each file.
columnsHeldOn("upload", ["reorder", "mixed"]);
