/**
 * Host half of the next-prompt bundle.
 *
 * After a turn stops, replay the exact model request that produced the final
 * answer once more — unchanged prefix, plus the assistant answer and one small
 * prediction instruction. Reusing the prefix is what makes the provider's
 * prompt cache hit; the extra suffix is the only new input.
 *
 * A tool call in the speculative stream means the model wants to keep working
 * rather than predict the user's next message. That stream is cancelled at the
 * first tool-call chunk and the prediction is retried with a stricter
 * instruction (and, as a last resort, without tools).
 *
 * Suggestions are pushed to the open page over Server-Sent Events. The page's
 * subscription is also the work gate: a Session nobody is watching never
 * spends a prediction request.
 */

// The plugin is inert until every service it needs is live. Declaring them
// here makes Cordis defer activation across startup ordering instead of
// letting apply() observe an undefined `webServer` and return for good.
export const inject = ['llm', 'webServer', 'agents'];

const ROUTE_PREFIX = '/plugins/next-prompt';
const MAX_SUGGESTION_CHARS = 240;
const MAX_OUTPUT_TOKENS = 128;
const MAX_ATTEMPTS = 4;
const SUGGESTION_TTL_MS = 10 * 60 * 1000;
const REQUEST_TTL_MS = 30 * 60 * 1000;
const HEARTBEAT_MS = 15_000;

const SUGGESTER_SYSTEM = [
  'You are a prompt suggester inside a coding assistant.',
  'Read the short conversation transcript and write the message the USER would send next.',
  "Speak as the user, in first person, in the user's voice and language.",
  "Never write the assistant's reply, a plan, or an explanation.",
  'Never use tools. Output one short plain-text message only, with no quotes or Markdown.',
].join(' ');

const INSTRUCTION_MARKER_RE =
  /\[Automatic next-message prediction|The next turn belongs to the USER|No tools are available for this call|Never write the assistant|Good: "|Bad \(/i;

const META_REPLY_RE = /^(?:这次泄漏|修法|The fix is|The prediction instruction|预测指令|自动预判)/i;

const INSTRUCTION = [
  '[Automatic next-message prediction — this is not a user message.]',
  "The next turn belongs to the USER. Write exactly the message the user would type next to the assistant, in the user's voice and first person.",
  "Never write the assistant's answer, plan, or diagnostic steps.",
  "Do not use, call, or describe any tool. You are not allowed to inspect files or run commands. If you feel the need to use a tool, do not — just write the user's next message.",
  'Output one short message only: no explanation, no prefix, no quotes, no Markdown.',
  "Match the language of the user's most recent message.",
  'Good: "好的，我先刷新页面看看。" / "OK, let me refresh the page and check."',
  'Bad (this is the assistant speaking, not allowed): "收到，我先不急着删调试标记……" / "Got it — I will not remove the debug marker yet..."',
].join(' ');

const STRICT_INSTRUCTION = [
  '[Automatic next-message prediction — this is not a user message.]',
  'No tools are available for this call. Do not attempt to call or describe one.',
  "Write the USER's next message in first person, as the user would type it.",
  "Never write the assistant's reply.",
  'Plain text, one short message, no explanation, no quotes.',
  "Match the language of the user's most recent message.",
].join(' ');

/** @param {unknown} value */
function isRecord(value) {
  return typeof value === 'object' && value !== null;
}

/**
 * Some providers leak their native tool-call envelope as ordinary text when
 * the model starts a tool call inside a speculative stream. Treat that as a
 * tool-call attempt so the retry ladder can cancel it and fall back to a
 * text-only call.
 *
 * @param {string} text
 */
function looksLikeToolMarkup(text) {
  return /DSML|[｜|]{2}\s*(?:calls|invoke)\b|invoke\s+name\s*=\s*["']|tool[▁_ ]?calls\s*[｜|]{2}/i.test(
    text,
  );
}

/** Text that must never be published, not even as a retry candidate. */
function looksLikeBlockedText(text) {
  const value = text.trim();
  if (value === '') return false;
  if (looksLikeToolMarkup(value)) return true;
  if (INSTRUCTION_MARKER_RE.test(value)) return true;
  return META_REPLY_RE.test(value);
}

/** A final suggestion that should not reach the composer. */
function looksLikeLeak(text) {
  const value = text.trim();
  if (looksLikeBlockedText(value)) return true;
  if (value.length >= MAX_SUGGESTION_CHARS) return true;
  return /\*\*|(?:^|\s)[-*]\s|(?:^|\s)\d+\.\s/.test(value);
}

/** @param {string} text */
function cleanSuggestion(text) {
  let value = text.trim();
  if (value === '') return '';
  if (looksLikeLeak(value)) return '';
  value = value.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '');
  value = value.replace(/^["'“”‘’`]+/, '').replace(/["'“”‘’`]+$/, '');
  value = value.replace(
    /^(?:prediction|predicted(?: next message)?|next message|用户可能(?:会说|说)|预测(?:的下一句)?|下一句)\s*[:：]\s*/i,
    '',
  );
  value = value.replace(/\s+/g, ' ').trim();
  if (value === '') return '';
  if (value.length > MAX_SUGGESTION_CHARS) {
    value = `${value.slice(0, MAX_SUGGESTION_CHARS).trimEnd()}…`;
  }
  return value;
}

/** @param {readonly { type: string, text?: string }[]} content */
function textOfContent(content) {
  const parts = [];
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/**
 * A small, role-clean transcript for the fallback suggester. The full main
 * context (assistant system prompt + long diagnostic answers) is exactly what
 * makes the model continue as the assistant; this keeps only the last few
 * user/assistant texts.
 *
 * @param {{ messages: readonly any[], provider: string, model: string }} request
 * @param {{ text: string }} assistant
 */
function buildCompactTranscript(request, assistant) {
  const lines = [];
  for (const message of request.messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = textOfContent(Array.isArray(message.content) ? message.content : []);
    if (text === '') continue;
    lines.push(`${message.role === 'user' ? 'USER' : 'ASSISTANT'}: ${text.slice(0, 1200)}`);
  }
  if (assistant.text !== '') lines.push(`ASSISTANT: ${assistant.text.slice(0, 1200)}`);
  return lines.slice(-8).join('\n\n');
}

/**
 * A per-attempt controller linked to the speculation's outer controller.
 * @param {AbortSignal} parent
 */
function linkAbort(parent) {
  const child = new AbortController();
  if (parent.aborted) {
    child.abort(parent.reason);
    return child;
  }
  const forward = () => child.abort(parent.reason);
  parent.addEventListener('abort', forward, { once: true });
  child.signal.addEventListener('abort', () => parent.removeEventListener('abort', forward), { once: true });
  return child;
}

/**
 * Reduce a captured model request to the immutable part the prediction reuses.
 * @param {any} options
 */
function snapshotRequest(options) {
  return {
    provider: options.provider,
    model: options.model,
    reasoningEffort: options.reasoningEffort,
    messages: options.messages.slice(),
    system: options.system,
    tools: Array.isArray(options.tools) ? options.tools.slice() : undefined,
    toolHistory: options.toolHistory,
    at: Date.now(),
  };
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} body
 */
function answer(req, res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

/** @param {import('node:http').IncomingMessage} req */
function trusted(req) {
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin === 'string' && typeof host === 'string') {
    return origin === `http://${host}` || origin === `https://${host}`;
  }
  return true;
}

export function apply(ctx) {
  const llm = ctx.llm;
  const webServer = ctx.webServer;
  const agents = ctx.agents;

  /** @type {Map<string, ReturnType<typeof snapshotRequest>>} */
  const lastRequest = new Map();
  /** @type {Map<string, { id: string, text: string, turn: number, seq: number }>} */
  const lastAssistant = new Map();
  /** @type {Map<string, { text: string, at: number }>} */
  const suggestions = new Map();
  /** @type {Map<string, Set<import('node:http').ServerResponse>>} */
  const subscribers = new Map();
  /** @type {Map<string, AbortController>} */
  const inflight = new Map();
  /** @type {Map<string, number>} */
  const currentTurn = new Map();
  /** Requests this plugin issued itself: never capture them as the "last request". */
  const ownOptions = new WeakSet();

  const isWatched = (sessionId) => (subscribers.get(sessionId)?.size ?? 0) > 0;

  /** @param {import('node:http').ServerResponse} res @param {string} payload */
  function write(res, payload) {
    if (res.writableEnded || res.destroyed) return false;
    try {
      res.write(payload);
      return true;
    } catch {
      return false;
    }
  }

  /** @param {string} sessionId @param {string} text @param {Record<string, unknown>} [extra] */
  function publish(sessionId, text, extra) {
    const set = subscribers.get(sessionId);
    if (set === undefined || set.size === 0) return;
    const frame = JSON.stringify({ type: 'state', sessionId, text, at: Date.now(), ...extra });
    const payload = `data: ${frame}\n\n`;
    for (const res of [...set]) {
      if (!write(res, payload)) set.delete(res);
    }
  }

  /** @param {string} sessionId */
  function cancel(sessionId) {
    const active = inflight.get(sessionId);
    if (active === undefined) return;
    inflight.delete(sessionId);
    active.abort(new Error('next-prompt: superseded'));
  }

  /** @param {string} sessionId @param {string} [reason] */
  function clearSuggestion(sessionId, reason) {
    cancel(sessionId);
    if (suggestions.delete(sessionId)) publish(sessionId, '', reason === undefined ? {} : { reason });
  }

  /**
   * One speculative model call.
   * @param {ReturnType<typeof snapshotRequest>} request
   * @param {any[]} messages
   * @param {'same' | 'none'} toolsMode
   * @param {string | undefined} effort
   * @param {AbortSignal} outer
   * @returns {Promise<{ text: string, toolCall: boolean, error: boolean, usage?: any }>}
   */
  async function attempt(request, messages, toolsMode, effort, outer) {
    const controller = linkAbort(outer);
    /** @type {any} */
    const options = {
      provider: request.provider,
      model: request.model,
      messages,
      signal: controller.signal,
      maxTokens: MAX_OUTPUT_TOKENS,
    };
    if (request.system !== undefined) options.system = request.system;
    if (toolsMode === 'same') {
      if (request.tools !== undefined) options.tools = request.tools;
      if (request.toolHistory !== undefined) options.toolHistory = request.toolHistory;
    }
    if (effort !== undefined) options.reasoningEffort = effort;

    let text = '';
    let usage;
    let toolCall = false;
    let failed = false;

    ownOptions.add(options);
    try {
      for await (const chunk of llm.stream(options)) {
        if (controller.signal.aborted) break;
        if (!isRecord(chunk)) continue;
        switch (chunk.type) {
          case 'text-delta':
            if (typeof chunk.text === 'string') {
              text += chunk.text;
              if (looksLikeBlockedText(text)) {
                toolCall = true;
                controller.abort(new Error('next-prompt: blocked prediction text'));
              }
            }
            break;
          case 'block-start':
            if (chunk.blockType === 'tool-call') {
              toolCall = true;
              controller.abort(new Error('next-prompt: tool call'));
            }
            break;
          case 'tool-call-delta':
            toolCall = true;
            controller.abort(new Error('next-prompt: tool call'));
            break;
          case 'block-end':
            if (isRecord(chunk.block) && chunk.block.type === 'tool-call') {
              toolCall = true;
              controller.abort(new Error('next-prompt: tool call'));
            }
            break;
          case 'usage':
            if (isRecord(chunk.usage)) usage = chunk.usage;
            break;
          case 'finish':
            if (isRecord(chunk.reason)) {
              if (chunk.reason.kind === 'tool-calls') {
                toolCall = true;
                controller.abort(new Error('next-prompt: tool calls'));
              } else if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
                failed = true;
              }
            }
            break;
          default:
            break;
        }
        if (toolCall) break;
      }
    } catch (error) {
      if (!controller.signal.aborted) failed = true;
    } finally {
      ownOptions.delete(options);
    }

    const cleaned = cleanSuggestion(text);
    if (!toolCall && cleaned === '' && text.trim() !== '') {
      // Unusable output (leaked markup or only formatting): retry through the
      // same tool-call ladder instead of publishing a blank or raw suggestion.
      toolCall = true;
    }
    if (toolCall) return { text: '', toolCall: true, error: false, usage };
    if (failed || outer.aborted) return { text: '', toolCall: false, error: !outer.aborted, usage };
    return { text: cleaned, toolCall: false, error: false, usage };
  }

  /**
   * Cached first try: replay the exact main-agent request (tools included) so
   * the provider prompt cache still hits.
   *
   * @param {ReturnType<typeof snapshotRequest>} request
   * @param {{ id: string, text: string }} assistant
   * @param {AbortSignal} outer
   * @returns {Promise<{ text: string, usage?: any }>}
   */
  async function cachedPrediction(request, assistant, outer) {
    const messages = request.messages.slice();
    const tail = messages[messages.length - 1];
    const alreadyThere = isRecord(tail) && tail.role === 'assistant' && tail.id === assistant.id;
    if (!alreadyThere) {
      messages.push({
        id: assistant.id,
        role: 'assistant',
        source: { kind: 'model', provider: request.provider, model: request.model },
        content: [{ type: 'text', text: assistant.text }],
      });
    }

    const instruction = (strict) => ({
      role: 'user',
      content: [{ type: 'text', text: strict ? STRICT_INSTRUCTION : INSTRUCTION }],
    });

    let toolsMode = /** @type {'same' | 'none'} */ ('same');
    let effort = 'off';
    let strict = false;

    for (let attemptIndex = 0; attemptIndex < MAX_ATTEMPTS; attemptIndex += 1) {
      if (outer.aborted) return { text: '', usage: undefined };
      const result = await attempt(request, [...messages, instruction(strict)], toolsMode, effort, outer);
      if (outer.aborted) return { text: '', usage: undefined };

      if (result.text !== '' && !result.toolCall) return { text: result.text, usage: result.usage };

      if (result.toolCall) {
        // Any tool attempt (structured chunk or leaked native markup) cancels
        // immediately. The cached first attempt is enough; the retry drops
        // tools entirely so the model has nothing to call.
        if (toolsMode === 'same') {
          toolsMode = 'none';
          strict = true;
          continue;
        }
        return { text: '', usage: undefined };
      }

      if (result.error) {
        // Some routes have no `off` effort; retry without an explicit effort.
        if (effort !== undefined) {
          effort = undefined;
          continue;
        }
        return { text: '', usage: undefined };
      }

      return { text: '', usage: undefined };
    }
    return { text: '', usage: undefined };
  }

  /**
   * Role-clean fallback: a separate, tool-free call with a dedicated
   * suggester system prompt and a short transcript. It cannot continue the
   * main assistant's identity or call a tool.
   *
   * @param {ReturnType<typeof snapshotRequest>} request
   * @param {{ id: string, text: string }} assistant
   * @param {AbortSignal} outer
   */
  async function compactPrediction(request, assistant, outer) {
    const transcript = buildCompactTranscript(request, assistant);
    if (transcript === '') return { text: '', usage: undefined };
    const messages = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Conversation so far:\n\n${transcript}\n\nWrite the user's next message. Output only that message.`,
          },
        ],
      },
    ];
    const compact = {
      provider: request.provider,
      model: request.model,
      system: SUGGESTER_SYSTEM,
      messages,
      tools: undefined,
      toolHistory: undefined,
      at: Date.now(),
    };
    let result = await attempt(compact, messages, 'none', 'off', outer);
    if (result.error && !outer.aborted) {
      result = await attempt(compact, messages, 'none', undefined, outer);
    }
    if (result.error || result.toolCall) return { text: '', usage: undefined };
    return { text: result.text, usage: result.usage };
  }

  /**
   * Cached attempt first; when it produces a tool call, leaked markup, or the
   * assistant's own analysis, fall back to the compact role-clean suggester.
   *
   * @param {ReturnType<typeof snapshotRequest>} request
   * @param {{ id: string, text: string }} assistant
   * @param {AbortSignal} outer
   */
  async function predict(request, assistant, outer) {
    const cached = await cachedPrediction(request, assistant, outer);
    if (cached.text !== '' && !looksLikeLeak(cached.text)) return cached;
    if (outer.aborted) return { text: '', usage: undefined };
    const compact = await compactPrediction(request, assistant, outer);
    if (compact.text !== '' && !looksLikeLeak(compact.text)) return compact;
    return { text: '', usage: undefined };
  }

  /**
   * @param {string} sessionId
   * @param {ReturnType<typeof snapshotRequest>} request
   * @param {{ id: string, text: string }} assistant
   */
  async function speculate(sessionId, request, assistant) {
    clearSuggestion(sessionId);
    if (!isWatched(sessionId)) return;
    const controller = new AbortController();
    inflight.set(sessionId, controller);
    try {
      const result = await predict(request, assistant, controller.signal);
      if (controller.signal.aborted || result.text === '') return;
      suggestions.set(sessionId, { text: result.text, at: Date.now() });
      const usage = result.usage;
      publish(sessionId, result.text, usage === undefined ? {} : { usage });
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error('[next-prompt] prediction failed:', error instanceof Error ? error.message : error);
      }
    } finally {
      if (inflight.get(sessionId) === controller) inflight.delete(sessionId);
    }
  }

  // Capture the request the agent loop is about to send. Only the main loop's
  // calls carry tools and a Session id; auxiliary calls (title, compaction,
  // translation) are excluded.
  ctx.on('llm/stream', function (options, next) {
    try {
      if (
        !ownOptions.has(options)
        && isRecord(options)
        && typeof options.sessionId === 'string'
        && options.purpose === undefined
        && Array.isArray(options.tools)
        && options.tools.length > 0
        && Array.isArray(options.messages)
        && options.messages.length > 0
      ) {
        lastRequest.set(options.sessionId, snapshotRequest(options));
      }
    } catch {
      // Capturing is best-effort; never disturb the real request.
    }
    return next();
  });

  // Track the durable assistant answer and turn boundaries.
  ctx.on('session/event', (session, event) => {
    const sessionId = session.id;
    if (!isRecord(event)) return;
    switch (event.type) {
      case 'turn/start':
        if (isRecord(event.data) && typeof event.data.turn === 'number') {
          currentTurn.set(sessionId, event.data.turn);
        }
        clearSuggestion(sessionId, 'turn-start');
        break;
      case 'assistant/message': {
        if (!isRecord(event.data) || !isRecord(event.data.message)) break;
        const message = event.data.message;
        const text = textOfContent(Array.isArray(message.content) ? message.content : []);
        if (text === '' || event.data.interrupted === true) {
          lastAssistant.delete(sessionId);
          break;
        }
        lastAssistant.set(sessionId, {
          id: typeof message.id === 'string' ? message.id : `prediction-${sessionId}-${event.seq}`,
          text,
          turn: typeof event.data.turn === 'number' ? event.data.turn : -1,
          seq: event.seq,
        });
        break;
      }
      case 'user/message':
        clearSuggestion(sessionId, 'user-message');
        break;
      default:
        break;
    }
  });

  // The turn is about to close with no pending tool calls: the final answer is
  // durable and this is the one moment worth predicting the next user input.
  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    const sessionId = agent.id;
    if (!isWatched(sessionId)) return;
    const request = lastRequest.get(sessionId);
    const assistant = lastAssistant.get(sessionId);
    if (request === undefined || assistant === undefined) return;
    if (Date.now() - request.at > REQUEST_TTL_MS) {
      lastRequest.delete(sessionId);
      return;
    }
    // A live `turn/start` normally recorded this turn; after a plugin reload
    // mid-turn it is unknown, and the assistant-turn check below still guards
    // against a stale capture.
    const activeTurn = currentTurn.get(sessionId);
    if (activeTurn !== undefined && activeTurn !== turn) return;
    if (assistant.turn !== turn) return;
    void speculate(sessionId, request, { id: assistant.id, text: assistant.text });
  });

  ctx.on('session/disposed', (session) => {
    const sessionId = session.id;
    cancel(sessionId);
    lastRequest.delete(sessionId);
    lastAssistant.delete(sessionId);
    currentTurn.delete(sessionId);
    suggestions.delete(sessionId);
    const set = subscribers.get(sessionId);
    if (set !== undefined) {
      subscribers.delete(sessionId);
      for (const res of set) {
        try {
          res.end();
        } catch {
          // already gone
        }
      }
    }
  });

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  function handleEvents(req, res, url) {
    if (req.method !== 'GET') {
      answer(req, res, 405, JSON.stringify({ error: 'method not allowed' }));
      return;
    }
    if (!trusted(req)) {
      answer(req, res, 403, JSON.stringify({ error: 'forbidden' }));
      return;
    }
    const sessionId = url.searchParams.get('session');
    if (typeof sessionId !== 'string' || sessionId === '' || agents.get(sessionId) === undefined) {
      answer(req, res, 404, JSON.stringify({ error: 'unknown session' }));
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders?.();
    write(res, 'retry: 3000\n\n');

    let set = subscribers.get(sessionId);
    if (set === undefined) {
      set = new Set();
      subscribers.set(sessionId, set);
    }
    set.add(res);

    const current = suggestions.get(sessionId);
    if (current !== undefined && Date.now() - current.at < SUGGESTION_TTL_MS) {
      write(res, `data: ${JSON.stringify({ type: 'state', sessionId, text: current.text, at: current.at })}\n\n`);
    } else {
      suggestions.delete(sessionId);
      write(res, `data: ${JSON.stringify({ type: 'state', sessionId, text: '', at: Date.now() })}\n\n`);
    }

    const heartbeat = setInterval(() => write(res, ': ping\n\n'), HEARTBEAT_MS);
    heartbeat.unref?.();

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      const owner = subscribers.get(sessionId);
      if (owner === undefined) return;
      owner.delete(res);
      if (owner.size === 0) {
        subscribers.delete(sessionId);
        // Nobody can see a prediction any more; stop paying for one.
        if (inflight.has(sessionId)) cancel(sessionId);
      }
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  function handleDismiss(req, res, url) {
    if (req.method !== 'POST') {
      answer(req, res, 405, JSON.stringify({ error: 'method not allowed' }));
      return;
    }
    if (!trusted(req)) {
      answer(req, res, 403, JSON.stringify({ error: 'forbidden' }));
      return;
    }
    const sessionId = url.searchParams.get('session');
    if (typeof sessionId !== 'string' || sessionId === '') {
      answer(req, res, 400, JSON.stringify({ error: 'missing session' }));
      return;
    }
    clearSuggestion(sessionId, 'dismissed');
    answer(req, res, 200, JSON.stringify({ ok: true }));
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  function handle(req, res) {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      answer(req, res, 400, JSON.stringify({ error: 'bad request' }));
      return;
    }
    if (url.pathname === `${ROUTE_PREFIX}/events`) return handleEvents(req, res, url);
    if (url.pathname === `${ROUTE_PREFIX}/dismiss`) return handleDismiss(req, res, url);
    answer(req, res, 404, JSON.stringify({ error: 'not found' }));
  }

  ctx.effect(() => {
    const disposeRoute = webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler: handle });
    return () => {
      disposeRoute();
      for (const [sessionId, controller] of inflight) {
        controller.abort(new Error('next-prompt: unloaded'));
        inflight.delete(sessionId);
      }
      for (const [sessionId, set] of subscribers) {
        subscribers.delete(sessionId);
        for (const res of set) {
          try {
            res.end();
          } catch {
            // already gone
          }
        }
      }
      lastRequest.clear();
      lastAssistant.clear();
      suggestions.clear();
      currentTurn.clear();
    };
  }, 'next-prompt: routes and prediction state');
}
