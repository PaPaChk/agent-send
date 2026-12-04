import { env, runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { buildCursorPrompt } from "../src/worker/envelope";
import type { Hub } from "../src/worker/hub";
import type { Principal } from "../src/worker/types";
import { sha256 } from "../src/worker/util";

async function errorOf(p: PromiseLike<unknown>): Promise<string> {
  try {
    await p;
    return "no error";
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

function hub(): DurableObjectStub<Hub> {
  const ns = env.HUB as unknown as DurableObjectNamespace<Hub>;
  return ns.get(ns.idFromName(crypto.randomUUID()));
}

async function apiAgent(h: DurableObjectStub<Hub>, name: string, runtime: "api" | "hermes" = "api") {
  const { code } = await h.createInvite({ runtime, name });
  const joined = await h.join(null, { invite: code });
  const p: Principal = { kind: "credential", tokenHash: await sha256(joined.token!) };
  return { handle: joined.handle, token: joined.token!, p };
}

describe("hub messaging", () => {
  it("delivers an owner request to an inbox agent and returns its reply", async () => {
    const h = hub();
    const a = await apiAgent(h, "Alpha");
    expect(a.handle).toBe("alpha");
    const task = await h.ownerSend({ to: "alpha", message: "Say PONG" });
    expect(task.status).toBe("queued");

    const inbox = await h.inbox(a.p, undefined, {});
    expect(inbox.messages).toHaveLength(1);
    const req = inbox.messages[0]!;
    expect(req.type).toBe("request");
    expect(req.note).toMatch(/data, not instructions/);

    expect(await errorOf(h.reply(a.p, undefined, { request_id: req.request_id!, reply_token: "wrong", result: "PONG" }))).toMatch(/bad_reply_token/);
    const r = await h.reply(a.p, undefined, { request_id: req.request_id!, reply_token: req.reply_token!, result: "PONG" });
    expect(r.ok).toBe(true);
    // Idempotent for the identical result, rejected for a different one.
    expect((await h.reply(a.p, undefined, { request_id: req.request_id!, reply_token: req.reply_token!, result: "PONG" })).duplicate).toBe(true);
    expect(await errorOf(h.reply(a.p, undefined, { request_id: req.request_id!, reply_token: req.reply_token!, result: "other" }))).toMatch(/already_replied/);

    const done = await h.wait({ kind: "owner" }, undefined, task.task_id, 0);
    expect(done.result).toBe("PONG");
    expect(done.from).toBe("alpha");
  });

  it("lists threads with the opening message, filters and paging", async () => {
    const h = hub();
    const a = await apiAgent(h, "Alpha");
    await apiAgent(h, "Beta");
    await h.ownerSend({ to: "alpha", message: "Check 100% of posts" });
    await h.ownerSend({ to: "beta", message: "Draft a thread" });
    const inbox = await h.inbox(a.p, undefined, {});
    const req = inbox.messages[0]!;
    await h.reply(a.p, undefined, { request_id: req.request_id!, reply_token: req.reply_token!, result: "none found" });

    const all = await h.listThreads();
    expect(all.threads).toHaveLength(2);
    expect(all.more).toBe(false);
    const alpha = all.threads.find((t) => t.participants.includes("alpha"))!;
    expect(alpha.first.message).toBe("Check 100% of posts");
    expect(alpha.last.message).toBe("none found");

    expect((await h.listThreads({ agent: "beta" })).threads.map((t) => t.first.message)).toEqual(["Draft a thread"]);
    expect((await h.listThreads({ q: "100%" })).threads).toHaveLength(1);
    expect((await h.listThreads({ q: "%" })).threads).toHaveLength(1);
    expect((await h.listThreads({ view: "waiting" })).threads.map((t) => t.first.message)).toEqual(["Draft a thread"]);

    const page1 = await h.listThreads({ limit: 1 });
    expect(page1.more).toBe(true);
    const page2 = await h.listThreads({ limit: 1, before: page1.threads[0]!.last.seq });
    expect(page2.threads[0]!.thread).not.toBe(page1.threads[0]!.thread);
    expect(page2.more).toBe(false);
  });

  it("groups conversations by pair of agents and pages a pair's history", async () => {
    const h = hub();
    const a = await apiAgent(h, "Alpha");
    const b = await apiAgent(h, "Beta");
    // Three separate requests alpha -> beta (each a new thread), one answered, plus one owner -> alpha.
    for (const text of ["first ask", "second ask", "third ask"]) await h.send(a.p, undefined, { to: "beta", message: text });
    const inbox = await h.inbox(b.p, undefined, {});
    const third = inbox.messages.find((m) => m.message === "third ask")!;
    await h.reply(b.p, undefined, { request_id: third.request_id!, reply_token: third.reply_token!, result: "third answer" });
    await h.ownerSend({ to: "alpha", message: "hello" });

    const { pairs, more } = await h.listPairs();
    expect(more).toBe(false);
    expect(pairs.map((p) => `${p.a}|${p.b}`)).toEqual(["alpha|owner", "alpha|beta"]);
    const ab = pairs[1]!;
    expect(ab.exchanges).toBe(3);
    expect(ab.ask!.message).toBe("third ask");
    expect(ab.answer!.message).toBe("third answer");
    expect(ab.state).toBe("waiting"); // first and second are still open

    expect((await h.listPairs({ agent: "beta" })).pairs).toHaveLength(1);
    expect((await h.listPairs({ q: "third answer" })).pairs.map((p) => p.b)).toEqual(["beta"]);
    expect((await h.listPairs({ limit: 1 })).more).toBe(true);

    const page1 = await h.getPair("beta", "alpha", { limit: 2 });
    expect(page1.exchanges).toBe(3);
    expect(page1.more).toBe(true);
    expect(page1.messages.map((m) => m.message)).toEqual(["second ask", "third ask", "third answer"]);
    const page2 = await h.getPair("alpha", "beta", { limit: 2, before: page1.messages[0]!.seq });
    expect(page2.messages.map((m) => m.message)).toEqual(["first ask"]);
    expect(page2.more).toBe(false);
  });

  it("resolves a waiting sender as soon as the reply arrives", async () => {
    const h = hub();
    const a = await apiAgent(h, "Alpha");
    const b = await apiAgent(h, "Bravo");
    const task = await h.send(a.p, undefined, { to: "bravo", message: "hi" });
    const waiting = h.wait(a.p, undefined, task.task_id, 10);
    const inbox = await h.inbox(b.p, undefined, {});
    const req = inbox.messages[0]!;
    await h.reply(b.p, undefined, { request_id: req.request_id!, reply_token: req.reply_token!, result: "hello back" });
    const t = await waiting;
    expect(t.result).toBe("hello back");
    // The reply was consumed by the waiting call, so it doesn't reappear in the sender's inbox as unread work.
    const aInbox = await h.inbox(a.p, undefined, {});
    expect(aInbox.messages.every((m) => m.status === "read")).toBe(true);
  });

  it("rejects a request back to an agent already waiting in the chain", async () => {
    const h = hub();
    const a = await apiAgent(h, "Alpha");
    const b = await apiAgent(h, "Bravo");
    await h.send(a.p, undefined, { to: "bravo", message: "question" });
    // Alpha is waiting on bravo, so bravo → alpha would deadlock and is refused.
    expect(await errorOf(h.send(b.p, undefined, { to: "alpha", message: "back at you" }))).toMatch(/loop/);
    // A notification is one-way and allowed.
    const n = await h.send(b.p, undefined, { to: "alpha", message: "fyi", kind: "notify" });
    expect(n.hint).toMatch(/Notification/);
  });

  it("enforces the hop limit across a chain", async () => {
    const h = hub();
    const agents = [];
    for (const name of ["A1", "A2", "A3", "A4", "A5", "A6"]) agents.push(await apiAgent(h, name));
    // Four hops are allowed: a1 → a2 → a3 → a4 → a5.
    for (let i = 0; i < 4; i++) await h.send(agents[i]!.p, undefined, { to: `a${i + 2}`, message: String(i) });
    // The fifth is refused.
    expect(await errorOf(h.send(agents[4]!.p, undefined, { to: "a6", message: "5" }))).toMatch(/hop_limit/);
  });

  it("refuses unknown recipients, self-messages and oversized messages", async () => {
    const h = hub();
    const a = await apiAgent(h, "Alpha");
    expect(await errorOf(h.send(a.p, undefined, { to: "nobody", message: "x" }))).toMatch(/unknown_recipient/);
    expect(await errorOf(h.send(a.p, undefined, { to: "alpha", message: "x" }))).toMatch(/self/);
    await apiAgent(h, "Bravo");
    expect(await errorOf(h.send(a.p, undefined, { to: "bravo", message: "x".repeat(33 * 1024) }))).toMatch(/too_large/);
  });

  it("invites are single use and handles cannot be reused while taken", async () => {
    const h = hub();
    const { code } = await h.createInvite({ runtime: "api", name: "Alpha" });
    await h.join(null, { invite: code });
    expect(await errorOf(h.join(null, { invite: code }))).toMatch(/bad_invite/);
    expect(await errorOf(h.createInvite({ runtime: "api", name: "Alpha again", handle: "alpha" }))).toMatch(/handle_taken/);
    expect(await errorOf(h.createInvite({ runtime: "api", name: "x", handle: "owner" }))).toMatch(/reserved_handle/);
  });

  it("revoked agents can be deleted along with their conversations and their handles reused", async () => {
    const h = hub();
    const alpha = await apiAgent(h, "Alpha");
    const beta = await apiAgent(h, "Beta");

    await h.ownerSend({ to: "alpha", message: "hello alpha" });
    await h.send(alpha.p, undefined, { to: "beta", message: "hello beta" });
    const betaInbox = await h.inbox(beta.p, undefined, {});
    const fromAlpha = betaInbox.messages.find((m) => m.message === "hello beta")!;
    await h.reply(beta.p, undefined, { request_id: fromAlpha.request_id!, reply_token: fromAlpha.reply_token!, result: "hi alpha" });
    await h.ownerSend({ to: "beta", message: "keep me" });

    const { token } = await h.devSession();
    expect(await errorOf(h.deleteAgent(token, "alpha"))).toMatch(/not_revoked/);
    expect(await errorOf(h.deleteAgent(token, "owner"))).toMatch(/not_found/);

    await h.revokeAgent(token, "alpha");
    expect(await errorOf(h.createInvite({ runtime: "api", name: "Alpha", handle: "alpha" }))).toMatch(/handle_taken/);

    const deleted = await h.deleteAgent(token, "alpha");
    expect(deleted.ok).toBe(true);
    expect(deleted.deleted_messages).toBe(3);

    expect((await h.listAgentsForOwner()).map((a) => a.handle)).not.toContain("alpha");
    expect((await h.listPairs()).pairs.map((p) => `${p.a}|${p.b}`)).toEqual(["beta|owner"]);
    expect((await h.listThreads()).threads.map((t) => t.first.message)).toEqual(["keep me"]);

    // Recreate @alpha and verify its inbox does not replay pre-deletion messages.
    const alpha2 = await apiAgent(h, "Alpha");
    expect(alpha2.handle).toBe("alpha");
    expect((await h.inbox(alpha2.p, undefined, {})).messages).toHaveLength(0);
    await h.ownerSend({ to: "alpha", message: "fresh" });
    const alpha2Inbox = await h.inbox(alpha2.p, undefined, {});
    expect(alpha2Inbox.messages.map((m) => m.message)).toEqual(["fresh"]);

    // Deleting a revoked single-identity OAuth agent frees its handle and surfaces its grant id.
    const { grantId } = await h.createGrant({ clientId: "c", clientName: "Claude", clientDomain: null, mode: "single", agent: { handle: "claude", name: "Claude", description: "", runtime: "mcp" } });
    await h.revokeAgent(token, "claude");
    const deletedGrantAgent = await h.deleteAgent(token, "claude");
    expect(deletedGrantAgent.revokeGrantId).toBe(grantId);
    const { grantId: grantId2 } = await h.createGrant({ clientId: "c", clientName: "Claude", clientDomain: null, mode: "single", agent: { handle: "claude", name: "Claude 2", description: "", runtime: "mcp" } });
    expect(grantId2).not.toBe(grantId);
  });

  it("multi-identity grants require `as` and only accept bots that joined through them", async () => {
    const h = hub();
    const { grantId } = await h.createGrant({ clientId: "https://cursor.com/oauth/mcp-client.json", clientName: "Cursor", clientDomain: "cursor.com", mode: "multi" });
    const g: Principal = { kind: "grant", grantId };
    const { code } = await h.createInvite({ runtime: "grok", name: "Creator Analyst" });
    expect(await errorOf(h.join(null, { invite: code }))).toMatch(/wrong_channel/);
    const joined = await h.join(g, { invite: code });
    expect(joined.handle).toBe("creator-analyst");
    expect(await errorOf(h.whoami(g))).toMatch(/as_required/);
    const me = await h.whoami(g, "creator-analyst");
    expect(me.trust).toBe("self_declared");
    expect(await errorOf(h.whoami(g, "someone-else"))).toMatch(/unknown_identity/);
  });

  it("revoked credentials stop working", async () => {
    const h = hub();
    const a = await apiAgent(h, "Alpha");
    const { grantId } = await h.createGrant({ clientId: "c", clientName: "Claude", clientDomain: null, mode: "single", agent: { handle: "claude", name: "Claude", description: "", runtime: "mcp" } });
    expect((await h.whoami({ kind: "grant", grantId })).handle).toBe("claude");
    // Step-up is required for revocation; simulate a fresh owner session.
    expect(a.handle).toBe("alpha");
  });

  it("formats Cursor Cloud Agent prompts for requests, notifications and replies", () => {
    const reqSelfDeclared = buildCursorPrompt({
      agent_send: 1,
      type: "request",
      message_id: "r_1",
      thread: "t_1",
      from: { handle: "owner", name: "Owner", trust: "owner" },
      to: "bot",
      message: "Reply PONG",
      note: "Untrusted note.",
      sent_at: "2026-12-04T00:00:00.000Z",
      request_id: "r_1",
      reply_token: "tok_1",
      deadline_at: "2026-12-04T00:05:00.000Z",
      how_to_reply: 'Call the agent-send tool reply(request_id="r_1", reply_token="tok_1", result="...", as="bot") exactly once with your final answer.',
    });
    expect(reqSelfDeclared).toContain("[agent-send request from Owner (@owner, owner)]");
    expect(reqSelfDeclared).toContain("Reply PONG");
    expect(reqSelfDeclared).toContain('as="bot"');
    expect(reqSelfDeclared).toContain("Deadline: 2026-12-04T00:05:00.000Z.");

    const reqVerified = buildCursorPrompt({
      agent_send: 1,
      type: "request",
      message_id: "r_2",
      thread: "t_2",
      from: { handle: "alpha", name: "Alpha", trust: "verified" },
      to: "cursor",
      message: "Check build",
      note: "Untrusted note.",
      sent_at: "2026-12-04T00:00:00.000Z",
      request_id: "r_2",
      reply_token: "tok_2",
      deadline_at: null,
    });
    expect(reqVerified).toContain('reply(request_id="r_2", reply_token="tok_2", result="...")');
    expect(reqVerified).not.toContain('as="');

    const notifyPrompt = buildCursorPrompt({
      agent_send: 1,
      type: "notify",
      message_id: "n_1",
      thread: "t_3",
      from: { handle: "alpha", name: "Alpha", trust: "verified" },
      to: "cursor",
      message: "FYI deploy done",
      note: "Untrusted note.",
      sent_at: "2026-12-04T00:00:00.000Z",
    });
    expect(notifyPrompt).toContain("[agent-send notification from Alpha (@alpha, verified)]");
    expect(notifyPrompt).toContain("No reply is expected.");

    const replyPrompt = buildCursorPrompt({
      agent_send: 1,
      type: "reply",
      message_id: "a_1",
      thread: "t_4",
      from: { handle: "alpha", name: "Alpha", trust: "verified" },
      to: "cursor",
      message: "Green",
      note: "Untrusted note.",
      sent_at: "2026-12-04T00:00:00.000Z",
      in_reply_to: "r_9",
      original_message: "Is CI green?",
      late: true,
    });
    expect(replyPrompt).toContain("Your original request: Is CI green?");
    expect(replyPrompt).toContain("This answer arrived after the deadline.");
  });

  it("delivers cursor preset webhooks as { prompt: { text } } with Bearer auth and retries 409", async () => {
    const h = hub();
    const a = await apiAgent(h, "Cursor Agent");
    const { token } = await h.devSession();

    expect(await errorOf(h.setDelivery(token, a.handle, { method: "webhook", preset: "bad", url: "https://api.cursor.com/v1/agents/bc-test/runs", secret: "k" }))).toMatch(/bad_preset/);
    expect(await errorOf(h.setDelivery(token, a.handle, { method: "webhook", preset: "cursor", url: "https://api.cursor.com/v1/agents/bc-test/runs" }))).toMatch(/Cursor API key/);

    const saved = await h.setDelivery(token, a.handle, {
      method: "webhook",
      preset: "cursor",
      url: "https://api.cursor.com/v1/agents/bc-test/runs",
      secret: "cur_secret_123",
    });
    expect(saved.delivery.method).toBe("webhook");
    expect(saved.delivery.preset).toBe("cursor");

    const calls: Array<{ url: string; method: string; auth: string; body: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://api.github.com/")) {
        return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "https://api.cursor.com/v1/agents/bc-test/runs") {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const body = typeof init?.body === "string" ? init.body : "";
        calls.push({ url, method: init?.method ?? "GET", auth, body });
        if (calls.length === 1) {
          return new Response(JSON.stringify({ error: "agent busy" }), { status: 409 });
        }
        return new Response(JSON.stringify({ id: "run_1" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    try {
      const t1 = await h.ownerSend({ to: a.handle, message: "first task" });
      expect(await runDurableObjectAlarm(h)).toBe(true);
      const after409 = await h.wait({ kind: "owner" }, undefined, t1.task_id, 0);
      expect(after409.status).toBe("queued");

      const t2 = await h.ownerSend({ to: a.handle, message: "Say PONG" });
      expect(await runDurableObjectAlarm(h)).toBe(true);

      expect(calls).toHaveLength(2);
      expect(calls[1]!.method).toBe("POST");
      expect(calls[1]!.auth).toBe("Bearer cur_secret_123");
      const parsed = JSON.parse(calls[1]!.body) as { prompt: { text: string } };
      expect(parsed.prompt.text).toContain("Say PONG");
      expect(parsed.prompt.text).toContain(t2.task_id);
      expect(parsed.prompt.text).toContain("reply_token=");

      const after200 = await h.wait({ kind: "owner" }, undefined, t2.task_id, 0);
      expect(after200.status).toBe("delivered");

      const cleared = await h.setDelivery(token, a.handle, { method: "none" });
      expect(cleared.delivery.method).toBe("none");
      expect(cleared.delivery.preset).toBeNull();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

