/**
 * The hosts Novi speaks to for BigQuery, as Google's reference gives them.
 * A signed request goes to the first and an account's token to the second,
 * so neither is taken from anywhere else: a key names an address for
 * tokens, and it is not read.
 */

/** Where a service account's signed request is exchanged for a token ("Using OAuth 2.0 for Server to Server Applications"). */
export const TOKEN_HOST = "oauth2.googleapis.com";
export const TOKEN_PATH = "/token";
/** Whom the signed request is for (its `aud`): the same address, whole. */
export const TOKEN_AUDIENCE = `https://${TOKEN_HOST}${TOKEN_PATH}`;

/** BigQuery's API, wherever its data is kept (REST reference, "Service endpoint"). */
export const API_HOST = "bigquery.googleapis.com";

/**
 * The other hosts BigQuery's API has: a region's
 * (`bigquery.LOCATION.rep.googleapis.com`: "BigQuery regional endpoints"),
 * and a Private Service Connect endpoint's own
 * (`bigquery-ENDPOINT.p.googleapis.com`, its name 1 to 20 lower-case
 * letters and digits: "Access Google APIs through endpoints"). Every other
 * host of Google's is another service's, which has no use for the token.
 */
const OTHER_API_HOSTS =
  /^bigquery\.(?:[a-z]{2,12}-){1,2}[a-z]{2,12}\d{1,2}\.rep\.googleapis\.com$|^bigquery-[a-z0-9]{1,20}\.p\.googleapis\.com$/;

/** Whether `host` is one BigQuery's API answers at. */
export const isApiHost = (host: string): boolean =>
  host === API_HOST || OTHER_API_HOSTS.test(host);
