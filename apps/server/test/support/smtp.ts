import { createServer, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";

/** A loopback relay. Only accepted DATA is kept, never credentials. */
export async function smtpServer(
  options: {
    tls?: "tls" | "starttls";
    cert?: string;
    key?: string;
    fail?: "auth" | "sender" | "stall" | "disconnect";
    received?: (mail: string) => void | Promise<void>;
  } = {},
) {
  const messages: string[] = [];
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    connections++;
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    if (options.fail === "stall") return;
    const upgrade = (greet: boolean) => {
      const secure = new TLSSocket(socket, {
        isServer: true,
        secureContext: createSecureContext({ cert: options.cert, key: options.key }),
      });
      secure.on("error", () => secure.destroy());
      listen(secure, greet);
    };
    function listen(stream: Socket, greet: boolean) {
      let buf = "",
        data: string | null = null;
      if (greet) stream.write("220 localhost ready\r\n");
      function read(bytes: Buffer) {
        buf += bytes.toString();
        for (let end = buf.indexOf("\r\n"); end >= 0; end = buf.indexOf("\r\n")) {
          const line = buf.slice(0, end);
          buf = buf.slice(end + 2);
          if (data !== null) {
            if (options.fail === "disconnect") {
              stream.destroy();
              return;
            }
            if (line !== ".") {
              data += `${line.replace(/^\.\./, ".")}\r\n`;
              continue;
            }
            messages.push(data);
            const accepted = options.received?.(data);
            data = null;
            void Promise.resolve(accepted).then(() => stream.write("250 accepted\r\n"));
            continue;
          }
          if (line.startsWith("EHLO"))
            stream.write(
              `250-localhost\r\n${options.tls === "starttls" && stream === socket ? "250-STARTTLS\r\n" : ""}250 AUTH PLAIN\r\n`,
            );
          else if (line === "STARTTLS" && options.tls === "starttls") {
            stream.off("data", read);
            stream.write("220 go ahead\r\n");
            upgrade(false);
            return;
          } else if (line.startsWith("AUTH"))
            stream.write(options.fail === "auth" ? "535 do-not-repeat\r\n" : "235 ok\r\n");
          else if (line.startsWith("MAIL FROM") && options.fail === "sender")
            stream.write("550 do-not-repeat\r\n");
          else if (line === "DATA") {
            data = "";
            stream.write("354 ready\r\n");
          } else if (line === "QUIT") stream.end("221 bye\r\n");
          else stream.write("250 ok\r\n");
        }
      }
      stream.on("data", read);
    }
    if (options.tls === "tls") upgrade(true);
    else listen(socket, true);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP port");
  return {
    port: address.port,
    messages,
    get connections() {
      return connections;
    },
    close() {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}
