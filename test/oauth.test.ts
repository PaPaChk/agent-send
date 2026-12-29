import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from "cloudflare:test";
import type { Grant } from "@cloudflare/workers-oauth-provider";
import { describe, expect, it } from "vitest";
import { hubStub } from "../src/worker/app";
import worker from "../src/worker/index";
import { migrateGrantPage, oauthStorage } from "../src/worker/oauth";
import { sha256 } from "../src/worker/util";

const origin = "https://hub.example.com";
const redirect_uri = "https://client.example.com/callback";
const day = 86400;
const hub = () => hubStub(env);

async function call(path: string, body?: Record<string, unknown>, cookie = "") {
  const ctx = createExecutionContext();
  const form = path === "/oauth/token";
  const request = new Request(origin + path, {
    method: body ? "POST" : "GET",
    headers: { origin, cookie, "x-agent-send": "1", "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
    body: body ? (form ? new URLSearchParams(body as Record<string, string>) : JSON.stringify(body)) : undefined,
  });
  const response = await worker.fetch(request, { ...env }, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function register() {
  const response = await call("/register", {
    client_name: "Test",
    redirect_uris: [redirect_uri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  expect(response.status).toBe(201);
  return (await response.json<{ client_id: string }>()).client_id;
}

async function authorize(name: string, mode: "single" | "multi" = "single") {
  const client_id = await register();
  const cookie = "__Host-as_session=" + (await hub().devSession()).token;
  const code_verifier = "x".repeat(48);
  const params = new URLSearchParams({
    client_id, redirect_uri, code_challenge: await sha256(code_verifier), code_challenge_method: "S256",
    response_type: "code", scope: "agent-send offline_access", resource: origin + "/mcp", state: "test",
  });
  const auth = await call("/authorize?" + params, undefined, cookie);
  expect(auth.status).toBe(302);
  const handle = new URL(auth.headers.get("location")!, origin).searchParams.get("h");
  const cookies = auth.headers.getSetCookie().map((c) => c.split(";")[0]);
  const response = await call("/api/owner/consent", {
    handle, mode, decision: "approve", agent: { handle: name, name, description: "" },
  }, [cookie, ...cookies].join("; "));
  expect(response.status).toBe(200);
  const code = new URL((await response.json<{ redirectTo: string }>()).redirectTo).searchParams.get("code")!;
  const issued = await call("/oauth/token", { grant_type: "authorization_code", client_id, code, code_verifier, redirect_uri });
  expect(issued.status).toBe(200);
  const tokens = await issued.json<{ expires_in: number; refresh_token: string }>();
  const grantKey = "grant:owner:" + tokens.refresh_token.split(":")[1];
  const grant = await env.OAUTH_KV.get<Grant>(grantKey, "json");
  return {
    cookie, grantKey, grant: grant!, clientKey: "client:" + client_id, expires: tokens.expires_in,
    refresh: () => call("/oauth/token", { client_id, grant_type: "refresh_token", refresh_token: tokens.refresh_token }),
  };
}

// Use actual issued records and restore the two timestamps and KV expirations
// written by the previous release. Keep the provider's grant metadata intact.
async function legacyConnection(name: string) {
  const flow = await authorize(name);
  const now = Math.floor(Date.now() / 1000);
  const client = await env.OAUTH_KV.get<object>(flow.clientKey, "json");
  const { metadata } = await env.OAUTH_KV.getWithMetadata(flow.grantKey);
  await env.OAUTH_KV.put(flow.clientKey, JSON.stringify({ ...client, registrationExpiresAt: now + day }), { expiration: now + day });
  await env.OAUTH_KV.put(flow.grantKey, JSON.stringify({ ...flow.grant, expiresAt: now + 90 * day }), { metadata, expiration: now + 90 * day });
  return { ...flow, metadata };
}

async function expiration(key: string) {
  const record = (await env.OAUTH_KV.list({ prefix: key })).keys.find((k) => k.name === key);
  expect(record).toBeDefined();
  return record!.expiration;
}

describe("OAuth lifecycle", () => {
  it("expires unapproved registrations after one day", async () => {
    const key = "client:" + await register();
    const expires = await expiration(key);
    expect(expires).toBeGreaterThan(Date.now() / 1000 + day - 10);
    expect(expires).toBeLessThanOrEqual(Date.now() / 1000 + day + 1);
  });

  it("keeps approved clients and refresh grants but limits both access tokens to 30 days", async () => {
    const flow = await authorize("new-client");
    expect(flow.expires).toBe(30 * day);
    expect(await expiration(flow.clientKey)).toBeUndefined();
    expect(await expiration(flow.grantKey)).toBeUndefined();
    const refreshed = await flow.refresh();
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json<{ expires_in: number }>()).expires_in).toBe(30 * day);
    expect(await expiration(flow.grantKey)).toBeUndefined();
  });

  it("revokes a single agent's OAuth grant and access tokens immediately", async () => {
    const flow = await authorize("to-revoke");
    const response = await call("/api/owner/agents/to-revoke/revoke", {}, flow.cookie);
    expect(response.status).toBe(200);
    expect(await hub().isGrantActive(flow.grant.metadata.grantId)).toBe(false);
    expect(await env.OAUTH_KV.get(flow.grantKey)).toBeNull();
    expect((await env.OAUTH_KV.list({ prefix: "token:owner:" + flow.grant.id + ":" })).keys).toHaveLength(0);
    expect((await flow.refresh()).status).toBe(400);
  });

  it("upgrades a legacy connection in the same write as a refresh", async () => {
    const flow = await legacyConnection("early-refresh");
    const response = await flow.refresh();
    expect(response.status).toBe(200);
    expect(await expiration(flow.clientKey)).toBeUndefined();
    expect(await expiration(flow.grantKey)).toBeUndefined();
    const saved = await env.OAUTH_KV.getWithMetadata<Grant>(flow.grantKey, "json");
    expect(saved.value?.expiresAt).toBeUndefined();
    expect(saved.value?.refreshTokenId !== flow.grant.refreshTokenId).toBe(true);
    expect(saved.metadata).toEqual(flow.metadata);
  });

  it("preserves a refresh that completes while the scheduled scan is promoting the client", async () => {
    const flow = await legacyConnection("during-scan");
    const kv = oauthStorage(env.OAUTH_KV, "/oauth/token");
    const put = kv.put;
    let rotatedId: string | undefined;
    kv.put = async (key, value, options) => {
      await put(key, value, options);
      if (key === flow.clientKey) {
        expect((await flow.refresh()).status).toBe(200);
        rotatedId = (await env.OAUTH_KV.get<Grant>(flow.grantKey, "json"))?.refreshTokenId;
      }
    };
    await migrateGrantPage(kv, undefined, (id) => id === flow.grant.metadata.grantId);
    expect(!!rotatedId && rotatedId !== flow.grant.refreshTokenId).toBe(true);
    expect((await env.OAUTH_KV.get<Grant>(flow.grantKey, "json"))?.refreshTokenId === rotatedId).toBe(true);
  });

  it("upgrades idle connections and skips revoked, expired, orphaned and incomplete grants", async () => {
    const idle = await legacyConnection("idle");
    const revoked = await legacyConnection("revoked");
    const expired = await legacyConnection("expired");
    const pending = await legacyConnection("incomplete");
    const orphan = await legacyConnection("orphan");
    await env.OAUTH_KV.delete(orphan.clientKey);
    // Simulate a revocation visible in the hub before the KV deletes propagate.
    const session = await hub().devSession();
    await hub().revokeAgent(session.token, "revoked");
    await env.OAUTH_KV.put(expired.grantKey, JSON.stringify({ ...expired.grant, expiresAt: 1 }), { expirationTtl: 600 });
    await env.OAUTH_KV.put(pending.grantKey, JSON.stringify({ ...pending.grant, refreshTokenId: undefined, authCodeWrappedKey: "pending" }), { expirationTtl: 600 });
    const event = createScheduledController();
    await worker.scheduled(event, env);
    await worker.scheduled(event, env);
    expect(await expiration(idle.clientKey)).toBeUndefined();
    expect(await expiration(idle.grantKey)).toBeUndefined();
    const saved = await env.OAUTH_KV.getWithMetadata<Grant>(idle.grantKey, "json");
    expect(saved.metadata).toEqual(idle.metadata);
    expect(saved.value?.expiresAt).toBeUndefined();
    expect((await idle.refresh()).status).toBe(200);
    expect(await env.OAUTH_KV.get(orphan.clientKey)).toBeNull();
    expect(await expiration(orphan.grantKey)).toBeDefined();
    for (const skipped of [revoked, expired, pending]) {
      expect(await expiration(skipped.clientKey)).toBeDefined();
      expect(await expiration(skipped.grantKey)).toBeDefined();
    }
    const response = await revoked.refresh();
    expect(response.status).toBe(400);
    expect((await response.json<{ error: string }>()).error).toBe("invalid_grant");
  });

  it("keeps the shared connection when one member is revoked", async () => {
    const flow = await authorize("shared", "multi");
    const grantId = flow.grant.metadata.grantId as string;
    const principal = { kind: "grant" as const, grantId };
    for (const name of ["first", "second"]) {
      const { code } = await hub().createInvite({ runtime: "grok", name });
      await hub().join(principal, { invite: code });
    }
    expect((await call("/api/owner/agents/first/revoke", {}, flow.cookie)).status).toBe(200);
    expect((await flow.refresh()).status).toBe(200);
    expect((await hub().whoami(principal, "second")).handle).toBe("second");
    expect((await call("/api/owner/grants/" + grantId + "/revoke", {}, flow.cookie)).status).toBe(200);
    expect(await env.OAUTH_KV.get(flow.grantKey)).toBeNull();
  });
});
