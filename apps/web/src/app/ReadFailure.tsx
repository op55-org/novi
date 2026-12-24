import type { ReactNode } from "react";
import { isForbidden, isNotFound } from "../api/index.ts";
import { ErrorState } from "../ui/index.ts";

/** A read of the server's, as `useQuery` gives it. */
interface Read {
  error: unknown;
  isRefetching: boolean;
  refetch: () => unknown;
}

/**
 * What a page shows in place of what it could not read: that it is not for
 * this person (`noAccess`), that the thing does not exist (`missing`), or
 * what went wrong, with Retry, which does all the page's reads again.
 */
export function ReadFailure({
  reads,
  title,
  noAccess,
  missing,
  headingLevel,
}: {
  /** The page's reads: first the one that finds the thing itself, for `missing`. */
  reads: readonly [Read, ...Read[]];
  title: string;
  noAccess: ReactNode;
  missing?: ReactNode;
  headingLevel?: 1 | 2;
}) {
  const error = reads.find((read) => read.error)?.error;
  if (isForbidden(error)) return noAccess;
  if (missing !== undefined && isNotFound(reads[0].error)) return missing;
  return (
    <ErrorState
      title={title}
      error={error}
      onRetry={() => {
        for (const read of reads) read.refetch();
      }}
      retrying={reads.some((read) => read.isRefetching)}
      headingLevel={headingLevel}
    />
  );
}
