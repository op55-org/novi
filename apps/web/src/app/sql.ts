import { datasourceRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { apiQuery } from "../api/index.ts";

/**
 * Whether the person may write SQL on at least one data source, as the
 * list of data sources the server gives them says: "New" offers a SQL
 * query only then. False until the list is read.
 */
export function useCanWriteSql(): boolean {
  const list = useQuery(apiQuery(datasourceRoutes.list));
  return list.data?.datasources.some((source) => source.access.canWriteNative) ?? false;
}
