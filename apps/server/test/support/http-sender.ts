import { createConnection } from "node:net";
import { errorBodySchema } from "@novi/core";
import { ORIGIN } from "./server.ts";

/** The same bytes go to each socket in a group, with no HTTP client retries. */
export function wireRequest(
  route: { method: string; path: string },
  body: Buffer,
  options: { chunked?: boolean; cookie?: string | null; link?: string } = {},
) {
  const headers = [
    `${route.method} ${route.path} HTTP/1.1`,
    "Host: novi.test",
    `Origin: ${ORIGIN}`,
    "X-Novi-Request: 1",
    route.method === "PUT" && route.path.includes("/uploads/")
      ? "Content-Type: application/octet-stream"
      : "Content-Type: application/json",
    options.chunked ? "Transfer-Encoding: chunked" : `Content-Length: ${body.length}`,
  ];
  if (options.cookie) headers.push(`Cookie: ${options.cookie}`);
  if (options.link) headers.push(`X-Novi-Link: ${options.link}`);
  const parts: Buffer[] = [Buffer.from(`${headers.join("\r\n")}\r\n\r\n`)];
  if (options.chunked) {
    for (let i = 0; i < body.length; i += 65536) {
      const part = body.subarray(i, i + 65536);
      parts.push(Buffer.from(`${part.length.toString(16)}\r\n`), part, Buffer.from("\r\n"));
    }
    parts.push(Buffer.from("0\r\n\r\n"));
  } else parts.push(body);
  return Buffer.concat(parts);
}

// These responses are JSON with a length or an empty bearer challenge.
function answer(bytes: string) {
  const start = bytes.indexOf("\r\n\r\n");
  if (start < 0) return;
  const head = bytes.slice(0, start);
  const body = bytes.slice(start + 4);
  const status = head.split(" ")[1];
  if (/^transfer-encoding: chunked$/im.test(head)) {
    if (body !== "0\r\n\r\n") return;
  } else if (Buffer.byteLength(body) !== Number(/^content-length: (\d+)$/im.exec(head)?.[1]))
    return;
  if (/^www-authenticate: Bearer resource_metadata="[^"]+"(?:, scope="[^"]+")?$/im.test(head))
    return `${status} bearer`;
  if (status === "401" && !/^x-body-read: false$/im.test(head)) return "read before refusing";
  const json = JSON.parse(body);
  return status === "200"
    ? `200 received ${json.received}`
    : `${status} ${errorBodySchema.parse(json).error.code}`;
}

/** Wait for a complete reply even after a failed write. Only the test's deadlock guard cancels. */
export function receive(port: number, bytes: Buffer, read: "after writing" | "while writing") {
  return new Promise<string>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let response = "";
    let failure = "EOF";
    let written = false;
    let result: string | undefined;
    function listen() {
      socket.setEncoding("utf8");
      socket.on("data", (piece) => {
        response += piece;
        try {
          result = answer(response);
          if (result && written) socket.end();
        } catch (error) {
          socket.destroy();
          reject(error);
        }
      });
    }
    if (read === "while writing") listen();
    else socket.pause();
    socket.write(bytes, () => {
      written = true;
      if (read === "after writing") {
        listen();
        socket.resume();
      }
      if (result) socket.end();
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      failure = error.code ?? error.message;
    });
    socket.setTimeout(15000, () => {
      result = "ended by test";
      socket.destroy();
    });
    socket.on("close", () => {
      const stage = response.includes("\r\n\r\n") ? "body cut short" : "before headers";
      resolve(result ?? `${stage} (${failure})`);
    });
  });
}
