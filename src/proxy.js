/**
 * Transport layer: forwards requests to llama-server and streams responses back.
 *
 * Uses node:http directly (no framework, no dependency) so that:
 *   - SSE bytes are relayed verbatim, chunk by chunk, with no buffering;
 *   - event boundaries are never re-chunked into a parser;
 *   - unknown JSON fields are never re-serialised on the response path;
 *   - client disconnects propagate to the upstream socket immediately.
 */

import http from 'node:http';

/**
 * Dedicated upstream agent.
 *
 * CRITICAL: Node 19+ gives http.globalAgent `timeout: 5000` — a 5 second SOCKET
 * IDLE timeout. Using the global agent silently imposes that on every upstream
 * request no matter what the adapter is configured to do, and a token stream
 * that pauses longer than 5s (a cold prefill after Codex compaction easily
 * takes minutes) gets its socket destroyed mid-response. The client then sees a
 * truncated body — Codex reports it as
 * "stream disconnected before completion ... error decoding response body".
 *
 * `timeout: 0` means the socket never idle-times-out. Any timeout must be an
 * explicit, opt-in decision made in resolveConfig, never a hidden default.
 *
 * keepAlive is deliberately OFF. With pooling on, llama-server closes idle
 * keep-alive sockets after ~5s while Node still holds them in freeSockets; a
 * request dispatched into that window dies with ECONNRESET before any response
 * byte, and Node never retries a non-idempotent POST — turning a perfectly good
 * request into a hard 502. A fresh loopback connect costs ~0.1 ms against
 * multi-second generations, so pooling buys nothing and risks a lost run.
 * Note: agent `timeout` cannot be used to bound socket idleness here — it is
 * also applied to ACTIVE sockets, which would reintroduce the truncation bug.
 */
export const upstreamAgent = new http.Agent({
  keepAlive: false,
  timeout: 0,
  maxSockets: 64,
  noDelay: true,
});

/** Connection-scoped headers that must not be forwarded across a proxy hop. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export function filterRequestHeaders(headers, { host, contentLength }) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (HOP_BY_HOP.has(lk)) continue;
    if (lk === 'host') continue;
    if (lk === 'content-length') continue;
    out[k] = v;
  }
  out.host = host;
  if (contentLength !== undefined && contentLength !== null) {
    out['content-length'] = String(contentLength);
  }
  return out;
}

export function filterResponseHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

export class UpstreamError extends Error {
  constructor(kind, message, cause) {
    super(message);
    this.name = 'UpstreamError';
    this.kind = kind; // 'unavailable' | 'timeout'
    this.cause = cause;
  }
}

/**
 * Read the complete request body as a Buffer, with a hard size guard.
 */
export function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let total = 0;
    let settled = false;
    let overLimit = false;
    req.on('data', (c) => {
      if (settled || overLimit) return;
      total += c.length;
      if (maxBytes && total > maxBytes) {
        // Stop buffering immediately (bounds memory) but keep DRAINING the
        // request to completion. Answering mid-upload — or destroying the
        // socket — makes the client see a bare connection reset instead of the
        // explicit local 413, which is precisely the misattribution this
        // adapter exists to prevent.
        overLimit = true;
        chunks = [];
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (overLimit) {
        const err = new Error(`request body exceeded ${maxBytes} bytes`);
        err.code = 'BODY_TOO_LARGE';
        reject(err);
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      // A client that disappears mid-upload is not an oversize body.
      if (!err.code) err.code = 'REQUEST_STREAM_ERROR';
      reject(err);
    });
  });
}

/**
 * Forward one request upstream and pipe the response to the client.
 *
 * Resolves with {status, bytesOut, clientAborted} once the client response has
 * ended. Rejects with UpstreamError before any bytes are written when the
 * upstream is unavailable or times out.
 */
export function forward({
  upstreamHost,
  upstreamPort,
  method,
  path,
  headers,
  bodyBuffer,
  clientReq,
  clientRes,
  timeoutMs = 0,
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let headersSent = false;
    let clientAborted = false;
    let bytesOut = 0;

    const upstreamReq = http.request(
      {
        host: upstreamHost,
        port: upstreamPort,
        method,
        path,
        headers,
        // Never the global agent: see upstreamAgent above.
        agent: upstreamAgent,
        // Streaming generations can be long, so a timeout is strictly opt-in.
        // Omitted entirely when not configured — no hidden default may apply.
        ...(timeoutMs > 0 ? { timeout: timeoutMs } : {}),
      },
      (upstreamRes) => {
        upstreamRes.socket?.setNoDelay(true);

        const outHeaders = filterResponseHeaders(upstreamRes.headers);
        clientRes.writeHead(upstreamRes.statusCode || 502, outHeaders);
        // Push headers out immediately so Codex sees the stream open promptly.
        clientRes.flushHeaders?.();
        headersSent = true;

        upstreamRes.on('data', (chunk) => {
          bytesOut += chunk.length;
          // Relay verbatim. No parsing, no re-framing, no aggregation.
          const ok = clientRes.write(chunk);
          if (!ok) {
            upstreamRes.pause();
            clientRes.once('drain', () => upstreamRes.resume());
          }
        });

        upstreamRes.on('end', () => {
          clientRes.end();
          if (!settled) {
            settled = true;
            resolve({ status: upstreamRes.statusCode || 0, bytesOut, clientAborted });
          }
        });

        upstreamRes.on('error', (err) => {
          clientRes.destroy();
          if (!settled) {
            settled = true;
            resolve({ status: upstreamRes.statusCode || 0, bytesOut, clientAborted, error: err.message });
          }
        });
      },
    );

    upstreamReq.setNoDelay?.(true);

    // Propagate client cancellation to the upstream socket.
    const onClientGone = () => {
      if (clientRes.writableEnded) return;
      clientAborted = true;
      upstreamReq.destroy();
      if (!settled) {
        settled = true;
        resolve({ status: 499, bytesOut, clientAborted: true });
      }
    };
    clientReq.on('aborted', onClientGone);
    clientRes.on('close', () => {
      if (!clientRes.writableEnded) onClientGone();
    });

    // Only ever react to a timeout the operator explicitly asked for.
    if (timeoutMs > 0) {
      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new UpstreamError('timeout', `upstream timed out after ${timeoutMs} ms`));
      });
    }

    upstreamReq.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (clientAborted) {
        resolve({ status: 499, bytesOut, clientAborted: true });
        return;
      }
      if (headersSent) {
        // Too late for a clean error status; drop the connection.
        clientRes.destroy();
        resolve({ status: 0, bytesOut, clientAborted, error: err.message });
        return;
      }
      if (err instanceof UpstreamError) {
        reject(err);
        return;
      }
      reject(new UpstreamError('unavailable', err.message, err));
    });

    if (bodyBuffer && bodyBuffer.length) upstreamReq.write(bodyBuffer);
    upstreamReq.end();
  });
}

/** Lightweight upstream reachability probe used by /health. */
export function probeUpstream({ upstreamHost, upstreamPort, path = '/health', timeoutMs = 3000 }) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: upstreamHost, port: upstreamPort, method: 'GET', path, timeout: timeoutMs },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ reachable: true, status: res.statusCode }));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ reachable: false, error: 'timeout' });
    });
    req.on('error', (err) => resolve({ reachable: false, error: err.code || err.message }));
    req.end();
  });
}
