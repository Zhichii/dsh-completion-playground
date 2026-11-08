/**
 * Playground Mode — Host half.
 *
 * Registers one LLM provider route, `completion-beta`, whose adapter speaks the
 * raw text-completion endpoint `POST {baseURL}/completions` (DeepSeek's beta
 * FIM/completion API). The prompt sent upstream is the LAST human user message
 * of the assembled request, verbatim; every other message (system prompt,
 * injected context, model-change notices) is deliberately ignored, so the
 * document the user edited is exactly what the model continues.
 *
 * Making this a provider route — instead of a bespoke HTTP route — is what lets
 * the ordinary Agent loop drive the call: every "Run" becomes a real turn, so
 * Chat, the built-in Trajectory, the session list, token accounting, and
 * cancellation all work without any further integration.
 *
 * The browser half owns two things this half cannot know: which sessions are
 * Completion-mode sessions, and their `max_tokens` value. The browser posts the
 * value to MAX_TOKENS_PATH; this half stores it per session and injects it into
 * that agent's requests through the `agent/request` waterfall.
 *
 * The Logprob page rides this same route, because `logprobs` cannot travel in
 * the request config (LlmCallConfig is closed): the browser half puts the
 * candidate count on this half's claim channel, and the adapter reads it back
 * from the request's own `sessionId`. The per-position distribution the
 * endpoint returns rides out on the `finish` chunk's `replayState`, which the
 * harness stores on the assistant message — so a probe is an ordinary turn,
 * visible in Trajectory and re-readable from the session log.
 *
 * No imports: the plugin runs on the Host's own `fetch`, credential service,
 * web server, and LLM registry, so the bundle needs no dependencies.
 */

import { readFileSync } from 'node:fs';

/** Provider route this plugin owns. */
const PROVIDER = 'completion-beta';
/** Preset id of the Playground mode (the session records it, so it stays stable). */
const PRESET_ID = 'completion-plan-b';
/** Models the beta completion endpoint documents. */
const MODELS = [
  { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash (/beta/completions)' },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro (/beta/completions)' },
];
/** Model selected when a request names none. */
const DEFAULT_MODEL = 'deepseek-flash';
/** The completion endpoint accepts at most 16 stop sequences. */
const MAX_STOP_SEQUENCES = 16;
/** Output cap the Playground and Logprob pages offer. Their UI documents this as the FIM ceiling. */
const MAX_OUTPUT_TOKENS = 4096;
/** Applied when neither the UI nor the request supplies a value. */
const DEFAULT_MAX_TOKENS = 1024;
/** Model context capacity advertised to the catalog. */
const CONTEXT_WINDOW = 1000000;
/** Same product attribution every shipped adapter sends; overridable for white-labelling. */
const ATTRIBUTION = process.env.DSH_COMPLETION_ATTRIBUTION || 'deepseek-harness/0.1.7-rc.2 (+https://github.com/deepseek-ai/deepseek-harness)';
/** Browser-to-Host channel for the per-session output cap. */
const MAX_TOKENS_PATH = '/completion-plan-b/max-tokens';
/** The FIM endpoint's documented cap on requested candidate tokens. */
const MAX_LOGPROBS = 20;
/** Positions whose distribution is kept in the session log; the rest are counted only. */
const MAX_STORED_POSITIONS = 512;
/** Default upstream; override with DSH_COMPLETION_BETA_BASE_URL. */
const DEFAULT_BASE_URL = 'https://api.deepseek.com/beta';
/** Credential reference resolved through the Host credential seam. */
const API_KEY_REF = 'DEEPSEEK_API_KEY';

/** Second mode: a Gemini-style transcript over the same endpoint. */
const GEMINI_PROVIDER = 'completion-gemini';
/** Preset id of the Gemini mode (the session records it, so it stays stable). */
const GEMINI_PRESET = 'completion-gemini';
/** Model the Gemini mode pins a session to. */
const GEMINI_MODEL = 'deepseek-flash';
/** Output cap the Gemini mode asks for by default. */
const GEMINI_MAX_TOKENS = 16384;
/**
 * Upper bound for `geminiMaxTokens`.
 *
 * The completion endpoint documents no maximum (`max_tokens >= 0`) and the live
 * API accepts 8192 and 65536, so this bound only stops a runaway turn — it is
 * not an upstream cap. The Playground/Logprob UI keeps its own 4K hint.
 */
const GEMINI_MAX_TOKENS_CEILING = 65536;
/** Default stops: the transcript must not continue as the user. */
const GEMINI_STOPS = ['\nUser\n'];
/**
 * The postfix appended after the live conversation: it opens the assistant turn,
 * the `<think>` block and the analysis heading, and hands over with the bold
 * marker left OPEN — the model finishes the heading, writes the analysis, closes
 * `</think>` and then answers. Override with the row's `geminiPostfix` config;
 * `Gemini\n` alone lets the model emit `<think>` itself (so the stored answer
 * starts with the tag).
 */
const GEMINI_POSTFIX = 'Gemini\n<think>\n**Analyzing';
/** The few-shot transcript shipped beside this module; see gemini-prefix.md. */
const GEMINI_PREFIX_URL = new URL('./gemini-prefix.md', import.meta.url);
/**
 * Used only when gemini-prefix.md cannot be read (a trimmed install): a short
 * transcript in the same shape, so the mode still has a few-shot prefix.
 */
const GEMINI_PREFIX_FALLBACK = [
  'User',
  '你是谁',
  '',
  'Gemini',
  '<think>',
  '**Analyzing the Request**',
  '',
  'The user asks who I am. I introduce myself plainly.',
  '</think>',
  '',
  '你好！我是 Gemini。有什么可以帮到你？',
  '',
  'System',
  'Context Reset.',
].join('\n');

/** Read the shipped few-shot transcript, or the fallback when it is absent. */
function readShippedPrefix() {
  try {
    const text = readFileSync(GEMINI_PREFIX_URL, 'utf8');
    return text.trim().length > 0 ? text : GEMINI_PREFIX_FALLBACK;
  } catch (error) {
    return GEMINI_PREFIX_FALLBACK;
  }
}

/**
 * Build the Gemini-mode prompt:
 *
 *   [few-shot transcript] .. User\n<message>\n\n Gemini\n<reply> .. postfix
 *
 * Every message becomes `User\n<text>` or `Gemini\n<text>`, blocks are joined by
 * a blank line, and the postfix closes the prompt with the assistant's opening
 * (`Gemini\n<think>\n**Analyzing`).
 *
 * The system prompt, developer messages, injected context, tool results and tool
 * declarations are never read — this mode is plain text, not a chat request.
 * @param messages - the assembled request messages.
 * @param prefix - few-shot transcript prepended before the conversation.
 * @param postfix - the assistant opener appended last.
 * @returns the prompt text sent to /beta/completions.
 */
export function buildGeminiPrompt(messages, prefix, postfix) {
  const blocks = [];
  const head = typeof prefix === 'string' ? prefix.trim() : '';
  if (head.length > 0) blocks.push(head);
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message.role !== 'string') continue;
    const text = textOfContent(message.content).trim();
    if (text.length === 0) continue;
    const kind = message.source === undefined || message.source === null ? undefined : message.source.kind;
    if (message.role === 'user') {
      // Human prompts only: injected context and model notices are not the transcript.
      if (kind !== undefined && kind !== 'user') continue;
      blocks.push(`User\n${text}`);
    } else if (message.role === 'assistant') {
      if (kind !== undefined && kind !== 'model') continue;
      blocks.push(`Gemini\n${text}`);
    }
  }
  const tail = typeof postfix === 'string' && postfix.trim().length > 0 ? postfix : GEMINI_POSTFIX;
  blocks.push(tail);
  return blocks.join('\n\n');
}

/**
 * The part of the postfix that must appear in the stored answer: the assistant
 * role tag (`Gemini\n`) is transport, everything after it is content the model
 * continues — so the adapter re-emits it as its own first text delta. Without
 * this the primed `<think>` block would live only in the prompt and the saved
 * message would start mid-heading.
 * @param postfix - the configured postfix.
 * @returns the text to echo, or '' when the postfix is not a role-tagged opener.
 */
export function postfixEcho(postfix) {
  const text = typeof postfix === 'string' ? postfix : '';
  const role = 'Gemini\n';
  return text.startsWith(role) ? text.slice(role.length) : '';
}

export const name = 'completion-plan-b';
// Wait for the web carrier too: a cold boot can activate this row before the
// webserver exists, and registering routes against an absent service would
// silently skip every route (the plugin still reports "active").
export const inject = ['llm', 'webServer'];

/** Clamp one numeric value into an inclusive integer range. */
function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.trunc(number), min), max);
}

/** Concatenate the text blocks of one message content array. */
function textOfContent(content) {
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') text += block.text;
  }
  return text;
}

/**
 * Read the prompt this route sends upstream: the last human-authored user
 * message, verbatim.
 *
 * Only `source.kind === 'user'` qualifies. Injected context, Goal rounds, and
 * the model-change notice the loop appends when the route changes all arrive as
 * user-role messages with a different source kind, and none of them is the
 * document the user edited.
 */
function lastHumanText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'user') continue;
    const source = message.source;
    if (source !== undefined && source !== null && source.kind !== 'user') continue;
    return textOfContent(message.content);
  }
  return '';
}

/** Map the endpoint's usage object onto harness token accounting. */
function mapUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const prompt = Number(raw.prompt_tokens);
  const completion = Number(raw.completion_tokens);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion)) return undefined;
  const cacheRead = Number.isFinite(Number(raw.prompt_cache_hit_tokens))
    ? Math.max(0, Number(raw.prompt_cache_hit_tokens))
    : 0;
  const usage = {
    // The endpoint folds cache hits into prompt_tokens; accounting stays disjoint.
    inputTokens: Math.max(0, (Number.isFinite(prompt) ? prompt : 0) - cacheRead),
    outputTokens: Number.isFinite(completion) ? Math.max(0, completion) : 0,
  };
  if (cacheRead > 0) usage.cacheReadTokens = cacheRead;
  if (Number.isFinite(Number(raw.total_tokens))) usage.totalTokens = Number(raw.total_tokens);
  return usage;
}

/** Map the endpoint's finish_reason onto the harness vocabulary. */
function mapFinishReason(reason) {
  if (reason === 'length') return { kind: 'max-tokens' };
  return { kind: 'stop' };
}

/** A finite number, or null when the endpoint omitted or mangled the value. */
function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Fold one streamed chunk's logprob arrays into the running ones. The endpoint
 * reports the sampling distribution per chunk, so the per-position arrays
 * concatenate in stream order.
 */
function mergeLogprobs(target, raw) {
  if (raw === null || typeof raw !== 'object') return;
  if (Array.isArray(raw.tokens)) target.tokens.push(...raw.tokens);
  if (Array.isArray(raw.token_logprobs)) target.token_logprobs.push(...raw.token_logprobs);
  if (Array.isArray(raw.text_offset)) target.text_offset.push(...raw.text_offset);
  if (Array.isArray(raw.top_logprobs)) target.top_logprobs.push(...raw.top_logprobs);
}

/**
 * Normalize one position's candidate map. The endpoint documents
 * `top_logprobs` as an array of objects keyed by token text, while
 * OpenAI-compatible peers emit an array of `{ token, logprob }` rows; both
 * shapes are accepted, and the result is ordered by descending logprob.
 */
function readCandidates(row) {
  const candidates = [];
  if (Array.isArray(row)) {
    for (const entry of row) {
      if (entry === null || typeof entry !== 'object') continue;
      const token = typeof entry.token === 'string' ? entry.token : '';
      const logprob = finiteOrNull(entry.logprob);
      if (token.length === 0 && logprob === null) continue;
      candidates.push({ token, logprob });
    }
  } else if (row !== null && typeof row === 'object') {
    for (const [token, logprob] of Object.entries(row)) candidates.push({ token, logprob: finiteOrNull(logprob) });
  }
  candidates.sort((left, right) => (right.logprob ?? Number.NEGATIVE_INFINITY) - (left.logprob ?? Number.NEGATIVE_INFINITY));
  return candidates;
}

/**
 * Turn one `/beta/completions` choice into what the Logprob page renders.
 *
 * The sampled token is always present among its own competitors, even when the
 * endpoint's candidate row omits it, so the page never has to guess which bar
 * the generation actually took; the row stays ordered by descending logprob.
 * @param choice - the upstream `choices[0]` object.
 * @returns the generated text, the finish reason, and one entry per token position.
 */
export function mapLogprobChoice(choice) {
  const record = choice !== null && typeof choice === 'object' ? choice : {};
  const raw = record.logprobs !== null && typeof record.logprobs === 'object' ? record.logprobs : undefined;
  const tokens = raw !== undefined && Array.isArray(raw.tokens) ? raw.tokens : [];
  const sampled = raw !== undefined && Array.isArray(raw.token_logprobs) ? raw.token_logprobs : [];
  const offsets = raw !== undefined && Array.isArray(raw.text_offset) ? raw.text_offset : [];
  const rows = raw !== undefined && Array.isArray(raw.top_logprobs) ? raw.top_logprobs : [];
  const positions = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = String(tokens[index]);
    const logprob = finiteOrNull(sampled[index]);
    const candidates = readCandidates(rows[index]);
    const match = candidates.findIndex(
      (candidate) => candidate.token === token && candidate.logprob !== null && logprob !== null && Math.abs(candidate.logprob - logprob) < 1e-9,
    );
    if (match >= 0) {
      candidates[match] = { token, logprob, chosen: true };
    } else {
      const entry = { token, logprob, chosen: true };
      const floor = logprob ?? Number.NEGATIVE_INFINITY;
      const at = candidates.findIndex((candidate) => (candidate.logprob ?? Number.NEGATIVE_INFINITY) < floor);
      if (at === -1) candidates.push(entry);
      else candidates.splice(at, 0, entry);
    }
    positions.push({ index, token, logprob, offset: finiteOrNull(offsets[index]), candidates });
  }
  return {
    text: typeof record.text === 'string' ? record.text : '',
    finishReason: typeof record.finish_reason === 'string' ? record.finish_reason : null,
    positions,
  };
}

/**
 * Build the adapter-private replay payload one assistant message carries.
 *
 * The envelope deliberately omits `blocks`, so assembly passes it through
 * unchanged; the stored positions are bounded so one long generation cannot
 * bloat the session log.
 * @param collected - concatenated per-position logprob arrays from the stream.
 * @param requested - candidate count the request asked for.
 * @returns the value stored under the message source's `replayState.response`.
 */
export function logprobReplay(collected, requested) {
  const { positions } = mapLogprobChoice({ logprobs: collected });
  return {
    kind: 'completion-beta/logprobs',
    requested,
    positionCount: positions.length,
    truncated: positions.length > MAX_STORED_POSITIONS,
    positions: positions.slice(0, MAX_STORED_POSITIONS),
  };
}

/** Read a request body as UTF-8 text, bounded. */
function readBody(request, limit = 65536) {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      data += chunk;
      if (data.length > limit) {
        finish(data.slice(0, limit));
        request.destroy();
      }
    });
    request.on('end', () => finish(data));
    request.on('error', () => finish(''));
  });
}

/** Split a stream of SSE bytes into `data:` payload strings. */
async function* ssePayloads(body) {
  if (body === null || body === undefined) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let done = false;
  try {
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '').trim();
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') {
            done = true;
            break;
          }
          if (payload.length > 0) yield payload;
        }
        newline = buffer.indexOf('\n');
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* the socket is already gone */
    }
  }
}

export function apply(ctx, config) {
  const settings = config && typeof config === 'object' ? config : {};
  const baseURL = (process.env.DSH_COMPLETION_BETA_BASE_URL || settings.baseURL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const abortUpstreamOnFinish = settings.abortUpstreamOnFinish !== false;
  const maxTokensBySession = new Map();
  const agentDisposers = new Map();
  /** Gemini mode is static per deployment: prefix, postfix, stops, output cap. */
  const geminiPrefix = typeof settings.geminiPrefix === 'string' ? settings.geminiPrefix : readShippedPrefix();
  const geminiPostfix = typeof settings.geminiPostfix === 'string' ? settings.geminiPostfix : GEMINI_POSTFIX;
  /** Echo the primed opener into the answer unless the deployment opts out. */
  const geminiEcho = settings.geminiEcho === false ? '' : postfixEcho(geminiPostfix);
  const geminiStops =
    Array.isArray(settings.geminiStops) && settings.geminiStops.length > 0
      ? settings.geminiStops.filter((value) => typeof value === 'string').slice(0, MAX_STOP_SEQUENCES)
      : GEMINI_STOPS;
  const geminiMaxTokens = clampInteger(settings.geminiMaxTokens, 1, GEMINI_MAX_TOKENS_CEILING, GEMINI_MAX_TOKENS);

  /** Resolve the DeepSeek key through the credential seam, then the environment. */
  async function resolveApiKey() {
    const credentials = ctx.get('credentials');
    if (credentials !== undefined && typeof credentials.resolve === 'function') {
      try {
        const resolved = await credentials.resolve(API_KEY_REF);
        if (resolved && typeof resolved.value === 'string' && resolved.value.length > 0) return resolved.value;
      } catch (error) {
        ctx.logger?.warn?.(`completion-plan-b: credential lookup failed: ${String(error)}`);
      }
    }
    const ambient = process.env[API_KEY_REF];
    return typeof ambient === 'string' ? ambient : '';
  }

  /**
   * Stream one raw completion as harness chunks. Both modes funnel through here
   * and differ only in how the prompt text is assembled and which defaults apply.
   */
  async function* streamCompletion({ label, prompt, echo, model, maxTokens, maxTokensCeiling = MAX_OUTPUT_TOKENS, fallbackModel, fallbackMaxTokens, stops, defaultStops, logprobs, signal }) {
    const chosenModel = typeof model === 'string' && model.length > 0 ? model : fallbackModel;
    const chosenMaxTokens = clampInteger(maxTokens, 1, maxTokensCeiling, fallbackMaxTokens);
    const chosenStops = (Array.isArray(stops) && stops.length > 0 ? stops : Array.isArray(defaultStops) ? defaultStops : [])
      .filter((value) => typeof value === 'string' && value.length > 0)
      .slice(0, MAX_STOP_SEQUENCES);
    // `logprobs` is opt-in per request: 0 (or no claim) keeps the plain
    // completion body exactly what it was before the Logprob page existed.
    const wanted = clampInteger(logprobs, 0, MAX_LOGPROBS, 0);
    const collected = wanted > 0 ? { tokens: [], token_logprobs: [], text_offset: [], top_logprobs: [] } : undefined;
    const apiKey = await resolveApiKey();
    if (apiKey.length === 0) {
      throw new Error(`${label}: DEEPSEEK_API_KEY is not configured, so /beta/completions cannot be called`);
    }
    const response = await fetch(`${baseURL}/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'user-agent': ATTRIBUTION,
      },
      body: JSON.stringify({
        model: chosenModel,
        prompt,
        max_tokens: chosenMaxTokens,
        stream: true,
        ...(chosenStops.length > 0 ? { stop: chosenStops } : {}),
        ...(wanted > 0 ? { logprobs: wanted } : {}),
      }),
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`${label}: /beta/completions answered ${response.status} ${detail.slice(0, 300)}`);
    }

    yield { type: 'block-start', index: 0, blockType: 'text' };
    let accumulated = '';
    let usage;
    let finishReason;
    // Only after the upstream accepted the request: a failed call must not leave
    // a primed fragment behind as if the model had written it.
    if (typeof echo === 'string' && echo.length > 0) {
      accumulated += echo;
      yield { type: 'text-delta', index: 0, text: echo };
    }
    for await (const payload of ssePayloads(response.body)) {
      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }
      if (parsed && parsed.usage) usage = parsed.usage;
      const choice = parsed && Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
      if (!choice) continue;
      if (collected !== undefined) mergeLogprobs(collected, choice.logprobs);
      const delta = typeof choice.text === 'string' ? choice.text : '';
      if (delta.length > 0) {
        accumulated += delta;
        yield { type: 'text-delta', index: 0, text: delta };
      }
      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
        // The provider caps billing at the stop signal; stop reading eagerly.
        if (abortUpstreamOnFinish) break;
      }
    }

    yield { type: 'block-end', index: 0, block: { type: 'text', text: accumulated } };
    const mapped = mapUsage(usage);
    if (mapped !== undefined) yield { type: 'usage', usage: mapped };
    yield {
      type: 'finish',
      reason: mapFinishReason(finishReason),
      // Adapter-private state the harness stores on the assistant message, so
      // the distribution survives in the session log without a new event type.
      ...(collected === undefined ? {} : { replayState: { response: logprobReplay(collected, wanted) } }),
    };
  }

  const adapter = {
    providerInfo(provider) {
      return { id: provider, name: 'DeepSeek /beta/completions' };
    },
    providerRetryPolicy() {
      return undefined;
    },
    imageRequestPricing() {
      return undefined;
    },
    async listModels(provider) {
      return MODELS.map((model) => ({
        provider,
        id: model.id,
        name: model.name,
        inputModalities: ['text'],
      }));
    },
    async resolveModel(provider, model) {
      const known = MODELS.find((candidate) => candidate.id === model);
      return {
        provider,
        id: model,
        name: known === undefined ? model : known.name,
        inputModalities: ['text'],
        context: { contextWindow: CONTEXT_WINDOW },
        defaultMaxTokens: DEFAULT_MAX_TOKENS,
      };
    },
    async prepareCall(provider, model, signal) {
      const resolved = await this.resolveModel(provider, model, signal);
      return {
        model: resolved,
        stream: (options) => this.stream(options),
      };
    },
    stream(options) {
      // The claim channel carries what LlmCallConfig cannot; the request's own
      // sessionId is how this half finds that claim again.
      const claim = maxTokensBySession.get(String(options.sessionId));
      return streamCompletion({
        label: 'completion-plan-b',
        prompt: lastHumanText(options.messages),
        model: options.model,
        maxTokens: options.maxTokens,
        fallbackModel: DEFAULT_MODEL,
        fallbackMaxTokens: DEFAULT_MAX_TOKENS,
        stops: options.stop,
        logprobs: claim === undefined ? 0 : claim.logprobs,
        signal: options.signal,
      });
    },
  };

  /** Gemini mode: transcript prompt, few-shot rounds, no system prompt, no tools. */
  const geminiAdapter = {
    providerInfo(provider) {
      return { id: provider, name: 'DeepSeek /beta/completions (Gemini 模式)' };
    },
    providerRetryPolicy() {
      return undefined;
    },
    imageRequestPricing() {
      return undefined;
    },
    async listModels(provider) {
      return MODELS.map((model) => ({
        provider,
        id: model.id,
        name: model.name,
        inputModalities: ['text'],
      }));
    },
    async resolveModel(provider, model) {
      const known = MODELS.find((candidate) => candidate.id === model);
      return {
        provider,
        id: model,
        name: (known === undefined ? model : known.name) + ' (Gemini 模式)',
        inputModalities: ['text'],
        context: { contextWindow: CONTEXT_WINDOW },
        defaultMaxTokens: geminiMaxTokens,
      };
    },
    async prepareCall(provider, model, signal) {
      const resolved = await this.resolveModel(provider, model, signal);
      return {
        model: resolved,
        stream: (options) => this.stream(options),
      };
    },
    stream(options) {
      return streamCompletion({
        label: 'completion-gemini',
        prompt: buildGeminiPrompt(options.messages, geminiPrefix, geminiPostfix),
        echo: geminiEcho,
        model: options.model,
        maxTokens: options.maxTokens,
        maxTokensCeiling: GEMINI_MAX_TOKENS_CEILING,
        fallbackModel: GEMINI_MODEL,
        fallbackMaxTokens: geminiMaxTokens,
        stops: options.stop,
        defaultStops: geminiStops,
        signal: options.signal,
      });
    },
  };

  ctx.effect(() => ctx.llm.registerAdapter([PROVIDER], adapter), 'completion-plan-b: provider route');
  ctx.effect(() => ctx.llm.registerAdapter([GEMINI_PROVIDER], geminiAdapter), 'completion-plan-b: gemini provider route');


  const webServer = ctx.get('webServer');

  /**
   * Resolve the connection trust gate per request, never once at apply time: a
   * cold boot can reach this row before the connection service exists, and a
   * captured `undefined` would silently disable the gate for the whole process
   * (the routes would answer unauthenticated callers).
   * @param request - the inbound request.
   * @returns the rejection status, or undefined when the request is trusted.
   */
  function rejectionOf(request) {
    const connection = ctx.get('connection');
    if (connection === undefined || typeof connection.requestRejection !== 'function') return undefined;
    return connection.requestRejection(request);
  }

  // Diagnostic: proves which revision of this module the Host is running.
  if (webServer !== undefined && typeof webServer.register === 'function') {
    ctx.effect(
      () =>
        webServer.register({
          kind: 'exact',
          path: '/completion-plan-b/rev',
          handler: (request, response) => {
            response.statusCode = 200;
            response.setHeader('content-type', 'application/json');
            response.end(
              JSON.stringify({
                plugin: 'completion-plan-b',
                rev: 21,
                provider: PROVIDER,
                claims: maxTokensBySession.size,
                attached: agentDisposers.size,
              }),
            );
          },
        }),
      'completion-plan-b: revision probe',
    );
  }
  if (webServer !== undefined && typeof webServer.register === 'function') {
    ctx.effect(
      () =>
        webServer.register({
          kind: 'exact',
          path: MAX_TOKENS_PATH,
          handler: async (request, response) => {
            const rejection = rejectionOf(request);
            if (rejection !== undefined) {
              response.statusCode = rejection;
              response.end();
              return;
            }
            if (request.method !== 'POST') {
              response.statusCode = 405;
              response.setHeader('allow', 'POST');
              response.end();
              return;
            }
            const body = await readBody(request);
            let payload;
            try {
              payload = JSON.parse(body);
            } catch {
              payload = undefined;
            }
            const sessionId = payload && typeof payload.sessionId === 'string' ? payload.sessionId : '';
            const maxTokens = clampInteger(payload && payload.maxTokens, 1, MAX_OUTPUT_TOKENS, undefined);
            if (sessionId.length === 0 || maxTokens === undefined) {
              response.statusCode = 400;
              response.setHeader('content-type', 'application/json');
              response.end('{"error":"sessionId and maxTokens are required"}');
              return;
            }
            // The user's stop sequences, verbatim, minus empty rows.
            const stops = Array.isArray(payload && payload.stops)
              ? payload.stops.filter((value) => typeof value === 'string' && value.length > 0).slice(0, MAX_STOP_SEQUENCES)
              : [];
            // `logprobs` rides here because LlmCallConfig has no field for it;
            // the adapter reads it back through the request's own sessionId.
            const logprobs = clampInteger(payload && payload.logprobs, 0, MAX_LOGPROBS, 0);
            maxTokensBySession.set(sessionId, { maxTokens, stops, logprobs });
            // Select the route now, before the next step captures its model
            // selection. On a blank Session the Agent may not exist yet; the
            // agent/created listener then picks the stored claim up.
            const agents = ctx.get('agents');
            const agent = agents !== undefined && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
            if (agent !== undefined) {
              try {
                if (presetOf(agent) === PRESET_ID) selectRoute(agent, PROVIDER, DEFAULT_MODEL);
              } catch (error) {
                ctx.logger?.warn?.(`completion-plan-b: could not select the completion route for "${sessionId}": ${String(error)}`);
              }
            }
            response.statusCode = 200;
            response.setHeader('content-type', 'application/json');
            response.end(JSON.stringify({ ok: true, sessionId, maxTokens, stops, logprobs }));
          },
        }),
      'completion-plan-b: max_tokens route',
    );
  } else {
    ctx.logger?.warn?.('completion-plan-b: no web server, so the browser cannot set max_tokens');
  }

  if (webServer !== undefined && typeof webServer.register === 'function') {
    ctx.effect(
      () =>
        webServer.register({
          kind: 'exact',
          path: '/completion-plan-b/leave',
          handler: async (request, response) => {
            const reject = (status, payload) => {
              response.statusCode = status;
              response.setHeader('content-type', 'application/json');
              response.end(JSON.stringify(payload));
            };
            const rejection = rejectionOf(request);
            if (rejection !== undefined) {
              response.statusCode = rejection;
              response.end();
              return;
            }
            if (request.method !== 'POST') {
              response.statusCode = 405;
              response.setHeader('allow', 'POST');
              response.end();
              return;
            }
            const body = await readBody(request);
            let payload;
            try {
              payload = JSON.parse(body);
            } catch {
              payload = undefined;
            }
            const sessionId = payload && typeof payload.sessionId === 'string' ? payload.sessionId : '';
            if (sessionId.length === 0) {
              reject(400, { ok: false, code: 'bad-request', message: 'sessionId is required' });
              return;
            }
            const registry = ctx.get('agentPresets');
            const agents = ctx.get('agents');
            if (registry === undefined || agents === undefined) {
              reject(503, { ok: false, code: 'unavailable', message: 'the agent-preset registry is not available' });
              return;
            }
            const agent = agents.get(sessionId);
            if (agent === undefined) {
              reject(404, { ok: false, code: 'session/not-found', message: 'this session has no live agent yet' });
              return;
            }
            const current = typeof registry.composedPreset === 'function' ? registry.composedPreset(agent.ctx) : undefined;
            if (current !== undefined && current !== PRESET_ID) {
              response.statusCode = 200;
              response.setHeader('content-type', 'application/json');
              response.end(JSON.stringify({ ok: true, preset: current }));
              return;
            }
            // The deployment default, never ourselves: selecting this plugin's
            // own preset would just re-enter the mode.
            const target = registry.defaultId === PRESET_ID ? 'standard' : registry.defaultId;
            try {
              const preset = await registry.select(agent, target);
              response.statusCode = 200;
              response.setHeader('content-type', 'application/json');
              response.end(JSON.stringify({ ok: true, preset }));
            } catch (error) {
              const code = error !== undefined && error !== null && typeof error.code === 'string' ? error.code : 'agent-preset/select-failed';
              reject(409, { ok: false, code, message: String((error && error.message) || error) });
            }
          },
        }),
      'completion-plan-b: leave route',
    );
  }

  /**
   * The preset currently composed for one live agent, when the registry can tell.
   * @param agent - the live Agent.
   * @returns the preset id, or undefined before composition finished.
   */
  function presetOf(agent) {
    const registry = ctx.get('agentPresets');
    return registry !== undefined && typeof registry.composedPreset === 'function' ? registry.composedPreset(agent.ctx) : undefined;
  }

  /**
   * Route one Session to one of this plugin's providers at the Session level.
   *
   * The route has to be selected *before* a step: DSH 0.2's `agent/request`
   * waterfall only accepts control changes, and throws when a listener moves
   * provider/model after step preparation fixed the selection. `agent.model.select`
   * records the choice for this Session only — unlike the `session.selectModel`
   * remote, it does not save a new deployment default.
   * @param agent - the live Agent.
   * @param provider - this plugin's provider route.
   * @param fallbackModel - model to pick when the Session is on another route.
   */
  function selectRoute(agent, provider, fallbackModel) {
    if (agent === undefined || agent.model === undefined || typeof agent.model.select !== 'function') return;
    const current = typeof agent.model.current === 'function' ? agent.model.current() : undefined;
    const keep = current !== undefined && current.provider === provider;
    const model = keep ? current.model : fallbackModel;
    if (keep && current.model === model) return;
    agent.model.select({ provider, model });
  }

  /**
   * Attach the request listener to one Agent, and route it when its preset is
   * already known. Existing Agents are attached too: a Host module reload
   * disposes this plugin's effect, and `agent/created` does not fire again for
   * them — without this pass their claim and Gemini pin would silently vanish.
   * @param agent - the live Agent.
   */
  function attachAgent(agent) {
    const id = String(agent.id);
    const existing = agentDisposers.get(id);
    if (existing !== undefined && existing.agent === agent) return;
    // This runs inside a serial `agent/created` listener: a throw here would
    // fail Session creation itself, so route selection may never escape.
    try {
      const preset = presetOf(agent);
      if (preset === GEMINI_PRESET) {
        selectRoute(agent, GEMINI_PROVIDER, GEMINI_MODEL);
      } else if (preset === PRESET_ID && maxTokensBySession.has(id)) {
        selectRoute(agent, PROVIDER, DEFAULT_MODEL);
      }
    } catch (error) {
      ctx.logger?.warn?.(`completion-plan-b: route selection for "${id}" failed: ${String(error)}`);
    }
    const dispose = agent.ctx.effect(
      () =>
        agent.ctx.on(
          'agent/request',
          async (_payload, next) => {
            const resolved = await next();
            const preset = presetOf(agent);
            if (preset === GEMINI_PRESET) {
              // The route was selected before the step; this waterfall may only
              // touch controls. Leaving provider/model alone is what keeps DSH
              // 0.2's "selection is fixed after preparation" invariant.
              if (resolved.provider !== GEMINI_PROVIDER) return resolved;
              const pinned = { ...resolved, maxTokens: geminiMaxTokens };
              if (geminiStops.length > 0) pinned.stop = [...geminiStops];
              else delete pinned.stop;
              return pinned;
            }
            const claim = maxTokensBySession.get(id);
            if (claim === undefined || resolved.provider !== PROVIDER) return resolved;
            // Claimed by the browser half: only max_tokens/stops travel here.
            // The route itself was selected by the claim route or at creation.
            const pinned = { ...resolved, maxTokens: claim.maxTokens };
            if (claim.stops.length > 0) pinned.stop = [...claim.stops];
            else delete pinned.stop;
            return pinned;
          },
          // Win over the session's model-selection listener.
          { prepend: true },
        ),
      'completion-plan-b: session route and max_tokens',
    );
    agentDisposers.set(id, { agent, dispose });
  }

  ctx.effect(() => {
    const disposeListener = ctx.on('agent/created', ({ agent }) => {
      try {
        attachAgent(agent);
      } catch (error) {
        // `agent/created` is serial: never let this plugin break Session creation.
        ctx.logger?.warn?.(`completion-plan-b: could not attach to agent ${String(agent.id)}: ${String(error)}`);
      }
    });
    const disposeDisposed = ctx.on('agent/disposed', ({ agent }) => {
      const record = agentDisposers.get(String(agent.id));
      if (record === undefined || record.agent !== agent) return;
      record.dispose();
      agentDisposers.delete(String(agent.id));
    });
    // A blank Session is created before the mode is picked: the preset lands
    // after `agent/created`, so the route must follow the preset selection.
    // (`agent-preset/selected` is emitted with `(sessionId, preset)`.)
    const disposePreset = ctx.on('agent-preset/selected', (sessionId, preset) => {
      try {
        const live = ctx.get('agents');
        const agent = live !== undefined && typeof live.get === 'function' ? live.get(String(sessionId)) : undefined;
        if (agent === undefined) return;
        if (preset === GEMINI_PRESET) selectRoute(agent, GEMINI_PROVIDER, GEMINI_MODEL);
        else if (preset === PRESET_ID && maxTokensBySession.has(String(sessionId))) selectRoute(agent, PROVIDER, DEFAULT_MODEL);
      } catch (error) {
        ctx.logger?.warn?.(`completion-plan-b: could not route preset "${String(preset)}" for "${String(sessionId)}": ${String(error)}`);
      }
    });
    // A module reload re-runs apply() with live Agents already in the registry.
    const agents = ctx.get('agents');
    if (agents !== undefined && typeof agents.list === 'function') {
      for (const agent of agents.list()) {
        try {
          attachAgent(agent);
        } catch (error) {
          ctx.logger?.warn?.(`completion-plan-b: could not re-attach to agent ${String(agent.id)}: ${String(error)}`);
        }
      }
    }
    return () => {
      disposeListener();
      disposeDisposed();
      disposePreset();
      for (const record of agentDisposers.values()) record.dispose();
      agentDisposers.clear();
    };
  }, 'completion-plan-b: agent request config');

  ctx.logger?.info?.(`completion-plan-b: provider "${PROVIDER}" -> ${baseURL}/completions`);
}
