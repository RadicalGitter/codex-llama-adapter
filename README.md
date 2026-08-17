# codex-llama-adapter

A small local reverse proxy that sits between **Codex** and **llama-server**, so that
Codex context compaction stops breaking Qwen requests with:

```
HTTP 500
Jinja Exception: System message must be at the beginning.
```

```
Codex  ──►  127.0.0.1:7333  (this adapter)  ──►  127.0.0.1:7332  (llama-server)
```

- **Node.js ≥ 20** (developed on v25)
- **Zero dependencies** — runtime and tests both use only the Node standard library
- **Local only** — refuses to bind to a non-loopback address

## The problem

`llama-server --jinja` renders the Qwen chat template, which computes `num_sys` as the
length of the *contiguous leading run* of `system`/`developer` messages, then raises for
any control message at or beyond that run:

```jinja
{%- if loop.index0 >= num_sys %}
{%- if message.role == "system" or message.role == "developer" %}
    {{- raise_exception('System message must be at the beginning.') }}
```

Codex re-injects a `developer` message on later turns and after compaction, which lands
*after* conversation content and trips that raise. Codex reads the repeated HTTP 500s as
a connection fault and shows `Reconnecting`.

| Request shape | Result |
|---|---|
| `user`, then `developer` | **HTTP 500** |
| `developer`, then `user` | HTTP 200 |
| `instructions` + leading `system`, then `user` | HTTP 200 |
| `instructions` + `user`, then `developer` | **HTTP 500** |

## What it does

It intercepts `POST /v1/responses` only. Everything else is proxied untouched.

1. **Pass through unchanged** when control messages already form a contiguous prefix
   (including none at all). The body is forwarded **byte-for-byte** — not re-serialised —
   so prompt-prefix caching is preserved and the transform is trivially idempotent.
2. **Otherwise relocate.** Every control message is extracted *in original order* and
   combined into one leading control message:

```
The following blocks are authoritative Codex control messages.
They are presented here at the beginning solely for backend template compatibility.
Their original_position fields preserve the chronological point at which each block was introduced into the conversation.
Later blocks supersede earlier blocks only where they actually conflict.

<codex_control_message original_role="instructions" original_position="instructions">
...verbatim text...
</codex_control_message>
<codex_control_message original_role="developer" original_position="17">
...verbatim text...
</codex_control_message>
```

The carrier is top-level `instructions` if the request already had one, otherwise a new
leading `system` message — whichever the request already used, so the structural change
stays minimal.

Nothing is paraphrased, summarised, truncated, or reordered. Every user, assistant, tool,
`function_call`, `function_call_output`, `reasoning`, and image item is carried through
**by reference**, unmodified, in original order, as is every other top-level field
(`model`, `tools`, `temperature`, `metadata`, and anything the adapter has never heard of).
Developer instructions are never demoted to user instructions.

**Delimiter safety.** Content is inspected structurally (parsed JSON, never regex). Text is
emitted byte-for-byte unless it genuinely contains the delimiter, in which case only those
occurrences are escaped and the block is marked `escaped="delimiter"`.

**Unsupported content → 422.** If a control message that must be relocated contains
non-text content, the adapter returns 422 naming the position and part type rather than
guessing or dropping it.

## Streaming

SSE responses are relayed chunk by chunk with no buffering, no re-framing, and no
transformation of event contents. Headers flush immediately, Nagle is disabled, and
backpressure is honoured. A client disconnect destroys the upstream request so the
backend stops generating.

Long silences are expected and safe: a cold prefill of a 168k-token context can take
30+ seconds before the first byte, and the adapter imposes no timeout unless you configure
one. (Getting this right required removing Node's default 5-second agent socket timeout
and disabling upstream connection pooling — both silently truncate long streams.)

## Install and run

```bash
git clone https://github.com/RadicalGitter/codex-llama-adapter.git
cd codex-llama-adapter
node bin/adapter.js
```

Then point Codex at it:

```toml
model_provider = "llama_local_adapter_7333"

[model_providers.llama_local_adapter_7333]
name = "llama.cpp through Codex compatibility adapter"
base_url = "http://127.0.0.1:7333/v1"
wire_api = "responses"
```

## Endpoints

| Route | Behaviour |
|---|---|
| `GET /health` | Answered locally: adapter status, its own pid, upstream reachability. 200 healthy, 503 when the backend is unreachable. |
| `POST /v1/responses` | Intercepted, normalized, proxied. |
| everything else | Transparent proxy. |

### Errors

Every error body names the adapter in `error.origin`, so a local semantic rejection is
never mistaken for a network fault.

| Status | Meaning |
|---|---|
| `400` | Malformed JSON, or an unparseable request target. Never forwarded. |
| `413` | Body above `ADAPTER_MAX_BODY_BYTES`. |
| `415` | Compressed request body on `/v1/responses`. |
| `422` | Well-formed but not normalizable without losing information. |
| `502` | Backend unavailable. |
| `504` | Upstream timeout — only if one is configured. |

Upstream statuses and bodies are relayed verbatim.

## Configuration

| Variable | Default |
|---|---|
| `ADAPTER_HOST` | `127.0.0.1` (non-loopback refused) |
| `ADAPTER_PORT` | `7333` |
| `ADAPTER_UPSTREAM_HOST` | `127.0.0.1` |
| `ADAPTER_UPSTREAM_PORT` | `7332` |
| `ADAPTER_UPSTREAM_TIMEOUT_MS` | `0` (disabled — long generations are legitimate) |
| `ADAPTER_KEEPALIVE_TIMEOUT_MS` | `65000` |
| `ADAPTER_CONTROL_POSITION_MODE` | `ordinal` (`index` restores literal array indices) |
| `ADAPTER_LOG_LEVEL` | `info` |
| `ADAPTER_LOG_FILE` | unset |
| `ADAPTER_MAX_BODY_BYTES` | `268435456` |
| `ADAPTER_DIAGNOSTIC_DIR` | unset — see below |

### Logging

One JSON line per request: timestamp, request id, endpoint, streaming flag, status,
duration, whether normalization occurred, the count and roles of relocated control
messages, input item count, upstream availability, and whether a stream was truncated.

Logs never contain prompt text, image data, tool arguments or results, reasoning text, or
authorization headers. A field-name denylist scrubs anything passed by mistake.

**`ADAPTER_DIAGNOSTIC_DIR` is different.** It writes complete request fixtures — full
prompt text, tool arguments, reasoning, image data — to disk. Disabled by default. Enable
only while debugging, then delete.

## Tests

```bash
npm test                 # hermetic, mock upstream, no backend required
```

Integration tests run against a real llama-server:

```bash
ADAPTER_INTEGRATION=1 node --test --test-timeout=600000 "test/integration.test.js"
```

They include a real tool call and a real vision request using a PNG generated on the fly.

## Known limitations

- llama-server may independently reject Codex tool types such as `namespace` or
  `web_search`. That is a separate backend issue; tool definitions pass through untouched.
- Compressed request bodies on `/v1/responses` are rejected with 415.
- Relocation changes the leading prompt block, so introducing a *new* control message
  invalidates the backend's prompt prefix cache for that turn. This is inherent to
  front-loading control messages and cannot be avoided. What *is* avoided: `original_position`
  defaults to a stable ordinal rather than the input-array index, so a control message whose
  index shifts (as happens when Codex rewrites history during compaction) no longer perturbs
  the leading block on its own. Set `ADAPTER_CONTROL_POSITION_MODE=index` to restore literal
  indices. Requests needing no relocation are forwarded byte-for-byte and cache normally.
- No retry logic. A failure is reported once, accurately.

## License

MIT — see [LICENSE](LICENSE). Free to use, modify, and redistribute; keep the copyright
and licence notice.
