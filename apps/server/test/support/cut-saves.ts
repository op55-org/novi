import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { amcheck } from "@electric-sql/pglite/contrib/amcheck";
import { sql } from "drizzle-orm";
import { startParams } from "../../src/db/buffers.ts";
import { rowsOf } from "../../src/db/database.ts";
import { waitingDisk } from "../../src/db/disk.ts";
import { embeddedDatabase } from "../../src/db/embedded.ts";
import { keepingStatements } from "../../src/db/kept-statements.ts";
import { type Files, type Recording, tarOf } from "./power-cut.ts";

/**
 * Work for an embedded database whose power is cut (`power-cut.ts`), and
 * what must hold of it afterwards. Each save writes its number and what all
 * the tables hold then, as a digest, in the transaction of its changes: so
 * a database says by itself whether it holds a save in part.
 */

/** Random numbers from 0 to 1, the same for the same seed. */
export function randomOf(seed: number): () => number {
  let state = Math.imul(seed, 2654435761) >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 2 ** 32;
  };
}

/** The least that PostgreSQL works this with. */
const BUFFERS = "512kB";

/** Makes in `folder` a database that `work` works with, of the files in `from`. */
export async function prepare(folder: string, from: Blob): Promise<void> {
  const client = await PGlite.create(folder, { loadDataDir: from });
  await client.exec(`
    create table saves (n int primary key, holds text not null);
    create table work_first (id serial primary key, k int, word text);
    create index on work_first (k, word);
    create function holds() returns text language plpgsql as $$
      declare name text; one text; every text := '';
      begin
        for name in select relname from pg_class
          where relname like 'work\\_%' and relkind = 'r' order by 1
        loop
          execute format('select md5(string_agg(t::text, '';'' order by t::text)) from %I t', name)
            into one;
          every := every || name || coalesce(one, '-');
        end loop;
        return md5(every);
      end $$;
    insert into saves values (0, holds());`);
  await client.close();
  // PostgreSQL's two templates, half of the files: nothing reads them.
  for (const template of ["1", "4"]) {
    for (const file of await readdir(join(folder, "base", template))) {
      if (file !== "PG_VERSION") await rm(join(folder, "base", template, file));
    }
  }
}

/** One change of the tables, as statements. */
function change(random: () => number): string {
  const some = (most: number) => 1 + Math.floor(random() * most);
  const word = `repeat(md5((n * ${some(1e6)})::text), ${some(8) ** 2})`;
  const kind = random();
  if (kind < 0.35) {
    return `insert into work_first (k, word)
      select n % 7, ${word} from generate_series(1, ${some(60)}) n`;
  }
  if (kind < 0.5)
    return `update work_first set k = k + 1, word = word || 'x' where id % 5 = ${some(5) - 1}`;
  if (kind < 0.65)
    return `delete from work_first where id > (select max(id) - ${some(200)} from work_first)`;
  if (kind < 0.8) {
    const table = `work_${some(3)}`;
    return `create table if not exists ${table} (n int primary key, word text);
      insert into ${table} select n, ${word} from generate_series(1, ${some(40)}) n on conflict do nothing`;
  }
  if (kind < 0.95) return `drop table if exists work_${some(3)}`;
  return "truncate work_first";
}

/** What the engine does on its own, or an administrator, and changes nothing one would read. */
const UPKEEP = [
  "checkpoint",
  "vacuum work_first",
  "vacuum",
  "select pg_switch_wal()",
  "reindex table work_first",
  "analyze",
];

/**
 * Saves `saves` times in the database in `folder`, several at once, and
 * notes in `recording` each save as it is answered: by its own answer, or
 * by one that read it. Then closes the database, unless `leave`.
 */
export async function work(
  folder: string,
  recording: Recording,
  { saves, random, leave = false }: { saves: number; random: () => number; leave?: boolean },
): Promise<void> {
  const disk = waitingDisk(folder, {
    onFailure: (error) => {
      throw error;
    },
  });
  // As a server opens it, but for its room in memory: with so little, it writes and reads its
  // tables' files all the time, as one much larger does.
  const params = [
    ...(await startParams(folder)),
    ...["-c", `shared_buffers=${BUFFERS}`],
    ...disk.startParams,
  ];
  const client = await PGlite.create({ ...disk.options, startParams: params });
  await disk.check(client);
  const { db, close } = embeddedDatabase(await keepingStatements(client, { saved: disk.saved }));
  const last = async () => {
    const [row] = rowsOf(await db.execute(sql`select max(n) as n from saves`));
    return Number(row?.n);
  };
  const begun = await last();
  recording.note(String(begun));
  let asked: Promise<void>[] = [];
  for (let n = begun + 1; n <= begun + saves; n++) {
    const changes = Array.from({ length: 1 + Math.floor(random() * 3) }, () => change(random));
    const rollsBack = random() < 0.15;
    asked.push(
      db
        .transaction(async (tx) => {
          if (rollsBack) {
            await tx
              .transaction(async (nested) => {
                for (const each of change(random).split(";")) await nested.execute(sql.raw(each));
                nested.rollback();
              })
              .catch(() => {});
          }
          for (const each of changes.join(";").split(";")) await tx.execute(sql.raw(each));
          await tx.execute(sql`insert into saves values (${n}, holds())`);
        })
        .then(() => recording.note(String(n))),
    );
    if (random() < 0.3) asked.push(last().then((read) => recording.note(String(read))));
    if (random() < 0.4) {
      const upkeep = UPKEEP[Math.floor(random() * UPKEEP.length)] ?? "analyze";
      asked.push(db.execute(sql.raw(upkeep)).then(() => {}));
    }
    if (random() < 0.4) {
      await Promise.all(asked);
      asked = [];
    }
  }
  await Promise.all(asked);
  if (!leave) await close();
}

/** Fails unless the database that a cut left as `files` holds each save up to one, at least `answered`, and works. */
export async function mustHold(files: Files, answered: number): Promise<number> {
  // As Novi opens it (`waitingDisk`).
  files.delete("postmaster.pid");
  const client = await PGlite.create({ loadDataDir: tarOf(files), extensions: { amcheck } });
  try {
    const rows = async <T>(text: string) => (await client.query<T>(text)).rows;
    const saves = await rows<{ n: number; holds: string }>("select * from saves order by n");
    const last = saves.at(-1);
    if (!last || last.n < answered)
      throw new Error(`${answered} was answered, ${last?.n} is there`);
    if (saves.some(({ n }, index) => n !== index)) throw new Error("a save is missing");
    const [now] = await rows<{ holds: string }>("select holds()");
    if (now?.holds !== last.holds) throw new Error(`save ${last.n} is there in part`);
    await client.exec(`
      create extension amcheck;
      select bt_index_check(c.oid, true) from pg_class c join pg_am a on a.oid = c.relam
        where a.amname = 'btree' and c.relkind = 'i';`);
    const damaged = await rows(`select c.relname, v.* from pg_class c, verify_heapam(c.oid) v
      where c.relkind in ('r', 't', 'm')`);
    // What an index still leads to is there, if only as a row that was removed.
    await client.exec(`
      set enable_seqscan = off; set enable_bitmapscan = off; set enable_sort = off;
      select count(word) from (select * from work_first order by id) t;
      select count(id) from (select * from work_first order by k, word) t;`);
    if (damaged.length > 0) throw new Error(`damaged: ${JSON.stringify(damaged.slice(0, 3))}`);
    await client.exec(`
      insert into work_first (k, word) values (1, 'next');
      create table work_next as select * from work_first;
      drop table work_next;
      checkpoint;`);
    return last.n;
  } finally {
    await client.close();
  }
}
