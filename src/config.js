/** Configuration resolution. Local-only by construction. */

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function resolveConfig(env = process.env, overrides = {}) {
  const cfg = {
    host: env.ADAPTER_HOST || '127.0.0.1',
    port: Number(env.ADAPTER_PORT || 7333),
    upstreamHost: env.ADAPTER_UPSTREAM_HOST || '127.0.0.1',
    upstreamPort: Number(env.ADAPTER_UPSTREAM_PORT || 7332),
    // 0 disables the upstream timeout. Long xhigh generations over a 202k
    // context can legitimately run for many minutes, so timing out is opt-in.
    upstreamTimeoutMs: Number(env.ADAPTER_UPSTREAM_TIMEOUT_MS || 0),
    logLevel: env.ADAPTER_LOG_LEVEL || 'info',
    // Metadata-only request log, safe to leave on. Not the same as
    // ADAPTER_DIAGNOSTIC_DIR, which writes full private request bodies.
    logFile: env.ADAPTER_LOG_FILE || null,
    diagnosticDir: env.ADAPTER_DIAGNOSTIC_DIR || null,
    maxBodyBytes: Number(env.ADAPTER_MAX_BODY_BYTES || 256 * 1024 * 1024),
    // Must exceed the client's idle-pool timeout so the adapter never closes
    // a pooled connection out from under Codex.
    keepAliveTimeoutMs: Number(env.ADAPTER_KEEPALIVE_TIMEOUT_MS || 65000),
    // 'ordinal' (default) keeps the leading control block stable across turns
    // so the backend prompt cache survives. 'index' restores the literal
    // input-array index at the cost of cache churn.
    controlPositionMode: env.ADAPTER_CONTROL_POSITION_MODE === 'index' ? 'index' : 'ordinal',
    ...overrides,
  };

  if (!LOOPBACK.has(cfg.host)) {
    throw new Error(
      `codex-llama-adapter refuses to bind to non-loopback host "${cfg.host}". ` +
        'This adapter is local-only by design.',
    );
  }
  return cfg;
}
