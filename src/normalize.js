/**
 * Pure normalization core for Codex Responses API requests.
 *
 * No networking, no I/O, no logging. Everything here is deterministic and
 * synchronous so it can be tested in isolation from transport.
 *
 * Problem it solves
 * -----------------
 * The Qwen chat template computes `num_sys` as the length of the *contiguous
 * leading run* of system/developer messages, then raises
 * "System message must be at the beginning." for any system/developer message
 * at an index >= num_sys.
 *
 * Codex re-injects a `developer` message on later turns (confirmed in real
 * session records), which lands after ordinary conversation content and trips
 * that raise. This module relocates control messages into a single leading
 * control message while preserving their complete text and recording their
 * original chronological position.
 */

export const CONTROL_ROLES = new Set(['system', 'developer']);

const OPEN_TAG = '<codex_control_message';
const CLOSE_TAG = '</codex_control_message>';

/**
 * Leading explanation prepended to the consolidated control message.
 * The first line doubles as a sentinel for idempotent re-consolidation.
 * Deliberately contains no project instructions of any kind.
 */
export const CONTROL_PREAMBLE = [
  'The following blocks are authoritative Codex control messages.',
  'They are presented here at the beginning solely for backend template compatibility.',
  'Their original_position fields preserve the chronological point at which each block was introduced into the conversation.',
  'Later blocks supersede earlier blocks only where they actually conflict.',
].join('\n');

/** First line of CONTROL_PREAMBLE, used to detect already-consolidated text. */
const PREAMBLE_SENTINEL = 'The following blocks are authoritative Codex control messages.';

export class NormalizationError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'NormalizationError';
    this.code = code;
    this.detail = detail;
  }
}

/** True for an input item that is a chat message (Codex sends type:"message"). */
function isMessageItem(item) {
  return (
    item !== null &&
    typeof item === 'object' &&
    !Array.isArray(item) &&
    typeof item.role === 'string' &&
    (item.type === undefined || item.type === 'message')
  );
}

function isControlItem(item) {
  return isMessageItem(item) && CONTROL_ROLES.has(item.role);
}

/**
 * Extract the complete text of a control message.
 * Throws NormalizationError when the content cannot be represented as text,
 * so the caller can answer 422 rather than guess or drop material.
 */
export function extractControlText(item, position) {
  const content = item.content;

  if (typeof content === 'string') return content;

  if (Array.isArray(content)) {
    const texts = [];
    for (let i = 0; i < content.length; i += 1) {
      const part = content[i];
      if (part === null || typeof part !== 'object' || Array.isArray(part)) {
        throw new NormalizationError(
          'unsupported_control_content',
          `Control message at input position ${position} has a non-object content part at index ${i}; ` +
            'the adapter will not guess its textual meaning.',
          { position, partIndex: i, partType: typeof part },
        );
      }
      const type = part.type;
      if ((type === 'input_text' || type === 'text') && typeof part.text === 'string') {
        texts.push(part.text);
        continue;
      }
      throw new NormalizationError(
        'unsupported_control_content',
        `Control message at input position ${position} contains a content part of type ` +
          `"${String(type)}" which the adapter cannot relocate without losing information.`,
        { position, partIndex: i, partType: String(type) },
      );
    }
    return texts.join('\n');
  }

  throw new NormalizationError(
    'unsupported_control_content',
    `Control message at input position ${position} has content of unsupported shape ` +
      `(${content === undefined ? 'missing' : content === null ? 'null' : typeof content}).`,
    { position, contentType: content === undefined ? 'missing' : content === null ? 'null' : typeof content },
  );
}

/**
 * Escape only genuine collisions with the delimiter. Text that does not contain
 * the delimiter is emitted byte-for-byte, which is the overwhelmingly common case.
 */
function escapeDelimiters(text) {
  if (!text.includes(OPEN_TAG) && !text.includes(CLOSE_TAG)) {
    return { text, escaped: false };
  }
  const out = text
    .split(CLOSE_TAG)
    .join('&lt;/codex_control_message>')
    .split(OPEN_TAG)
    .join('&lt;codex_control_message');
  return { text: out, escaped: true };
}

function buildBlock(role, position, text) {
  const { text: safe, escaped } = escapeDelimiters(text);
  const attrs =
    `original_role="${role}" original_position="${position}"` + (escaped ? ' escaped="delimiter"' : '');
  return `${OPEN_TAG} ${attrs}>\n${safe}\n${CLOSE_TAG}`;
}

/**
 * If a carrier already holds an adapter-built consolidated message, return its
 * block section so new material is appended flat instead of nested.
 */
function splitExistingConsolidated(text) {
  if (typeof text !== 'string' || !text.startsWith(PREAMBLE_SENTINEL)) return null;
  const idx = text.indexOf(OPEN_TAG);
  if (idx === -1) return null;
  return text.slice(idx);
}

/**
 * Normalize a parsed Responses request body.
 *
 * @param {object} body Parsed JSON request body (not mutated).
 * @returns {{changed: boolean, body: object, report: object}}
 * @throws {NormalizationError} when the request cannot be transformed safely.
 */
export function normalizeResponsesRequest(body, options = {}) {
  // How `original_position` is encoded.
  //
  //   'ordinal' (default) — 1-based sequence among the control messages.
  //   'index'             — the literal input-array index.
  //
  // The consolidated control message is the LEADING text of the prompt, so any
  // value in it that changes between turns moves the very beginning of the
  // prompt and truncates llama.cpp's longest-common-prefix cache reuse — forcing
  // a full re-prefill of the entire context. Array indices shift whenever Codex
  // rewrites history (notably on compaction); ordinals do not. Ordinals carry
  // the chronological ORDER, which is what the preamble's "later blocks
  // supersede earlier blocks" rule actually depends on.
  const positionMode = options.positionMode === 'index' ? 'index' : 'ordinal';
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new NormalizationError(
      'invalid_body',
      'Responses request body must be a JSON object.',
      { bodyType: Array.isArray(body) ? 'array' : body === null ? 'null' : typeof body },
    );
  }

  const input = body.input;
  const hasInstructions = typeof body.instructions === 'string' && body.instructions.length > 0;

  // Nothing to relocate when there is no input array to inspect.
  if (!Array.isArray(input)) {
    return {
      changed: false,
      body,
      report: {
        normalized: false,
        reason: 'no_input_array',
        inputItemCount: 0,
        relocated: [],
        carrier: null,
      },
    };
  }

  const controlIndices = [];
  for (let i = 0; i < input.length; i += 1) {
    if (isControlItem(input[i])) controlIndices.push(i);
  }

  // Backend-compatible already: control items form a contiguous prefix (possibly empty).
  // This mirrors the template's `num_sys` computation exactly, so it is safe to pass
  // through untouched — which also keeps prefix caching intact and makes the
  // transformation idempotent.
  const isContiguousPrefix = controlIndices.every((v, i) => v === i);
  if (isContiguousPrefix) {
    return {
      changed: false,
      body,
      report: {
        normalized: false,
        reason: controlIndices.length === 0 ? 'no_control_messages' : 'already_leading',
        inputItemCount: input.length,
        leadingControlCount: controlIndices.length,
        relocated: [],
        carrier: null,
      },
    };
  }

  // Relocation required. Extract every control message in original order, so the
  // consolidated block never coexists with a second system-like message.
  const blocks = [];
  const relocated = [];

  let reusedExisting = null;
  if (hasInstructions) {
    reusedExisting = splitExistingConsolidated(body.instructions);
    if (reusedExisting !== null) {
      // Carrier already consolidated by this adapter: keep its blocks flat.
      blocks.push(reusedExisting);
    } else {
      blocks.push(buildBlock('instructions', 'instructions', body.instructions));
    }
    relocated.push({ role: 'instructions', position: 'instructions' });
  }

  controlIndices.forEach((idx, ordinal) => {
    const item = input[idx];
    const text = extractControlText(item, idx);
    const position = positionMode === 'index' ? idx : ordinal + 1;
    blocks.push(buildBlock(item.role, position, text));
    // The report keeps the true array index for logging/diagnostics regardless
    // of what is emitted into the prompt.
    relocated.push({ role: item.role, position: idx });
  });

  const consolidated = `${CONTROL_PREAMBLE}\n\n${blocks.join('\n')}`;

  // Copy-and-transform: only the identified control fields change. Every other
  // top-level field and every non-control input item is carried over by reference
  // in original relative order.
  const next = { ...body };
  const remainingInput = input.filter((_, i) => !controlIndices.includes(i));

  let carrier;
  if (hasInstructions) {
    // Preserve the carrier the request already used.
    next.instructions = consolidated;
    next.input = remainingInput;
    carrier = 'instructions';
  } else {
    next.input = [
      { type: 'message', role: 'system', content: [{ type: 'input_text', text: consolidated }] },
      ...remainingInput,
    ];
    carrier = 'input[0]';
  }

  return {
    changed: true,
    body: next,
    report: {
      normalized: true,
      reason: 'relocated_control_messages',
      inputItemCount: input.length,
      relocatedCount: relocated.length,
      relocated,
      relocatedRoles: relocated.map((r) => r.role),
      carrier,
      reusedExistingConsolidation: reusedExisting !== null,
    },
  };
}
