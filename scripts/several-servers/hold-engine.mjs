// Loaded only by the engine admission check. Hold replies after the real
// child has opened its cursor. Record operation numbers, never arguments.
import { channel } from "node:diagnostics_channel";
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { RunGate } from "../../apps/server/src/pipeline/limits.ts";
import { Channel } from "../../packages/connectors/src/host/channel.ts";

const file = process.env.NOVI_ENGINE_EVENTS;
if (file) {
  const note = (kind, pid = 0) => appendFileSync(file, `${kind} ${pid}\n`);
  channel("novi.engine.request").subscribe(({ entry, method, pid }) => {
    if (!entry.endsWith("/duckdb/engine.ts")) return;
    if (method === "run") calls++;
    if (["run", "stop"].includes(method)) note(method, pid);
  });
  const enter = RunGate.prototype.enter;
  RunGate.prototype.enter = async function (...args) {
    const place = await enter.apply(this, args);
    const back = place.giveBack;
    place.giveBack = () => {
      back();
      note("returned");
    };
    return place;
  };
  let calls = 0;
  const call = Channel.prototype.call;
  Channel.prototype.call = async function (method, ...args) {
    const before = calls;
    const reply = call.call(this, method, ...args);
    if (method !== "run" || before === calls) return reply;
    const hold = `${file}-hold-${calls}`;
    const opened = await reply;
    if (existsSync(hold)) note("held", before + 1);
    while (existsSync(hold)) await wait(5);
    return opened;
  };
}
