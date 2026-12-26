import { buildCombinedWorld } from "./combined-world.ts";

/**
 * Two SQLite and two DuckDB sources holding the same keys: clean ones, times
 * stored in several ways, and texts whose bytes a reader would change.
 */
export const transferWorld = () =>
  buildCombinedWorld({
    cacheTtlSeconds: 300,
    shopSql: `
 CREATE TABLE clean(id INTEGER PRIMARY KEY,k TEXT,email TEXT,uid TEXT,label TEXT) STRICT;
 INSERT INTO clean VALUES(1,'GB','alice@demo.example','f9e87800-683f-4b28-9733-87d5685255aa','exact');
 CREATE TABLE times(id INTEGER PRIMARY KEY,s BIGINT,ms INTEGER,utc DATETIME,rolled DATETIME,wall DATETIME,ts TIMESTAMP,d DATE,iso TEXT,label TEXT);
 INSERT INTO times VALUES(1,1704067200,1704067200000,'2024-01-01T00:00:00.123Z','2024-01-01T00:00:00.1237Z',1704067200123,1704067200123,1704067200123,'2024-01-01T00:00:00.123Z','exact');
 CREATE TABLE facts(id INTEGER PRIMARY KEY,flag BOOLEAN,d DATE,n BIGINT,label TEXT);
 INSERT INTO facts VALUES(1,1,'2026-01-02',9007199254740993,'yes'),(2,0,'2026-01-03',2,'no');
 CREATE TABLE bad(id INTEGER PRIMARY KEY,k TEXT,nul TEXT,good TEXT,label TEXT);
 CREATE TABLE other(id INTEGER PRIMARY KEY,k TEXT,nul TEXT,good TEXT,label TEXT);
 INSERT INTO bad VALUES (1,CAST(x'ff' AS TEXT),CAST(x'610062' AS TEXT),'GB','wrong');
 INSERT INTO other VALUES (1,CAST(x'fe' AS TEXT),CAST(x'610063' AS TEXT),'GB','right');`,
    ledgerSql:
      "CREATE TABLE clean(id INTEGER,k VARCHAR,email VARCHAR,uid VARCHAR,d DATE,flag BOOLEAN,n BIGINT,label VARCHAR); INSERT INTO clean VALUES(1,'GB','alice@demo.example','f9e87800-683f-4b28-9733-87d5685255aa','2026-01-02',true,9007199254740993,'exact'); CREATE TABLE codes AS SELECT 1 AS id,'a'||chr(0)||'b' AS k, 'first' AS label UNION ALL SELECT 2,'a'||chr(0)||'c','second';",
  });
