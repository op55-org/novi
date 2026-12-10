/** A running InfluxDB 3 Core server of a test's own (`influxdb-test-server.mjs`). */
export interface StartedInfluxdb {
  url: string;
  token: string;
  stop(): Promise<void>;
}

/** Starts a server with `extra` arguments to `influxdb3 serve`; undefined without the binary. */
export function startInfluxdb(extra: readonly string[]): Promise<StartedInfluxdb | undefined>;

export function setup(project: { provide(key: string, value: unknown): void }): Promise<void>;
export function teardown(): Promise<void>;
