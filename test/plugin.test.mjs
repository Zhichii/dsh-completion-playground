/**
 * Publish gates: both halves must activate against stubs, and the stop-field
 * escape decoder must round-trip the sequences the README documents.
 *
 *   npm test        (node --test test/)
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(here, '..');
const clientSource = readFileSync(join(pkgDir, 'client.js'), 'utf8');

/** Drive one registered Web route with a JSON body and collect its answer. */
function invokeRoute(route, payload) {
  const request = Readable.from([JSON.stringify(payload)]);
  request.method = 'POST';
  const answer = { headers: {} };
  let settle;
  const finished = new Promise((resolve) => { settle = resolve; });
  const response = {
    get statusCode() { return answer.statusCode; },
    set statusCode(value) { answer.statusCode = value; },
    setHeader: (name, value) => { answer.headers[name.toLowerCase()] = value; },
    end: (chunk) => {
      answer.raw = chunk;
      try {
        answer.json = JSON.parse(chunk);
      } catch {
        answer.json = undefined;
      }
      settle();
    },
  };
  return Promise.resolve(route.handler(request, response))
    .then(() => finished)
    .then(() => answer);
}

/** Minimal React stand-in: effects run immediately so registrations are observable. */
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (value) => [value, () => {}],
  useRef: (value) => ({ current: value }),
  useEffect: (callback) => {
    const disposer = callback();
    return typeof disposer === 'function' ? disposer : undefined;
  },
  useCallback: (callback) => callback,
  useMemo: (factory) => factory(),
};

test('browser half registers and activates', () => {
  let definition = null;
  globalThis.window = {
    __ModuleLoader__: { load: (value) => { definition = value; } },
    localStorage: { getItem: () => null, setItem: () => {} },
    crypto: { randomUUID: () => 'test-id' },
  };
  new Function('window', clientSource)(globalThis.window);
  assert.ok(definition !== null, 'the module must register a factory');
  assert.equal(definition.id, 'dsh-completion-playground', 'factory id is the package name');

  const injected = [];
  const registrations = [];
  const ctx = {
    locale: {
      register: () => () => {},
      bind: () => (key) => key,
    },
    effect: (callback) => callback(),
    slots: {
      register: (options, component) => {
        assert.equal(typeof options.name, 'string');
        registrations.push({ options, component });
        return () => {};
      },
      inject: (key, callback) => {
        injected.push(key);
        const dispose = typeof callback === 'function' ? callback() : undefined;
        return () => { if (typeof dispose === 'function') dispose(); };
      },
    },
    sessions: { list: { getSnapshot: () => ({ ids: [], byId: {} }), subscribe: () => () => {} } },
    remote: { session: {} },
  };
  const plugin = definition.factory((id) => {
    assert.equal(id, 'react');
    return reactStub;
  });
  assert.deepEqual(plugin.inject, ['slots', 'sessions', 'locale', 'remote', 'remote:session']);
  plugin.apply(ctx);
  assert.ok(injected.includes('conversation.input.dock'), 'the mode watcher must be installed');

  // Render the watcher the way the dock slot would, for a Session this mode owns.
  const watcher = registrations.find((entry) => entry.options.id === 'completion-plan-b-watch');
  assert.ok(watcher !== undefined, 'the dock entry must carry the watcher component');
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  try {
    watcher.component({ sessionId: 's1', useProjection: () => 'completion-plan-b', useSession: () => ({ blank: false }) });
  } finally {
    globalThis.fetch = previousFetch;
  }

  const viewTabs = registrations.filter((entry) => entry.options.name === 'conversation.view');
  assert.deepEqual(
    viewTabs.map((entry) => entry.options.id),
    ['completion-plan-b', 'completion-plan-b-logprob'],
    'both View tabs register for a claimed session',
  );
  assert.ok(viewTabs[0].options.order < viewTabs[1].options.order, 'the Logprob tab sits after Completion');
  assert.equal(typeof viewTabs[1].component, 'function', 'the Logprob tab carries its own component');
});

test('host half activates and exposes the adapter surface', async () => {
  const problems = [];
  const registered = [];
  const ctx = {
    logger: { info: () => {}, warn: (message) => problems.push(String(message)) },
    llm: {
      registerAdapter: (providers, adapter) => {
        registered.push(...providers);
        for (const method of ['providerInfo', 'listModels', 'resolveModel', 'prepareCall', 'stream']) {
          assert.equal(typeof adapter[method], 'function', `adapter.${method}`);
        }
        return () => {};
      },
    },
    get: (key) => ({
      credentials: undefined,
      webServer: { register: (route) => { assert.ok(route.path.startsWith('/completion-plan-b/')); return () => {}; } },
      connection: undefined,
      agentPresets: undefined,
      agents: undefined,
    })[key],
    effect: (callback) => callback(),
    on: () => () => {},
  };
  const host = await import(join(pkgDir, 'index.js'));
  assert.deepEqual(host.inject, ['llm', 'webServer'], 'the host row must wait for the web carrier');
  host.apply(ctx, {});
  assert.deepEqual(problems, []);
  assert.deepEqual(registered, ['completion-beta', 'completion-gemini'], 'both provider routes register');
});


test('a logprobs claim makes the adapter ask upstream and store the distribution', async () => {
  const routes = new Map();
  const adapters = new Map();
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    llm: {
      registerAdapter: (providers, adapter) => {
        for (const provider of providers) adapters.set(provider, adapter);
        return () => {};
      },
    },
    get: (key) => ({
      credentials: undefined,
      webServer: { register: (route) => { routes.set(route.path, route); return () => {}; } },
      connection: undefined,
      agentPresets: undefined,
      agents: undefined,
    })[key],
    effect: (callback) => callback(),
    on: () => () => {},
  };
  const host = await import(join(pkgDir, 'index.js'));
  host.apply(ctx, {});

  const claimRoute = routes.get('/completion-plan-b/max-tokens');
  assert.ok(claimRoute !== undefined, 'the claim route carries the per-session probe inputs');

  const previousFetch = globalThis.fetch;
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'test-key';
  let sent = null;
  const chunk = (text, logprobs) => `data: ${JSON.stringify({ choices: [{ text, logprobs }] })}\n\n`;
  const tail = `data: ${JSON.stringify({ choices: [{ text: '', finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
  globalThis.fetch = async (url, options) => {
    sent = { url: String(url), body: JSON.parse(options.body) };
    const sse =
      chunk('Hel', { tokens: ['Hel'], token_logprobs: [-0.2], text_offset: [0], top_logprobs: [{ Hel: -0.2, Hi: -2 }] }) +
      chunk('lo', { tokens: ['lo'], token_logprobs: [-1.5], text_offset: [3], top_logprobs: [{ lo: -1.5, yo: -3 }] }) +
      tail;
    let read = false;
    return {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            if (read) return { done: true };
            read = true;
            return { done: false, value: new TextEncoder().encode(sse) };
          },
          cancel: async () => {},
        }),
      },
    };
  };

  try {
    const claimed = await invokeRoute(claimRoute, { sessionId: 's1', maxTokens: 9, stops: [], logprobs: 4 });
    assert.equal(claimed.statusCode, 200);
    assert.equal(claimed.json.logprobs, 4, 'the claim echoes the candidate count it stored');

    const adapter = adapters.get('completion-beta');
    const probe = [];
    for await (const part of adapter.stream({
      sessionId: 's1',
      model: 'deepseek-flash',
      // The loop hands maxTokens in through the waterfall (which pins the claim's
      // value); the claim's logprobs count is the part the adapter reads itself.
      maxTokens: 9,
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    })) {
      probe.push(part);
    }

    assert.equal(sent.body.logprobs, 4, 'the claimed candidate count reaches the wire request');
    assert.equal(sent.body.max_tokens, 9);
    const finish = probe.at(-1);
    assert.equal(finish.type, 'finish');
    assert.equal('blocks' in finish.replayState, false, 'omitting blocks lets assembly pass the envelope through');
    const replay = finish.replayState.response;
    assert.equal(replay.kind, 'completion-beta/logprobs');
    assert.equal(replay.requested, 4);
    assert.equal(replay.positionCount, 2);
    assert.equal(replay.truncated, false);
    assert.deepEqual(replay.positions.map((position) => position.token), ['Hel', 'lo'], 'chunk logprobs concatenate in stream order');
    assert.equal(replay.positions[0].candidates[0].chosen, true);
    assert.equal(replay.positions[0].offset, 0);
    assert.equal(replay.positions[1].offset, 3);

    // A session with no claim stays a plain completion: no candidates asked for,
    // no adapter-private state attached to the assistant message.
    sent = null;
    const plain = [];
    for await (const part of adapter.stream({
      sessionId: 'unclaimed',
      model: 'deepseek-flash',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
    })) {
      plain.push(part);
    }
    assert.equal('logprobs' in sent.body, false, 'an unclaimed session asks for no candidates');
    assert.equal(sent.body.max_tokens, 67, 'an absent output cap falls back to the 67-token default');
    assert.equal(plain.at(-1).replayState, undefined, 'an unclaimed session stores nothing');
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
  }
});

test('private routes delegate authentication to the WebServer', async () => {
  const routes = new Map();
  const requestedServices = [];
  const services = { webServer: { register: (route) => { routes.set(route.path, route); return () => {}; } } };
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    llm: { registerAdapter: () => () => {} },
    get: (key) => {
      requestedServices.push(key);
      return services[key];
    },
    effect: (callback) => callback(),
    on: () => () => {},
  };
  const host = await import(join(pkgDir, 'index.js'));
  host.apply(ctx, {});
  for (const path of [
    '/completion-plan-b/rev',
    '/completion-plan-b/max-tokens',
    '/completion-plan-b/leave',
  ]) {
    const route = routes.get(path);
    assert.ok(route !== undefined, `${path} must be registered`);
    assert.equal(route.auth, 'required', `${path} must require WebServer authentication`);
  }
  assert.ok(
    !requestedServices.includes('connection'),
    'the removed connection.requestRejection gate must not be consulted',
  );
});

test('Session prompt and cancel receipts accept the DSH 0.4 accepted shape', () => {
  const start = clientSource.indexOf('    function receiptAccepted(result) {');
  const end = clientSource.indexOf('\n    }', start) + '\n    }'.length;
  assert.ok(start > 0 && end > start, 'receiptAccepted must be found in the bundle');
  const receiptAccepted = new Function(`${clientSource.slice(start, end)}\nreturn receiptAccepted;`)();

  assert.equal(receiptAccepted({ accepted: true }), true, 'the current prompt/cancel receipt is accepted');
  assert.equal(receiptAccepted({ ok: true }), true, 'the pre-0.4 receipt stays readable');
  assert.equal(receiptAccepted({ accepted: false }), false, 'a refused receipt is not accepted');
  assert.equal(receiptAccepted({ ok: false }), false);
  assert.equal(receiptAccepted(undefined), false, 'a missing receipt is not accepted');
  assert.equal(receiptAccepted(null), false);
});

test('a committed assistant message arrives as an append, not as a settlement entry', () => {
  const slice = (from, until) => {
    const start = clientSource.indexOf(from);
    assert.ok(start > 0, `${from} must be found in the bundle`);
    return clientSource.slice(start, clientSource.indexOf(until, start) + until.length);
  };
  const { logprobChangeEffect } = new Function(
    [
      "const LOGPROB_REPLAY_KIND = 'completion-beta/logprobs';",
      slice('    function textOfContent(content) {', '\n    }'),
      slice('    function logprobReplayOf(message) {', '\n    }'),
      slice('    function logprobChangeEffect(change) {', '\n    }'),
      'return { logprobChangeEffect };',
    ].join('\n'),
  )();

  const replaySource = {
    kind: 'completion-beta/logprobs',
    requested: 2,
    positionCount: 1,
    truncated: false,
    positions: [
      { index: 0, token: 'hi', logprob: -0.2, offset: 0, candidates: [{ token: 'hi', logprob: -0.2, chosen: true }] },
    ],
  };
  const durable = (source) => ({
    type: 'event',
    event: {
      type: 'assistant/message',
      seq: 9,
      time: 1,
      data: { message: { content: [{ type: 'text', text: 'hi' }], source }, usage: { inputTokens: 3, outputTokens: 1 } },
    },
  });
  const liveChunk = (text) => ({
    type: 'transient',
    event: { type: 'assistant/live-chunk', seq: 0, time: 1, data: { chunk: { type: 'text-delta', index: 0, text } } },
  });

  // The distribution must be picked up from the durable append: the settle frame
  // that follows carries no entry, so missing this leaves the page stale until a
  // manual reload.
  const landed = logprobChangeEffect({
    kind: 'append',
    entries: [
      liveChunk('hi'),
      durable({ kind: 'model', provider: 'completion-beta', model: 'deepseek-flash', replayState: { response: replaySource } }),
    ],
  });
  assert.equal(landed.live, 'hi', 'live deltas still accumulate');
  assert.ok(landed.landed !== undefined, 'the committed payload is read from the append');
  assert.equal(landed.landed.replay.requested, 2);
  assert.equal(landed.landed.replay.positions[0].candidates[0].chosen, true);
  assert.equal(landed.landed.usage.outputTokens, 1);
  assert.equal(landed.landed.text, 'hi');

  // A turn without this adapter's state is live text only; nothing to render.
  const ordinary = logprobChangeEffect({
    kind: 'append',
    entries: [liveChunk('a'), durable({ kind: 'model', provider: 'other', model: 'x' }), liveChunk('b')],
  });
  assert.equal(ordinary.live, 'ab');
  assert.equal(ordinary.landed, undefined);

  // Frames this page does not care about must not throw.
  assert.deepEqual(logprobChangeEffect({ kind: 'settle-assistant', attemptId: 'a' }), { live: '', landed: undefined });
  assert.deepEqual(logprobChangeEffect({ kind: 'append' }), { live: '', landed: undefined });
});

test('logprobReplay bounds what reaches the session log', async () => {
  const { logprobReplay } = await import(join(pkgDir, 'index.js'));
  const tokens = Array.from({ length: 600 }, (_value, index) => 't' + String(index));
  const replay = logprobReplay(
    {
      tokens,
      token_logprobs: tokens.map(() => -1),
      text_offset: tokens.map((_value, index) => index),
      top_logprobs: tokens.map((token) => ({ [token]: -1, other: -2 })),
    },
    2,
  );
  assert.equal(replay.kind, 'completion-beta/logprobs');
  assert.equal(replay.positionCount, 600, 'the count still reports every position the model produced');
  assert.equal(replay.positions.length, 512, 'only the bounded prefix is stored');
  assert.equal(replay.truncated, true);
});

test('the Logprob tab reads its distribution back out of a session message', () => {
  const slice = (from, until) => {
    const start = clientSource.indexOf(from);
    assert.ok(start > 0, `${from} must be found in the bundle`);
    return clientSource.slice(start, clientSource.indexOf(until, start) + until.length);
  };
  const { latestLogprobTurn, logprobReplayOf } = new Function(
    [
      "const LOGPROB_REPLAY_KIND = 'completion-beta/logprobs';",
      slice('    function textOfContent(content) {', '\n    }'),
      slice('    function logprobReplayOf(message) {', '\n    }'),
      slice('    function latestLogprobTurn(entries) {', '\n    }'),
      'return { latestLogprobTurn, logprobReplayOf };',
    ].join('\n'),
  )();

  const message = {
    content: [{ type: 'text', text: 'hi there' }],
    source: {
      kind: 'model',
      provider: 'completion-beta',
      model: 'deepseek-flash',
      replayState: {
        response: {
          kind: 'completion-beta/logprobs',
          requested: 3,
          positionCount: 1,
          truncated: false,
          positions: [
            { index: 0, token: 'hi', logprob: -0.1, offset: 0, candidates: [{ token: 'hi', logprob: -0.1, chosen: true }] },
          ],
        },
      },
    },
  };
  const plainTurn = {
    type: 'event',
    event: { type: 'assistant/message', data: { message: { content: [], source: { kind: 'model', provider: 'other', model: 'x' } } } },
  };

  const turn = latestLogprobTurn([plainTurn, { type: 'event', event: { type: 'assistant/message', data: { message, usage: { inputTokens: 5, outputTokens: 2 } } } }]);
  assert.equal(turn.replay.requested, 3);
  assert.equal(turn.replay.positions[0].candidates[0].chosen, true);
  assert.equal(turn.usage.outputTokens, 2, 'the usage that rode the same event comes along');
  assert.equal(turn.text, 'hi there');

  assert.equal(latestLogprobTurn([plainTurn]), undefined, 'a turn without this state is skipped, not rendered');
  assert.equal(latestLogprobTurn([]), undefined);
  assert.equal(latestLogprobTurn([{ type: 'transient', event: { type: 'assistant/live-chunk' } }]), undefined, 'live frames are not durable state');
  assert.equal(logprobReplayOf({ source: { replayState: { response: { kind: 'someone-else/state' } } } }), undefined, 'another adapter\'s state is ignored');
});

test('logprob display math and token rendering', () => {
  const start = clientSource.indexOf('    function formatProbability(logprob) {');
  assert.ok(start > 0, 'formatProbability must be found in the bundle');
  const anchor = clientSource.indexOf('    function visibleToken(token) {', start);
  const end = clientSource.indexOf('\n    }', clientSource.indexOf('return text.replace', anchor)) + '\n    }'.length;
  const { formatProbability, probabilityWidth, visibleToken } = new Function(
    `${clientSource.slice(start, end)}\nreturn { formatProbability, probabilityWidth, visibleToken };`,
  )();

  assert.equal(formatProbability(0), '100.0%', 'logprob 0 is certainty');
  assert.equal(formatProbability(-100), '<0.01%', 'vanishing probabilities stay readable');
  assert.equal(formatProbability(undefined), '\u2014', 'a missing logprob renders as a dash');
  assert.ok(Math.abs(probabilityWidth(0) - 100) < 1e-6, 'certainty fills the track');
  assert.ok(Math.abs(probabilityWidth(Math.log(0.5)) - 50) < 1e-6, 'width is the absolute probability');
  assert.equal(probabilityWidth(-100), 0.5, 'a near-zero bar keeps a visible sliver');
  assert.equal(probabilityWidth(undefined), 0, 'a missing logprob draws nothing');
  assert.equal(visibleToken(' the'), '\u2423the', 'a leading space stays visible');
  assert.equal(visibleToken('\n'), '\u23ce', 'a newline stays visible');
  assert.equal(visibleToken(''), '\u2205', 'an empty token stays visible');
});

test('Gemini prompt: shipped prefix, transcript format, completed postfix', async () => {
  const { buildGeminiPrompt } = await import(join(pkgDir, 'index.js'));
  const text = (value) => [{ type: 'text', text: value }];
  const prefix = 'User\n你是谁\n\nGemini\n<think>\n**Analyzing the Request**\n\nSelf intro.\n</think>\n\n你好！';
  const postfix = 'Gemini\n<think>\n**Analyzing';

  const prompt = buildGeminiPrompt(
    [
      { role: 'system', source: { kind: 'system-prompt' }, content: text('IGNORED SYSTEM PROMPT') },
      { role: 'developer', source: { kind: 'user' }, content: text('IGNORED TOOL UPDATE') },
      { role: 'user', source: { kind: 'user' }, content: text('第一问') },
      { role: 'assistant', source: { kind: 'model' }, content: text('**Analyzing the first question**\n\n答案一') },
      { role: 'user', source: { kind: 'model-selection' }, content: text('IGNORED NOTICE') },
      { role: 'user', source: { kind: 'user' }, content: text('第二问') },
    ],
    prefix,
    postfix,
  );

  assert.ok(!prompt.includes('IGNORED'), 'system, developer and notice content must be dropped');
  assert.ok(prompt.startsWith('User\n你是谁\n\nGemini\n<think>'), 'the few-shot transcript leads the prompt');
  assert.ok(prompt.includes('User\n第一问\n\nGemini\n**Analyzing the first question**\n\n答案一'), 'past turns keep the two tags');
  assert.ok(prompt.endsWith('User\n第二问\n\nGemini\n<think>\n**Analyzing'), 'the postfix hands over with an open bold marker');

  // No prefix/postfix supplied: the conversation still stands alone and the built-in postfix applies.
  const bare = buildGeminiPrompt([{ role: 'user', source: { kind: 'user' }, content: text('hi') }], '', '');
  assert.ok(bare.startsWith('User\nhi'), 'a blank prefix is skipped');
  assert.ok(bare.endsWith('Gemini\n<think>\n**Analyzing'), 'the default postfix leaves the heading open');

  // The shipped transcript is a usable prefix.
  const shipped = readFileSync(join(pkgDir, 'gemini-prefix.md'), 'utf8');
  assert.match(shipped, /^User\n你是谁\n/);
  assert.ok(shipped.includes('Gemini\n<think>\n**Analyzing the Request**'));
  assert.ok(shipped.includes('</think>'));
  assert.ok(shipped.trimEnd().endsWith('System\nContext Reset.'), 'the shipped prefix keeps its reset marker');
});

test('Gemini adapter echoes the primed opener into the stored answer', async () => {
  const registered = new Map();
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    llm: {
      registerAdapter: (providers, adapter) => {
        for (const provider of providers) registered.set(provider, adapter);
        return () => {};
      },
    },
    get: () => undefined,
    effect: (callback) => callback(),
    on: () => () => {},
  };
  const host = await import(join(pkgDir, 'index.js'));
  host.apply(ctx, { geminiPostfix: 'Gemini\n<think>\n**Analyzing' });

  const previousFetch = globalThis.fetch;
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'test-key';
  const first = JSON.stringify({ choices: [{ text: ' the Request**\n\nI answer.' }] });
  const last = JSON.stringify({ choices: [{ text: '', finish_reason: 'stop' }] });
  const sse = `data: ${first}\n\ndata: ${last}\n\ndata: [DONE]\n\n`;
  globalThis.fetch = async () => {
    let sent = false;
    return {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: new TextEncoder().encode(sse) };
          },
          cancel: async () => {},
        }),
      },
    };
  };

  try {
    const adapter = registered.get('completion-gemini');
    assert.ok(adapter !== undefined, 'the gemini route registered');
    const chunks = [];
    for await (const chunk of adapter.stream({
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      model: 'deepseek-flash',
    })) {
      chunks.push(chunk);
    }
    const deltas = chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text);
    assert.deepEqual(deltas, ['<think>\n**Analyzing', ' the Request**\n\nI answer.'], 'the prefill is echoed before the model text');
    const blockEnd = chunks.find((chunk) => chunk.type === 'block-end');
    assert.equal(blockEnd.block.text, '<think>\n**Analyzing the Request**\n\nI answer.', 'the assembled block carries the echo');
    assert.equal(chunks.at(-1).type, 'finish');
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
  }
});

test('Gemini mode default and configured output caps clear the old 4K ceiling', async () => {
  const host = await import(join(pkgDir, 'index.js'));
  const previousFetch = globalThis.fetch;
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = 'test-key';
  const bodies = [];
  globalThis.fetch = async (url, options) => {
    bodies.push(JSON.parse(options.body));
    let read = false;
    const sse = `data: ${JSON.stringify({ choices: [{ text: 'ok', finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
    return {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            if (read) return { done: true };
            read = true;
            return { done: false, value: new TextEncoder().encode(sse) };
          },
          cancel: async () => {},
        }),
      },
    };
  };
  const ask = async (config) => {
    const adapters = new Map();
    const ctx = {
      logger: { info: () => {}, warn: () => {} },
      llm: {
        registerAdapter: (providers, adapter) => {
          for (const provider of providers) adapters.set(provider, adapter);
          return () => {};
        },
      },
      get: () => undefined,
      effect: (callback) => callback(),
      on: () => () => {},
    };
    host.apply(ctx, config);
    for await (const chunk of adapters.get('completion-gemini').stream({
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }],
      model: 'deepseek-flash',
    })) {
      void chunk;
    }
    return bodies.at(-1).max_tokens;
  };

  try {
    assert.equal(await ask({}), 16384, 'the default is no longer 2048');
    assert.equal(await ask({ geminiMaxTokens: 32768 }), 32768, 'a configured value above 4096 is honoured, not clamped');
    assert.equal(await ask({ geminiMaxTokens: 999999 }), 65536, 'the runaway ceiling bounds the value');
    assert.equal(await ask({ geminiMaxTokens: 1 }), 1, 'small values still pass through');
  } finally {
    globalThis.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
  }
});

test('a claim only changes controls and never moves provider/model in agent/request', async () => {
  const routes = new Map();
  const agents = new Map();
  const selections = [];
  const requests = [];
  const agent = {
    id: 'session-claim',
    model: {
      current: () => ({ provider: 'completion-beta', model: 'deepseek-v4-pro' }),
      select: (selection) => selections.push(selection),
    },
    ctx: {
      __preset: 'completion-plan-b',
      effect: (callback) => callback(),
      on: (event, listener) => {
        if (event === 'agent/request') requests.push(listener);
        return () => {};
      },
    },
  };
  agents.set(agent.id, agent);
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    llm: { registerAdapter: () => () => {} },
    get: (key) => ({
      webServer: { register: (route) => { routes.set(route.path, route); return () => {}; } },
      agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
      agentPresets: { composedPreset: (agentCtx) => agentCtx.__preset },
      connection: undefined,
      credentials: undefined,
    })[key],
    effect: (callback) => callback(),
    on: () => () => {},
  };
  const host = await import(join(pkgDir, 'index.js'));
  host.apply(ctx, {});

  assert.equal(requests.length, 1, 'the live agent was attached even without awaiting agent/created');
  assert.deepEqual(selections, [], 'a session already on the completion route is left alone');

  const claim = await invokeRoute(routes.get('/completion-plan-b/max-tokens'), {
    sessionId: agent.id,
    maxTokens: 321,
    stops: ['STOP'],
    logprobs: 0,
  });
  assert.equal(claim.json.ok, true);

  const pinned = await requests[0]({}, async () => ({
    provider: 'completion-beta',
    model: 'deepseek-v4-pro',
    maxTokens: 1024,
    stop: ['old'],
  }));
  assert.equal(pinned.maxTokens, 321, 'the claim travels as max_tokens');
  assert.equal(pinned.provider, 'completion-beta', 'provider stays what step preparation selected');
  assert.equal(pinned.model, 'deepseek-v4-pro', 'model stays what step preparation selected');
  assert.deepEqual(pinned.stop, ['STOP']);

  const untouched = await requests[0]({}, async () => ({
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    maxTokens: 1024,
  }));
  assert.equal(untouched.maxTokens, 1024, 'a foreign route is never given this plugin\'s cap');
});

test('a claim moves a session on another route before the step, and a Gemini session is routed at attach', async () => {
  const selections = [];
  const makeAgent = (id, preset, current) => ({
    id,
    model: {
      current: () => current,
      select: (selection) => selections.push({ id, ...selection }),
    },
    ctx: {
      __preset: preset,
      effect: (callback) => callback(),
      on: () => () => {},
    },
  });
  const playground = makeAgent('session-route', 'completion-plan-b', { provider: 'deepseek-official', model: 'deepseek-flash' });
  const gemini = makeAgent('session-gemini', 'completion-gemini', undefined);
  const agents = new Map([[playground.id, playground], [gemini.id, gemini]]);
  const routes = new Map();
  const rootListeners = new Map();
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    llm: { registerAdapter: () => () => {} },
    get: (key) => ({
      webServer: { register: (route) => { routes.set(route.path, route); return () => {}; } },
      agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
      agentPresets: { composedPreset: (agentCtx) => agentCtx.__preset },
      connection: undefined,
      credentials: undefined,
    })[key],
    effect: (callback) => callback(),
    on: (event, listener) => { rootListeners.set(event, listener); return () => {}; },
  };
  const host = await import(join(pkgDir, 'index.js'));
  host.apply(ctx, {});

  assert.deepEqual(
    selections.find((selection) => selection.id === gemini.id),
    { id: gemini.id, provider: 'completion-gemini', model: 'deepseek-flash' },
    'the Gemini session is moved onto its route outside the step waterfall',
  );

  await invokeRoute(routes.get('/completion-plan-b/max-tokens'), { sessionId: playground.id, maxTokens: 256 });
  assert.ok(
    selections.some((selection) => selection.id === playground.id && selection.provider === 'completion-beta' && selection.model === 'deepseek-flash'),
    'the claim selects the completion route before the next step',
  );

  // A blank Session exists before the mode chip is picked, so the preset
  // selection lands after creation and must still move the route.
  const blank = makeAgent('session-blank', undefined, undefined);
  agents.set(blank.id, blank);
  rootListeners.get('agent-preset/selected')(blank.id, 'completion-gemini');
  assert.deepEqual(
    selections.find((selection) => selection.id === blank.id),
    { id: blank.id, provider: 'completion-gemini', model: 'deepseek-flash' },
    'a preset picked after agent creation routes the session before its first step',
  );
});

test('postfixEcho strips only the assistant role tag', async () => {
  const { postfixEcho } = await import(join(pkgDir, 'index.js'));
  assert.equal(postfixEcho('Gemini\n<think>\n**Analyzing'), '<think>\n**Analyzing');
  assert.equal(postfixEcho('Gemini\n<think>\n'), '<think>\n');
  assert.equal(postfixEcho('Gemini\n'), '');
  assert.equal(postfixEcho('hello'), '');
  assert.equal(postfixEcho(undefined), '');
});

test('logprob choices map to positions with the sampled token always listed', async () => {
  const { mapLogprobChoice } = await import(join(pkgDir, 'index.js'));

  const mapped = mapLogprobChoice({
    text: 'Hello world',
    finish_reason: 'length',
    logprobs: {
      tokens: ['Hello', ' world'],
      token_logprobs: [-0.1, -1.2],
      text_offset: [0, 5],
      top_logprobs: [
        { Hi: -2.5, Hello: -0.1, Yo: -4 },
        { ' there': -0.7, ' friend': -2.2 },
      ],
    },
  });

  assert.equal(mapped.text, 'Hello world');
  assert.equal(mapped.finishReason, 'length');
  assert.equal(mapped.positions.length, 2);

  const [first, second] = mapped.positions;
  assert.equal(first.token, 'Hello');
  assert.equal(first.offset, 0);
  assert.deepEqual(
    first.candidates.map((candidate) => candidate.token),
    ['Hello', 'Hi', 'Yo'],
    'candidates keep descending logprob order',
  );
  assert.equal(first.candidates[0].chosen, true, 'the sampled token is marked where the row already lists it');
  assert.equal(first.candidates.filter((candidate) => candidate.chosen === true).length, 1, 'exactly one candidate is chosen');

  // A row that omits the sampled token still gets it, inserted where it sorts.
  assert.deepEqual(
    second.candidates.map((candidate) => candidate.token),
    [' there', ' world', ' friend'],
    'the sampled token is inserted by probability, not appended',
  );
  assert.equal(second.candidates[1].chosen, true);
  assert.equal(second.candidates[1].logprob, -1.2);

  // The OpenAI-style array shape is accepted, and a missing map yields nothing.
  const arrayShape = mapLogprobChoice({
    text: 'x',
    logprobs: { tokens: ['x'], token_logprobs: [-0.5], top_logprobs: [[{ token: 'y', logprob: -3 }, { token: 'x', logprob: -0.5 }]] },
  });
  assert.deepEqual(arrayShape.positions[0].candidates, [
    { token: 'x', logprob: -0.5, chosen: true },
    { token: 'y', logprob: -3 },
  ]);
  assert.deepEqual(mapLogprobChoice({ text: 'no logprobs' }).positions, []);
  assert.deepEqual(mapLogprobChoice(undefined), { text: '', finishReason: null, positions: [] });
});

test('stop escapes decode to the documented characters', () => {
  const start = clientSource.indexOf('    function unescapeStop(value) {');
  const end = clientSource.indexOf('\n    }', clientSource.indexOf('return decoded;', start)) + '\n    }'.length;
  assert.ok(start > 0 && end > start, 'unescapeStop must be found in the bundle');
  const decode = new Function(`${clientSource.slice(start, end)}\nreturn unescapeStop;`)();
  const cases = [
    ['\\n', '\n'],
    ['\\n\\n', '\n\n'],
    ['\\nUser:', '\nUser:'],
    ['\\t', '\t'],
    ['\\\\', '\\'],
    ['C:\\\\tmp', 'C:\\tmp'],
    ['a\\qb', 'a\\qb'],
    ['plain', 'plain'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(decode(input), expected, `${JSON.stringify(input)} must decode to ${JSON.stringify(expected)}`);
  }
});
