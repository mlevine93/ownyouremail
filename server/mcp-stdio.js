#!/usr/bin/env node
// Local MCP for apps that can only start a program, not call a web address (stdio).
// It forwards each message to a running Own Your Email. The app has to be running already.
//
//   OYE_URL=https://mail.example.com OYE_TOKEN=oyek_... node server/mcp-stdio.js
//
// On Windows, from the project folder, in PowerShell:
//   $env:OYE_URL="https://mail.example.com"; $env:OYE_TOKEN="oyek_..."; node server\mcp-stdio.js
//
// Nothing but MCP messages is written to stdout. Notes go to stderr, and the key is never printed.

const url = String(process.env.OYE_URL || '').replace(/\/+$/, '');
const token = String(process.env.OYE_TOKEN || '').trim();
if (!url || !token) {
  console.error('Set OYE_URL to your Own Your Email address (no /mcp on the end) and OYE_TOKEN to an assistant key from Settings, Connected apps.');
  process.exit(1);
}
const endpoint = url.endsWith('/mcp') ? url : `${url}/mcp`;

const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

async function forward(text) {
  let msg;
  try { msg = JSON.parse(text); }
  catch { out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'That was not JSON.' } }); return; }
  let r;
  try {
    r = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify(msg),
    });
  } catch (e) {
    console.error(String(e.message || e).slice(0, 200));
    if (msg.id != null) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Could not reach Own Your Email. Check that it is running and OYE_URL is its address.' } });
    return;
  }
  if (r.status === 202) return;
  const raw = await r.text();
  if (r.status === 401 || r.status === 403) {
    if (msg.id != null) out({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: r.status === 403 ? 'This address was refused.' : 'The assistant key was refused. Make a new one in Settings, under Connected apps.' } });
    return;
  }
  if (!raw) return;
  const type = r.headers.get('content-type') || '';
  if (type.includes('text/event-stream')) {
    for (const line of raw.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data) process.stdout.write(data.endsWith('\n') ? data : data + '\n');
    }
    return;
  }
  process.stdout.write(raw.endsWith('\n') ? raw : raw + '\n');
}

// One at a time, so two answers can never get mixed together on stdout.
let chain = Promise.resolve();
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).replace(/\r$/, '').trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    chain = chain.then(() => forward(line)).catch((e) => console.error(String(e.message || e).slice(0, 200)));
  }
});
process.stdin.on('end', () => { chain.then(() => process.exit(0)); });
