import test from 'node:test';
import assert from 'node:assert/strict';

import { createAdapterServer } from '../src/server.js';
import { resolveConfig } from '../src/config.js';
import { startMockUpstream } from './helpers/mock-upstream.js';
import { upstreamAgent } from '../src/proxy.js';
import { REPRO } from './helpers/repro.js';

/** Start an adapter on an ephemeral port pointed at `upstreamPort`. */
async function startAdapter(upstreamPort, overrides = {}) {
  const logs = [];
  const { server, config } = createAdapterServer({
    config: resolveConfig({}, { port: 0, upstreamPort, upstreamHost: '127.0.0.1', ...overrides }),
    logSink: (line) => logs.push(line),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port,
    logs,
    base: `http://127.0.0.1:${port}`,
    config,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(r);
      }),
  };
}

async function freePort() {
  const { createServer } = await import('node:net');
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

// ---------------------------------------------------------------------------
// 1. Health endpoint
// ---------------------------------------------------------------------------
test('T01 /health reports adapter and upstream status', async (t) => {
  const mock = await startMockUpstream();
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const res = await fetch(`${a.base}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.adapter, 'codex-llama-adapter');
  assert.equal(body.upstream.reachable, true);
  assert.equal(body.diagnostic_mode, false);
});

test('T01b /health degrades to 503 when llama-server is down', async (t) => {
  const dead = await freePort();
  const a = await startAdapter(dead);
  t.after(() => a.close());

  const res = await fetch(`${a.base}/health`);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.status, 'degraded');
  assert.equal(body.upstream.reachable, false);
});

// ---------------------------------------------------------------------------
// 2. Backend unavailable produces 502
// ---------------------------------------------------------------------------
test('T02 unavailable backend produces a 502 attributed to the adapter', async (t) => {
  const dead = await freePort();
  const a = await startAdapter(dead);
  t.after(() => a.close());

  const res = await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(REPRO),
  });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error.code, 'upstream_unavailable');
  assert.match(body.error.origin, /codex-llama-adapter/);
  assert.match(body.error.message, /Local adapter could not reach llama-server/);

  assert.equal(JSON.parse(a.logs.at(-1)).upstream_available, false);
});

// ---------------------------------------------------------------------------
// 3. Malformed JSON produces 400
// ---------------------------------------------------------------------------
test('T03 malformed JSON produces 400 from the adapter', async (t) => {
  const mock = await startMockUpstream();
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const res = await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"model": "x", "input": [ ',
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.code, 'invalid_json');
  assert.match(body.error.origin, /codex-llama-adapter/);
  assert.equal(mock.requests.length, 0, 'malformed requests never reach llama-server');
});

// ---------------------------------------------------------------------------
// 4/20 (mock half). The repro reaches the upstream in template-legal form.
// ---------------------------------------------------------------------------
test('T04-proxy the repro passes the upstream template check through the adapter', async (t) => {
  const mock = await startMockUpstream();
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  // Direct to the mock: fails exactly like the real llama-server.
  const direct = await fetch(`http://127.0.0.1:${mock.port}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(REPRO),
  });
  assert.equal(direct.status, 500);
  assert.match((await direct.json()).error.message, /System message must be at the beginning/);

  // Through the adapter: succeeds.
  const viaAdapter = await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(REPRO),
  });
  assert.equal(viaAdapter.status, 200);
  const echoed = (await viaAdapter.json()).echo;
  assert.equal(echoed.input[0].role, 'system');
  assert.ok(echoed.input[0].content[0].text.includes('answer briefly'));
  assert.equal(echoed.max_output_tokens, 8);
  assert.equal(echoed.model, 'Qwen3.8-27B-NVFP4-MTP-MEDIUM');
});

// ---------------------------------------------------------------------------
// 13-proxy. Unsupported control content -> 422, request never forwarded.
// ---------------------------------------------------------------------------
test('T13-proxy unsupported control content yields 422 and is not forwarded', async (t) => {
  const mock = await startMockUpstream();
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const res = await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u' }] },
        { type: 'message', role: 'developer', content: [{ type: 'input_image', image_url: 'data:x' }] },
      ],
    }),
  });
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.equal(body.error.code, 'unsupported_control_content');
  assert.match(body.error.message, /refused to transform/);
  assert.equal(body.error.detail.partType, 'input_image');
  assert.equal(mock.requests.length, 0);
});

// ---------------------------------------------------------------------------
// 15. Non-streaming response passthrough
// ---------------------------------------------------------------------------
test('T15 non-streaming responses pass through with status and body intact', async (t) => {
  const mock = await startMockUpstream();
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const payload = {
    model: 'm',
    input: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'lead' }] },
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    stream: false,
  };
  const res = await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  const body = await res.json();
  assert.equal(body.status, 'completed');
  // Untouched request forwarded byte-identically.
  assert.deepEqual(body.echo, payload);
  assert.equal(JSON.parse(a.logs.at(-1)).normalized, false);
});

test('T15b /v1/models and other discovery endpoints proxy unchanged', async (t) => {
  const mock = await startMockUpstream({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-custom': 'kept' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'Qwen' }], path: req.url }));
    },
  });
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const res = await fetch(`${a.base}/v1/models`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-custom'), 'kept');
  const body = await res.json();
  assert.equal(body.path, '/v1/models');
  assert.deepEqual(body.data, [{ id: 'Qwen' }]);
});

// ---------------------------------------------------------------------------
// 16. Streaming SSE passthrough without full buffering
// ---------------------------------------------------------------------------
test('T16 SSE events reach the client before the upstream finishes', async (t) => {
  const STREAM_DELAY = 400;
  const mock = await startMockUpstream({ streamDelayMs: STREAM_DELAY });
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const started = Date.now();
  const res = await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...REPRO, stream: true }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let firstChunkAt = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (firstChunkAt === null) firstChunkAt = Date.now() - started;
    chunks.push(decoder.decode(value, { stream: true }));
  }
  const endedAt = Date.now() - started;

  // The proof of non-buffering: the first event arrived well before the
  // upstream sent its final event.
  assert.ok(
    firstChunkAt < STREAM_DELAY / 2,
    `first chunk at ${firstChunkAt}ms should precede upstream completion at ~${STREAM_DELAY}ms`,
  );
  assert.ok(endedAt >= STREAM_DELAY - 50, `stream ended at ${endedAt}ms, expected >= ~${STREAM_DELAY}ms`);
  assert.ok(chunks.length >= 2, 'events were delivered incrementally, not as one blob');

  // Event boundaries preserved verbatim.
  const all = chunks.join('');
  assert.ok(all.includes('event: response.created\ndata: {"type":"response.created"}\n\n'));
  assert.ok(all.includes('event: response.output_text.delta\ndata: {"delta":"hi"}\n\n'));
  assert.ok(all.endsWith('\n\n'));

  // Normalization still applied on the streaming path.
  const sent = JSON.parse(mock.requests.at(-1).raw);
  assert.equal(sent.stream, true);
  assert.equal(sent.input[0].role, 'system');
});

// ---------------------------------------------------------------------------
// 17. Client cancellation closes the upstream request
// ---------------------------------------------------------------------------
test('T17 client cancellation propagates to llama-server', async (t) => {
  const mock = await startMockUpstream({ streamDelayMs: 5000 });
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const controller = new AbortController();
  const res = await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...REPRO, stream: true }),
    signal: controller.signal,
  });
  const reader = res.body.getReader();
  await reader.read(); // first SSE event
  controller.abort();

  const seen = await Promise.race([
    mock.abortSeen,
    new Promise((r) => setTimeout(() => r(false), 3000)),
  ]);
  assert.equal(seen, true, 'upstream must observe the disconnect instead of generating to completion');
  assert.equal(mock.aborted, true);
});

// ---------------------------------------------------------------------------
// 18. Logs contain metadata but no prompt text
// ---------------------------------------------------------------------------
test('T18 default logs carry metadata only, never prompt content', async (t) => {
  const mock = await startMockUpstream();
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const SECRETS = ['SUPERSECRET-USER-TEXT', 'SUPERSECRET-DEV-TEXT', 'SUPERSECRET-INSTRUCTIONS',
                   'SUPERSECRET-TOOL-ARGS', 'SUPERSECRET-IMAGE-DATA'];
  await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer SUPERSECRET-TOKEN',
    },
    body: JSON.stringify({
      instructions: 'SUPERSECRET-INSTRUCTIONS',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'SUPERSECRET-USER-TEXT' },
            { type: 'input_image', image_url: 'data:image/png;base64,SUPERSECRET-IMAGE-DATA' },
          ],
        },
        { type: 'function_call', call_id: 'c1', name: 'shell', arguments: 'SUPERSECRET-TOOL-ARGS' },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'SUPERSECRET-DEV-TEXT' }] },
      ],
    }),
  });

  const joined = a.logs.join('\n');
  for (const s of [...SECRETS, 'SUPERSECRET-TOKEN']) {
    assert.ok(!joined.includes(s), `log leaked ${s}`);
  }

  // ...but the required metadata IS present.
  const rec = JSON.parse(a.logs.at(-1));
  assert.equal(rec.event, 'request');
  assert.ok(rec.ts && rec.request_id);
  assert.equal(rec.endpoint, '/v1/responses');
  assert.equal(rec.streaming, false);
  assert.equal(rec.status, 200);
  assert.equal(typeof rec.duration_ms, 'number');
  assert.equal(rec.normalized, true);
  assert.equal(rec.relocated_count, 2);
  assert.deepEqual(rec.relocated_roles, ['instructions', 'developer']);
  assert.equal(rec.input_item_count, 3);
  assert.equal(rec.upstream_available, true);
});

// ---------------------------------------------------------------------------
// 19. A simulated upstream Jinja 500 is reported accurately
// ---------------------------------------------------------------------------
test('T19 upstream 500 is relayed verbatim, not disguised as a disconnect', async (t) => {
  const jinja = {
    error: { code: 500, message: 'Jinja Exception: System message must be at the beginning.', type: 'server_error' },
  };
  const mock = await startMockUpstream({
    handler: (req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify(jinja));
    },
  });
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const res = await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(REPRO),
  });
  assert.equal(res.status, 500, 'upstream status preserved');
  assert.deepEqual(await res.json(), jinja, 'upstream body preserved verbatim');

  const rec = JSON.parse(a.logs.at(-1));
  assert.equal(rec.status, 500);
  assert.equal(rec.upstream_available, true, 'a semantic 500 is not misreported as a network fault');
});

// ---------------------------------------------------------------------------
// Timeout -> 504 (only when a timeout is configured)
// ---------------------------------------------------------------------------
test('T-timeout configured upstream timeout produces 504', async (t) => {
  const mock = await startMockUpstream({ responseDelayMs: 2000 });
  const a = await startAdapter(mock.port, { upstreamTimeoutMs: 150 });
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const res = await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...REPRO, input: [REPRO.input[0]] }),
  });
  assert.equal(res.status, 504);
  const body = await res.json();
  assert.equal(body.error.code, 'upstream_timeout');
  assert.match(body.error.origin, /codex-llama-adapter/);
});

// ---------------------------------------------------------------------------
// Local-only binding
// ---------------------------------------------------------------------------
test('T-bind refuses to configure a non-loopback host', () => {
  assert.throws(() => resolveConfig({ ADAPTER_HOST: '0.0.0.0' }), /refuses to bind to non-loopback/);
  assert.throws(() => resolveConfig({ ADAPTER_HOST: '192.168.1.50' }), /refuses to bind to non-loopback/);
  assert.equal(resolveConfig({}).host, '127.0.0.1');
});

// ---------------------------------------------------------------------------
// Header hygiene
// ---------------------------------------------------------------------------
test('T-headers authorization is forwarded, hop-by-hop headers are dropped', async (t) => {
  const mock = await startMockUpstream();
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer tok',
      'x-codex-custom': 'preserved',
    },
    body: JSON.stringify(REPRO),
  });

  const got = mock.requests.at(-1).headers;
  assert.equal(got.authorization, 'Bearer tok');
  assert.equal(got['x-codex-custom'], 'preserved');
  assert.equal(got.host, `127.0.0.1:${mock.port}`);
  assert.equal(got['transfer-encoding'], undefined);
  // content-length recomputed for the rewritten body.
  assert.equal(Number(got['content-length']), Buffer.byteLength(mock.requests.at(-1).raw));
});

// ---------------------------------------------------------------------------
// REGRESSION: long upstream silence must NOT truncate the stream.
//
// Node 19+ http.globalAgent carries timeout:5000 (socket idle). Using it made
// the adapter destroy any stream that paused >5s — exactly what a cold prefill
// after Codex compaction does — surfacing in Codex as
// "stream disconnected before completion ... error decoding response body".
// ---------------------------------------------------------------------------
test('T-stall upstream silence beyond 5s does not truncate the stream', async (t) => {
  const STALL = 7000;
  const mock = await startMockUpstream({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.flushHeaders();
      // Open the stream, then say nothing at all for STALL ms (cold prefill).
      const t = setTimeout(() => {
        if (res.writableEnded) return;
        res.write('event: response.output_text.delta\ndata: {"delta":"hi"}\n\n');
        res.write('event: response.completed\ndata: {"type":"response.completed"}\n\n');
        res.end();
      }, STALL);
      res.on('close', () => clearTimeout(t));
    },
  });
  const a = await startAdapter(mock.port, { upstreamTimeoutMs: 0 });
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const started = Date.now();
  const res = await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...REPRO, stream: true }),
  });
  assert.equal(res.status, 200);

  let body = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body) body += decoder.decode(chunk, { stream: true });
  const elapsed = Date.now() - started;

  assert.ok(elapsed >= STALL - 200, `stream ended at ${elapsed}ms, expected to survive the ${STALL}ms stall`);
  assert.ok(body.includes('response.completed'), 'completion event must survive a long upstream pause');
  assert.equal(mock.aborted, false, 'adapter must not have hung up on llama-server');

  const rec = JSON.parse(a.logs.at(-1));
  assert.equal(rec.status, 200);
  assert.ok(!rec.stream_truncated, 'stream must not be recorded as truncated');
}, { timeout: 30000 });

test('T-stall mid-stream gaps beyond 5s do not truncate', async (t) => {
  const mock = await startMockUpstream({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      res.write('event: a\ndata: {"i":1}\n\n');
      // First byte arrives fast, then a long pause mid-generation.
      const t = setTimeout(() => {
        if (res.writableEnded) return;
        res.write('event: b\ndata: {"i":2}\n\n');
        res.write('event: response.completed\ndata: {}\n\n');
        res.end();
      }, 6500);
      res.on('close', () => clearTimeout(t));
    },
  });
  const a = await startAdapter(mock.port, { upstreamTimeoutMs: 0 });
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const res = await fetch(`${a.base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...REPRO, stream: true }),
  });
  let body = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body) body += decoder.decode(chunk, { stream: true });

  assert.ok(body.includes('"i":1') && body.includes('"i":2'), 'both sides of the gap must arrive');
  assert.ok(body.includes('response.completed'));
}, { timeout: 30000 });

test('T-stall the default config imposes no upstream timeout', () => {
  assert.equal(resolveConfig({}).upstreamTimeoutMs, 0);
  // And the agent we forward through must not carry a hidden socket timeout.
  assert.equal(upstreamAgent.options.timeout, 0);
  assert.notEqual(upstreamAgent, (globalThis.require ?? (() => null)) && undefined);
});

// ---------------------------------------------------------------------------
// AUDIT REGRESSIONS
// ---------------------------------------------------------------------------
import net from 'node:net';

/** CRITICAL: a malformed request target must not take the process down. */
test('T-audit1 malformed request target does not kill the adapter', async (t) => {
  const mock = await startMockUpstream();
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  // `new URL('//[')` throws ERR_INVALID_URL inside the async handler.
  const raw = await new Promise((resolve) => {
    const s = net.connect(a.port, '127.0.0.1', () => {
      s.write('GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    });
    let buf = '';
    s.on('data', (d) => (buf += d.toString()));
    s.on('close', () => resolve(buf));
    s.on('error', () => resolve(buf));
  });
  assert.match(raw, /^HTTP\/1\.1 400/, 'client gets an explicit 400, not a dead socket');

  // The decisive assertion: the adapter is still serving afterwards.
  const health = await fetch(`${a.base}/health`);
  assert.equal(health.status, 200, 'adapter must survive a malformed target');
  const body = await health.json();
  assert.equal(body.adapter, 'codex-llama-adapter');
});

/** The upstream agent must not pool sockets (stale-reuse -> unretried 502). */
test('T-audit2 upstream agent does not reuse pooled sockets', () => {
  assert.equal(upstreamAgent.keepAlive, false);
  assert.equal(upstreamAgent.options.timeout, 0, 'an agent timeout would hit ACTIVE sockets too');
});

/** The adapter must not be the side that closes an idle pooled connection. */
test('T-audit3 server keep-alive outlives a client idle pool', async (t) => {
  const mock = await startMockUpstream();
  const a = await startAdapter(mock.port);
  t.after(async () => {
    await a.close();
    await mock.close();
  });
  assert.ok(a.config.keepAliveTimeoutMs >= 60000, 'must exceed typical client idle-pool timeouts');
  // Read the live values off the running server, not just the config.
  const { server } = createAdapterServer({
    config: resolveConfig({}, { port: 0, upstreamPort: mock.port }),
    logSink: () => {},
  });
  assert.equal(server.keepAliveTimeout, 65000);
  assert.ok(server.headersTimeout > server.keepAliveTimeout, 'headersTimeout must exceed keepAliveTimeout');
  assert.equal(server.requestTimeout, 0, 'no cap on how long receiving a request may take');
  server.close();
});

/** An oversize body must produce a readable 413, not a bare connection reset. */
test('T-audit4 oversize body yields a real 413 the client can read', async (t) => {
  const mock = await startMockUpstream();
  const a = await startAdapter(mock.port, { maxBodyBytes: 64 * 1024 });
  t.after(async () => {
    await a.close();
    await mock.close();
  });

  const big = JSON.stringify({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(200000) }] }] });
  let status = null;
  let body = null;
  try {
    const res = await fetch(`${a.base}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: big,
    });
    status = res.status;
    body = await res.json();
  } catch (err) {
    assert.fail(`client got a transport error instead of a 413: ${err.message}`);
  }
  assert.equal(status, 413);
  assert.equal(body.error.code, 'request_too_large');
  assert.match(body.error.origin, /codex-llama-adapter/);
  assert.equal(mock.requests.length, 0);
});
