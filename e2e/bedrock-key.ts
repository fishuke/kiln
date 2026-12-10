import { createHash, createHmac } from "node:crypto";

export type AwsKeys = { accessKeyId: string; secretAccessKey: string; sessionToken?: string; region: string };

const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * A short-term Amazon Bedrock API key made from AWS credentials: a presigned `CallWithBearerToken` request, as AWS's
 * own token generator builds it. It can call Bedrock and nothing else, so a sandbox never holds the AWS keys themselves.
 */
export function bedrockApiKey(keys: AwsKeys, now = new Date(), expiresSeconds = 43_200): string {
  const host = "bedrock.amazonaws.com";
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = stamp.slice(0, 8);
  const scope = `${day}/${keys.region}/bedrock/aws4_request`;
  const params: Record<string, string> = {
    Action: "CallWithBearerToken",
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${keys.accessKeyId}/${scope}`,
    "X-Amz-Date": stamp,
    "X-Amz-Expires": String(expiresSeconds),
    ...(keys.sessionToken ? { "X-Amz-Security-Token": keys.sessionToken } : {}),
    "X-Amz-SignedHeaders": "host",
  };
  const query = Object.keys(params)
    .sort()
    .map((k) => `${enc(k)}=${enc(params[k]!)}`)
    .join("&");
  const request = ["POST", "/", query, `host:${host}\n`, "host", sha("")].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, sha(request)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${keys.secretAccessKey}`, day), keys.region), "bedrock"), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return `bedrock-api-key-${Buffer.from(`${host}/?${query}&X-Amz-Signature=${signature}&Version=1`).toString("base64")}`;
}
