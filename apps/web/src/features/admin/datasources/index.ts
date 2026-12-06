/**
 * Administration of data sources: the list, adding one from the engines the
 * server offers, and one source's settings, sync, and removal.
 */
export { AdminDataPage, adminCrumb, DataNoAccess } from "./AdminDataPage.tsx";
export { DatasourcePage } from "./DatasourcePage.tsx";
export { DatasourcesPage } from "./DatasourcesPage.tsx";
export {
  datasourceQuery,
  datasourcesQuery,
  invalidateDatasources,
  isFollowing,
  isForbidden,
  isNotFound,
  isSyncing,
  tablesQuery,
  useSyncEnd,
} from "./data.ts";
export { NewDatasourcePage } from "./NewDatasourcePage.tsx";
export { SyncSummary, syncWords, tableWords } from "./SyncStatus.tsx";
