/** An AWS region's name, as AWS writes them (`eu-west-1`, `us-gov-west-1`, `eusc-de-east-1`). */
export const REGION = /^[a-z]{2,4}(-[a-z]+)+-\d{1,2}$/;

/**
 * The partitions whose endpoints Novi knows, with the regions of each as
 * the SDK's partition table writes them (`@aws-sdk/core`, `partitions`):
 * AWS's commercial regions and GovCloud under `amazonaws.com`, China's
 * under `amazonaws.com.cn`. Others (the ISO partitions, the European
 * Sovereign Cloud) are reached by an endpoint the administrator sets.
 */
const PARTITIONS: readonly { regions: RegExp; domain: string }[] = [
  { regions: /^(us|eu|ap|sa|ca|me|af|il|mx)-\w+-\d+$/, domain: "amazonaws.com" },
  { regions: /^us-gov-\w+-\d+$/, domain: "amazonaws.com" },
  { regions: /^cn-\w+-\d+$/, domain: "amazonaws.com.cn" },
];

/** The domain AWS's endpoints of a region are under; null for a partition Novi does not know. */
export const domainOf = (region: string): string | null =>
  PARTITIONS.find((partition) => partition.regions.test(region))?.domain ?? null;
