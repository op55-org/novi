// InfluxDB's walkthroughs, on a server of its own: skipped without its program.

const serve = { cwd: ".", script: "scripts/influxdb-walkthrough-serve.mjs" };

export default [
  {
    name: "admin-influxdb",
    after: "admin-data",
    script: "admin-influxdb.steps",
    sizes: "desktop",
    serve,
  },
  {
    name: "influxdb-sql",
    after: "admin-data",
    script: "influxdb-sql.steps",
    sizes: "desktop",
    viewportOnly: true,
    serve,
    prepare: { script: "influxdb-sql-prepare.mjs" },
  },
];
