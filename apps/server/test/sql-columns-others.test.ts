import { activity, columnsHeldOn, reportedOtherwise } from "./support/sql-columns.ts";

activity(["mariadb", "clickhouse", "influxdb"]);
columnsHeldOn("mariadb", reportedOtherwise);
columnsHeldOn("clickhouse", reportedOtherwise);
columnsHeldOn("influxdb", reportedOtherwise);
