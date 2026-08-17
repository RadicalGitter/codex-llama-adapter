/**
 * Structured logging for the adapter.
 *
 * PRIVACY CONTRACT
 * ----------------
 * The default logger emits metadata only. It must never receive or print:
 *   prompt text, image data, tool arguments/results, reasoning text,
 *   or authorization headers.
 *
 * Callers pass pre-reduced metadata; this module additionally strips a
 * denylist of field names as a second line of defence.
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Field names that must never reach the default log, whatever a caller passes. */
const FORBIDDEN_KEYS = new Set([
  'input',
  'instructions',
  'content',
  'text',
  'prompt',
  'messages',
  'output',
  'reasoning',
  'reasoning_content',
  'arguments',
  'tools',
  'authorization',
  'api_key',
  'image_url',
  'body',
]);

function scrub(value, depth = 0) {
  if (depth > 4) return '[depth]';
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k.toLowerCase())) {
      out[k] = '[redacted]';
      continue;
    }
    out[k] = scrub(v, depth + 1);
  }
  return out;
}

export function createLogger(options = {}) {
  let fileSink = null;
  if (options.file) {
    mkdirSync(dirname(options.file), { recursive: true });
    fileSink = (line) => {
      try {
        appendFileSync(options.file, `${line}\n`);
      } catch {
        /* logging must never break the proxy path */
      }
    };
  }
  const sink =
    options.sink ||
    ((line) => {
      process.stdout.write(`${line}\n`);
      fileSink?.(line);
    });
  const level = options.level || 'info';
  const enabled = level !== 'silent';

  function emit(severity, event, fields) {
    if (!enabled) return;
    const record = {
      ts: new Date().toISOString(),
      level: severity,
      event,
      ...scrub(fields || {}),
    };
    sink(JSON.stringify(record));
  }

  return {
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
}

/**
 * Diagnostic fixture writer. DISABLED BY DEFAULT.
 *
 * When enabled it writes complete request/response bodies to disk, which
 * contain private conversation data. The caller is responsible for printing
 * the startup warning (see server.js).
 */
export function createDiagnosticWriter(dir) {
  if (!dir) {
    return { enabled: false, write() {} };
  }
  mkdirSync(dir, { recursive: true });
  const readme = join(dir, 'WARNING.txt');
  writeFileSync(
    readme,
    'This directory contains COMPLETE Codex request fixtures written by\n' +
      'codex-llama-adapter diagnostic mode. They include full prompt text,\n' +
      'tool arguments, reasoning and image data from real conversations.\n' +
      'Treat as private. Delete when finished debugging.\n',
  );
  return {
    enabled: true,
    dir,
    write(requestId, name, payload) {
      const file = join(dir, `${requestId}.${name}.json`);
      try {
        appendFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2));
      } catch {
        /* diagnostics must never break the proxy path */
      }
    },
  };
}
