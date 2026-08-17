/**
 * Programmable mock llama-server for adapter tests.
 *
 * Includes a faithful re-implementation of the Qwen template's control-message
 * rule (`num_sys` = length of the contiguous leading run of system/developer
 * messages) so tests can assert that a request would or would not raise
 * "System message must be at the beginning." upstream.
 */

import http from 'node:http';

/** Mirrors the real template: instructions becomes a leading system message. */
export function simulateJinja(body) {
  const messages = [];
  if (typeof body.instructions === 'string' && body.instructions.length > 0) {
    messages.push({ role: 'system' });
  }
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (item && typeof item === 'object' && typeof item.role === 'string' && (item.type === undefined || item.type === 'message')) {
      messages.push({ role: item.role });
    } else {
      messages.push({ role: '_nonmessage' });
    }
  }
  let numSys = 0;
  for (let i = 0; i < messages.length; i += 1) {
    if (numSys === i && (messages[i].role === 'system' || messages[i].role === 'developer')) numSys += 1;
  }
  for (let i = numSys; i < messages.length; i += 1) {
    if (messages[i].role === 'system' || messages[i].role === 'developer') {
      return { ok: false, error: 'Jinja Exception: System message must be at the beginning.' };
    }
  }
  return { ok: true, numSys };
}

export async function startMockUpstream(options = {}) {
  const state = {
    requests: [],
    aborted: false,
    /** Resolves once the mock has observed a client disconnect. */
    abortSeen: null,
  };
  let signalAbort;
  state.abortSeen = new Promise((r) => {
    signalAbort = r;
  });

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const record = { method: req.method, url: req.url, headers: req.headers, raw };
      state.requests.push(record);

      // Only the RESPONSE stream is a valid disconnect signal. `req`'s 'close'
      // fires as soon as the request body is fully received, which is normal
      // and happens long before a streaming response finishes.
      res.on('close', () => {
        if (!res.writableEnded) {
          state.aborted = true;
          signalAbort(true);
        }
      });

      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      if (options.handler) {
        options.handler(req, res, { raw, state });
        return;
      }

      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad json at mock' }));
        return;
      }

      // Enforce the real template rule.
      const jinja = simulateJinja(body);
      if (!jinja.ok) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 500, message: jinja.error, type: 'server_error' } }));
        return;
      }

      if (body.stream === true) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.flushHeaders();
        res.write('event: response.created\ndata: {"type":"response.created"}\n\n');
        // Hold the stream open so tests can prove bytes arrive before completion.
        const timer = setTimeout(() => {
          if (res.writableEnded) return;
          res.write('event: response.output_text.delta\ndata: {"delta":"hi"}\n\n');
          res.write('event: response.completed\ndata: {"type":"response.completed"}\n\n');
          res.end();
        }, options.streamDelayMs ?? 150);
        res.on('close', () => clearTimeout(timer));
        return;
      }

      const respond = () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        // Echo the received body so tests can assert exactly what was forwarded.
        res.end(JSON.stringify({ object: 'response', status: 'completed', echo: body }));
      };
      if (options.responseDelayMs) {
        const t = setTimeout(respond, options.responseDelayMs);
        res.on('close', () => clearTimeout(t));
      } else {
        respond();
      }
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  state.port = server.address().port;
  state.close = () =>
    new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    });
  return state;
}
