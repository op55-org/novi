import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { smtpServer } from "./smtp.ts";

const root = resolve("../../tmp");
mkdirSync(root, { recursive: true });
const inbox = mkdtempSync(join(root, "inbox-"));
let count = 0;
const relay = await smtpServer({
  port: Number(process.env.NOVI_TEST_SMTP_PORT) || 0,
  received(mail) {
    writeFileSync(join(inbox, String(++count)), mail, { mode: 0o600 });
  },
});
console.log(`export SMTP_PORT=${relay.port}\nexport SMTP_INBOX=${inbox}\nready`);
process.once("SIGTERM", () => {
  relay.close();
  rmSync(inbox, { recursive: true, force: true });
});
