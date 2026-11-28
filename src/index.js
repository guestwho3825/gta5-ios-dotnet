// Strata Relay: links Claude (as a custom connector) with Strata+ on hihellohejo's iPhone.
//
//   Claude  --MCP-->  /mcp/<key>        tools: strata_status, strata_logs, strata_command, strata_result
//   Strata+ ------->  /d/<key>/...      report (status + logs), poll (commands), result (command output)
//
// The phone can't run a server, so this relay sits in between. Everything lives in one Durable Object.
// The key is a long random string Strata+ makes. The first Strata+ to pair claims the relay, and every
// request after that must carry the same key.

const MAX_LOG = 200_000;        // bytes kept per log
const MAX_QUEUE = 50;
const RESULT_TTL = 24 * 3600e3;

const ACTIONS = `Actions Strata+ understands (args in parentheses):
- ping: check the phone answers.
- refresh_report: send a fresh status report and logs now.
- list_apps: installed apps (name, bundle id, version, tweak folder, JIT-less signing state).
- launch_app (bundle_id): open an app in Strata. Strata must be in the foreground.
- list_tweaks: every tweak file in the global and app tweak folders, enabled or disabled.
- set_tweak_enabled (path, enabled): enable or disable a tweak (path relative to Tweaks/, e.g. "GameMenu.dylib").
- sync_tweaks: check every update channel and install newer tweaks now.
- list_channels / add_channel (url) / remove_channel (url): tweak update channels (version.json URLs).
- install_tweak (url, sha256, name, folder?): download a dylib from an https URL, check its SHA-256, put it in Tweaks/ (or Tweaks/<folder>/).
- sign_tweaks (force?): sign the tweak folders now (JIT-less mode).
- get_logs (name?, tail_lines?): game/menu logs straight from the phone.
- clear_logs: delete the GameMenu log files.
- list_dir (path) / read_file (path, max_bytes?): look around Strata's Documents folder (paths relative to it).
- get_settings (keys?): Strata settings (UserDefaults, standard and app group).
- set_setting (key, value, type: bool|int|double|string, group?: bool): change a Strata setting.
- certificate_status: JIT-less certificate and signing state.`;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/health") return new Response("Strata Relay is running.\n");
    const hub = env.HUB.get(env.HUB.idFromName("main"));
    return hub.fetch(req);
  },
};

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

export class Hub {
  constructor(state) { this.st = state.storage; }

  async key() { return (await this.st.get("key")) || null; }
  async authed(k) { const s = await this.key(); return !!s && typeof k === "string" && k.length >= 24 && k === s; }

  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname.split("/").filter(Boolean);
    try {
      if (p[0] === "pair" && req.method === "POST") return this.pair(await req.json());
      if (p[0] === "d" && p.length >= 3) {
        if (!(await this.authed(p[1]))) return json({ error: "bad key" }, 403);
        if (p[2] === "report" && req.method === "POST") return this.report(await req.json());
        if (p[2] === "poll") return this.poll(Math.min(25, Number(url.searchParams.get("wait") || 0)));
        if (p[2] === "result" && req.method === "POST") return this.result(await req.json());
      }
      if (p[0] === "mcp" && p.length === 2) {
        if (!(await this.authed(p[1]))) return json({ error: "bad key" }, 403);
        if (req.method === "POST") return this.mcp(await req.json());
        if (req.method === "DELETE") return new Response(null, { status: 204 });
        return new Response("Use POST", { status: 405, headers: { allow: "POST" } });
      }
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 400);
    }
    return json({ error: "not found" }, 404);
  }

  // First Strata+ to pair claims the relay. Re-pairing with the same key is fine; a different key is refused
  // unless the caller also proves the old one (that's how the key is changed).
  async pair(b) {
    const cur = await this.key();
    if (typeof b.key !== "string" || b.key.length < 24) return json({ error: "key too short" }, 400);
    if (!cur || cur === b.key || (b.old_key && b.old_key === cur)) {
      await this.st.put("key", b.key);
      return json({ ok: true, claimed: !cur });
    }
    return json({ error: "relay already paired to another key" }, 409);
  }

  async report(b) {
    const logs = (await this.st.get("logs")) || {};
    for (const [n, t] of Object.entries(b.logs || {})) logs[n] = { text: String(t).slice(-MAX_LOG), at: now() };
    await this.st.put("logs", logs);
    await this.st.put("report", { status: b.status || {}, at: now() });
    return json({ ok: true });
  }

  async poll(wait) {
    const end = now() + wait * 1000;
    await this.st.put("lastPoll", now());
    for (;;) {
      const q = (await this.st.get("queue")) || [];
      const fresh = q.filter((c) => !c.delivered);
      if (fresh.length || now() >= end) {
        for (const c of q) if (!c.delivered) c.delivered = now();
        await this.st.put("queue", q.filter((c) => now() - c.created < RESULT_TTL).slice(-MAX_QUEUE));
        return json({ commands: fresh.map(({ id, action, args }) => ({ id, action, args })) });
      }
      await sleep(700);
    }
  }

  async result(b) {
    const q = (await this.st.get("queue")) || [];
    const c = q.find((x) => x.id === b.id);
    if (c) { c.done = now(); c.ok = !!b.ok; c.output = b.output; await this.st.put("queue", q); }
    return json({ ok: !!c });
  }

  async enqueue(action, args) {
    const q = (await this.st.get("queue")) || [];
    const seq = ((await this.st.get("seq")) || 0) + 1;
    await this.st.put("seq", seq);
    const c = { id: "c" + seq, action, args: args || {}, created: now() };
    q.push(c);
    await this.st.put("queue", q.slice(-MAX_QUEUE));
    return c.id;
  }

  async waitFor(id, secs) {
    const end = now() + secs * 1000;
    for (;;) {
      const q = (await this.st.get("queue")) || [];
      const c = q.find((x) => x.id === id);
      if (!c) return { id, state: "unknown" };
      if (c.done) return { id, state: "done", ok: c.ok, output: c.output };
      if (now() >= end) return { id, state: c.delivered ? "running on the phone" : "waiting for the phone (is Strata+ open?)" };
      await sleep(700);
    }
  }

  async seen() {
    const lp = await this.st.get("lastPoll"), r = await this.st.get("report");
    const ago = (t) => (t ? Math.round((now() - t) / 1000) + "s ago" : "never");
    return { last_poll: ago(lp), last_report: ago(r && r.at), online: !!lp && now() - lp < 40e3 };
  }

  // ---- MCP (Streamable HTTP, JSON responses only) ----
  async mcp(msg) {
    if (Array.isArray(msg)) {
      const out = [];
      for (const m of msg) { const r = await this.rpc(m); if (r) out.push(r); }
      return out.length ? json(out) : new Response(null, { status: 202 });
    }
    const r = await this.rpc(msg);
    return r ? json(r) : new Response(null, { status: 202 });
  }

  async rpc(m) {
    if (!m || m.id === undefined || m.id === null) return null; // notification
    const ok = (result) => ({ jsonrpc: "2.0", id: m.id, result });
    const err = (code, message) => ({ jsonrpc: "2.0", id: m.id, error: { code, message } });
    switch (m.method) {
      case "initialize":
        return ok({
          protocolVersion: (m.params && m.params.protocolVersion) || "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "strata-relay", version: "1.0.0" },
          instructions: "Live link to Strata+ (hihellohejo's LiveContainer fork) on their iPhone. Start with strata_status. " +
            "Use strata_command to act on the phone; it only works while Strata+ is open or was just backgrounded.",
        });
      case "ping": return ok({});
      case "tools/list": return ok({ tools: TOOLS });
      case "tools/call": {
        const name = m.params && m.params.name, a = (m.params && m.params.arguments) || {};
        try { return ok(await this.tool(name, a)); }
        catch (e) { return ok({ content: [{ type: "text", text: "Error: " + (e.message || e) }], isError: true }); }
      }
      default: return err(-32601, "method not found: " + m.method);
    }
  }

  async tool(name, a) {
    const text = (o) => ({ content: [{ type: "text", text: typeof o === "string" ? o : JSON.stringify(o, null, 2) }] });
    if (name === "strata_status") {
      const r = await this.st.get("report");
      return text({ connection: await this.seen(), report: r ? r.status : "Strata+ hasn't reported yet." });
    }
    if (name === "strata_logs") {
      const logs = (await this.st.get("logs")) || {};
      const names = Object.keys(logs);
      if (!a.name) return text({ logs: names.map((n) => ({ name: n, bytes: logs[n].text.length, updated: new Date(logs[n].at).toISOString() })) });
      const l = logs[a.name] || logs[names.find((n) => n.includes(a.name)) || ""];
      if (!l) return text("No log named " + a.name + ". Available: " + names.join(", "));
      const lines = l.text.split("\n"), t = Math.max(1, Math.min(2000, a.tail_lines || 300));
      return text(lines.slice(-t).join("\n"));
    }
    if (name === "strata_command") {
      if (!a.action) throw new Error("action is required");
      const id = await this.enqueue(String(a.action), a.args || {});
      return text(await this.waitFor(id, Math.max(0, Math.min(55, a.wait_seconds ?? 25))));
    }
    if (name === "strata_result") return text(await this.waitFor(String(a.id), Math.max(0, Math.min(55, a.wait_seconds ?? 10))));
    throw new Error("unknown tool " + name);
  }
}

const TOOLS = [
  { name: "strata_status", description: "Latest status report from Strata+ on the phone: Strata version, certificate/JIT-less state, installed apps, tweaks, update channels, GameMenu versions, last errors, and whether the phone is online right now.",
    inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "strata_logs", description: "Game and menu logs uploaded by Strata+ (GameMenu, EggMenu, updater, Strata+ agent). Call with no name to list them, or a name (or part of one) for its last lines.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, tail_lines: { type: "integer", minimum: 1, maximum: 2000 } } }, annotations: { readOnlyHint: true } },
  { name: "strata_command", description: "Run an action on the phone through Strata+ and wait for its answer.\n" + ACTIONS,
    inputSchema: { type: "object", required: ["action"], properties: {
      action: { type: "string" }, args: { type: "object", additionalProperties: true },
      wait_seconds: { type: "integer", minimum: 0, maximum: 55, description: "how long to wait for the phone (default 25)" } } } },
  { name: "strata_result", description: "Check on a command that was still running when strata_command returned.",
    inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" }, wait_seconds: { type: "integer", minimum: 0, maximum: 55 } } },
    annotations: { readOnlyHint: true } },
];
