import test from "node:test";
import assert from "node:assert/strict";
import { entraAwsCredentials } from "../server/aws-entra-credentials.mjs";

const config = { audience: "api://11111111-1111-4111-8111-111111111111",
  tenantId: "22222222-2222-4222-8222-222222222222", principalId: "33333333-3333-4333-8333-333333333333",
  roleArn: "arn:aws:iam::123456789012:role/StudioReader", region: "us-east-1" };
const claims = { iss: `https://sts.windows.net/${config.tenantId}/`, aud: config.audience,
  sub: config.principalId, tid: config.tenantId, ver: "1.0", exp: Math.floor(Date.now() / 1000) + 3600 };
const token = value => `header.${Buffer.from(JSON.stringify(value)).toString("base64url")}.synthetic`;
test("Entra credential process pins workload claims and requests renewable short-lived STS credentials", async () => {
  let reads = 0, exchanges = 0;
  const result = await entraAwsCredentials(config, {
    credential: { async getToken(scope) {
      reads++; assert.equal(scope, config.audience + "/.default"); return { token: token(claims) };
    } },
    exchange: async options => {
      exchanges++;
      assert.equal(options.roleArn, config.roleArn);
      assert.equal(options.durationSeconds, 900);
      assert.equal(options.webIdentityToken, token(claims));
      return { accessKeyId: "synthetic-id", secretAccessKey: "synthetic-secret", sessionToken: "synthetic-session",
        expiration: new Date(Date.now() + 900000) };
    }
  });
  assert.equal(reads, 1); assert.equal(exchanges, 1);
  assert.equal(result.Version, 1);
  assert.equal(result.SessionToken, "synthetic-session");
  assert.ok(Date.parse(result.Expiration) > Date.now());
});
test("wrong Entra claims and expired credentials fail closed without an STS exchange", async () => {
  for (const change of [{ iss: "https://other.example.test" }, { aud: "api://other" }, { sub: config.tenantId },
    { tid: config.principalId }, { ver: "2.0" }, { exp: 0 }]) {
    await assert.rejects(entraAwsCredentials(config, {
      credential: { async getToken() { return { token: token({ ...claims, ...change }) }; } },
      exchange: async () => { throw new Error("Exchange must not run"); }
    }), /pinned AWS trust/);
  }
  await assert.rejects(entraAwsCredentials(config, {
    credential: { async getToken() { return { token: token(claims) }; } },
    exchange: async () => ({ accessKeyId: "id", secretAccessKey: "secret", expiration: new Date(0) })
  }), /usable expiring credentials/);
});
