import { describe, expect, it } from "vitest";
import { type AwsRequest, signRequest } from "../src/aws/sigv4.ts";

/**
 * Signatures AWS published or its own signer made, so that a mistake of the
 * signer's is not repeated by a stand-in written beside it.
 */

const KEYS = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};

/** The request every case of AWS's test suite signs, but for what the case is about. */
const REQUEST: AwsRequest = {
  method: "GET",
  host: "example.amazonaws.com",
  path: [""],
  region: "us-east-1",
  service: "service",
  now: Date.parse("2015-08-30T12:36:00Z"),
};

const signatureOf = (headers: Record<string, string>) =>
  headers.authorization?.split("Signature=")[1];

describe("Signature Version 4", () => {
  // The cases of AWS's own suite (awslabs/aws-c-auth, tests/aws-signing-test-suite/v4), by its names.
  it.each<[string, Partial<AwsRequest>, string | undefined, string]>([
    [
      "get-vanilla",
      {},
      undefined,
      "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    ],
    [
      "get-vanilla-query-order-key-case",
      { query: { Param2: "value2", Param1: "value1" } },
      undefined,
      "b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500",
    ],
    [
      "get-vanilla-with-session-token",
      {},
      "6e86291e8372ff2a2260956d9b8aae1d763fbf315fa00fa31553b73ebf194267",
      "07ec1639c89043aa0e3e2de82b96708f198cceab042d4a97044c66dd9f74e7f8",
    ],
  ])("signs AWS's %s as AWS does", (_, extra, sessionToken, expected) => {
    const { headers } = signRequest({ ...REQUEST, ...extra }, { ...KEYS, sessionToken });
    expect(signatureOf(headers)).toBe(expected);
  });

  it("sends what it signs: a name encoded whole, a query in order, the body by its hash", () => {
    const signed = signRequest(
      {
        method: "POST",
        host: "athena.eu-west-1.amazonaws.com",
        path: ["data-catalogs", "s3tablescatalog/büro (1)", "databases"],
        query: { NextToken: "a+b/=&c d", MaxResults: "50" },
        headers: { "Content-Type": "application/json" },
        body: Buffer.from('{"a":"é"}'),
        region: "eu-west-1",
        service: "athena",
        now: REQUEST.now,
      },
      { ...KEYS, sessionToken: "tok/en==" },
    );
    expect(signed.path).toBe(
      "/data-catalogs/s3tablescatalog%2Fb%C3%BCro%20%281%29/databases?MaxResults=50&NextToken=a%2Bb%2F%3D%26c%20d",
    );
    expect(signed.headers).toEqual({
      host: "athena.eu-west-1.amazonaws.com",
      "content-type": "application/json",
      "x-amz-date": "20150830T123600Z",
      "x-amz-security-token": "tok/en==",
      // What @smithy/signature-v4, the AWS SDK's signer, gives for the same request.
      authorization:
        "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/eu-west-1/athena/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature=bfdd6bb8ed67ab0e1952e84d2c9e7c83a9d2dca096d33fe1997c35e4e9f1f6f3",
    });
  });

  it("puts no secret in what it sends", () => {
    const { path, headers } = signRequest(REQUEST, KEYS);
    expect(JSON.stringify([path, headers])).not.toContain(KEYS.secretAccessKey);
  });
});
