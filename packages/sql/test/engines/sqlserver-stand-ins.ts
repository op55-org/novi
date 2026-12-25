import type { ParamKind, SqlParam } from "../../src/index.ts";

/**
 * Stand-ins that let the SQL Server dialect's statements run on PostgreSQL
 * (PGlite), so the compiler's suites check the dialect's logic: zones,
 * buckets, missing values, rounding, matching, and the shape of its
 * statements. They check that logic, not SQL Server: `onPostgres` writes
 * T-SQL's syntax as PostgreSQL's, and each function does what Microsoft's
 * documentation says SQL Server's does, for the arguments the dialect gives
 * it, and nothing more. Run the suites against a server
 * (`NOVI_TEST_SQLSERVER_URL`) to check SQL Server itself.
 *
 * | Stand-in | SQL Server's (https://learn.microsoft.com/en-us/sql/t-sql/…) |
 * | --- | --- |
 * | `SELECT TOP (n)`, as `LIMIT n` | queries/top-transact-sql |
 * | `CROSS APPLY (…)`, as `CROSS JOIN LATERAL (…)` | queries/from-transact-sql |
 * | `ASC`, `DESC` with missing values lowest | queries/select-order-by-clause-transact-sql |
 * | `LIKE` with `[…]` sets | language-elements/like-transact-sql |
 * | `CAST(x AS int)`, which cuts, and of a `float` as a decimal of 17 digits | functions/cast-and-convert-transact-sql |
 * | `TRY_CAST`, `TRY_CONVERT` (styles 126), `CONVERT` (styles 2, 23, 121) | the same |
 * | `DATEADD`, which fails past years 1 to 9999 | functions/dateadd-transact-sql |
 * | `DATEDIFF`, which fails past 32 bits, and `DATEDIFF_BIG`: boundaries crossed | functions/datediff-transact-sql |
 * | `DATEPART`, `YEAR` | functions/datepart-transact-sql |
 * | `SWITCHOFFSET(x, 0)` | functions/switchoffset-transact-sql |
 * | `PATINDEX` of a constant pattern found anywhere | functions/patindex-transact-sql |
 * | `LEN`, without trailing blanks; `DATALENGTH` of UTF-16 | functions/len-transact-sql, functions/datalength-transact-sql |
 * | `+` of text | language-elements/string-concatenation-transact-sql |
 * | `ROUND` of a `float` | functions/round-transact-sql |
 * | `AVG`, a total and a count; a product or a quotient below 2.23E-308, as zero | functions/avg-transact-sql, data-types/float-and-real-transact-sql |
 *
 * What the stand-ins cannot show, and only a server can: which collation a
 * comparison is made under, and that it leaves out trailing blanks; the
 * precision and scale of a decimal result; a `CASE` or a subquery nested
 * too deeply; three-hundredths of a second; what its planner does.
 */

/** The functions `onPostgres` names. */
export const STAND_INS = `
-- Its operators are looked for here before PostgreSQL's own.
CREATE SCHEMA tsql;
SET search_path = tsql, pg_catalog, public;

-- A product or a quotient nearer zero than the smallest number a float holds is zero.
CREATE FUNCTION tsql_near_zero(a double precision, b double precision, power double precision, product boolean)
RETURNS double precision LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN power < -1000 THEN 0
    WHEN abs(held) < 2::double precision ^ (-522) THEN 0
    ELSE held OPERATOR(pg_catalog.*) (2::double precision ^ (-500))
  END
  FROM (SELECT CASE WHEN power < -1000 THEN 0
    WHEN NOT product THEN a OPERATOR(pg_catalog.*) (2::double precision ^ 500) OPERATOR(pg_catalog./) b
    WHEN abs(a) < abs(b) THEN a OPERATOR(pg_catalog.*) (2::double precision ^ 500) OPERATOR(pg_catalog.*) b
    ELSE b OPERATOR(pg_catalog.*) (2::double precision ^ 500) OPERATOR(pg_catalog.*) a END AS held) AS scaled $$;
CREATE FUNCTION tsql_product(a double precision, b double precision) RETURNS double precision
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN a = 0 OR b = 0 THEN 0
    WHEN ln(abs(a)) + ln(abs(b)) < -700 THEN tsql_near_zero(a, b, ln(abs(a)) + ln(abs(b)), true)
    ELSE a OPERATOR(pg_catalog.*) b END $$;
CREATE FUNCTION tsql_quotient(a double precision, b double precision) RETURNS double precision
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE WHEN a = 0 OR b = 0 THEN a OPERATOR(pg_catalog./) b
    WHEN ln(abs(a)) - ln(abs(b)) < -700 THEN tsql_near_zero(a, b, ln(abs(a)) - ln(abs(b)), false)
    ELSE a OPERATOR(pg_catalog./) b END $$;
CREATE OPERATOR * (LEFTARG = double precision, RIGHTARG = double precision, FUNCTION = tsql_product);
CREATE OPERATOR / (LEFTARG = double precision, RIGHTARG = double precision, FUNCTION = tsql_quotient);

CREATE FUNCTION tsql_joined(text, text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT $1 || $2 $$;
CREATE OPERATOR + (LEFTARG = text, RIGHTARG = text, FUNCTION = tsql_joined);

CREATE FUNCTION tsql_pattern(pattern text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  result text := '^';
  i integer := 1;
  c text;
  stop integer;
BEGIN
  WHILE i <= length(pattern) LOOP
    c := substr(pattern, i, 1);
    IF c = '!' THEN
      i := i + 1;
      result := result || regexp_replace(substr(pattern, i, 1), '([^[:alnum:]])', '\\\\\\1');
    ELSIF c = '%' THEN result := result || '.*';
    ELSIF c = '_' THEN result := result || '.';
    ELSIF c = '[' THEN
      stop := i + strpos(substr(pattern, i), ']') - 1;
      result := result || substr(pattern, i, stop - i + 1);
      i := stop;
    ELSE result := result || regexp_replace(c, '([^[:alnum:]])', '\\\\\\1');
    END IF;
    i := i + 1;
  END LOOP;
  RETURN result || '$';
END $$;
CREATE FUNCTION tsql_like(text, text) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $$ SELECT ($1 COLLATE "C") ~ tsql_pattern($2) $$;
CREATE OPERATOR ~% (LEFTARG = text, RIGHTARG = text, FUNCTION = tsql_like);

CREATE FUNCTION tsql_whole(numeric) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT trunc($1)::bigint $$;
CREATE FUNCTION tsql_whole(double precision) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT trunc($1)::bigint $$;
CREATE FUNCTION tsql_whole(bigint) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT $1 $$;
CREATE FUNCTION tsql_whole(integer) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT $1::bigint $$;
CREATE FUNCTION tsql_whole(smallint) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT $1::bigint $$;
CREATE FUNCTION tsql_whole(bytea) RETURNS bigint LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE length($1)
    WHEN 0 THEN 0
    WHEN 1 THEN get_byte($1, 0)::bigint
    WHEN 2 THEN get_byte($1, 0)::bigint * 256 + get_byte($1, 1)
    WHEN 3 THEN (get_byte($1, 0)::bigint * 256 + get_byte($1, 1)) * 256 + get_byte($1, 2)
    WHEN 4 THEN ((get_byte($1, 0)::bigint * 256 + get_byte($1, 1)) * 256 + get_byte($1, 2)) * 256 + get_byte($1, 3)
    WHEN 5 THEN (((get_byte($1, 0)::bigint * 256 + get_byte($1, 1)) * 256 + get_byte($1, 2)) * 256 + get_byte($1, 3)) * 256 + get_byte($1, 4)
  END $$;
CREATE FUNCTION tsql_whole(text) RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT $1::bigint $$;

CREATE FUNCTION tsql_digits(double precision) RETURNS numeric
  LANGUAGE sql IMMUTABLE AS $$ SELECT to_char($1, '9.9999999999999999EEEE')::numeric $$;
CREATE FUNCTION tsql_digits(numeric) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$ SELECT $1 $$;
CREATE FUNCTION tsql_digits(bigint) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$ SELECT $1::numeric $$;
CREATE FUNCTION tsql_digits(integer) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$ SELECT $1::numeric $$;
CREATE FUNCTION tsql_digits(smallint) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$ SELECT $1::numeric $$;
CREATE FUNCTION tsql_digits(text) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$ SELECT $1::numeric $$;

CREATE FUNCTION tsql_dateadd(part text, n bigint, t timestamp) RETURNS timestamp LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE result timestamp;
BEGIN
  IF n < -2147483648 OR n > 2147483647 THEN
    RAISE 'Arithmetic overflow error converting expression to data type int.' USING ERRCODE = '22003';
  END IF;
  result := CASE part
    WHEN 'microsecond' THEN t + n * interval '1 microsecond'
    WHEN 'millisecond' THEN t + n * interval '1 millisecond'
    WHEN 'second' THEN t + n * interval '1 second'
    WHEN 'minute' THEN t + n * interval '1 minute'
    WHEN 'hour' THEN t + n * interval '1 hour'
    WHEN 'day' THEN t + n * interval '1 day'
    WHEN 'month' THEN t + make_interval(months => n::integer)
    WHEN 'quarter' THEN t + make_interval(months => 3 * n::integer)
    WHEN 'year' THEN t + make_interval(years => n::integer)
  END;
  IF result IS NULL THEN RAISE 'The stand-in for DATEADD has no %.', part; END IF;
  IF result < timestamp '0001-01-01' OR result >= timestamp '10000-01-01' THEN
    RAISE 'Adding a value to a ''datetime2'' column caused an overflow.' USING ERRCODE = '22008';
  END IF;
  RETURN result;
END $$;

CREATE FUNCTION tsql_datediff_big(part text, a timestamp, b timestamp) RETURNS bigint LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE part
    WHEN 'microsecond' THEN round((extract(epoch FROM b) - extract(epoch FROM a)) * 1000000)
    WHEN 'millisecond' THEN floor(extract(epoch FROM b) * 1000) - floor(extract(epoch FROM a) * 1000)
    WHEN 'second' THEN floor(extract(epoch FROM b)) - floor(extract(epoch FROM a))
    WHEN 'minute' THEN floor(extract(epoch FROM b) / 60) - floor(extract(epoch FROM a) / 60)
    WHEN 'hour' THEN floor(extract(epoch FROM b) / 3600) - floor(extract(epoch FROM a) / 3600)
    WHEN 'day' THEN b::date - a::date
    WHEN 'month' THEN (extract(year FROM b) - extract(year FROM a)) * 12 + extract(month FROM b) - extract(month FROM a)
    WHEN 'quarter' THEN (extract(year FROM b) - extract(year FROM a)) * 4 + extract(quarter FROM b) - extract(quarter FROM a)
    WHEN 'year' THEN extract(year FROM b) - extract(year FROM a)
  END::bigint $$;
CREATE FUNCTION tsql_datediff(part text, a timestamp, b timestamp) RETURNS integer
  LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT tsql_datediff_big(part, a, b)::integer $$;

CREATE FUNCTION tsql_datepart(part text, t timestamp) RETURNS integer LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT floor(CASE part
    WHEN 'year' THEN extract(year FROM t)
    WHEN 'quarter' THEN extract(quarter FROM t)
    WHEN 'month' THEN extract(month FROM t)
    WHEN 'day' THEN extract(day FROM t)
    WHEN 'hour' THEN extract(hour FROM t)
    WHEN 'minute' THEN extract(minute FROM t)
    WHEN 'second' THEN extract(second FROM t)
    WHEN 'dayofyear' THEN extract(doy FROM t)
  END)::integer $$;

CREATE FUNCTION tsql_now() RETURNS timestamp LANGUAGE sql STABLE AS $$ SELECT now() AT TIME ZONE 'UTC' $$;

CREATE FUNCTION tsql_len(text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT length(rtrim($1, ' ')) $$;
CREATE FUNCTION tsql_datalength(text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT 2 * (length($1) + length(regexp_replace($1, '[^\\U00010000-\\U0010FFFF]', '', 'g'))) $$;
CREATE FUNCTION tsql_substring(text, bigint, bigint) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT substr($1, $2::integer, $3::integer) $$;
CREATE FUNCTION tsql_substring(bytea, bigint, bigint) RETURNS bytea
  LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT substr($1, $2::integer, $3::integer) $$;
CREATE FUNCTION tsql_stuff(text, integer, integer, text) RETURNS text
  LANGUAGE sql IMMUTABLE AS $$ SELECT overlay($1 PLACING $4 FROM $2 FOR $3) $$;

CREATE FUNCTION tsql_try_float(text) RETURNS double precision LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN RETURN $1::double precision; EXCEPTION WHEN OTHERS THEN RETURN NULL; END $$;
CREATE FUNCTION tsql_try_int(text) RETURNS integer LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN RETURN $1::integer; EXCEPTION WHEN OTHERS THEN RETURN NULL; END $$;
CREATE FUNCTION tsql_try_uuid(text) RETURNS uuid LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN RETURN $1::uuid; EXCEPTION WHEN OTHERS THEN RETURN NULL; END $$;
CREATE FUNCTION tsql_try_local(text) RETURNS timestamp LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF $1 !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}$' OR $1 LIKE '0000%' THEN RETURN NULL; END IF;
  RETURN $1::timestamp(3);
EXCEPTION WHEN OTHERS THEN RETURN NULL; END $$;
CREATE FUNCTION tsql_try_instant(text) RETURNS timestamptz LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE result timestamptz;
BEGIN
  IF $1 !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}[-+](0[0-9]:[0-5][0-9]|1[0-3]:[0-5][0-9]|14:00)$' OR $1 LIKE '0000%' THEN RETURN NULL; END IF;
  result := $1::timestamptz(3);
  IF result < timestamptz '0001-01-01T00:00Z' OR result >= timestamptz '10000-01-01T00:00Z' THEN RETURN NULL; END IF;
  RETURN result;
EXCEPTION WHEN OTHERS THEN RETURN NULL; END $$;

CREATE FUNCTION tsql_text(timestamp, integer) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE $2 WHEN 23 THEN to_char($1, 'YYYY-MM-DD') WHEN 121 THEN to_char($1, 'YYYY-MM-DD HH24:MI:SS.US') || '0' END $$;
CREATE FUNCTION tsql_text(double precision, integer) RETURNS text
  LANGUAGE sql IMMUTABLE AS $$ SELECT trim(to_char($1, '9.999999999999999EEEE')) $$;

CREATE FUNCTION tsql_round(numeric, integer) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$ SELECT round($1, $2) $$;
CREATE FUNCTION tsql_round(numeric, bigint) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$ SELECT round($1, $2::integer) $$;
CREATE FUNCTION tsql_round(double precision, integer) RETURNS double precision
  LANGUAGE sql IMMUTABLE AS $$ SELECT round($1::text::numeric, $2)::double precision $$;
`;

/** A type as PostgreSQL names the nearest it has. */
export function pgType(type: string): string {
  const name = type
    .trim()
    .toLowerCase()
    .replace(/\s+collate\s+\w+$/, "")
    .replace(/\s+/g, "");
  const found = /^([a-z0-9_]+)(?:\(([^)]*)\))?$/.exec(name);
  if (found === null) return type;
  const [, base = "", size] = found;
  const seconds = Math.min(6, Number(size ?? 7));
  switch (base) {
    case "nvarchar":
    case "varchar":
      return size === undefined || size === "max" ? "text" : `varchar(${size})`;
    case "nchar":
    case "char":
      return `character(${size ?? 1})`;
    case "ntext":
      return "text";
    case "float":
      return "double precision";
    case "tinyint":
    case "bit":
      return "smallint";
    case "money":
      return "numeric(19,4)";
    case "smallmoney":
      return "numeric(10,4)";
    case "uniqueidentifier":
      return "uuid";
    case "varbinary":
      return "bytea";
    case "datetime2":
      return `timestamp(${seconds})`;
    case "datetime":
      return "timestamp(3)";
    case "smalldatetime":
      return "timestamp(0)";
    case "datetimeoffset":
      return `timestamptz(${seconds})`;
    default:
      return size === undefined ? base : `${base}(${size})`;
  }
}

/** A word, a string, a name, a sign, or what a pair of parentheses holds. */
type Node =
  | { kind: "word" | "string" | "name" | "other" | "param"; text: string }
  | { kind: "group"; nodes: Node[] };

function parse(text: string): Node[] {
  const token =
    /--[^\n]*|\/\*[\s\S]*?\*\/|(N?'(?:[^']|'')*')|(\[(?:[^\]]|\]\])*\])|("(?:[^"]|"")*")|(@p\d+)|([A-Za-z_][\w$]*)|(\d+(?:\.\d*)?(?:[eE][-+]?\d+)?|\.\d+)|(<=|>=|<>|!=)|([()])|(\s+)|([\s\S])/gy;
  const root: Node[] = [];
  const stack: Node[][] = [root];
  for (let match = token.exec(text); match !== null; match = token.exec(text)) {
    const top = stack[stack.length - 1] as Node[];
    const [all, string, bracket, quoted, param, word, , , paren, space] = match;
    if (all.startsWith("--") || all.startsWith("/*")) continue;
    if (string !== undefined) top.push({ kind: "string", text: string });
    else if (bracket !== undefined) {
      const name = bracket.slice(1, -1).replaceAll("]]", "]").replaceAll('"', '""');
      top.push({ kind: "name", text: `"${name}"` });
    } else if (quoted !== undefined) top.push({ kind: "name", text: quoted });
    else if (param !== undefined) top.push({ kind: "param", text: param });
    else if (word !== undefined) top.push({ kind: "word", text: word });
    else if (paren === "(") {
      const group: Node = { kind: "group", nodes: [] };
      top.push(group);
      stack.push(group.nodes);
    } else if (paren === ")") stack.pop();
    else top.push({ kind: "other", text: space !== undefined ? " " : all });
  }
  return root;
}

const isWord = (node: Node | undefined, ...words: string[]): boolean =>
  node?.kind === "word" && words.includes(node.text.toUpperCase());

/** Functions whose first argument is a word naming a part of a date. */
const PARTED: Record<string, string> = {
  DATEADD: "tsql_dateadd",
  DATEDIFF: "tsql_datediff",
  DATEDIFF_BIG: "tsql_datediff_big",
  DATEPART: "tsql_datepart",
};
/** Functions that go by another name. */
const RENAMED: Record<string, string> = {
  COUNT_BIG: "COUNT",
  LEN: "tsql_len",
  DATALENGTH: "tsql_datalength",
  SUBSTRING: "tsql_substring",
  STUFF: "tsql_stuff",
  ROUND: "tsql_round",
  SYSUTCDATETIME: "tsql_now",
  NCHAR: "chr",
  LOG: "ln",
  LOG10: "log",
};
const TRIED: Record<string, string> = {
  float: "tsql_try_float",
  uniqueidentifier: "tsql_try_uuid",
  int: "tsql_try_int",
};

/** `nodes` cut at each comma of their own. */
function split(nodes: readonly Node[]): Node[][] {
  const parts: Node[][] = [[]];
  for (const node of nodes) {
    if (node.kind === "other" && node.text === ",") parts.push([]);
    else (parts[parts.length - 1] as Node[]).push(node);
  }
  return parts;
}

/** A pattern of `LIKE` as a regular expression, as `tsql_pattern` writes one. */
function regex(pattern: string): string {
  let result = "^";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] as string;
    if (char === "!") result += `[${pattern[++i]}]`;
    else if (char === "%") result += ".*";
    else if (char === "_") result += ".";
    else if (char === "[") {
      const stop = pattern.indexOf("]", i);
      result += pattern.slice(i, stop + 1);
      i = stop;
    } else result += /\w/.test(char) ? char : `[${char}]`;
  }
  return `${result}$`;
}

/** What a statement binds: its values, and their kinds where they are known. */
interface Bound {
  values: readonly SqlParam[];
  kinds: readonly ParamKind[];
}

/** What `onPostgres` writes for a bound value, by its place. */
const bound = (text: string, { values, kinds }: Bound): string => {
  const index = Number(text.slice(2));
  const value = values[index - 1];
  // A table of a zone's, whose bytes the driver binds.
  if (kinds[index - 1] === "zone") return `decode(CAST($${index} AS text), 'hex')`;
  const type =
    typeof value === "string" || value === null || value === undefined
      ? "text"
      : typeof value === "boolean"
        ? "smallint"
        : !Number.isInteger(value) || !Number.isSafeInteger(value)
          ? "double precision"
          : Math.abs(value) < 2 ** 31
            ? "integer"
            : "bigint";
  return `CAST($${index} AS ${type})`;
};

function cast(group: readonly Node[], values: Bound, tried: boolean): string {
  const as = group.findLastIndex((node) => isWord(node, "AS"));
  const value = group.slice(0, as);
  const type = write(group.slice(as + 1), values)
    .trim()
    .toLowerCase();
  const written = write(value, values).trim();
  if (tried) return `${TRIED[type]}(${written})`;
  if (written.toUpperCase() === "NULL") return `CAST(NULL AS ${pgType(type)})`;
  if (type === "int") return `CAST(tsql_whole(${written}) AS integer)`;
  if (type === "bigint") return `tsql_whole(${written})`;
  if (/^(decimal|numeric)/.test(type)) return `CAST(tsql_digits(${written}) AS ${pgType(type)})`;
  return `CAST(${written} AS ${pgType(type)})`;
}

function convert(group: readonly Node[], values: Bound, tried: boolean): string {
  const [type = [], value = [], style = []] = split(group);
  const name = write(type, values).trim().toLowerCase();
  const written = write(value, values).trim();
  if (!tried) return `tsql_text(${written}, ${write(style, values).trim()})`;
  return `${name.startsWith("datetimeoffset") ? "tsql_try_instant" : "tsql_try_local"}(${written})`;
}

function write(nodes: readonly Node[], values: Bound): string {
  let out = "";
  let limit = "";
  /** The place of the next node after `from` that is not space. */
  const after = (from: number): number => {
    let index = from + 1;
    while (nodes[index]?.kind === "other" && (nodes[index] as { text: string }).text === " ")
      index += 1;
    return index;
  };
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i] as Node;
    if (node.kind === "group") {
      out += `(${write(node.nodes, values)})`;
      continue;
    }
    if (node.kind === "param") {
      out += bound(node.text, values);
      continue;
    }
    if (node.kind === "string") {
      out += node.text.startsWith("N") ? `CAST(${node.text.slice(1)} AS text)` : node.text;
      continue;
    }
    if (node.kind !== "word") {
      out += node.text;
      continue;
    }
    const word = node.text.toUpperCase();
    const next = after(i);
    const following = nodes[next];
    if (word === "TOP" && following?.kind === "group") {
      limit = `\nLIMIT ${write(following.nodes, values)}`;
      i = next;
    } else if (word === "CROSS" && isWord(following, "APPLY")) {
      out += "CROSS JOIN LATERAL";
      i = next;
    } else if (word === "UNION") {
      out += `${limit} UNION`;
      limit = "";
    } else if (word === "ASC") out += "ASC NULLS FIRST";
    else if (word === "DESC") out += "DESC NULLS LAST";
    else if (word === "COLLATE") {
      out += 'COLLATE "C"';
      i = next;
    } else if (word === "ESCAPE") i = next;
    else if (word === "LIKE" || (word === "NOT" && isWord(following, "LIKE"))) {
      const not = word === "NOT";
      const at = after(not ? next : i);
      const pattern = nodes[at];
      if (pattern?.kind === "string") {
        const text = pattern.text.replace(/^N/, "").slice(1, -1);
        out += `${not ? "!~" : "~"} '${regex(text)}'`;
        i = at;
      } else if (not) throw new Error("The stand-in reads NOT LIKE of a constant pattern only.");
      else out += "~%";
    } else if (following?.kind !== "group") out += node.text;
    else if (word === "CAST" || word === "TRY_CAST") {
      out += cast(following.nodes, values, word === "TRY_CAST");
      i = next;
    } else if (word === "CONVERT" || word === "TRY_CONVERT") {
      out += convert(following.nodes, values, word === "TRY_CONVERT");
      i = next;
    } else if (Object.hasOwn(PARTED, word)) {
      const [part = [], ...rest] = split(following.nodes);
      const args = rest.map((each) => write(each, values).trim());
      out += `${PARTED[word]}('${write(part, values).trim().toLowerCase()}', ${args.join(", ")})`;
      i = next;
    } else if (word === "PATINDEX") {
      // Of a constant pattern found anywhere, `%…%`.
      const [[pattern] = [], text = []] = split(following.nodes);
      const own = regex((pattern as { text: string }).text.replace(/^N?'%|%'$/g, "")).slice(1, -1);
      out += `regexp_instr(${write(text, values).trim()}, '${own}')`;
      i = next;
    } else if (word === "AVG") {
      // PostgreSQL's keeps the squares of its values too, which may leave a double's range.
      const value = write(following.nodes, values);
      out += `(SUM(${value}) / NULLIF(COUNT(${value}), 0))`;
      i = next;
    } else if (word === "YEAR") {
      out += `tsql_datepart('year', ${write(following.nodes, values)})`;
      i = next;
    } else if (word === "SWITCHOFFSET") {
      out += `(${write(split(following.nodes)[0] as Node[], values)})`;
      i = next;
    } else out += Object.hasOwn(RENAMED, word) ? RENAMED[word] : node.text;
  }
  return out + limit;
}

/** A SQL Server statement as PostgreSQL runs it with `STAND_INS`, its values bound in their order. */
export function onPostgres(
  text: string,
  values: readonly SqlParam[],
  kinds: readonly ParamKind[] = [],
): { text: string; values: SqlParam[] } {
  const all: Bound = { values, kinds };
  let nodes = parse(text);
  if (isWord(nodes[0], "CREATE") && nodes.some((node) => isWord(node, "TABLE"))) {
    // Each column's name, and the rest of its declaration with its type.
    nodes = nodes.map((node) =>
      node.kind !== "group"
        ? node
        : {
            kind: "group",
            nodes: split(node.nodes).flatMap((column, index): Node[] => {
              const [name, declared] = [column.find((each) => each.kind === "name"), column];
              const rest = write(declared.slice(declared.indexOf(name as Node) + 1), all).trim();
              const [, type = rest, constraint = ""] =
                /^(\w+(?:\s*\([^)]*\))?)\s*(.*)$/s.exec(rest) ?? [];
              const text = `${(name as { text: string }).text} ${pgType(type)} ${constraint}`;
              return [
                ...(index > 0 ? [{ kind: "other" as const, text: ", " }] : []),
                { kind: "other" as const, text },
              ];
            }),
          },
    );
  }
  return {
    text: write(nodes, all),
    values: values.map((value) => (typeof value === "boolean" ? Number(value) : value)),
  };
}
