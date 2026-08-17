/**
 * The exact reproduction supplied with the task, confirmed to return
 * HTTP 500 "Jinja Exception: System message must be at the beginning."
 * when posted directly to llama-server on 127.0.0.1:7332.
 */
export const REPRO = {
  model: 'Qwen3.8-27B-NVFP4-MTP-MEDIUM',
  input: [
    { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    { role: 'developer', content: [{ type: 'input_text', text: 'answer briefly' }] },
  ],
  stream: false,
  max_output_tokens: 8,
};
