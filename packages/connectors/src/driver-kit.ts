/**
 * What a driver is built from, supported for drivers written outside this
 * package (`docs/extending.md`, "Adding a data source engine"): each keeps
 * the contract written beside it, and a change to one is a change to that
 * documented contract. The example engine (`test/example/`) is built from
 * the package's entry point alone, and `test/example.test.ts` holds it to
 * that.
 */

export {
  BATCH_BYTES,
  ByteMeter,
  batchBytes,
  binaryText,
  droppedRow,
  READ_SLACK,
  rowBytes,
  valueBytes,
} from "./batch-bytes.ts";
export {
  certificatesSetting,
  choiceSetting,
  integerSetting,
  requiredText,
  secretSetting,
  textSetting,
} from "./config.ts";
export { POSTGRES_WIRE } from "./drivers/postgres/driver.ts";
export {
  postgresBaseType,
  postgresTemporalStorage,
  postgresTypeName,
  postgresTypeParser,
} from "./drivers/postgres/types.ts";
export { type WireEngine, WirePool } from "./drivers/postgres/wire.ts";
export {
  readServerSettings,
  type ServerFormOptions,
  type ServerSettings,
  serverForm,
  tlsOptions,
} from "./drivers/server-settings.ts";
export {
  type DatabasePosition,
  databaseDetails,
  EngineFailure,
  EngineInterrupted,
  EngineRestarted,
  emptyStatement,
  errorField,
  invalidSetting,
  isExhausted,
  messageOf,
  multipleStatements,
  networkMessage,
  notReadOnly,
  numberOverflow,
  queryFailed,
  redact,
  resourcesExhausted,
  type StrayValue,
  strayValue,
  TLS_REFUSED,
  tlsMessage,
  unavailable,
} from "./errors.ts";
export { type Hosting, hostedDriver } from "./host/driver.ts";
export { serveDriver } from "./host/serve.ts";
export { HostGroup } from "./host/slots.ts";
export { type CheckedAgentOptions, checkedAgent } from "./http-agent.ts";
export { JsonRows, type JsonRowsOptions, UnreadableAnswer } from "./json-rows.ts";
export { Lines, NO_ROOM, TOO_LONG } from "./lines.ts";
export { timeOfKeys } from "./main-time.ts";
export { MESSAGE_BYTES, MessageHead, readMessage } from "./message.ts";
export { checkedSocket, connectChecked } from "./net.ts";
export { type PoolHooks, ResourcePool } from "./pool.ts";
export { type RunRoom, unboundedRoom } from "./room.ts";
export {
  type BatchSource,
  BatchStream,
  COMPLETE,
  CONFIRMED,
  cutBy,
  RunControl,
  runLabel,
  type StopReason,
  stoppedError,
  unconfirmed,
  untilStopped,
  waitedOut,
} from "./run-control.ts";
export {
  hasWord,
  type Lexed,
  leadingKeyword,
  lex,
  type Statement,
  type Token,
  type TokenKind,
} from "./sql-lexer.ts";
export { checkStatement, checkWholeText, type GateRules } from "./statement-gate.ts";
export { DEFAULT_STATEMENT_LIMIT } from "./types.ts";
