/**
 * Playground Mode — browser half.
 *
 * Contributes two sibling Conversation View tabs beside the shipped Chat and
 * Trajectory ones, and only for a Session this mode owns:
 *
 *   - `completion-plan-b` (Completion): the fullscreen raw-prompt editor. A
 *     blank Session keeps the shipped Hero, its mode chip and its composer;
 *     once the Session has a turn the editor owns the whole view and the
 *     native composer is vacated, so no second input box appears under the
 *     ledger while Trajectory is selected.
 *   - `completion-plan-b-logprob` (Logprob): runs the same document through
 *     /beta/completions as a real turn, with the endpoint's `logprobs` asked
 *     for, and draws every position's candidate distribution. The distribution
 *     is stored on the assistant message (`source.replayState`), so this tab is
 *     a lens on the session log: the turn is in Trajectory, and the bars come
 *     back after a tab switch or a reload.
 *
 * "Run" on the Completion tab sends the document as one ordinary user message;
 * the Host half pins the request to the `completion-beta` provider, so the
 * Agent loop drives /beta/completions and the built-in Trajectory records a
 * real turn.
 *
 * No Harness Client package is imported: React from the browser module table,
 * plain browser APIs, and this plugin's own services.
 */

window.__ModuleLoader__.load({
  id: 'dsh-completion-playground',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Preset id declared by this bundle's patch; the mode marker. */
    const PRESET_ID = 'completion-plan-b';
    /** Provider route registered by the Host half. */
    const PROVIDER = 'completion-beta';
    /** Client locale namespace. */
    const NS = 'completionPlanB';
    /** Per-session claim channel on the Host: route pin, max_tokens, stops and logprobs. */
    const CLAIM_PATH = '/completion-plan-b/max-tokens';
    /** This mode's own Conversation View: a dedicated tab, no cell shadowing. */
    const VIEW_ID = 'completion-plan-b';
    /** Tab order, after Chat (0) and Trajectory (10). */
    const VIEW_ORDER = 15;
    /** The completion endpoint accepts at most 16 stop sequences. */
    const MAX_STOPS = 16;
    /** Browser-local document store key. */
    const DOC_KEY = 'dsh.completion-plan-b.docs.v1';
    const MIN_TOKENS = 1;
    const MAX_TOKENS = 4096;
    const DEFAULT_TOKENS = 67;
    /** The Logprob page: a sibling tab, after Chat (0), Trajectory (10) and Completion (15). */
    const LOGPROB_VIEW_ID = 'completion-plan-b-logprob';
    const LOGPROB_VIEW_ORDER = 20;
    /** The one adapter-private replay payload this bundle knows how to render. */
    const LOGPROB_REPLAY_KIND = 'completion-beta/logprobs';
    /** The FIM endpoint caps the requested candidate count at 20. */
    const MIN_LOGPROBS = 1;
    const MAX_LOGPROBS = 20;
    const DEFAULT_LOGPROBS = 5;
    /** A probe is a diagnostic, so its own output cap starts small. */
    const DEFAULT_PROBE_TOKENS = 32;

    /** Read the whole per-session document store. */
    function readStore() {
      try {
        const raw = window.localStorage.getItem(DOC_KEY);
        const parsed = raw === null ? {} : JSON.parse(raw);
        return parsed !== null && typeof parsed === 'object' ? parsed : {};
      } catch (error) {
        return {};
      }
    }

    /** Replace the whole per-session document store. */
    function writeStore(all) {
      try {
        window.localStorage.setItem(DOC_KEY, JSON.stringify(all));
      } catch (error) {
        /* a full or unavailable store must not break the editor */
      }
    }

    /**
     * One session's persisted document, output cap, and Logprob-page inputs.
     * `probePrompt` stays null until the Logprob page is edited, so that page
     * follows the shared document until the user takes it over.
     */
    function readDoc(sessionId) {
      const entry = readStore()[sessionId];
      const storedText = entry !== undefined && entry !== null && typeof entry.text === 'string' ? entry.text : null;
      const storedMax = entry !== undefined && entry !== null && Number.isFinite(entry.maxTokens)
        ? Math.min(Math.max(MIN_TOKENS, Math.trunc(entry.maxTokens)), MAX_TOKENS)
        : DEFAULT_TOKENS;
      const storedStops =
        entry !== undefined && entry !== null && Array.isArray(entry.stops)
          ? entry.stops.filter((value) => typeof value === 'string').slice(0, MAX_STOPS)
          : [];
      const storedProbePrompt = entry !== undefined && entry !== null && typeof entry.probePrompt === 'string' ? entry.probePrompt : null;
      const storedProbeTokens = entry !== undefined && entry !== null && Number.isFinite(entry.probeMaxTokens)
        ? Math.min(Math.max(MIN_TOKENS, Math.trunc(entry.probeMaxTokens)), MAX_TOKENS)
        : DEFAULT_PROBE_TOKENS;
      const storedProbeLogprobs = entry !== undefined && entry !== null && Number.isFinite(entry.probeLogprobs)
        ? Math.min(Math.max(MIN_LOGPROBS, Math.trunc(entry.probeLogprobs)), MAX_LOGPROBS)
        : DEFAULT_LOGPROBS;
      return {
        text: storedText,
        maxTokens: storedMax,
        stops: storedStops,
        probePrompt: storedProbePrompt,
        probeMaxTokens: storedProbeTokens,
        probeLogprobs: storedProbeLogprobs,
      };
    }

    /** Merge one patch into a session's persisted document. */
    function writeDoc(sessionId, patch) {
      const all = readStore();
      const current = all[sessionId] !== undefined && all[sessionId] !== null && typeof all[sessionId] === 'object' ? all[sessionId] : {};
      all[sessionId] = { ...current, ...patch };
      writeStore(all);
    }

    /** Concatenate the text blocks of one content array. */
    function textOfContent(content) {
      if (!Array.isArray(content)) return '';
      let text = '';
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') text += block.text;
      }
      return text;
    }

    /**
     * Rebuild the document from a session window: the newest human prompt plus
     * the assistant reply that followed it, and nothing else.
     */
    function deriveDocument(entries) {
      let userText = '';
      let userIndex = -1;
      let assistantText = '';
      let assistantIndex = -1;
      const list = Array.isArray(entries) ? entries : [];
      for (let index = 0; index < list.length; index += 1) {
        const entry = list[index];
        if (!entry || entry.type !== 'event') continue;
        const event = entry.event;
        if (!event) continue;
        if (event.type === 'user/message') {
          const source = event.data === undefined ? undefined : event.data.source;
          if (source !== undefined && source !== null && source.kind !== 'user') continue;
          userText = textOfContent(event.data === undefined ? undefined : event.data.content);
          userIndex = index;
        } else if (event.type === 'assistant/message') {
          const message = event.data === undefined ? undefined : event.data.message;
          if (message === undefined) continue;
          assistantText = textOfContent(message.content);
          assistantIndex = index;
        }
      }
      return assistantIndex > userIndex ? userText + assistantText : userText;
    }

    /**
     * Decode the escape sequences a stop field accepts: the field is a
     * single-line input, so a stop that must contain a line break is typed as
     * `\n` (likewise `\r`, `\t`; `\\` is a literal backslash). Unknown escapes
     * keep their backslash verbatim, so a Windows path stays readable.
     */
    function unescapeStop(value) {
      let decoded = '';
      for (let index = 0; index < value.length; index += 1) {
        const character = value[index];
        if (character !== '\\') {
          decoded += character;
          continue;
        }
        const next = value[index + 1];
        if (next === 'n') {
          decoded += '\n';
          index += 1;
        } else if (next === 'r') {
          decoded += '\r';
          index += 1;
        } else if (next === 't') {
          decoded += '\t';
          index += 1;
        } else if (next === '\\') {
          decoded += '\\';
          index += 1;
        } else {
          decoded += character;
        }
      }
      return decoded;
    }

    /** A fresh client-minted identity for one prompt submission. */
    function newRequestId() {
      try {
        return window.crypto.randomUUID();
      } catch (error) {
        return 'completion-plan-b-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
      }
    }

    /** Human text for one Remote failure result. */
    function failureText(result) {
      const error = result === undefined || result === null ? undefined : result.error;
      if (error !== undefined && error !== null) {
        const message = typeof error.message === 'string' ? error.message : '';
        if (message.length > 0) return message;
        if (typeof error.code === 'string') return error.code;
      }
      return 'the Host refused the request';
    }

    /**
     * Whether one Session Remote receipt acknowledges the request. DSH 0.4
     * returns `{accepted:true}` for prompt and cancel; older builds returned
     * `{ok:true}`, kept as a harmless fallback for existing callers.
     */
    function receiptAccepted(result) {
      if (result === undefined || result === null) return false;
      return result.accepted === true || result.ok === true;
    }

    /**
     * Claim one session for the completion route and publish that session's next
     * request shape: the Host half pins provider/model/max_tokens for every
     * claimed session, so no session-level `selectModel` (which would persist this
     * route as the whole deployment's default) is ever needed. `logprobs` travels
     * here because LlmCallConfig has no field for it: 0 means "plain completion",
     * anything else asks the adapter for that many candidates per position.
     */
    async function claimSession(sessionId, maxTokens, stops, logprobs) {
      const response = await fetch(CLAIM_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          maxTokens,
          logprobs: Number.isFinite(logprobs) ? Math.min(Math.max(0, Math.trunc(logprobs)), MAX_LOGPROBS) : 0,
          stops: Array.isArray(stops)
            ? stops
                .filter((value) => typeof value === 'string' && value.length > 0)
                .slice(0, MAX_STOPS)
                .map((value) => unescapeStop(value))
            : [],
        }),
      });
      if (!response.ok) throw new Error(`the completion claim channel answered ${response.status}`);
    }

    /**
     * Read this bundle's replay payload off one durable assistant message. The
     * Host half stores it on the message source, so it survives in the session
     * log; anything else (another adapter's state, an older turn) is ignored.
     */
    function logprobReplayOf(message) {
      const source = message === undefined || message === null ? undefined : message.source;
      const envelope = source === undefined || source === null ? undefined : source.replayState;
      const response = envelope === undefined || envelope === null ? undefined : envelope.response;
      if (response === undefined || response === null || response.kind !== LOGPROB_REPLAY_KIND) return undefined;
      return response;
    }

    /**
     * Newest logprob-bearing turn in one session event window, so the Logprob tab
     * can redraw itself from the log after a tab switch, a reload, or a reopen.
     */
    function latestLogprobTurn(entries) {
      const list = Array.isArray(entries) ? entries : [];
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const entry = list[index];
        if (!entry || entry.type !== 'event') continue;
        const event = entry.event;
        if (!event || event.type !== 'assistant/message') continue;
        const data = event.data === undefined ? undefined : event.data;
        const message = data === undefined ? undefined : data.message;
        const replay = logprobReplayOf(message);
        if (replay !== undefined) {
          return {
            replay,
            usage: data === undefined ? undefined : data.usage,
            text: message === undefined ? '' : textOfContent(message.content),
          };
        }
      }
      return undefined;
    }

    /** Styles: the shipped composer card's tokens, laid out to fill the view. */
    const CSS = [
      '.cpb-root{display:flex;flex-direction:column;box-sizing:border-box;padding:12px 16px 14px;height:100%;min-height:0}',
      '.cpb-card{box-sizing:border-box;width:100%;max-width:var(--dsh-composer-card-max-width);margin:0 auto;display:flex;flex-direction:column;flex:1 1 auto;min-height:0;',
      '--dsw-elevation-stroke-color:var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-panel);background:var(--dsw-specific-input-major);',
      'box-shadow:var(--dsw-elevation-soft);font-size:var(--dsh-content-font-size,14px);line-height:calc(24px + var(--dsh-content-font-delta,0px))}',
      '.cpb-meta{display:flex;align-items:center;gap:8px;padding:10px 14px 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.cpb-meta-title{font-weight:600;color:var(--dsw-alias-label-secondary)}',
      '.cpb-editor{flex:1 1 auto;width:100%;box-sizing:border-box;min-height:0;resize:none;border:0;outline:none;background:transparent;',
      'color:var(--dsw-alias-label-primary);font:inherit;font-size:var(--dsh-content-font-size,14px);line-height:calc(24px + var(--dsh-content-font-delta,0px));',
      'padding:10px 14px;overflow:auto}',
      '.cpb-editor::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.cpb-error{padding:0 14px 6px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}',
      '.cpb-row{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;min-width:0;padding:2px 8px 8px}',
      '.cpb-chip{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);padding:2px 6px;border-radius:var(--dsw-radius-md)}',
      '.cpb-number{width:64px;border:0;outline:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;text-align:right}',
      '.cpb-number:disabled{color:var(--dsw-alias-label-tertiary)}',
      '.cpb-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.cpb-spacer{flex:1 1 auto}',
      '.cpb-stops{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:0 8px 8px}',
      '.cpb-stops-label{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);padding:2px 6px}',
      '.cpb-stop{display:inline-flex;align-items:center;gap:2px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);padding:1px 4px 1px 6px;background:transparent}',
      '.cpb-stop-input{width:132px;border:0;outline:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}',
      '.cpb-stop-input::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.cpb-stop-remove{border:0;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;font:inherit;font-size:14px;line-height:1;padding:2px}',
      '.cpb-stop-remove:hover{color:var(--dsw-alias-state-error-primary)}',
      '.cpb-stop-add{border:1px dashed var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:12px;line-height:18px;padding:2px 8px}',
      '.cpb-stop-add:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.cpb-send{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;flex:none;border:0;border-radius:50%;cursor:pointer;',
      'background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-inverted)}',
      '.cpb-send:hover{filter:brightness(1.06)}',
      '.cpb-send:disabled{opacity:.4;cursor:not-allowed}',
      '.cpb-send[data-stop="true"]{background:transparent;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}',
      '.cpl-prompt{flex:0 0 auto;min-height:72px;max-height:32%;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.cpl-secondary{border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:12px;line-height:18px;padding:3px 10px}',
      '.cpl-secondary:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.cpl-secondary:disabled{opacity:.4;cursor:not-allowed}',
      '.cpl-result{flex:1 1 auto;min-height:0;overflow:auto;padding-bottom:8px}',
      '.cpl-legend{padding:8px 14px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.cpl-summary{display:flex;flex-wrap:wrap;gap:12px;padding:6px 14px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.cpl-tokens{display:flex;flex-wrap:wrap;gap:3px;padding:2px 14px 10px}',
      '.cpl-token{border:1px solid transparent;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);cursor:pointer;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:18px;padding:1px 5px;white-space:pre}',
      '.cpl-token:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.cpl-token[data-selected="true"]{border-color:var(--dsw-alias-brand-primary)}',
      '.cpl-dist{padding:4px 14px 8px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.cpl-dist-head{padding:6px 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.cpl-cand{display:grid;grid-template-columns:minmax(56px,auto) minmax(0,1fr) 58px;align-items:center;gap:8px;padding:2px 0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:18px}',
      '.cpl-cand-token{color:var(--dsw-alias-label-primary);white-space:pre;overflow:hidden;text-overflow:ellipsis}',
      '.cpl-cand[data-chosen="true"] .cpl-cand-token{color:var(--dsw-alias-brand-primary);font-weight:600}',
      '.cpl-bar{display:block;height:8px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);overflow:hidden}',
      '.cpl-bar-fill{display:block;height:100%;background:var(--dsw-alias-state-idle-primary)}',
      '.cpl-cand[data-chosen="true"] .cpl-bar-fill{background:var(--dsw-alias-brand-primary)}',
      '.cpl-cand-pct{color:var(--dsw-alias-label-tertiary);text-align:right}',
      '.cpl-live{padding:0 14px 6px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;max-height:72px;overflow:auto}',
      '.cpl-warn{color:var(--dsw-alias-state-warn-primary)}',
    ].join('');

    /** The composer's send-button glyph: play while idle, square while running. */
    function sendIcon(running) {
      return h(
        'svg',
        { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true, focusable: false },
        running
          ? h('rect', { x: 4, y: 4, width: 8, height: 8, rx: 1.5, fill: 'currentColor' })
          : h('path', { d: 'M4 2.6 13.2 8 4 13.4z', fill: 'currentColor' }),
      );
    }

    /** Register the locale dictionaries this plugin's copy uses. */
    function registerLocale(ctx) {
      const zh = {
        title: 'Playground Mode',
        subtitle: '每次“运行”= 一次真实会话轮次（/beta/completions）',
        tabLabel: 'Completion',
        placeholder: '在这里写要续写的 prompt…（Ctrl/Cmd + Enter 运行）',
        run: '运行',
        stop: '停止',
        maxTokens: 'max_tokens',
        maxTokensHint: '1 – ' + MAX_TOKENS + '（FIM 端点上限 4K）',
        stops: 'stop',
        stopsHint: '支持转义 \\n（换行）、\\t；\\\\(反斜杠)',
        stopAdd: '+ 添加',
        stopPlaceholder: '遇到就停（支持 \\n）',
        stopRemove: '移除',
        stopsFull: '最多 ' + MAX_STOPS + ' 条',
        sealed: '生成中，编辑器已锁定',
        empty: 'prompt 为空',
        noSession: '会话尚未就绪，请稍后重试',
        logprobTabLabel: 'Logprob',
        logprobTitle: '下一个 token 概率',
        logprobSubtitle: '跑一次真实会话轮次（会记进 Trajectory），再逐位置看候选分布',
        logprobPromptLabel: 'prompt',
        logprobPlaceholder: '探测用的 prompt…（默认跟随 Completion 页签的文档）',
        logprobCandidates: 'logprobs 个数',
        logprobCandidatesHint: '1 – ' + MAX_LOGPROBS + '（端点上限 20）',
        logprobGenerate: '运行',
        logprobRunning: '生成中…（这一轮会写进 Trajectory）',
        logprobSyncDoc: '取 Completion 文档',
        logprobHint: '点「运行」跑一段：它作为一轮真实会话写进 Trajectory，再点下面任意 token 看它的候选分布',
        logprobNoLogprobs: '这一轮没有带回 logprobs（端点可能忽略了该参数）',
        logprobPosition: '位置',
        logprobChosen: '选中',
        logprobTruncated: '只保留前 512 个位置',
        logprobUsage: 'tokens',
      };
      const en = {
        title: 'Playground Mode',
        subtitle: 'Every Run is a real turn (/beta/completions)',
        tabLabel: 'Completion',
        placeholder: 'Write the prompt to continue... (Ctrl/Cmd + Enter to run)',
        run: 'Run',
        stop: 'Stop',
        maxTokens: 'max_tokens',
        maxTokensHint: '1 - ' + MAX_TOKENS + ' (the FIM endpoint caps at 4K)',
        stops: 'stop',
        stopAdd: '+ Add',
        stopPlaceholder: 'stop at this text (\\n ok)',
        stopRemove: 'Remove',
        stopsFull: 'at most ' + MAX_STOPS,
        sealed: 'Generating - the editor is locked',
        empty: 'The prompt is empty',
        noSession: 'This session is not ready yet; try again in a moment',
        logprobTabLabel: 'Logprob',
        logprobTitle: 'Next-token probabilities',
        logprobSubtitle: 'Run one real turn (recorded in Trajectory), then read the distribution of every position',
        logprobPromptLabel: 'prompt',
        logprobPlaceholder: 'The prompt to probe... (follows the Completion tab document by default)',
        logprobCandidates: 'logprobs',
        logprobCandidatesHint: '1 - ' + MAX_LOGPROBS + ' (the endpoint caps at 20)',
        logprobGenerate: 'Run',
        logprobRunning: 'Generating... (this run is written to Trajectory)',
        logprobSyncDoc: 'Take Completion document',
        logprobHint: 'Press Run: the probe becomes a real turn in Trajectory, then click any token below for its candidates',
        logprobNoLogprobs: 'This turn carried no logprobs (the endpoint may have ignored the parameter)',
        logprobPosition: 'Position',
        logprobChosen: 'chosen',
        logprobTruncated: 'only the first 512 positions are kept',
        logprobUsage: 'tokens',
      };
      ctx.effect(() => ctx.locale.register(NS, 'zh', zh), 'completion-plan-b: zh dictionary');
      ctx.effect(() => ctx.locale.register(NS, 'en', en), 'completion-plan-b: en dictionary');
    }

    /** Format one logprob as the probability it stands for. */
    function formatProbability(logprob) {
      if (typeof logprob !== 'number' || !Number.isFinite(logprob)) return '\u2014';
      const value = Math.exp(logprob);
      if (!Number.isFinite(value)) return '\u2014';
      if (value > 0 && value < 0.0001) return '<0.01%';
      return (value * 100).toFixed(value >= 0.1 ? 1 : 2) + '%';
    }

    /** A candidate's bar width: its absolute probability, kept at least visible. */
    function probabilityWidth(logprob) {
      if (typeof logprob !== 'number' || !Number.isFinite(logprob)) return 0;
      const value = Math.exp(logprob);
      if (!Number.isFinite(value)) return 0;
      return Math.min(100, Math.max(0.5, value * 100));
    }

    /** Make whitespace-bearing tokens readable, so a chip never collapses. */
    function visibleToken(token) {
      const text = typeof token === 'string' ? token : '';
      if (text.length === 0) return '\u2205';
      return text.replace(/ /g, '\u2423').replace(/\n/g, '\u23ce').replace(/\t/g, '\u21e5');
    }

    /** The fullscreen prompt editor that owns the conversation body. */
    function createEditor(ctx, t) {
      return function CompletionPlanBEditor(props) {
        const sessionId = props.sessionId;
        const useSession = typeof props.useSession === 'function' ? props.useSession : () => undefined;
        const session = useSession((snapshot) => snapshot);
        const running = Boolean(session && session.running);

        const [text, setText] = React.useState('');
        const [live, setLive] = React.useState('');
        const [maxTokens, setMaxTokens] = React.useState(DEFAULT_TOKENS);
        const [stops, setStops] = React.useState([]);
        const [error, setError] = React.useState(null);

        const textRef = React.useRef('');
        const liveRef = React.useRef('');
        const maxRef = React.useRef(DEFAULT_TOKENS);
        const stopsRef = React.useRef([]);
        const baseRef = React.useRef(null);
        const finalizedRef = React.useRef(true);
        const editorRef = React.useRef(null);

        textRef.current = text;

        /** Commit the finished turn into the document. */
        const finish = React.useCallback(
          (durableText) => {
            if (finalizedRef.current) return;
            finalizedRef.current = true;
            const base = baseRef.current === null ? textRef.current : baseRef.current;
            const appended = typeof durableText === 'string' && durableText.length > 0 ? durableText : liveRef.current;
            const next = base + appended;
            textRef.current = next;
            liveRef.current = '';
            baseRef.current = null;
            writeDoc(sessionId, { text: next });
            setText(next);
            setLive('');
          },
          [sessionId],
        );

        // Seed the editor, then follow this session's event window for live output.
        React.useEffect(() => {
          if (sessionId === undefined) return undefined;
          let binding;
          try {
            binding = ctx.sessions.binding(sessionId);
          } catch (bindingError) {
            binding = undefined;
          }
          const source = binding === undefined ? undefined : binding.eventSource;
          const stored = readDoc(sessionId);
          let initial = stored.text;
          if (initial === null && source !== undefined) {
            initial = deriveDocument(source.getSnapshot().entries);
            writeDoc(sessionId, { text: initial });
          }
          if (initial === null) initial = '';
          textRef.current = initial;
          liveRef.current = '';
          baseRef.current = null;
          finalizedRef.current = true;
          maxRef.current = stored.maxTokens;
          stopsRef.current = stored.stops;
          setText(initial);
          setLive('');
          setMaxTokens(stored.maxTokens);
          setStops(stored.stops);
          setError(null);
          claimSession(sessionId, stored.maxTokens, stored.stops, 0).catch((claimError) => {
            console.warn('[completion-plan-b] claim failed', claimError);
          });
          if (source === undefined) return undefined;

          let lastRevision = source.getSnapshot().revision;
          const onChange = () => {
            const current = source.getSnapshot();
            if (current.revision === lastRevision) return;
            lastRevision = current.revision;
            const change = current.change;
            if (change === undefined || change === null) return;
            if (change.kind === 'append') {
              let appended = '';
              for (const entry of change.entries) {
                if (!entry || entry.type !== 'transient') continue;
                const event = entry.event;
                if (!event || event.type !== 'assistant/live-chunk') continue;
                const chunk = event.data === undefined ? undefined : event.data.chunk;
                if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') appended += chunk.text;
              }
              if (appended.length > 0) {
                liveRef.current += appended;
                setLive(liveRef.current);
              }
              return;
            }
            if (change.kind === 'settle-assistant') {
              const settled = change.entry;
              const durable =
                settled && settled.event && settled.event.type === 'assistant/message' && settled.event.data && settled.event.data.message
                  ? textOfContent(settled.event.data.message.content)
                  : undefined;
              finish(durable);
              return;
            }
            if (change.kind === 'replace') {
              let rebuilt = '';
              for (const entry of current.entries) {
                if (!entry || entry.type !== 'transient') continue;
                const event = entry.event;
                if (!event || event.type !== 'assistant/live-chunk') continue;
                const chunk = event.data === undefined ? undefined : event.data.chunk;
                if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') rebuilt += chunk.text;
              }
              liveRef.current = rebuilt;
              setLive(rebuilt);
            }
          };
          return source.subscribe(onChange);
        }, [sessionId, finish]);

        // A turn that ends without a settlement (failure, cancellation) still
        // releases the editor; whatever streamed so far is kept.
        React.useEffect(() => {
          if (!running && !finalizedRef.current) finish(undefined);
        }, [running, finish]);

        // Keep the streamed tail visible.
        React.useEffect(() => {
          const editor = editorRef.current;
          if (editor !== null && running) editor.scrollTop = editor.scrollHeight;
        }, [running, live]);

        const run = React.useCallback(async () => {
          if (sessionId === undefined) {
            setError(t('noSession'));
            return;
          }
          const prompt = textRef.current;
          if (prompt.trim().length === 0) {
            setError(t('empty'));
            return;
          }
          setError(null);
          finalizedRef.current = true;
          try {
            await claimSession(sessionId, maxRef.current, stopsRef.current, 0);
          } catch (claimError) {
            console.warn('[completion-plan-b] claim failed', claimError);
          }
          baseRef.current = prompt;
          liveRef.current = '';
          finalizedRef.current = false;
          setLive('');
          try {
            // Session-addressed Remote: the Host resolves the Agent itself, so
            // no Agent-scoped context (and no `conversation` inject) is needed.
            const result = await ctx.remote.session.prompt({
              requestId: newRequestId(),
              sessionId,
              mode: 'queue',
              content: [{ type: 'text', text: prompt }],
            });
            if (!receiptAccepted(result)) throw new Error(failureText(result));
          } catch (sendError) {
            finalizedRef.current = true;
            setError(String((sendError && sendError.message) || sendError));
          }
        }, [sessionId, t]);

        const stop = React.useCallback(async () => {
          if (sessionId === undefined) return;
          try {
            const result = await ctx.remote.session.cancel({ sessionId });
            if (result !== undefined && result !== null && !receiptAccepted(result)) {
              console.warn('[completion-plan-b] cancel refused', failureText(result));
            }
          } catch (cancelError) {
            console.warn('[completion-plan-b] cancel failed', cancelError);
          }
        }, [sessionId]);

        const onEditorChange = (event) => {
          if (running) return;
          const next = event.target.value;
          textRef.current = next;
          setText(next);
          writeDoc(sessionId, { text: next });
        };

        const onEditorKeyDown = (event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault();
            if (!running) run();
          }
        };

        const onMaxTokensChange = (event) => {
          const parsed = Math.trunc(Number(event.target.value));
          const next = Number.isFinite(parsed) ? Math.min(Math.max(MIN_TOKENS, parsed), MAX_TOKENS) : DEFAULT_TOKENS;
          maxRef.current = next;
          setMaxTokens(next);
          writeDoc(sessionId, { maxTokens: next });
        };

        /** Persist one stop-list revision. */
        const persistStops = (next) => {
          stopsRef.current = next;
          setStops(next);
          writeDoc(sessionId, { stops: next });
        };

        const onStopChange = (index, value) => {
          if (running) return;
          const next = stopsRef.current.slice();
          next[index] = value;
          persistStops(next);
        };

        const onStopAdd = () => {
          if (running || stopsRef.current.length >= MAX_STOPS) return;
          persistStops([...stopsRef.current, '']);
        };

        const onStopRemove = (index) => {
          if (running) return;
          persistStops(stopsRef.current.filter((_value, position) => position !== index));
        };

        return h(
          'div',
          { className: 'cpb-root', 'data-completion-plan-b': 'editor' },
          h('style', { key: 'cpb-style' }, CSS),
          h(
            'div',
            { className: 'cpb-card' },
            h(
              'div',
              { className: 'cpb-meta' },
              h('span', { className: 'cpb-meta-title' }, t('title')),
              h('span', null, running ? t('sealed') : t('subtitle')),
            ),
            h('textarea', {
              ref: editorRef,
              className: 'cpb-editor',
              value: running && live.length > 0 ? text + live : text,
              readOnly: running,
              spellCheck: false,
              placeholder: t('placeholder'),
              onChange: onEditorChange,
              onKeyDown: onEditorKeyDown,
              'aria-label': t('title'),
            }),
            error === null ? null : h('div', { className: 'cpb-error' }, error),
            h(
              'div',
              { className: 'cpb-row' },
              h(
                'label',
                { className: 'cpb-chip' },
                t('maxTokens'),
                h('input', {
                  type: 'number',
                  className: 'cpb-number',
                  min: MIN_TOKENS,
                  max: MAX_TOKENS,
                  value: maxTokens,
                  disabled: running,
                  onChange: onMaxTokensChange,
                  'aria-label': t('maxTokens'),
                }),
              ),
              h('span', { className: 'cpb-hint' }, t('maxTokensHint')),
              h('span', { className: 'cpb-spacer' }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'cpb-send',
                  'data-stop': running ? 'true' : 'false',
                  onClick: running ? stop : run,
                  disabled: !running && text.trim().length === 0,
                  title: running ? t('stop') : t('run'),
                  'aria-label': running ? t('stop') : t('run'),
                },
                sendIcon(running),
              ),
            ),
            h(
              'div',
              { className: 'cpb-stops' },
              h('span', { className: 'cpb-stops-label' }, t('stops')),
              h('span', { className: 'cpb-hint' }, t('stopsHint')),
              stops.map((value, index) =>
                h(
                  'span',
                  { className: 'cpb-stop', key: 'stop-' + String(index) },
                  h('input', {
                    className: 'cpb-stop-input',
                    value,
                    disabled: running,
                    spellCheck: false,
                    placeholder: t('stopPlaceholder'),
                    onChange: (event) => onStopChange(index, event.target.value),
                    'aria-label': t('stops'),
                  }),
                  h(
                    'button',
                    { type: 'button', className: 'cpb-stop-remove', disabled: running, onClick: () => onStopRemove(index), title: t('stopRemove') },
                    '\u00d7',
                  ),
                ),
              ),
              stops.length >= MAX_STOPS
                ? h('span', { className: 'cpb-hint' }, t('stopsFull'))
                : h('button', { type: 'button', className: 'cpb-stop-add', disabled: running, onClick: onStopAdd }, t('stopAdd')),
            ),
          ),
        );
      };
    }


    /**
     * Read one event-window `append` the way the Logprob page needs it.
     *
     * A committed assistant message does NOT arrive on the `settle-assistant`
     * frame: the client publishes it as a durable `append` and the following
     * settle frame carries no entry. So this is the only place the stored
     * distribution becomes readable while the page is already mounted.
     * @param change - one `append` change from the Session event window.
     * @returns the live text delta to append, and any committed payload that
     *   supersedes it.
     */
    function logprobChangeEffect(change) {
      const entries = change === null || typeof change !== 'object' || !Array.isArray(change.entries) ? [] : change.entries;
      const live = [];
      let landed;
      for (const entry of entries) {
        if (!entry) continue;
        if (entry.type === 'event') {
          const event = entry.event;
          if (event === undefined || event === null || event.type !== 'assistant/message') continue;
          const data = event.data;
          const message = data === undefined ? undefined : data.message;
          const replay = logprobReplayOf(message);
          if (replay !== undefined) {
            landed = { replay, usage: data === undefined ? undefined : data.usage, text: message === undefined ? '' : textOfContent(message.content) };
          }
          continue;
        }
        if (entry.type !== 'transient') continue;
        const event = entry.event;
        if (!event || event.type !== 'assistant/live-chunk') continue;
        const chunk = event.data === undefined ? undefined : event.data.chunk;
        if (chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string') live.push(chunk.text);
      }
      return { live: live.join(''), landed };
    }

    /**
     * The Logprob page: run the prompt as a real turn with `logprobs` asked for,
     * then read every token position's candidate distribution.
     *
     * The distribution is never fetched back. The Host half stores it on the
     * assistant message (`source.replayState`), so this page is a lens on the
     * session log: the run appears in Trajectory like any other turn, and the
     * bars come back after a tab switch, a reload, or a reopen.
     */
    function createLogprobView(ctx, t) {
      return function CompletionPlanBLogprob(props) {
        const sessionId = props.sessionId;
        const useSession = typeof props.useSession === 'function' ? props.useSession : () => undefined;
        const session = useSession((snapshot) => snapshot);
        const running = Boolean(session && session.running);

        const [prompt, setPrompt] = React.useState('');
        const [probeTokens, setProbeTokens] = React.useState(DEFAULT_PROBE_TOKENS);
        const [logprobs, setLogprobs] = React.useState(DEFAULT_LOGPROBS);
        const [error, setError] = React.useState(null);
        const [turn, setTurn] = React.useState(null);
        const [live, setLive] = React.useState('');
        const [selected, setSelected] = React.useState(0);

        const promptRef = React.useRef('');
        const tokensRef = React.useRef(DEFAULT_PROBE_TOKENS);
        const logprobsRef = React.useRef(DEFAULT_LOGPROBS);
        const liveRef = React.useRef('');

        // Seed this page's inputs, then follow the Session's event window: the
        // probe's own turn is where the distribution comes from.
        React.useEffect(() => {
          if (sessionId === undefined) return undefined;
          const stored = readDoc(sessionId);
          // Until this page's own prompt is edited it follows the shared
          // document, so the probe asks about the text Completion is building.
          const seed = stored.probePrompt !== null ? stored.probePrompt : stored.text !== null ? stored.text : '';
          promptRef.current = seed;
          tokensRef.current = stored.probeMaxTokens;
          logprobsRef.current = stored.probeLogprobs;
          liveRef.current = '';
          setPrompt(seed);
          setProbeTokens(stored.probeMaxTokens);
          setLogprobs(stored.probeLogprobs);
          setLive('');
          setError(null);
          setSelected(0);

          let binding;
          try {
            binding = ctx.sessions.binding(sessionId);
          } catch (bindingError) {
            binding = undefined;
          }
          const source = binding === undefined ? undefined : binding.eventSource;
          if (source === undefined) {
            setTurn(null);
            return undefined;
          }
          const initial = latestLogprobTurn(source.getSnapshot().entries);
          setTurn(initial === undefined ? null : initial);

          let lastRevision = source.getSnapshot().revision;
          const onChange = () => {
            const current = source.getSnapshot();
            if (current.revision === lastRevision) return;
            lastRevision = current.revision;
            const change = current.change;
            if (change === undefined || change === null) return;
            if (change.kind === 'append') {
              const effect = logprobChangeEffect(change);
              if (effect.live.length > 0) {
                liveRef.current += effect.live;
                setLive(liveRef.current);
              }
              if (effect.landed !== undefined) {
                liveRef.current = '';
                setLive('');
                setSelected(0);
                setTurn(effect.landed);
              }
              return;
            }
            if (change.kind === 'settle-assistant') {
              const settled = change.entry;
              const data = settled && settled.event !== undefined && settled.event.type === 'assistant/message' ? settled.event.data : undefined;
              const message = data === undefined ? undefined : data.message;
              const replay = logprobReplayOf(message);
              liveRef.current = '';
              setLive('');
              setSelected(0);
              if (replay !== undefined) {
                setTurn({ replay, usage: data === undefined ? undefined : data.usage, text: message === undefined ? '' : textOfContent(message.content) });
              }
              return;
            }
            if (change.kind === 'replace') {
              liveRef.current = '';
              setLive('');
              const rebuilt = latestLogprobTurn(current.entries);
              setTurn(rebuilt === undefined ? null : rebuilt);
            }
          };
          return source.subscribe(onChange);
        }, [sessionId]);

        const run = React.useCallback(async () => {
          if (sessionId === undefined) {
            setError(t('noSession'));
            return;
          }
          const text = promptRef.current;
          if (text.trim().length === 0) {
            setError(t('empty'));
            return;
          }
          setError(null);
          liveRef.current = '';
          setLive('');
          try {
            // The candidate count is part of the claim, so it is in place well
            // before the request the Agent loop is about to assemble.
            await claimSession(sessionId, tokensRef.current, [], logprobsRef.current);
          } catch (claimError) {
            console.warn('[completion-plan-b] claim failed', claimError);
          }
          try {
            const result = await ctx.remote.session.prompt({
              requestId: newRequestId(),
              sessionId,
              mode: 'queue',
              content: [{ type: 'text', text }],
            });
            if (!receiptAccepted(result)) throw new Error(failureText(result));
          } catch (sendError) {
            setError(String((sendError && sendError.message) || sendError));
          }
        }, [sessionId, t]);

        const stop = React.useCallback(async () => {
          if (sessionId === undefined) return;
          try {
            const result = await ctx.remote.session.cancel({ sessionId });
            if (result !== undefined && result !== null && !receiptAccepted(result)) {
              console.warn('[completion-plan-b] cancel refused', failureText(result));
            }
          } catch (cancelError) {
            console.warn('[completion-plan-b] cancel failed', cancelError);
          }
        }, [sessionId]);

        const onPromptChange = (event) => {
          const next = event.target.value;
          promptRef.current = next;
          setPrompt(next);
          writeDoc(sessionId, { probePrompt: next });
        };

        const onPromptKeyDown = (event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault();
            if (!running) run();
          }
        };

        const onProbeTokensChange = (event) => {
          const parsed = Math.trunc(Number(event.target.value));
          const next = Number.isFinite(parsed) ? Math.min(Math.max(MIN_TOKENS, parsed), MAX_TOKENS) : DEFAULT_PROBE_TOKENS;
          tokensRef.current = next;
          setProbeTokens(next);
          writeDoc(sessionId, { probeMaxTokens: next });
        };

        const onLogprobsChange = (event) => {
          const parsed = Math.trunc(Number(event.target.value));
          const next = Number.isFinite(parsed) ? Math.min(Math.max(MIN_LOGPROBS, parsed), MAX_LOGPROBS) : DEFAULT_LOGPROBS;
          logprobsRef.current = next;
          setLogprobs(next);
          writeDoc(sessionId, { probeLogprobs: next });
        };

        /** Pull the Completion tab's document into this page's own prompt. */
        const onSyncDoc = () => {
          const doc = readDoc(sessionId).text;
          const next = doc === null ? '' : doc;
          promptRef.current = next;
          setPrompt(next);
          writeDoc(sessionId, { probePrompt: next });
        };

        const replay = turn === null ? undefined : turn.replay;
        const positions = replay === undefined || !Array.isArray(replay.positions) ? [] : replay.positions;
        const active =
          positions.length === 0 ? undefined : positions[Math.min(Math.max(selected, 0), positions.length - 1)];

        return h(
          'div',
          { className: 'cpb-root', 'data-completion-plan-b': 'logprob' },
          h('style', { key: 'cpb-style' }, CSS),
          h(
            'div',
            { className: 'cpb-card' },
            h(
              'div',
              { className: 'cpb-meta' },
              h('span', { className: 'cpb-meta-title' }, t('logprobTitle')),
              h('span', null, running ? t('logprobRunning') : t('logprobSubtitle')),
            ),
            h('textarea', {
              className: 'cpb-editor cpl-prompt',
              value: prompt,
              readOnly: running,
              spellCheck: false,
              placeholder: t('logprobPlaceholder'),
              onChange: onPromptChange,
              onKeyDown: onPromptKeyDown,
              'aria-label': t('logprobPromptLabel'),
            }),
            error === null ? null : h('div', { className: 'cpb-error' }, error),
            running && live.length > 0 ? h('div', { className: 'cpl-live' }, live) : null,
            h(
              'div',
              { className: 'cpb-row' },
              h(
                'label',
                { className: 'cpb-chip' },
                t('maxTokens'),
                h('input', {
                  type: 'number',
                  className: 'cpb-number',
                  min: MIN_TOKENS,
                  max: MAX_TOKENS,
                  value: probeTokens,
                  disabled: running,
                  onChange: onProbeTokensChange,
                  'aria-label': t('maxTokens'),
                }),
              ),
              h(
                'label',
                { className: 'cpb-chip' },
                t('logprobCandidates'),
                h('input', {
                  type: 'number',
                  className: 'cpb-number',
                  min: MIN_LOGPROBS,
                  max: MAX_LOGPROBS,
                  value: logprobs,
                  disabled: running,
                  onChange: onLogprobsChange,
                  'aria-label': t('logprobCandidates'),
                }),
              ),
              h('span', { className: 'cpb-hint' }, t('logprobCandidatesHint')),
              h('span', { className: 'cpb-spacer' }),
              h('button', { type: 'button', className: 'cpl-secondary', disabled: running, onClick: onSyncDoc }, t('logprobSyncDoc')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'cpb-send',
                  'data-stop': running ? 'true' : 'false',
                  disabled: !running && prompt.trim().length === 0,
                  onClick: running ? stop : run,
                  title: running ? t('stop') : t('logprobGenerate'),
                  'aria-label': running ? t('stop') : t('logprobGenerate'),
                },
                sendIcon(running),
              ),
            ),
            h(
              'div',
              { className: 'cpl-result' },
              turn === null
                ? h('div', { className: 'cpl-legend' }, running ? t('logprobRunning') : t('logprobHint'))
                : positions.length === 0
                  ? h('div', { className: 'cpl-legend' }, t('logprobNoLogprobs'))
                  : [
                      h(
                        'div',
                        { className: 'cpl-summary', key: 'summary' },
                        h('span', null, t('logprobCandidates') + ': ' + String(replay.requested)),
                        h('span', null, t('logprobPosition') + ': ' + String(replay.positionCount)),
                        turn.usage === undefined
                          ? null
                          : h(
                              'span',
                              null,
                              t('logprobUsage') + ': ' + String(turn.usage.inputTokens) + ' / ' + String(turn.usage.outputTokens),
                            ),
                        replay.truncated === true ? h('span', { className: 'cpl-warn' }, t('logprobTruncated')) : null,
                      ),
                      h(
                        'div',
                        { className: 'cpl-tokens', key: 'tokens' },
                        positions.map((position) =>
                          h(
                            'button',
                            {
                              type: 'button',
                              key: 'tok-' + String(position.index),
                              className: 'cpl-token',
                              'data-selected': active !== undefined && position.index === active.index ? 'true' : 'false',
                              onClick: () => setSelected(position.index),
                              title: t('logprobChosen') + ' p=' + formatProbability(position.logprob),
                            },
                            visibleToken(position.token),
                          ),
                        ),
                      ),
                      active === undefined
                        ? null
                        : h(
                            'div',
                            { className: 'cpl-dist', key: 'dist' },
                            h(
                              'div',
                              { className: 'cpl-dist-head' },
                              t('logprobPosition') +
                                ' #' +
                                String(active.index + 1) +
                                ' \u00b7 ' +
                                t('logprobChosen') +
                                ' ' +
                                visibleToken(active.token) +
                                ' \u00b7 p=' +
                                formatProbability(active.logprob),
                            ),
                            (Array.isArray(active.candidates) ? active.candidates : []).map((candidate, position) =>
                              h(
                                'div',
                                {
                                  className: 'cpl-cand',
                                  key: 'cand-' + String(position),
                                  'data-chosen': candidate.chosen === true ? 'true' : 'false',
                                },
                                h('span', { className: 'cpl-cand-token' }, visibleToken(candidate.token)),
                                h(
                                  'span',
                                  { className: 'cpl-bar' },
                                  h('span', { className: 'cpl-bar-fill', style: { width: probabilityWidth(candidate.logprob) + '%' } }),
                                ),
                                h('span', { className: 'cpl-cand-pct' }, formatProbability(candidate.logprob)),
                              ),
                            ),
                          ),
                    ],
            ),
          ),
        );
      };
    }

    /** The vacant composer: keeps the native input away while the mode owns the body. */
    function ComposerHider() {
      return null;
    }

    /**
     * Watches the current Session and owns this mode's registrations: the
     * Completion and Logprob View tabs, plus the vacated composer seat.
     *
     * A blank Session keeps the shipped Hero (mode chip, workspace picker and
     * composer) untouched; once the Session has history the two tabs appear and
     * the native composer is vacated.
     */
    function createWatcher(ctx, Editor, LogprobView, t) {
      return function CompletionPlanBWatcher(props) {
        const sessionId = props.sessionId;
        const useProjection = typeof props.useProjection === 'function' ? props.useProjection : () => undefined;
        const useSession = typeof props.useSession === 'function' ? props.useSession : () => undefined;
        const session = useSession((snapshot) => snapshot);
        const preset = useProjection('agentPreset');
        const claimed = preset === PRESET_ID;
        const blank = session === undefined || session.blank === true;
        const active = claimed && !blank;
        const disposersRef = React.useRef([]);

        // Claim as soon as the mode is detected, blank Session included: the
        // first prompt is typed in the shipped Hero composer, and it must
        // already be pinned to the completion route.
        React.useEffect(() => {
          if (sessionId === undefined || !claimed) return;
          const stored = readDoc(sessionId);
          claimSession(sessionId, stored.maxTokens, stored.stops, 0).catch((claimError) => {
            console.warn('[completion-plan-b] claim failed', claimError);
          });
        }, [sessionId, claimed]);

        React.useEffect(() => {
          const disposeAll = () => {
            for (const dispose of disposersRef.current) {
              try {
                dispose();
              } catch (disposeError) {
                console.warn('[completion-plan-b] dispose failed', disposeError);
              }
            }
            disposersRef.current = [];
          };
          disposeAll();
          if (!active || sessionId === undefined) return disposeAll;
          try {
            // A dedicated View tab: Chat and Trajectory stay exactly as shipped;
            // this mode's editor lives on its own tab.
            disposersRef.current.push(
              ctx.slots.inject('conversation.view', () =>
                ctx.slots.register(
                  {
                    name: 'conversation.view',
                    id: VIEW_ID,
                    order: VIEW_ORDER,
                    label: () => t('tabLabel'),
                  },
                  Editor,
                ),
              ),
            );
            // Vacate the composer seat (an elected chain entry hides its fallback).
            disposersRef.current.push(
              ctx.slots.inject('conversation.composer', () =>
                ctx.slots.register(
                  {
                    name: 'conversation.composer',
                    select: (owner) => (owner && owner.sessionId === sessionId ? { sessionId } : null),
                  },
                  ComposerHider,
                ),
              ),
            );
            // The Logprob probe: a sibling tab, so it stays out of the way until
            // it is selected and never disturbs the editor above.
            disposersRef.current.push(
              ctx.slots.inject('conversation.view', () =>
                ctx.slots.register(
                  {
                    name: 'conversation.view',
                    id: LOGPROB_VIEW_ID,
                    order: LOGPROB_VIEW_ORDER,
                    label: () => t('logprobTabLabel'),
                  },
                  LogprobView,
                ),
              ),
            );
          } catch (registrationError) {
            console.warn('[completion-plan-b] takeover registration failed', registrationError);
          }
          return disposeAll;
        }, [sessionId, active]);

        return null;
      };
    }

    return {
      inject: ['slots', 'sessions', 'locale', 'remote', 'remote:session'],
      apply(ctx) {
        registerLocale(ctx);
        const t = ctx.locale.bind(NS);
        const Editor = createEditor(ctx, t);
        const LogprobView = createLogprobView(ctx, t);
        const Watcher = createWatcher(ctx, Editor, LogprobView, t);
        ctx.effect(
          () =>
            ctx.slots.inject('conversation.input.dock', () =>
              ctx.slots.register({ name: 'conversation.input.dock', id: 'completion-plan-b-watch', order: 40 }, Watcher),
            ),
          'completion-plan-b: mode watcher',
        );
      },
    };
  },
});
