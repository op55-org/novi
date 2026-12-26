import { inject } from "vitest";

/** One request to the test InfluxDB's API as its administrator; an answer that is not OK throws. */
export async function influxdbAdmin(method: string, path: string, body: unknown): Promise<void> {
  const { url, token } = inject("influxdb");
  const response = await fetch(`${url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
}
