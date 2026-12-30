import http from "node:http";

export interface Seen {
  model: string;
  body: any;
}
/** What the fake model answers: text (structured output) or tool calls. */
export type Answer = { text?: string; tools?: { name: string; input: unknown }[]; status?: number; error?: string };

/** A local stand-in for the Claude API: streaming messages and batches, scripted by `reply`. */
export async function fakeClaude(reply: (body: any, n: number) => Answer) {
  const seen: Seen[] = [];
  const batches = new Map<string, { requests: any[]; polls: number; cancelled: boolean }>();
  const control = { batchPolls: 1, created: 0 };
  let ids = 0;
  const message = (body: any, a: Answer) => ({
    id: `msg_${++ids}`,
    type: "message",
    role: "assistant",
    model: body.model,
    content: [...(a.text !== undefined ? [{ type: "text", text: a.text }] : []), ...(a.tools ?? []).map((t) => ({ type: "tool_use", id: `toolu_${++ids}`, name: t.name, input: t.input }))],
    stop_reason: a.tools?.length ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 },
  });
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const url = req.url!.split("?")[0];
      const json = (v: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(v));
      const batchView = (id: string) => {
        const b = batches.get(id)!;
        const ended = b.cancelled || b.polls >= control.batchPolls;
        return { id, type: "message_batch", processing_status: ended ? "ended" : "in_progress", cancel_initiated_at: b.cancelled ? new Date().toISOString() : null, request_counts: {}, results_url: `http://127.0.0.1:${port}/v1/messages/batches/${id}/results` };
      };
      if (url === "/v1/messages/batches" && req.method === "POST") {
        const id = `msgbatch_${++ids}`;
        control.created++;
        batches.set(id, { requests: JSON.parse(raw).requests, polls: 0, cancelled: false });
        return json(batchView(id));
      }
      const m = url.match(/^\/v1\/messages\/batches\/([^/]+)(\/results|\/cancel)?$/);
      if (m) {
        const b = batches.get(m[1]);
        if (!b) return json({ type: "error", error: { type: "not_found_error", message: "no batch" } }, 404);
        if (m[2] === "/cancel") b.cancelled = true;
        else if (!m[2]) b.polls++;
        if (m[2] !== "/results") return json(batchView(m[1]));
        const lines = b.requests.map((r) => {
          if (b.cancelled) return { custom_id: r.custom_id, result: { type: "canceled" } };
          seen.push({ model: r.params.model, body: { ...r.params, batch: true } });
          return { custom_id: r.custom_id, result: { type: "succeeded", message: message(r.params, reply(r.params, seen.length)) } };
        });
        // Any order is allowed; reverse it to prove results are matched by id.
        return res.writeHead(200, { "content-type": "application/x-jsonl" }).end(lines.reverse().map((l) => JSON.stringify(l)).join("\n"));
      }
      const body = JSON.parse(raw);
      seen.push({ model: body.model, body });
      const a = reply(body, seen.length);
      if (a.status) return json({ type: "error", error: { type: "api_error", message: a.error ?? "error" } }, a.status);
      const msg = message(body, a);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", { message: { ...msg, content: [], stop_reason: null } });
      msg.content.forEach((b: any, index: number) => {
        if (b.type === "text") {
          ev("content_block_start", { index, content_block: { type: "text", text: "" } });
          ev("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
        } else {
          ev("content_block_start", { index, content_block: { ...b, input: {} } });
          ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
        }
        ev("content_block_stop", { index });
      });
      ev("message_delta", { delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: msg.usage });
      ev("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, seen, control, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) };
}

/** A tiny portal with a login page, a home page and one form. */
export async function fakePortal() {
  const server = http.createServer((req, res) => {
    const html = (body: string, headers = {}) => res.writeHead(200, { "content-type": "text/html", ...headers }).end(`<!doctype html><title>Portal</title><body>${body}</body>`);
    const home = `<h1>Home</h1><button onclick="this.nextElementSibling.textContent='Saved'">Save</button><p></p>`;
    // A public site, and one whose only way in is a "Sign in" button on its home page.
    if (req.url === "/open/") return html(home);
    if (req.url === "/pop/") return html(/pop=1/.test(req.headers.cookie ?? "") ? home : `<button onclick="this.nextElementSibling.hidden=false">Sign in</button><form hidden method="post" action="/pop-login"><label>Email <input name="e"></label><label>Password <input name="p" type="password"></label><button>Sign in</button></form>`);
    if (req.url === "/pop-login") {
      let raw = "";
      req.on("data", (c) => (raw += c));
      return void req.on("end", () => res.writeHead(302, { location: "/pop/", ...(/p=right/.test(raw) ? { "set-cookie": "pop=1; Path=/" } : {}) }).end());
    }
    if (req.url === "/login" && req.method === "GET") return html(`<form method="post" action="/login"><label>Email <input name="e"></label><label>Password <input name="p" type="password"></label><button>Log in</button></form>`);
    if (req.url === "/login") return res.writeHead(302, { location: "/", "set-cookie": "s=1; Path=/" }).end();
    if (!/s=1/.test(req.headers.cookie ?? "")) return res.writeHead(302, { location: "/login" }).end();
    html(`<h1>Home</h1><ul>${Array.from({ length: 60 }, (_, i) => `<li>Order ${i}</li>`).join("")}</ul><button onclick="this.nextElementSibling.textContent='Saved'">Save</button><p></p>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) };
}
