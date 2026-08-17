/**
 * HTTP surface for the adapter.
 *
 * Routes:
 *   GET  /health          -> adapter status + upstream reachability (local, not proxied)
 *   POST /v1/responses    -> intercepted, normalized, then proxied
 *   *                     -> transparent proxy to llama-server
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';

import { resolveConfig } from './config.js';
import { createLogger, createDiagnosticWriter } from './logging.js';
import { normalizeResponsesRequest, NormalizationError } from './normalize.js';
import { forward, readBody, filterRequestHeaders, UpstreamError, probeUpstream } from './proxy.js';

const ADAPTER_NAME = 'codex-llama-adapter';

function sendJson(res, status, payload) {
  const buf = Buffer.from(JSON.stringify(payload));
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(buf.length),
  });
  res.end(buf);
}

function adapterError(res, status, code, message, detail) {
  sendJson(res, status, {
    error: {
      message,
      type: 'adapter_error',
      code,
      // Make it unmistakable that this is a local semantic rejection and not a
      // network fault, so Codex does not present it as "Reconnecting".
      origin: `${ADAPTER_NAME} (local, 127.0.0.1)`,
      ...(detail ? { detail } : {}),
    },
  });
}

function isResponsesPath(pathname) {
  return pathname === '/v1/responses' || pathname === '/responses';
}

export function createAdapterServer(options = {}) {
  const cfg = options.config || resolveConfig();
  const log =
    options.logger || createLogger({ level: cfg.logLevel, sink: options.logSink, file: cfg.logFile });
  const diagnostics = createDiagnosticWriter(cfg.diagnosticDir);

  if (diagnostics.enabled) {
    log.warn('diagnostic_mode_enabled', {
      dir: diagnostics.dir,
      warning:
        'Diagnostic mode writes COMPLETE request fixtures containing private conversation data to disk.',
    });
  }

  async function handleRequest(req, res) {
    const requestId = randomUUID();
    const startedAt = process.hrtime.bigint();
    const url = new URL(req.url, `http://${cfg.host}:${cfg.port}`);
    const pathname = url.pathname;

    req.socket.setNoDelay(true);
    res.setHeader('x-adapter-request-id', requestId);

    const finish = (fields) => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      log.info('request', {
        request_id: requestId,
        endpoint: pathname,
        method: req.method,
        duration_ms: Math.round(durationMs),
        ...fields,
      });
    };

    // ---- /health : answered locally, never proxied -------------------------
    if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      const upstream = await probeUpstream({
        upstreamHost: cfg.upstreamHost,
        upstreamPort: cfg.upstreamPort,
      });
      const status = upstream.reachable ? 200 : 503;
      sendJson(res, status, {
        status: upstream.reachable ? 'ok' : 'degraded',
        adapter: ADAPTER_NAME,
        // Published so the shutdown script can identify the exact process to
        // stop, instead of guessing from command-line string matching.
        pid: process.pid,
        listen: `${cfg.host}:${cfg.port}`,
        upstream: {
          url: `http://${cfg.upstreamHost}:${cfg.upstreamPort}`,
          reachable: upstream.reachable,
          ...(upstream.status ? { status: upstream.status } : {}),
          ...(upstream.error ? { error: upstream.error } : {}),
        },
        diagnostic_mode: diagnostics.enabled,
      });
      finish({ status, upstream_available: upstream.reachable });
      return;
    }

    // ---- POST /v1/responses : the intercepted path -------------------------
    if (req.method === 'POST' && isResponsesPath(pathname)) {
      let raw;
      try {
        raw = await readBody(req, cfg.maxBodyBytes);
      } catch (err) {
        // A client that vanished mid-upload must not be reported as an
        // oversize body; and the 413 must reach the wire before we hang up.
        if (err.code === 'BODY_TOO_LARGE') {
          adapterError(res, 413, 'request_too_large', `Local adapter rejected the request body: ${err.message}`);
          finish({ status: 413, streaming: null, normalized: false });
        } else {
          finish({ status: 499, streaming: null, normalized: false, client_aborted: true, read_error: err.code });
          res.destroy();
        }
        return;
      }

      if (req.headers['content-encoding']) {
        adapterError(
          res,
          415,
          'unsupported_content_encoding',
          `Local adapter cannot normalize a ${req.headers['content-encoding']}-encoded request body. ` +
            'Send /v1/responses uncompressed.',
        );
        finish({ status: 415, normalized: false });
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(raw.toString('utf8'));
      } catch (err) {
        adapterError(
          res,
          400,
          'invalid_json',
          `Local adapter could not parse the request body as JSON: ${err.message}`,
        );
        finish({ status: 400, normalized: false, bytes_in: raw.length });
        return;
      }

      let result;
      try {
        result = normalizeResponsesRequest(parsed, { positionMode: cfg.controlPositionMode });
      } catch (err) {
        if (err instanceof NormalizationError) {
          adapterError(
            res,
            422,
            err.code,
            `Local adapter refused to transform this request rather than discard information: ${err.message}`,
            err.detail,
          );
          finish({ status: 422, normalized: false, normalization_error: err.code });
          return;
        }
        adapterError(res, 500, 'adapter_failure', `Local adapter failed while normalizing: ${err.message}`);
        finish({ status: 500, normalized: false });
        return;
      }

      const streaming = parsed.stream === true;
      const outBody = result.changed ? Buffer.from(JSON.stringify(result.body)) : raw;

      if (diagnostics.enabled) {
        diagnostics.write(requestId, 'request.original', raw.toString('utf8'));
        if (result.changed) diagnostics.write(requestId, 'request.normalized', outBody.toString('utf8'));
      }

      const headers = filterRequestHeaders(req.headers, {
        host: `${cfg.upstreamHost}:${cfg.upstreamPort}`,
        contentLength: outBody.length,
      });

      try {
        const out = await forward({
          upstreamHost: cfg.upstreamHost,
          upstreamPort: cfg.upstreamPort,
          method: req.method,
          path: req.url,
          headers,
          bodyBuffer: outBody,
          clientReq: req,
          clientRes: res,
          timeoutMs: cfg.upstreamTimeoutMs,
        });
        finish({
          status: out.status,
          streaming,
          normalized: result.report.normalized,
          normalization_reason: result.report.reason,
          relocated_count: result.report.relocatedCount || 0,
          relocated_roles: result.report.relocatedRoles || [],
          carrier: result.report.carrier,
          input_item_count: result.report.inputItemCount,
          client_aborted: out.clientAborted,
          upstream_available: true,
          bytes_out: out.bytesOut,
          // A stream that died after headers were sent must not look like a
          // clean 200 in the log; that is what made this class of fault so
          // hard to diagnose.
          ...(out.error ? { stream_error: out.error, stream_truncated: true } : {}),
        });
      } catch (err) {
        const timeout = err instanceof UpstreamError && err.kind === 'timeout';
        const status = timeout ? 504 : 502;
        adapterError(
          res,
          status,
          timeout ? 'upstream_timeout' : 'upstream_unavailable',
          timeout
            ? `Local adapter timed out waiting for llama-server at ${cfg.upstreamHost}:${cfg.upstreamPort}.`
            : `Local adapter could not reach llama-server at ${cfg.upstreamHost}:${cfg.upstreamPort}: ${err.message}`,
        );
        finish({
          status,
          streaming,
          normalized: result.report.normalized,
          relocated_count: result.report.relocatedCount || 0,
          upstream_available: false,
        });
      }
      return;
    }

    // ---- everything else : transparent proxy -------------------------------
    let raw = Buffer.alloc(0);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        raw = await readBody(req, cfg.maxBodyBytes);
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') {
          adapterError(res, 413, 'request_too_large', `Local adapter rejected the request body: ${err.message}`);
          finish({ status: 413 });
        } else {
          finish({ status: 499, client_aborted: true, read_error: err.code });
          res.destroy();
        }
        return;
      }
    }

    const headers = filterRequestHeaders(req.headers, {
      host: `${cfg.upstreamHost}:${cfg.upstreamPort}`,
      contentLength: req.method === 'GET' || req.method === 'HEAD' ? undefined : raw.length,
    });

    try {
      const out = await forward({
        upstreamHost: cfg.upstreamHost,
        upstreamPort: cfg.upstreamPort,
        method: req.method,
        path: req.url,
        headers,
        bodyBuffer: raw,
        clientReq: req,
        clientRes: res,
        timeoutMs: cfg.upstreamTimeoutMs,
      });
      finish({ status: out.status, normalized: false, upstream_available: true, bytes_out: out.bytesOut });
    } catch (err) {
      const timeout = err instanceof UpstreamError && err.kind === 'timeout';
      const status = timeout ? 504 : 502;
      adapterError(
        res,
        status,
        timeout ? 'upstream_timeout' : 'upstream_unavailable',
        timeout
          ? `Local adapter timed out waiting for llama-server at ${cfg.upstreamHost}:${cfg.upstreamPort}.`
          : `Local adapter could not reach llama-server at ${cfg.upstreamHost}:${cfg.upstreamPort}: ${err.message}`,
      );
      finish({ status, normalized: false, upstream_available: false });
    }
  }

  // The request handler is async, so ANY throw inside it becomes an unhandled
  // rejection — which, under Node's default --unhandled-rejections=throw, kills
  // the process and every in-flight generation with it. A single malformed
  // request target (e.g. "//[") reaching `new URL()` was enough to do it.
  // Nothing a client sends may be allowed to take the adapter down.
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      try {
        log.error('request_handler_failed', { error: err?.message, code: err?.code });
        if (!res.headersSent) {
          adapterError(
            res,
            400,
            'bad_request',
            `Local adapter could not process this request: ${err?.message ?? 'unknown error'}`,
          );
        } else {
          res.destroy();
        }
      } catch {
        /* never rethrow out of the error path */
      }
    });
  });

  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    // Node's default handler destroys the socket; not doing so leaks it.
    socket.destroy();
  });

  // A reverse proxy must never be the side that closes an idle pooled
  // connection first. Node's default keepAliveTimeout is 5s, far below the
  // idle-pool lifetime of Codex's HTTP client, so the adapter was resetting
  // pooled client connections — failures that never even reached the log.
  // headersTimeout must stay above keepAliveTimeout.
  server.keepAliveTimeout = cfg.keepAliveTimeoutMs;
  server.headersTimeout = cfg.keepAliveTimeoutMs + 5000;
  // No cap on how long receiving a request may take; bodies can be large and
  // any duration cap here is the same class of bug as the 5s agent timeout.
  server.requestTimeout = 0;

  return { server, config: cfg, logger: log };
}
