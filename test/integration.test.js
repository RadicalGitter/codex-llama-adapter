/**
 * Real-backend integration tests. These exercise the ACTUAL llama-server.
 *
 * Skipped unless ADAPTER_INTEGRATION=1, so `npm test` stays hermetic.
 *
 *   ADAPTER_INTEGRATION=1 node --test test/integration.test.js
 *
 * Override the backend with ADAPTER_UPSTREAM_PORT (default 7332).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAdapterServer } from '../src/server.js';
import { resolveConfig } from '../src/config.js';
import { makeQuadrantDataUrl } from './helpers/make-png.js';
import { REPRO } from './helpers/repro.js';

const ENABLED = process.env.ADAPTER_INTEGRATION === '1';
const UPSTREAM_PORT = Number(process.env.ADAPTER_UPSTREAM_PORT || 7332);
const MODEL = process.env.ADAPTER_MODEL || 'Qwen3.8-27B-NVFP4-MTP-MEDIUM';
const opts = { skip: ENABLED ? false : 'set ADAPTER_INTEGRATION=1 to run against the real llama-server' };

let adapter;

async function ensureAdapter() {
  if (adapter) return adapter;
  const { server } = createAdapterServer({
    config: resolveConfig({}, { port: 0, upstreamPort: UPSTREAM_PORT }),
    logSink: () => {},
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  adapter = { base: `http://127.0.0.1:${server.address().port}`, server };
  return adapter;
}

test.after(() => {
  adapter?.server.closeAllConnections?.();
  adapter?.server.close();
});

const post = async (base, body) =>
  fetch(`${base}/v1/responses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** Concatenate all output_text from a Responses result. */
function outputText(json) {
  const out = [];
  for (const item of json.output || []) {
    for (const c of item.content || []) {
      if (typeof c.text === 'string' && c.type !== 'reasoning_text') out.push(c.text);
    }
  }
  return out.join('');
}

// ---------------------------------------------------------------------------
// Evidence: the raw reproduction still fails directly against llama-server.
// ---------------------------------------------------------------------------
test('I00 direct backend still rejects the late-developer repro', opts, async () => {
  const res = await post(`http://127.0.0.1:${UPSTREAM_PORT}`, { ...REPRO, model: MODEL });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.match(body.error.message, /System message must be at the beginning/);
});

// ---------------------------------------------------------------------------
// 20. The real backend accepts the transformed minimal reproduction.
// ---------------------------------------------------------------------------
test('I20 real backend accepts the repro through the adapter', opts, async () => {
  const a = await ensureAdapter();
  const res = await post(a.base, { ...REPRO, model: MODEL, max_output_tokens: 24 });
  const body = await res.json();
  assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body).slice(0, 400)}`);
  assert.ok(!JSON.stringify(body).includes('System message must be at the beginning'));
  assert.equal(body.object, 'response');
  assert.ok(Array.isArray(body.output) && body.output.length > 0, 'model actually generated output');
  assert.ok(body.usage.input_tokens > 0);
});

// ---------------------------------------------------------------------------
// Short non-streaming request
// ---------------------------------------------------------------------------
test('I-nonstream short non-streaming request completes', opts, async () => {
  const a = await ensureAdapter();
  const res = await post(a.base, {
    model: MODEL,
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Reply with exactly: PONG' }] },
      { role: 'developer', content: [{ type: 'input_text', text: 'Reply with a single word.' }] },
    ],
    stream: false,
    max_output_tokens: 400,
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'completed');
  assert.ok(body.usage.output_tokens > 0);
});

// ---------------------------------------------------------------------------
// Short streaming request
// ---------------------------------------------------------------------------
test('I-stream streaming SSE works through the adapter', opts, async () => {
  const a = await ensureAdapter();
  const res = await post(a.base, {
    model: MODEL,
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Count: 1 2 3' }] },
      { role: 'developer', content: [{ type: 'input_text', text: 'Be terse.' }] },
    ],
    stream: true,
    max_output_tokens: 300,
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let events = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const s = decoder.decode(value, { stream: true });
    text += s;
    events += (s.match(/\n\n/g) || []).length;
  }
  assert.ok(events >= 2, `expected multiple SSE events, saw ${events}`);
  assert.ok(text.includes('response.completed'), 'stream reached completion');
  assert.ok(!text.includes('System message must be at the beginning'));
});

// ---------------------------------------------------------------------------
// Tool calling
// ---------------------------------------------------------------------------
test('I-tools tool definitions survive and the model can call one', opts, async () => {
  const a = await ensureAdapter();
  const res = await post(a.base, {
    model: MODEL,
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'What is the weather in Gothenburg? Use the tool.' }] },
      { role: 'developer', content: [{ type: 'input_text', text: 'Always use get_weather for weather questions.' }] },
    ],
    tools: [
      {
        type: 'function',
        name: 'get_weather',
        description: 'Get the current weather for a city.',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    ],
    tool_choice: 'auto',
    stream: false,
    max_output_tokens: 600,
  });
  const body = await res.json();
  assert.equal(res.status, 200, `tool request failed: ${JSON.stringify(body).slice(0, 500)}`);
  assert.ok(!JSON.stringify(body).includes('System message must be at the beginning'));
  const calls = (body.output || []).filter((i) => i.type === 'function_call');
  assert.ok(calls.length > 0, `expected a function_call, got: ${JSON.stringify(body.output).slice(0, 500)}`);
  assert.equal(calls[0].name, 'get_weather');
  assert.ok(calls[0].call_id, 'call identifier preserved');
});

// ---------------------------------------------------------------------------
// Tool call round-trip: function_call + function_call_output + late developer
// ---------------------------------------------------------------------------
test('I-tools-roundtrip tool output items survive relocation', opts, async () => {
  const a = await ensureAdapter();
  const res = await post(a.base, {
    model: MODEL,
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'What is the weather in Gothenburg?' }] },
      { type: 'function_call', call_id: 'call_test_1', name: 'get_weather', arguments: '{"city":"Gothenburg"}' },
      { type: 'function_call_output', call_id: 'call_test_1', output: '{"temp_c":17,"sky":"overcast"}' },
      { role: 'developer', content: [{ type: 'input_text', text: 'Answer in one short sentence.' }] },
    ],
    tools: [
      {
        type: 'function',
        name: 'get_weather',
        description: 'Get the current weather for a city.',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    ],
    stream: false,
    max_output_tokens: 500,
  });
  const body = await res.json();
  assert.equal(res.status, 200, `round-trip failed: ${JSON.stringify(body).slice(0, 500)}`);
  assert.ok(!JSON.stringify(body).includes('System message must be at the beginning'));
  assert.ok(outputText(body).length > 0, 'model produced a final answer from the tool output');
});

// ---------------------------------------------------------------------------
// Vision
// ---------------------------------------------------------------------------
test('I-vision image input reaches the vision module', opts, async () => {
  const a = await ensureAdapter();
  const res = await post(a.base, {
    model: MODEL,
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'This image has four coloured quadrants. Name the four colours.' },
          { type: 'input_image', image_url: makeQuadrantDataUrl(96) },
        ],
      },
      { role: 'developer', content: [{ type: 'input_text', text: 'List the colours only.' }] },
    ],
    stream: false,
    max_output_tokens: 700,
  });
  const body = await res.json();
  assert.equal(res.status, 200, `vision request failed: ${JSON.stringify(body).slice(0, 600)}`);
  assert.ok(!JSON.stringify(body).includes('System message must be at the beginning'));
  const all = JSON.stringify(body).toLowerCase();
  // The model must demonstrably have seen the image, not just accepted the request.
  const seen = ['red', 'blue', 'green', 'yellow'].filter((c) => all.includes(c));
  assert.ok(seen.length >= 3, `expected the model to identify the quadrant colours, saw: ${seen.join(',')}`);
});

// ---------------------------------------------------------------------------
// Discovery passthrough against the real backend
// ---------------------------------------------------------------------------
test('I-models /v1/models proxies unchanged from the real backend', opts, async () => {
  const a = await ensureAdapter();
  const [viaAdapter, direct] = await Promise.all([
    fetch(`${a.base}/v1/models`).then((r) => r.text()),
    fetch(`http://127.0.0.1:${UPSTREAM_PORT}/v1/models`).then((r) => r.text()),
  ]);
  assert.equal(viaAdapter, direct, '/v1/models must be byte-identical through the adapter');
});

test('I-health adapter health reflects the real backend', opts, async () => {
  const a = await ensureAdapter();
  const body = await fetch(`${a.base}/health`).then((r) => r.json());
  assert.equal(body.status, 'ok');
  assert.equal(body.upstream.reachable, true);
});
