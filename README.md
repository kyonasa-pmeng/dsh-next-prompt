# dsh-next-prompt

<img src="icon.svg" width="72" height="72" alt="Next prompt icon" />

Speculative next-message prediction for [DeepSeek Harness](https://github.com/deepseek-ai) (DSH).
After every answer, the plugin predicts the message you are most likely to type next and offers
it with a single **Tab** — while reusing the exact request prefix that is already in the
provider's prompt cache.

This is the same idea as the prompt suggestions in Claude Code and Codex: freeze the request,
append one tiny prediction suffix, stream it, and throw it away if the model starts doing work
instead of predicting.

## How it works

```text
captured request (system + tools + messages)   ← byte-identical, cache hit
  + assistant answer
  + one prediction instruction
        ↓
one short, mostly-cached model call
        ↓
SSE → inline ghost in the empty composer → Tab fills the draft
```

- **Freeze the request.** A `llm/stream` listener snapshots the exact `messages`, `system`,
  `tools`, and `toolHistory` of the main loop's last real call.
- **Predict at the turn boundary.** On `agent/turn-stopping`, the snapshot is replayed once,
  unchanged, with the final assistant answer and a small "predict the user's next message"
  instruction appended. Only the suffix is new input.
- **Cancel on tool calls.** If the speculative stream starts a tool call, it is aborted at the
  first tool-call chunk. The first attempt keeps the tools (and the cache); on any tool attempt
  the prediction is retried **without tools** and with a stricter "no tools, user voice only"
  instruction. Raw provider tool-call envelopes leaked as text (for example DeepSeek's
  `<｜｜DSML｜｜ ...>` tokens) are treated the same way and are also filtered from the final text.
- **Role-clean fallback.** The cached replay still carries the main assistant's identity and long
  answers, so it can occasionally continue the assistant's own analysis. If the result contains
  tool markup, instruction markers, or assistant-style meta text, a second tool-free call runs
  with a dedicated "prompt suggester" system prompt and a compact transcript of the last few
  turns. This fallback cannot call tools or inherit the assistant's identity; it is a small
  request without the large cached prefix.
- **Broadcast over SSE.** The suggestion is pushed to the page that is actually viewing the
  session. No viewer means no prediction request.
- **Tab to fill.** The client renders the prediction as inline ghost text and inserts it through
  the composer's public `inputActions.insertText()` API, so it is one undoable draft edit.

## Measured behaviour

Nine real predictions on DeepSeek Flash (`deepseek-account`, reasoning off), plus two targeted
probes:

| Case | Prediction | Cache read | New input | Output | Latency |
|---|---|---|---|---|---|
| Python decorator answer | “Now show me a decorator example that takes arguments, like @retry(times=3).” | 12,160 | 435 | 20 | 719 ms |
| 中文·数据库索引 | “不要调用任何工具。用两句话解释什么是 HTTP 的幂等性。” | 12,672 | 389 | 17 | 661 ms |
| 中文·useEffect 循环排障 | “不要调用任何工具。用一句话说明 useEffect 的清理函数什么时候执行。” | 12,800 | 838 | 16 | 857 ms |
| 自然对话·改写文案 | “再短一点，控制在 10 个字以内” | 9,472 | 2,771 | 10 | 1,087 ms |
| 自然对话·正式化 | “再帮我写一句英文版，也发给客户。” | 12,160 | 546 | 11 | 779 ms |
| 自然对话·翻译 | “再帮我写一句客户回复的邮件开头，语气礼貌一些。” | 12,416 | 865 | 14 | 886 ms |

- Cache hit ratio: **93–99%** in steady state; the first turn of a fresh session was 77%.
- Model-call latency: **0.55–1.1 s**; a cancelled-and-retried prediction took 1.7 s.
- Tool-call probe: detected and cancelled in **836 ms**, with no text emitted.
- Cancel-and-retry probe: first attempt called a tool (`toolCalls: 1`), the strict retry returned
  text with 13,568 cached tokens and only 144 new input tokens.

Quality is model-dependent. In one artificial test session where every user message repeated the
same boilerplate prefix, the prediction drifted to another generic question; three natural
dialogues in a row produced exact follow-ups. The plugin deliberately imitates the user's voice
and language.

## Install

Requirements: a DSH profile with the Web/Desktop surface (`llm`, `webServer`, and `agents`
services). Tested with DSH `0.2.1-rc.4` on macOS.

This is a local bundle, not an npm release. Clone the repository and let your DSH agent install
the directory:

```bash
git clone https://github.com/kyonasa-pmeng/dsh-next-prompt.git
```

Then ask the agent:

> Install the DSH bundle at `/absolute/path/to/dsh-next-prompt`.

It performs `plugin_manager install_bundle` with the absolute package directory. The action needs
Full access. Refresh the page once after installation so the browser half picks up the bundle.

## Usage

- Finish a turn and look at the empty composer: the prediction appears as light-gray ghost text
  inside the input, aligned with the host placeholder.
- Press **Tab** while the draft is empty and the editor is focused to insert it as a normal draft
  edit; review it and send it yourself.
- The ghost disappears as soon as you type; it only shows on an empty draft while the session is
  idle.
- Only the session currently open in the page is predicted. Switching sessions moves the
  subscription; closing the page cancels an in-flight prediction.

## Tuning

The plugin has no Config schema yet; the tunables are constants at the top of
[`index.js`](index.js):

| Constant | Default | Meaning |
|---|---|---|
| `MAX_OUTPUT_TOKENS` | `128` | Cap for one prediction call |
| `MAX_SUGGESTION_CHARS` | `240` | UI cap before an ellipsis |
| `SUGGESTION_TTL_MS` | 10 min | How long a suggestion survives a page reload |
| `REQUEST_TTL_MS` | 30 min | How old a captured request may be |
| `MAX_ATTEMPTS` | `4` | Tool-call / effort retry budget |

The prediction call uses `reasoningEffort: 'off'` and falls back to the provider default if that
route rejects it.

## Limitations

- The ghost is an absolutely positioned overlay aligned to the host's own placeholder, not a real
  node inside the Lexical editor. It is text-only and disappears as soon as the draft is
  non-empty; the actual message is inserted through the documented `InputActions.insertText()`
  when you press Tab.
- The win depends on provider prompt caching. The numbers above are from DeepSeek's cached
  Anthropic-compatible route.
- Each turn costs one extra, mostly-cached request. Nothing is generated when no page is viewing
  the session. If the cached result is rejected, the role-clean fallback is a small but uncached
  request; if both attempts fail the guards, no ghost is shown rather than a bad one.
- Tool-call cancellation and the inline ghost were verified manually in the development
  environment; the final Tab keystroke and the ghost's pixel alignment are best-effort because the
  test environment has no browser automation.
- The suggestion is a hint, not an auto-send: review it before submitting. The model is instructed
  to write in the user's voice, but it can still be wrong.

## Troubleshooting

- **No ghost after a turn.** Confirm the page is showing the session you expect, then check that
  `GET /plugins/next-prompt/events?session=<session-id>` returns `200` on the Host origin. The
  Host half declares `llm`, `webServer`, and `agents` as injected services and activates only
  after they are live; a `404` means the Host half is not active. Re-enable the row and refresh
  the page once.
- **The bundle was just installed or replaced.** Refresh the page so the browser half loads.
- **Check enablement.** Run
  `plugin_manager set_plugin include:next-prompt enabled:true`.
- **Prediction exists but is hidden.** The ghost only shows while the draft is empty, the composer
  is in its `plain` phase, and the session is idle. Clear the draft or wait for the turn to end.

## Disable and uninstall

```text
plugin_manager set_plugin include:next-prompt enabled:false
plugin_manager remove_bundle target:dsh-next-prompt
```

Refresh the page afterwards.

## Files

| File | Role |
|---|---|
| [`index.js`](index.js) | Host half: capture, replay, cancel/retry, SSE routes, per-session state |
| [`client.js`](client.js) | Browser half: SSE subscription, inline ghost overlay, Tab insertion |
| [`cordis.patch.yml`](cordis.patch.yml) | Bundle patch inserting the `next-prompt` row |
| [`locale/en.json`](locale/en.json), [`locale/zh.json`](locale/zh.json) | Plugin Manager metadata |
| [`icon.svg`](icon.svg) | Original icon |

No build step and no runtime dependencies: plain ESM for the Host, plain browser JavaScript for
the Client.

## License

[MIT](LICENSE) © 2026 kyonasa-pmeng
