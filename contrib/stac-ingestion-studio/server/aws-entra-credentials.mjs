import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { ManagedIdentityCredential } from "@azure/identity";
import { fromWebToken } from "@aws-sdk/credential-providers";
import { boundedCredential } from "./sources.mjs";

// Invoked only by the backend AWS SDK credential_process; stdout is its private credential pipe.
export async function entraAwsCredentials(config, dependencies = {}) {
  if (!config || !/^api:\/\/[0-9a-f-]{36}$/i.test(config.audience || "")
    || !/^[0-9a-f-]{36}$/i.test(config.tenantId || "")
    || !/^[0-9a-f-]{36}$/i.test(config.principalId || "")
    || !/^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/.test(config.roleArn || "")
    || !/^[a-z]{2}-[a-z]+-\d$/.test(config.region || ""))
    throw new Error("Invalid Entra AWS workload configuration.");
  const identity = boundedCredential(dependencies.credential || new ManagedIdentityCredential(), 10000);
  const token = await identity.getToken(config.audience + "/.default");
  if (!token?.token) throw new Error("Managed identity did not return a token.");
  let claims;
  try { claims = JSON.parse(Buffer.from(token.token.split(".")[1], "base64url").toString("utf8")); }
  catch { throw new Error("Managed identity token is malformed."); }
  if (claims.iss !== `https://sts.windows.net/${config.tenantId}/` || claims.aud !== config.audience
    || claims.sub !== config.principalId || claims.tid !== config.tenantId || claims.ver !== "1.0"
    || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now() + 30000)
    throw new Error("Managed identity token does not match the pinned AWS trust.");
  // STS verifies the signature; decoded claims above are only a fail-closed configuration check.
  const exchange = dependencies.exchange || (async options => fromWebToken(options)());
  const credentials = await exchange({
    roleArn: config.roleArn, roleSessionName: "age-studio-s3", webIdentityToken: token.token,
    durationSeconds: 900, clientConfig: { region: config.region, maxAttempts: 1 }
  });
  if (!credentials.accessKeyId || !credentials.secretAccessKey || !credentials.sessionToken
    || !(credentials.expiration instanceof Date) || credentials.expiration.getTime() <= Date.now() + 30000)
    throw new Error("STS did not return usable expiring credentials.");
  return { Version: 1, AccessKeyId: credentials.accessKeyId, SecretAccessKey: credentials.secretAccessKey,
    SessionToken: credentials.sessionToken, Expiration: credentials.expiration.toISOString() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error("Expected one private configuration path.");
    const config = JSON.parse(await readFile(process.argv[2], "utf8"));
    process.stdout.write(JSON.stringify(await entraAwsCredentials(config)));
  } catch {
    process.stderr.write("Studio could not obtain the configured AWS workload credentials; check managed identity, pinned claims and STS trust.\n");
    process.exitCode = 1;
  }
}
