#!/usr/bin/env node
/** Entry point: start the adapter and shut down cleanly. */

import { createAdapterServer } from '../src/server.js';

const { server, config, logger } = createAdapterServer();

server.listen(config.port, config.host, () => {
  logger.info('listening', {
    listen: `http://${config.host}:${config.port}`,
    upstream: `http://${config.upstreamHost}:${config.upstreamPort}`,
    upstream_timeout_ms: config.upstreamTimeoutMs,
    diagnostic_mode: Boolean(config.diagnosticDir),
    pid: process.pid,
  });
  // Human-readable banner alongside the structured log line.
  process.stdout.write(
    `\n  ${'='.repeat(64)}\n` +
      `  codex-llama-adapter listening on http://${config.host}:${config.port}\n` +
      `  upstream llama-server:      http://${config.upstreamHost}:${config.upstreamPort}\n` +
      `  Codex base_url should be:   http://${config.host}:${config.port}/v1\n` +
      `  pid ${process.pid}   (Ctrl+C to stop)\n` +
      `  ${'='.repeat(64)}\n\n`,
  );
});

server.on('error', (err) => {
  logger.error('listen_failed', { error: err.code || err.message, port: config.port });
  process.exitCode = 1;
});

// Last line of defence. The adapter holds long-running generations; a single
// unexpected throw must never take the process — and every in-flight run —
// down. Log loudly and keep serving.
process.on('unhandledRejection', (reason) => {
  logger.error('unhandled_rejection', {
    error: reason?.message ?? String(reason),
    code: reason?.code,
  });
});
process.on('uncaughtException', (err) => {
  logger.error('uncaught_exception', { error: err?.message, code: err?.code });
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutdown', { signal });
  server.close(() => process.exit(0));
  // Do not hang forever on in-flight streaming generations.
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
