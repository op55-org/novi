import { createServer, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";

/** A loopback relay. Only accepted DATA is kept, never credentials. */
export async function smtpServer(
  options: {
    tls?: "tls" | "starttls";
    upgrade?: "hidden" | "refuse" | "pretend" | "inject";
    delayMs?: number;
    flood?: boolean;
    port?: number;
    holdData?: boolean;
    holdAnswer?: boolean;
    dropAnswer?: boolean;
    cert?: string;
    key?: string;
    fail?: "auth" | "sender" | "stall" | "disconnect";
    received?: (mail: string) => void | Promise<void>;
  } = {},
) {
  const messages: string[] = [];
  let connections = 0;
  const commands: string[] = [];
  let flooded = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    connections++;
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    if (options.fail === "stall") return;
    if (options.flood) {
      const chunk = Buffer.alloc(65536, 65);
      const feed = () => {
        if (socket.destroyed || flooded >= 8 * 1024 * 1024) return;
        flooded += chunk.length;
        if (socket.write(chunk)) setImmediate(feed);
        else socket.once("drain", feed);
      };
      feed();
      return;
    }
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
      const reply = (line: string) =>
        options.delayMs
          ? setTimeout(() => {
              if (!stream.destroyed) stream.write(line);
            }, options.delayMs)
          : stream.write(line);
      if (greet) reply("220 localhost ready\r\n");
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
            if (options.dropAnswer) {
              void Promise.resolve(accepted).then(() => stream.destroy());
              return;
            }
            if (!options.holdAnswer)
              void Promise.resolve(accepted).then(() => reply("250 accepted\r\n"));
            continue;
          }
          if (stream === socket) commands.push(line.startsWith("AUTH") ? "AUTH" : line);
          if (line.startsWith("EHLO"))
            reply(
              `250-localhost\r\n${options.upgrade !== "hidden" && options.tls === "starttls" && stream === socket ? "250-STARTTLS\r\n" : ""}250 AUTH PLAIN\r\n`,
            );
          else if (line === "STARTTLS" && options.tls === "starttls") {
            if (options.upgrade === "refuse" || options.upgrade === "hidden") {
              reply("454 unavailable\r\n");
              continue;
            }
            if (options.upgrade === "pretend") {
              reply("220 go ahead\r\n");
              continue;
            }
            stream.off("data", read);
            reply(
              options.upgrade === "inject"
                ? "220 go ahead\r\n250 AUTH PLAIN\r\n"
                : "220 go ahead\r\n",
            );
            upgrade(false);
            return;
          } else if (line.startsWith("AUTH"))
            reply(options.fail === "auth" ? "535 do-not-repeat\r\n" : "235 ok\r\n");
          else if (line.startsWith("MAIL FROM") && options.fail === "sender")
            reply("550 do-not-repeat\r\n");
          else if (line === "DATA") {
            data = "";
            if (!options.holdData) reply("354 ready\r\n");
          } else if (line === "QUIT") stream.end("221 bye\r\n");
          else reply("250 ok\r\n");
        }
      }
      stream.on("data", read);
    }
    if (options.tls === "tls") upgrade(true);
    else listen(socket, true);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP port");
  return {
    port: address.port,
    messages,
    commands,
    get open() {
      return sockets.size;
    },
    get flooded() {
      return flooded;
    },
    get connections() {
      return connections;
    },
    close() {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}
