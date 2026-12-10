// The Model Context Protocol, with none of the product in it.
// Streamable HTTP: one POST endpoint. The answer is a single JSON object, or one Server-Sent Event when the
// client can read only an event stream. stdio (newline JSON on stdin and stdout) is a separate program that
// forwards here; this file is the shared message handling.
// A sibling product can copy this file and pass its own tools. Do not import the app from here.

export const MCP_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const str = (v, max = 300) => String(v ?? '').slice(0, max);

// A browser page on another site must not be able to call a server that is listening on this computer
// (DNS rebinding). Callers with no Origin are the normal ones: Claude, ChatGPT and Claude Code.
export function originOk(origin, selfOrigin) {
  if (origin == null || origin === '') return true;
  let u;
  try { u = new URL(String(origin)); } catch { return false; }
  if (selfOrigin && u.origin === selfOrigin) return true;
  return (u.protocol === 'http:' || u.protocol === 'https:') && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
}

// What the client said it can read. No Accept header means JSON: the first sign-in check often sends none,
// and answering 406 there would hide the sign-in instructions. An Accept that names neither is refused.
export function responseMode(accept) {
  const a = String(accept || '').toLowerCase();
  if (!a.trim()) return 'json';
  const json = a.includes('application/json') || a.includes('*/*');
  const sse = a.includes('text/event-stream');
  if (!json && !sse) return '';
  return json ? 'json' : 'sse';
}

// A header we do not speak as a date is refused. A newer date is allowed through: initialize already told the
// client which version we speak, and rejecting the rest of the session would lock out a client that is ahead of us.
export function protocolHeaderOk(header) {
  const v = String(header || '');
  if (!v) return true;
  return /^\d{4}-\d{2}-\d{2}$/.test(v);
}

export function toolDescriptors(tools) {
  return tools.map((t) => ({
    name: t.name, title: t.title, description: t.description,
    annotations: { title: t.title, ...t.annotations },
    inputSchema: { type: 'object', properties: t.props, ...(t.required?.length ? { required: t.required } : {}), additionalProperties: false },
  }));
}

// One JSON-RPC message. `body: null` means HTTP 202 with an empty body (a notification, which needs no answer).
export async function handleMcp(msg, { user, tools, serverInfo, instructions, scopeDenied, log }) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (msg?.jsonrpc === '2.0' && ('result' in (msg || {}) || 'error' in (msg || {}))) return { httpStatus: 202, body: null };
    return { httpStatus: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one JSON-RPC 2.0 message.' } } };
  }
  if (msg.id === undefined || msg.id === null) return { httpStatus: 202, body: null };
  const ok = (result) => ({ httpStatus: 200, body: { jsonrpc: '2.0', id: msg.id, result } });
  const err = (code, message) => ({ httpStatus: 200, body: { jsonrpc: '2.0', id: msg.id, error: { code, message } } });
  const p = msg.params && typeof msg.params === 'object' ? msg.params : {};
  switch (msg.method) {
    case 'initialize':
      return ok({
        protocolVersion: MCP_PROTOCOLS.includes(p.protocolVersion) ? p.protocolVersion : MCP_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo,
        instructions: typeof instructions === 'function' ? instructions(user) : String(instructions || ''),
      });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: toolDescriptors(tools) });
    case 'tools/call': {
      const tool = tools.find((t) => t.name === p.name);
      if (!tool) return err(-32602, `There is no tool called ${str(p.name, 60)}.`);
      const need = tool.scope || 'read';
      if (!String(user.scope || '').split(' ').includes(need)) {
        const text = scopeDenied ? scopeDenied(tool, user) : `This connection cannot use ${tool.name}.`;
        return ok({ content: [{ type: 'text', text }], isError: true });
      }
      const args = p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments) ? p.arguments : {};
      const missing = (tool.required || []).filter((k) => args[k] === undefined || args[k] === null || args[k] === '');
      if (missing.length) return ok({ content: [{ type: 'text', text: `Missing: ${missing.join(', ')}.` }], isError: true });
      try {
        const out = await tool.run(user, args);
        return ok({ content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out });
      } catch (e) {
        if (!(Number.isInteger(e.status) && e.status < 500)) log?.('connector tool failed', tool.name, e.stack || e.message);
        return ok({ content: [{ type: 'text', text: Number.isInteger(e.status) && e.status < 500 ? e.message : 'Something went wrong on our side.' }], isError: true });
      }
    }
    default: return err(-32601, `Method not found: ${str(msg.method, 60)}`);
  }
}

export function writeMcp(res, { httpStatus, body, mode, headers = {} }) {
  if (body == null) {
    res.writeHead(httpStatus, { ...headers, 'Content-Length': 0 });
    res.end();
    return;
  }
  const json = JSON.stringify(body);
  if (mode === 'sse') {
    const raw = `event: message\ndata: ${json}\n\n`;
    res.writeHead(httpStatus, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Length': Buffer.byteLength(raw) });
    res.end(raw);
    return;
  }
  res.writeHead(httpStatus, { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(json) });
  res.end(json);
}
