import type { Grant } from "@cloudflare/workers-oauth-provider";

const REGISTRATION_WINDOW = 24 * 3600;
const GRANT_PREFIX = "grant:owner:";

// The provider has one TTL for all clients. Only registrations awaiting approval
// should expire. Keep the provider's record format and leave secret expiry alone.
type Registration = { clientId: string; registrationExpiresAt?: number };

export function oauthStorage(kv: KVNamespace, path: "/register" | "/oauth/token"): KVNamespace {
  return {
    get: kv.get.bind(kv),
    getWithMetadata: kv.getWithMetadata.bind(kv),
    list: kv.list.bind(kv),
    delete: kv.delete.bind(kv),
    put(key, value, options) {
      if (path === "/register" && typeof value === "string" && key.startsWith("client:")) {
        const client: Registration = JSON.parse(value);
        client.registrationExpiresAt = Math.floor(Date.now() / 1000) + REGISTRATION_WINDOW;
        return kv.put(key, JSON.stringify(client), { ...options, expirationTtl: REGISTRATION_WINDOW });
      }
      // A refresh before the scheduled migration must upgrade the rotated
      // record in the provider's own write, never overwrite it with an old copy.
      if (key.startsWith(GRANT_PREFIX) && options?.expiration && typeof value === "string") {
        const grant: Grant = JSON.parse(value);
        if (grant.refreshTokenId && !grant.authCodeWrappedKey) {
          return savePermanentGrant(kv, key, grant, options.metadata);
        }
      }
      return kv.put(key, value, options);
    },
  };
}

function savePermanentGrant(kv: KVNamespace, key: string, grant: Grant, metadata: unknown) {
  delete grant.expiresAt;
  return kv.put(key, JSON.stringify(grant), { metadata });
}

export async function keepApprovedClient(kv: KVNamespace, clientId: string): Promise<boolean> {
  // Client ID Metadata Documents are fetched by the provider and never stored in KV.
  if (/^https:\/\//i.test(clientId)) return true;
  const key = "client:" + clientId;
  const client = await kv.get<Registration>(key, "json");
  if (!client || client.clientId !== clientId) return false;
  if (client.registrationExpiresAt !== undefined) {
    if (client.registrationExpiresAt <= Date.now() / 1000) return false;
    delete client.registrationExpiresAt;
    await kv.put(key, JSON.stringify(client));
  }
  return true;
}

// Upgrade quiet connections before their first refresh. Only issued, still-live
// owner grants qualify. Never extend an authorization code or recreate a client.
export async function migrateGrantPage(kv: KVNamespace, cursor: string | undefined, active: (id: string) => boolean) {
  const page = await kv.list({ prefix: GRANT_PREFIX, cursor, limit: 16 });
  for (const key of page.keys) {
    if (!key.expiration || key.expiration <= Date.now() / 1000) continue;
    const grant = await kv.get<Grant>(key.name, "json");
    if (!grant?.refreshTokenId || grant.authCodeWrappedKey || grant.userId !== "owner" || key.name !== GRANT_PREFIX + grant.id) continue;
    if (!grant.expiresAt || grant.expiresAt - Date.now() / 1000 < 60) continue;
    const grantId = grant.metadata?.grantId;
    if (typeof grantId !== "string" || !active(grantId)) continue;
    if (!(await keepApprovedClient(kv, grant.clientId))) continue;
    // Client promotion can overlap a refresh or a revocation. Re-read the
    // grant and skip it if the provider has already rotated or removed it.
    const { value: current, metadata } = await kv.getWithMetadata<Grant>(key.name, "json");
    if (current?.refreshTokenId !== grant.refreshTokenId || current.expiresAt !== grant.expiresAt) continue;
    if (active(grantId)) await savePermanentGrant(kv, key.name, current, metadata);
  }
  return page.list_complete ? null : page.cursor;
}
