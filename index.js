// Arbiter — SillyTavern glue for the rules engine in ./engine.
//
// Turn flow:
//   generate_interceptor (before the main LLM call):
//     parse the latest user message with a helper LLM -> resolve it with the engine (dice, NPCs,
//     storylets) -> store the record on the message -> inject the outcome report into the prompt.
//   MESSAGE_RECEIVED (after the reply):
//     ask the helper LLM yes/no questions about the reply; on a hard rule break, auto-swipe once
//     with the broken rule spelled out. Then extract new details and store them on the reply.
//   The world state is never stored by itself: it is rebuilt by replaying what the messages
//   still in the chat carry. Delete or swipe a message and its effects go with it.

import * as A from './engine/index.js';
import keepGate from './scenarios/keep-gate.js';

const MODULE = 'arbiter';
const INJECT_KEY = 'arbiter_world_report';
const IN_CHAT = 1;

const DEFAULTS = Object.freeze({
    enabled: true,
    helperProfile: '',
    checkReplies: true,
    maxRetries: 1,
    agencyMode: 'warn',
    ingest: true,
    ingestPolicy: 'fair',
    hideUnwitnessed: false,
    toasts: true,
    depth: 0,
    parseTokens: 700,
    checkTokens: 250,
    ingestTokens: 800,
    helperExtraTokens: 0,
    quickParse: true,
});

const runtime = {
    lastReport: '',
    pendingFix: null,
    retries: new Map(),
    busy: new Set(),
    log: [],
};

// ---------------------------------------------------------------------------------------------
// Small helpers

const ctx = () => SillyTavern.getContext();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function settings() {
    const c = ctx();
    const s = (c.extensionSettings[MODULE] ||= {});
    if ((s.settingsVersion || 1) < 2) {
        // 0.4: the open-world defaults changed. Settings saved by an earlier version held the old defaults
        // (nobody could have chosen otherwise on purpose yet), so move them over once.
        if (s.ingestPolicy === 'flag') s.ingestPolicy = 'fair';
        if (s.agencyCheck !== undefined) s.agencyMode = s.agencyCheck ? 'warn' : 'off';
        delete s.agencyCheck;
        s.settingsVersion = 2;
    }
    for (const [k, v] of Object.entries(DEFAULTS)) if (s[k] === undefined) s[k] = v;
    return s;
}

function chatMeta() {
    return ctx().chatMetadata?.[MODULE] || null;
}

function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[ch]);
}

const LOG_LINES = 400;

/** A line for the Activity log only: the step-by-step detail. Never a pop-up. */
function log(text) {
    const time = new Date().toLocaleTimeString();
    for (const line of String(text).split('\n')) runtime.log.push(`${time} ${line}`);
    if (runtime.log.length > LOG_LINES) runtime.log = runtime.log.slice(-LOG_LINES);
}

const short = (text, n = 160) => { const t = String(text ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };

function note(text, level = 'silent') {
    log(text);
    console.log('[Arbiter]', text);
    if (level === 'error' || (level !== 'silent' && settings().toasts)) {
        globalThis.toastr?.[level]?.(text, 'Arbiter', { timeOut: level === 'error' ? 8000 : 4000 });
    }
}

function lastUserIndex(before) {
    const chat = ctx().chat;
    for (let i = Math.min(before, chat.length) - 1; i >= 0; i--) {
        if (chat[i].is_user && !chat[i].is_system) return i;
    }
    return -1;
}

function narrationBefore(index) {
    const chat = ctx().chat;
    for (let i = index - 1; i >= 0; i--) {
        if (!chat[i].is_user && !chat[i].is_system) return chat[i].mes;
    }
    return '';
}

function turnKey(ui) {
    const c = ctx();
    return `${c.getCurrentChatId()}|${ui}|${A.hashString(c.chat[ui]?.mes)}`;
}

async function waitForIdle(timeoutMs = 120000) {
    const start = Date.now();
    while (document.body.dataset.generating === 'true' && Date.now() - start < timeoutMs) await sleep(100);
    await sleep(50);
}

// ---------------------------------------------------------------------------------------------
// World state: initial scenario + the changes stored on the messages still in the chat

function initialState() {
    const meta = chatMeta();
    if (!meta?.scenario) return null;
    return A.createState(meta.scenario, { playerName: meta.playerName || ctx().name1, characterName: ctx().name2 });
}

function rebuild(upto = Infinity) {
    const state = initialState();
    if (!state) return null;
    const chat = ctx().chat;
    for (let i = 0; i < chat.length && i <= upto; i++) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        if (m.is_user) {
            const ops = m.extra?.arbiter?.record?.ops;
            if (ops) A.applyOps(state, ops);
        } else {
            const ai = m.extra?.arbiter_ai;
            if (ai?.ingest?.ops && ai.h === A.hashString(m.mes)) A.applyOps(state, ai.ingest.ops);
        }
        for (const ops of m.extra?.arbiter_manual || []) A.applyOps(state, ops);
    }
    // Facts the user corrected by hand in the panel. Kept with the chat, not on a message, so they hold
    // however messages are swiped or deleted.
    A.applyFactEdits(state, chatMeta()?.factEdits);
    return state;
}

/** Things the previous reply claimed that the world did not accept; the next report corrects them. */
function flaggedBefore(ui) {
    const chat = ctx().chat;
    const flagged = [];
    for (let i = ui - 1; i >= 0 && !chat[i].is_user; i--) {
        const ai = chat[i].extra?.arbiter_ai;
        if (ai?.ingest?.flagged && ai.h === A.hashString(chat[i].mes)) flagged.push(...ai.ingest.flagged);
    }
    return flagged;
}

// ---------------------------------------------------------------------------------------------
// Helper LLM calls (parser, checker, detail extractor)

/** Why a model's response held no answer text, as far as the response says: thinking that ate the allowance, a filter, a cut-off. */
function emptyReason(data) {
    if (!data || typeof data !== 'object') return '';
    const choice = data.choices?.[0];
    const cand = data.candidates?.[0];
    const thought = choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? choice?.reasoning ?? data.reasoning ?? data.thinking
        ?? (Array.isArray(data.content) ? data.content.filter(p => p?.type === 'thinking').map(p => p.thinking).join('') : '');
    const finish = choice?.finish_reason ?? cand?.finishReason ?? data.stop_reason ?? data.done_reason ?? '';
    const block = data.promptFeedback?.blockReason ?? data.prompt_feedback?.block_reason ?? '';
    const bits = [];
    if (block) bits.push(`the provider blocked the prompt (${block})`);
    if (finish) bits.push(`finish reason "${finish}"`);
    if (thought) bits.push(`it wrote ${String(thought).length} characters of reasoning and then no answer`);
    return bits.join('; ');
}

/** One request to the helper model. Returns {text, why}: an empty answer is a result here, not an exception. */
async function helperRequest(messages, maxTokens) {
    const c = ctx();
    const s = settings();
    if (s.helperProfile) {
        const res = await c.ConnectionManagerRequestService.sendRequest(s.helperProfile, messages, maxTokens, {
            stream: false, extractData: true, includePreset: true, includeInstruct: true,
        });
        const text = typeof res === 'string' ? res : (res?.content ?? '');
        return { text, why: String(text).trim() ? '' : (res?.reasoning ? `it wrote ${String(res.reasoning).length} characters of reasoning and then no answer` : emptyReason(res)) };
    }
    if (typeof c.generateRawData === 'function' && typeof c.extractMessageFromData === 'function') {
        // The raw response, so an empty answer can be explained.
        const data = await c.generateRawData({ prompt: messages, responseLength: maxTokens });
        const text = String(c.extractMessageFromData(data) ?? '');
        return { text, why: text.trim() ? '' : emptyReason(data) };
    }
    try {
        return { text: await c.generateRaw({ prompt: messages, responseLength: maxTokens, trimNames: false }), why: '' };
    } catch (err) {
        if (/no message generated/i.test(err?.message || '')) return { text: '', why: '' };
        throw err;
    }
}

const EXTRA_STEPS = [2000, 6000];

async function callHelper(system, user, maxTokens, label = 'helper') {
    const s = settings();
    const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
    const size = system.length + user.length;
    const attempt = async (budget, name) => {
        const start = Date.now();
        try {
            const res = await helperRequest(messages, budget);
            const text = String(res.text ?? '');
            log(`  ${name} call: ${((Date.now() - start) / 1000).toFixed(1)}s, prompt about ${Math.round(size / 4)} tokens, allowed ${budget} tokens, answer ${text.length} characters${text.trim() ? '' : ` (EMPTY${res.why ? `: ${res.why}` : ''})`}`);
            return { text, why: res.why };
        } catch (err) {
            log(`  ${name} call FAILED after ${((Date.now() - start) / 1000).toFixed(1)}s: ${err.message}`);
            throw err;
        }
    };
    let extra = Math.max(0, Number(s.helperExtraTokens) || 0);
    let res = await attempt(maxTokens + extra, label);
    if (res.text.trim()) return res.text;
    // An empty answer is most often a thinking model that spent its whole allowance on reasoning.
    // Give it more room once; if that works, keep the extra room so later calls do not pay for a failed first try.
    const more = EXTRA_STEPS.find(x => x > extra);
    if (more) {
        res = await attempt(maxTokens + more, `${label} (again, more room)`);
        if (res.text.trim()) {
            s.helperExtraTokens = more;
            ctx().saveSettingsDebounced();
            $('#arbiter_extra_tokens').val(more);
            note(`The helper model returned nothing with ${maxTokens + extra} tokens allowed and answered with ${maxTokens + more}, so it is probably thinking before it answers. `
                + `Helper calls now get ${more} extra tokens (Arbiter settings). Turning reasoning off for the helper's connection would make every turn faster.`, 'warning');
            return res.text;
        }
    }
    throw new Error(`the helper model returned no text${res.why ? ` (${res.why})` : ''}. Check that the connection works for a plain message, that its response is not being filtered, and that reasoning is off or has room`);
}

async function readReply(state, prompt, opts) {
    const tokens = settings().ingestTokens;
    let raw = await callHelper(prompt.system, prompt.user, tokens, 'Reader');
    let res = A.applyIngest(state, raw, opts);
    if (res.unreadable || !String(raw ?? '').trim()) {
        console.warn('[Arbiter] helper answer was not JSON; retrying once', raw);
        log(`  Reader's answer was not JSON (${String(raw ?? '').trim() ? `it began: "${short(raw, 200)}"` : 'it was empty'}); asking once more`);
        raw = await callHelper(prompt.system, `${prompt.user}\n(Reply with the JSON object only, no other text.)`, tokens, 'Reader (retry)');
        res = A.applyIngest(state, raw, opts);
        if (res.unreadable || !String(raw ?? '').trim()) {
            console.warn('[Arbiter] helper answer still not JSON', raw);
            note(`The helper model's answer could not be read (it should be JSON${String(raw ?? '').trim() ? `, it began: "${String(raw).trim().slice(0, 80)}…"` : ', it was empty'}). `
                + 'New details from this reply were not learned. A helper connection profile with a plain instruction-following model usually fixes this.', 'warning');
        }
    }
    return res;
}

async function parseMessage(state, text, lastNarration) {
    const s = settings();
    if (s.quickParse) {
        // Plain messages ("I go to the inn", "I search the room") are read locally: no helper call, no wait.
        const quick = A.quickParse(state, text);
        if (quick) {
            log('  Parser: read locally, no helper call');
            return { ...quick, raw: '(read locally)' };
        }
    }
    const prompt = A.buildParsePrompt(state, { userText: text, lastNarration });
    let raw = '';
    try {
        raw = await callHelper(prompt.system, prompt.user, s.parseTokens, 'Parser');
    } catch (err) {
        note(`Parser call failed (${err.message}); treating the message as free narration.`, 'warning');
    }
    let parsed = A.normalizeParsed(state, raw, { userText: text });
    if (parsed.parseFailed && raw) {
        log(`  Parser's answer was not usable (it began: "${short(raw, 200)}"); asking once more`);
        try {
            raw = await callHelper(prompt.system, `${prompt.user}\n(Reply with the JSON object only.)`, s.parseTokens, 'Parser (retry)');
            parsed = A.normalizeParsed(state, raw, { userText: text });
        } catch { /* keep the fallback */ }
    }
    if (parsed.parseFailed) note('Could not read the message as actions; no rules were applied this turn.', 'warning');
    parsed.raw = String(raw ?? '').slice(0, 4000);
    return parsed;
}

/** Every result of a turn in the Activity log: status, outcome, dice, and what each NPC weighed. */
function logRecord(state, record) {
    if (record.ooc) return log('  Out-of-character message: nothing happened in the world.');
    const icons = { success: '✔', failure: '✘', impossible: '⊘', partial: '◐', undecided: '?' };
    for (const a of record.arrivals || []) log(`  ⇢ ${A.fixCaps(a.text)}`);
    for (const r of record.results || []) {
        log(`  ${r.free ? '•' : icons[r.status] || '•'} ${r.label}${r.free ? ' (free action, no rule applies)' : ` → ${r.status}`}`);
        if (!r.free && r.outcome?.length) log(`      ${A.fixCaps(r.outcome.join(' '))}`);
        for (const roll of r.rolls || []) log(`      🎲 ${A.nameOf(state, roll.who) || ''} ${rollText(roll)}`);
        if (r.decides?.length) log(`      left to the narrator to settle: ${r.decides.map(id => A.nameOf(state, id) || id).join(', ')}`);
    }
    for (const re of record.reactions || []) log(`  ↳ ${A.fixCaps(re.text)}\n      weighed: ${(re.considered || []).join(', ')}`);
    for (const st of record.storylets || []) log(`  ✦ story beat: ${st.directive}`);
    if (!(record.results || []).length && !(record.reactions || []).length) log('  Nothing to resolve.');
}

function turnSummary(record) {
    if (record.ooc) return 'Out-of-character message: nothing happened in the world.';
    const icons = { success: '✔', failure: '✘', impossible: '⊘', partial: '◐', undecided: '?' };
    const parts = record.results.filter(r => !r.free).map(r => `${icons[r.status] || '•'} ${r.label}`);
    for (const re of record.reactions) parts.push(`↳ ${re.text}`);
    return parts.join('\n') || 'Nothing to resolve.';
}

/** Parse and resolve the user message at `ui` unless it already has an up-to-date record. */
async function ensureResolved(ui, { force = false, salt = null } = {}) {
    const c = ctx();
    const m = c.chat[ui];
    const h = A.hashString(m.mes);
    const existing = m.extra?.arbiter;
    if (!force && existing?.record && existing.h === h) return existing;

    const before = rebuild(ui - 1);
    log(`── Your message: "${short(m.mes, 120)}"`);
    let parsed = force && existing?.h === h ? existing.parsed : null;
    if (parsed) log('  Parser: kept the actions read earlier (re-roll)');
    else parsed = await parseMessage(before, m.mes, narrationBefore(ui));
    for (const a of parsed.actions || []) {
        const bits = Object.entries(a).filter(([k, v]) => k !== 'actor' && v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length))
            .map(([k, v]) => `${k}=${typeof v === 'string' ? short(v, 60) : JSON.stringify(v)}`);
        log(`  Read as: ${bits.join(', ')}`);
    }
    const saltValue = salt ?? existing?.salt ?? 0;
    const seed = `${c.getCurrentChatId()}|${m.send_date}|${h}|${saltValue}`;
    const { record } = A.resolveTurn(before, parsed, { seed, narration: narrationBefore(ui) });
    const data = { v: 1, h, salt: saltValue, seed, parsed, record };
    m.extra = m.extra || {};
    m.extra.arbiter = data;
    logRecord(before, record);
    console.log('[Arbiter]', turnSummary(record));
    if (settings().toasts) globalThis.toastr?.info?.(turnSummary(record), 'Arbiter', { timeOut: 4000 });
    return data;
}

// ---------------------------------------------------------------------------------------------
// Before generation

function inject(report) {
    const s = settings();
    runtime.lastReport = report;
    ctx().setExtensionPrompt(INJECT_KEY, report, IN_CHAT, Number(s.depth) || 0, false, 0);
}

function hideUnwitnessed(coreChat, state) {
    const c = ctx();
    const charId = A.resolveRef(state, c.name2, { kinds: ['person'], minScore: 0.75 });
    if (!charId || charId === state.player) return;
    let lastUser = -1;
    coreChat.forEach((item, i) => { if (item.is_user) lastUser = i; });
    let witnessed = true;
    const drop = [];
    coreChat.forEach((item, i) => {
        if (item.is_user) {
            const rec = item.extra?.arbiter?.record;
            witnessed = !rec || rec.ooc || (rec.witnesses || []).includes(charId) || i === lastUser;
        }
        if (!witnessed && i < lastUser) drop.push(i);
    });
    for (const i of drop.reverse()) coreChat.splice(i, 1);
    if (drop.length) note(`Left out ${drop.length} message(s) ${c.name2} did not witness.`);
}

/** The previous reply is still being read into the world: wait, so this turn is not resolved against a stale one. */
async function waitForReading(timeoutMs = 180000) {
    const prefix = `${ctx().getCurrentChatId()}|`;
    const reading = () => [...runtime.busy].some(k => k.startsWith(prefix));
    if (!reading()) return;
    note('Waiting for the last reply to be read into the world…');
    const start = Date.now();
    while (reading() && Date.now() - start < timeoutMs) await sleep(150);
    if (reading()) note('Still reading the last reply; resolving this turn without it.', 'warning');
}

async function prepareTurn(coreChat, type) {
    const c = ctx();
    const s = settings();
    const chat = c.chat;
    await waitForReading();
    await seedIfOwed();
    const ui = lastUserIndex(chat.length);
    if (ui < 0) return;
    const replyExists = chat.slice(ui + 1).some(m => !m.is_user && !m.is_system);
    const redoing = ['swipe', 'regenerate', 'continue'].includes(type);
    if (replyExists && !redoing) {
        // The AI is taking another turn with no new player message: describe the world, decide nothing.
        const state = rebuild();
        inject(A.buildReport(state, { results: [], reactions: [], storylets: [], arrivals: [] }));
        return;
    }
    const data = await ensureResolved(ui);
    const state = rebuild(ui);
    const key = turnKey(ui);
    const violations = runtime.pendingFix?.key === key ? runtime.pendingFix.violations : [];
    const corrections = flaggedBefore(ui);
    const report = A.buildReport(state, data.record, { violations, corrections });
    inject(report);
    log(`  Report sent to the narrator: about ${Math.round(report.length / 4)} tokens${corrections.length ? `, with ${corrections.length} continuity correction(s)` : ''}${violations?.length ? `, naming ${violations.length} broken rule(s)` : ''}`);
    if (s.hideUnwitnessed) hideUnwitnessed(coreChat, state);
}

globalThis.arbiterInterceptor = async function (coreChat, contextSize, abort, type) {
    const c = ctx();
    c.setExtensionPrompt(INJECT_KEY, '', IN_CHAT, 0);
    const s = settings();
    if (!s.enabled || type === 'quiet' || type === 'impersonate') return;
    const meta = chatMeta();
    if (!meta?.scenario || meta.enabled === false) return;
    try {
        await prepareTurn(coreChat, type);
    } catch (err) {
        console.error('[Arbiter] could not prepare the turn', err);
        note(`Could not resolve this turn: ${err.message}`, 'error');
    } finally {
        renderPanel();
    }
};

// ---------------------------------------------------------------------------------------------
// After generation

function saveAi(message, ai) {
    message.extra = message.extra || {};
    message.extra.arbiter_ai = ai;
}

async function afterReply(mesId, { allowRetry = true } = {}) {
    const s = settings();
    if (!s.enabled || !chatMeta()?.scenario || chatMeta().enabled === false) return;
    await waitForIdle();
    const c = ctx();
    const chatId = c.getCurrentChatId();
    const m = c.chat[mesId];
    if (!m || m.is_user || m.is_system) return;
    const ui = lastUserIndex(mesId);
    if (ui < 0) return;
    const turn = c.chat[ui].extra?.arbiter;
    if (!turn?.record || turn.record.ooc) return;
    const h = A.hashString(m.mes);
    const jobKey = `${chatId}|${mesId}|${h}`;
    if (runtime.busy.has(jobKey)) return;
    runtime.busy.add(jobKey);
    renderPanel();
    try {
        // The world as it stands just before this reply (an earlier reply to the same message has been read in).
        const state = rebuild(mesId - 1);
        const ai = { ...(m.extra?.arbiter_ai?.h === h ? m.extra.arbiter_ai : {}), h };
        // Only the first reply to a player message answers for that turn's outcome. A further AI message
        // is just more story: read it for new details, check nothing.
        const firstReply = !c.chat.slice(ui + 1, mesId).some(x => !x.is_user && !x.is_system);

        log(`── Reply from ${m.name || 'the narrator'}: "${short(m.mes, 120)}"${firstReply ? '' : ' (a further reply to the same message: read for details only)'}`);
        if (!s.checkReplies) log('  Check: off in the settings');
        else if (ai.check) log('  Check: already done for this reply');
        if (s.checkReplies && !ai.check && firstReply) {
            const checks = A.buildChecks(state, turn.record, { agency: s.agencyMode });
            // Nothing at stake this turn (plain talk): no call. Warn-only questions ride along when there is one.
            if (!checks.some(x => x.hard)) log(`  Check: skipped, no rule was at stake this turn${checks.length ? ` (${checks.length} warning-only question(s) not asked)` : ''}`);
            if (checks.some(x => x.hard)) {
                const p = A.buildCheckPrompt(state, turn.record, { reply: m.mes, playerText: c.chat[ui].mes, checks });
                const raw = await callHelper(p.system, p.user, s.checkTokens, 'Checker');
                const answers = A.parseCheckAnswers(raw, checks.length);
                const result = A.evaluateChecks(checks, answers);
                checks.forEach((q, i) => {
                    const a = answers[i];
                    const verdict = !a ? 'NO ANSWER' : a === q.expect ? 'ok' : q.hard ? 'BROKEN RULE' : 'warning';
                    log(`  Check ${i + 1} [${q.hard ? 'rule' : 'warn'}] ${q.q} → ${a || '?'} (should be ${q.expect}): ${verdict}`);
                });
                const key = turnKey(ui);
                ai.check = {
                    total: checks.length,
                    answered: result.answered,
                    violations: result.violations.map(v => v.q),
                    warnings: result.warnings.map(v => v.q),
                    attempt: (runtime.retries.get(key) || 0) + 1,
                };
                saveAi(m, ai);
                if (result.violations.length) {
                    const tries = runtime.retries.get(key) || 0;
                    const now = ctx();
                    const stillLast = now.getCurrentChatId() === chatId && now.chat.length - 1 === mesId
                        && A.hashString(now.chat[mesId].mes) === h;
                    if (allowRetry && tries < Number(s.maxRetries) && stillLast) {
                        runtime.retries.set(key, tries + 1);
                        runtime.pendingFix = { key, violations: result.violations };
                        await c.saveChat();
                        note(`The reply contradicted the rules (${result.violations.length}); regenerating.`, 'warning');
                        runtime.busy.delete(jobKey);
                        renderPanel();
                        await c.swipe.right(null, { source: 'auto_swipe', repeated: true, message: now.chat[mesId] });
                        return;
                    }
                    note(`The reply still breaks ${result.violations.length} rule(s); kept it. Details are in the Arbiter panel.`, 'warning');
                } else if (result.answered === 0) {
                    note('The checker gave no usable answers, so this reply was not verified.', 'warning');
                }
            }
        }
        runtime.pendingFix = null;

        if (s.ingest && !ai.ingest) {
            const outcomeLines = firstReply ? [...turn.record.results.flatMap(r => r.outcome), ...turn.record.reactions.map(r => r.text)] : [];
            // Things the engine handed to the narrator this turn (an unsettled chest, a door): the reply's answer is kept.
            const decide = firstReply ? [...new Set(turn.record.results.flatMap(r => r.decides || []))] : [];
            const p = A.buildIngestPrompt(state, { reply: m.mes, outcomeLines, decide });
            const openMove = firstReply && turn.record.results.some(r => r.open === 'leave' || r.open === 'door');
            const res = await readReply(state, p, { policy: s.ingestPolicy, openMove, delegated: decide, reply: m.mes });
            ai.ingest = { ops: res.ops, accepted: res.accepted, flagged: res.flagged, skipped: res.skipped };
            saveAi(m, ai);
            const found = Object.entries(res.reported || {}).map(([k, v]) => `${k}: ${v}`).join(', ');
            log(`  Reader reported: ${res.unreadable ? 'nothing usable (answer was not JSON)' : found || 'nothing new'}`);
            for (const x of res.accepted) log(`    ＋ learned: ${A.fixCaps(x)}`);
            for (const x of res.flagged) log(`    ⚑ not accepted (contradicts the world; the narrator is corrected next turn): ${x}`);
            for (const x of res.skipped) log(`    – left out: ${x}`);
            log(`  World changes stored: ${res.ops.length}`);
            console.log('[Arbiter] reply read', { accepted: res.accepted, flagged: res.flagged, skipped: res.skipped });
            if (res.flagged.length && s.toasts) globalThis.toastr?.info?.(`Not accepted into the world: ${res.flagged.join('; ')}`, 'Arbiter', { timeOut: 4000 });
        } else if (!s.ingest) log('  Reading: off in the settings');
        else log('  Reading: already done for this reply');
        if (ctx().getCurrentChatId() === chatId) await c.saveChat();
    } catch (err) {
        console.error('[Arbiter] post-reply step failed', err);
        note(`Post-reply step failed: ${err.message}`, 'error');
    } finally {
        runtime.busy.delete(jobKey);
        renderPanel();
    }
}

function onMessageReceived(mesId, type) {
    if (type === 'impersonate' || type === 'quiet') return;
    setTimeout(() => afterReply(Number(mesId)), 0);
}

function onMessageSwiped(mesId) {
    setTimeout(async () => {
        await waitForIdle();
        await sleep(400);
        const m = ctx().chat[Number(mesId)];
        if (!m || m.is_user) return renderPanel();
        const ai = m.extra?.arbiter_ai;
        if (!ai || ai.h !== A.hashString(m.mes)) await afterReply(Number(mesId), { allowRetry: false });
        renderPanel();
    }, 0);
}

// ---------------------------------------------------------------------------------------------
// Scenario management and manual corrections

/** Remove everything Arbiter stored on the messages (every swipe too), so a new world starts from nothing. */
function clearRecorded() {
    const strip = extra => { if (extra) for (const k of ['arbiter', 'arbiter_ai', 'arbiter_manual']) delete extra[k]; };
    for (const m of ctx().chat) {
        strip(m.extra);
        for (const info of m.swipe_info || []) strip(info?.extra);
    }
    runtime.retries.clear();
    runtime.pendingFix = null;
}

async function loadScenario(scenario, { confirm = true, reset = false } = {}) {
    const c = ctx();
    if (!c.getCurrentChatId()) {
        toastr.warning('Open a chat first.', 'Arbiter');
        return false;
    }
    A.createState(scenario, { playerName: c.name1 });
    const recorded = c.chat.some(m => m.extra?.arbiter || m.extra?.arbiter_ai);
    if (confirm && recorded) {
        const ok = await c.callGenericPopup(reset
            ? 'This chat already has an Arbiter world. Start over? Everything Arbiter recorded on its messages (turns, learned details, facts, manual fixes) will be erased. The messages themselves are not touched.'
            : 'This chat already has Arbiter turns recorded. Replace its scenario? Recorded turns will be replayed on top of the new one.', c.POPUP_TYPE.CONFIRM);
        if (!ok) return false;
    }
    if (reset && recorded) {
        clearRecorded();
        await c.saveChat();
    }
    c.chatMetadata[MODULE] = { scenario: A.clone(scenario), playerName: c.name1, enabled: true };
    await c.saveMetadata();
    note(`Scenario "${scenario.title || 'untitled'}" loaded for this chat.`, 'success');
    renderPanel();
    return true;
}

/** An empty open world: just the player, somewhere not yet named. Everything else grows from the story. */
function blankScenario() {
    const c = ctx();
    return {
        id: 'open-world',
        title: `${c.name2 || 'Story'} (open world)`,
        growth: 'open',
        player: 'player',
        qualities: { tension: 10 },
        places: { start: { name: 'opening scene', desc: '', origin: 'grown', unnamed: true, exits: [] } },
        people: {
            player: {
                name: '{{user}}', aliases: ['me', 'myself'], at: 'start', hp: 10,
                skills: { deception: 1, persuasion: 1, intimidation: 1, stealth: 1, thievery: 1, perception: 1, combat: 1, athletics: 1 },
            },
        },
        items: {}, facts: {}, storylets: [],
    };
}

/** Read the latest narration (usually the greeting) into the world: where we are, who is here, what exists. */
/**
 * Read the opening scene into a new open world. One at a time per chat; the next turn waits for it.
 * If it fails (the helper was unreachable or silent), the world stays marked as not yet seeded and the
 * next turn tries once more before it resolves anything.
 */
async function seedFromLastReply() {
    const c = ctx();
    const chatId = c.getCurrentChatId();
    const jobKey = `${chatId}|seed`;
    if (runtime.busy.has(jobKey)) return;
    const meta = chatMeta();
    runtime.busy.add(jobKey);
    try {
        await seedNow();
        if (meta && c.getCurrentChatId() === chatId) {
            meta.seeded = true;
            await c.saveMetadata();
        }
    } catch (err) {
        if (meta) meta.seedTries = (meta.seedTries || 0) + 1;
        throw err;
    } finally {
        runtime.busy.delete(jobKey);
        renderPanel();
    }
}

async function seedIfOwed() {
    const meta = chatMeta();
    if (!meta?.scenario || meta.scenario.growth !== 'open' || meta.seeded !== false || (meta.seedTries || 0) >= 3) return;
    try {
        log('The opening scene has not been read into the world yet; trying again before this turn.');
        await seedFromLastReply();
    } catch (err) {
        note(`Could not read the opening scene: ${err.message}`, 'warning');
    }
}

async function seedNow() {
    const c = ctx();
    // The opening is the last AI message before the player's first message.
    const firstUser = c.chat.findIndex(m => m.is_user);
    let idx = -1;
    for (let i = (firstUser < 0 ? c.chat.length : firstUser) - 1; i >= 0; i--) if (!c.chat[i].is_user && !c.chat[i].is_system) { idx = i; break; }
    if (idx < 0) for (let i = c.chat.length - 1; i >= 0; i--) if (!c.chat[i].is_user && !c.chat[i].is_system) { idx = i; break; }
    if (idx < 0) return;
    const state = rebuild(idx);
    const p = A.buildIngestPrompt(state, { reply: c.chat[idx].mes });
    note('Reading the opening scene into the world…', 'info');
    // The opening establishes the starting situation, so accept it as given (including what the player carries).
    const res = await readReply(state, p, { policy: 'accept', openMove: false, reply: c.chat[idx].mes });
    const m = c.chat[idx];
    m.extra = m.extra || {};
    (m.extra.arbiter_manual ||= []).push(res.ops);
    await c.saveChat();
    note(res.accepted.length ? `From the opening: ${res.accepted.join('; ')}` : 'Nothing concrete found in the opening scene.', 'success');
    renderPanel();
}

async function startOpenWorld() {
    if (runtime.busy.has(`${ctx().getCurrentChatId()}|seed`)) {
        toastr.info('Still reading the opening scene. One moment.', 'Arbiter');
        return;
    }
    if (await loadScenario(blankScenario(), { reset: true })) {
        chatMeta().seeded = false;
        try {
            await seedFromLastReply();
        } catch (err) {
            note(`Could not read the opening scene: ${err.message}`, 'warning');
        }
    }
}

async function editScenario() {
    const c = ctx();
    const current = chatMeta()?.scenario ?? keepGate;
    const text = await c.callGenericPopup(
        '<h3>Scenario JSON</h3><div>Places, doors, people, items, facts and storylets. See the README for the format.</div>',
        c.POPUP_TYPE.INPUT, JSON.stringify(current, null, 2), { rows: 24, wide: true, large: true, okButton: 'Save' });
    if (!text) return;
    let scenario;
    try {
        scenario = JSON.parse(text);
        A.createState(scenario, { playerName: c.name1 });
    } catch (err) {
        toastr.error(`That scenario does not load: ${err.message}`, 'Arbiter');
        return;
    }
    await loadScenario(scenario, { confirm: false });
}

async function removeScenario() {
    const c = ctx();
    if (!chatMeta()) return;
    const ok = await c.callGenericPopup('Remove Arbiter from this chat? Recorded turns stay on the messages but nothing is injected any more.', c.POPUP_TYPE.CONFIRM);
    if (!ok) return;
    delete c.chatMetadata[MODULE];
    c.setExtensionPrompt(INJECT_KEY, '', IN_CHAT, 0);
    await c.saveMetadata();
    renderPanel();
}

async function addManualOps(ops, description) {
    const c = ctx();
    const last = c.chat[c.chat.length - 1];
    if (!last) throw new Error('The chat is empty.');
    last.extra = last.extra || {};
    (last.extra.arbiter_manual ||= []).push(ops);
    await c.saveChat();
    note(description, 'success');
    renderPanel();
}

async function manualMove(who, to) {
    const state = rebuild();
    if (!state) throw new Error('No scenario in this chat.');
    const whoId = A.resolveRef(state, who, { includeHidden: true });
    const toId = A.resolveRef(state, to, { kinds: ['place', 'person', 'item'] });
    if (!whoId || !toId) throw new Error(`Could not find ${!whoId ? who : to}.`);
    const [w, t] = [state.entities[whoId], state.entities[toId]];
    if (w.kind === 'place' || w.kind === 'door') throw new Error(`${w.name} is a ${w.kind}; only people and items can be moved.`);
    if (w.kind === 'person' && t.kind !== 'place') throw new Error(`${w.name} is a person, so the destination must be a place.`);
    if (whoId === toId || (t.kind === 'item' && !t.container)) throw new Error(`${w.name} cannot be put in ${t.name}.`);
    const after = A.clone(state);
    after.entities[whoId].parent = toId;
    if (after.entities[whoId].kind === 'item') after.entities[whoId].hidden = false;
    await addManualOps(A.diffState(state, after), `Moved ${state.entities[whoId].name} to ${state.entities[toId].name}.`);
}

async function rerollLastTurn() {
    const c = ctx();
    const ui = lastUserIndex(c.chat.length);
    if (ui < 0 || !c.chat[ui].extra?.arbiter) throw new Error('There is no resolved turn to re-roll.');
    const salt = (c.chat[ui].extra.arbiter.salt || 0) + 1;
    await ensureResolved(ui, { force: true, salt });
    await c.saveChat();
    renderPanel();
    note('Dice re-rolled for the last turn. Swipe or regenerate the reply to narrate the new outcome.', 'info');
}

// ---------------------------------------------------------------------------------------------
// Panel

function rollText(roll) {
    if (!roll) return '';
    const vs = roll.dc !== undefined ? ` vs DC ${roll.dc}` : '';
    return `${roll.skill} ${roll.die}${roll.mod >= 0 ? '+' : ''}${roll.mod}=${roll.total}${vs}`;
}

function resultLine(state, r) {
    const icons = { success: '✔', failure: '✘', impossible: '⊘', partial: '◐', undecided: '?' };
    const icon = r.free ? '•' : icons[r.status] || '•';
    const rolls = [];
    for (let i = 0; i < (r.rolls || []).length; i++) {
        const a = r.rolls[i];
        const b = r.rolls[i + 1];
        if (a.dc === undefined && b && b.who !== a.who) {
            rolls.push(`${rollText(a)} vs ${A.nameOf(state, b.who)} ${rollText(b)}`);
            i++;
        } else rolls.push(rollText(a));
    }
    return `<li class="arbiter-${escapeHtml(r.free ? 'free' : r.status)}">${icon} ${escapeHtml(r.label)}${r.free ? '' : `<div class="arbiter-sub">${escapeHtml(A.fixCaps(r.outcome.join(' ')))}</div>`}${rolls.length ? `<div class="arbiter-dice">🎲 ${escapeHtml(rolls.join(' · '))}</div>` : ''}</li>`;
}

function renderPanel() {
    const el = document.getElementById('arbiter_state');
    const status = document.getElementById('arbiter_chat_status');
    if (!el || !status) return;
    const meta = chatMeta();
    if (!meta?.scenario) {
        status.textContent = 'No scenario in this chat.';
        el.innerHTML = '<i>Load a scenario to start tracking this chat.</i>';
        return;
    }
    status.textContent = `${meta.scenario.title || 'Untitled scenario'}${meta.enabled === false ? ' (paused)' : ''}`;
    let state;
    try {
        state = rebuild();
    } catch (err) {
        el.textContent = `Could not rebuild the world: ${err.message}`;
        return;
    }
    const c = ctx();
    const P = state.entities[state.player];
    const here = A.placeOf(state, state.player);
    const people = A.peopleAt(state, here, { includeDown: true }).filter(id => id !== state.player).map(id => {
        const p = state.entities[id];
        const mood = A.moodWords(state, p, state.player);
        return `${escapeHtml(p.name)}${mood ? ` <span class="arbiter-mood">(${escapeHtml(mood)})</span>` : ''}`;
    });
    const carried = A.inventory(state, state.player).map(id => escapeHtml(state.entities[id].name));
    const pending = state.pending.map(p => `${escapeHtml(A.nameOf(state, p.who))} arriving next turn`);
    const html = [];
    html.push(`<div class="arbiter-summary">📍 <b>${escapeHtml(A.nameOf(state, here))}</b> · turn ${state.turn} · tension ${state.qualities.tension ?? 0}${state.qualities.alarm ? ` · alarm ${state.qualities.alarm}` : ''}</div>`);
    html.push(`<div>🧍 ${escapeHtml(P.name)}: ${P.status === 'down' ? 'unconscious' : `${P.hp}/${P.maxHp} hp`} · carries ${carried.length ? carried.join(', ') : 'nothing'}</div>`);
    html.push(`<div>👥 ${people.length ? people.join('; ') : 'nobody else here'}</div>`);
    if (pending.length) html.push(`<div>⏳ ${pending.join('; ')}</div>`);
    const places = Object.values(state.entities).filter(e => e.kind === 'place' && !e.offstage)
        .map(e => (e.id === here ? `<b>${escapeHtml(e.name)}</b>` : escapeHtml(e.name)));
    const factCount = Object.keys(state.facts).length;
    html.push(`<div>🗺 ${places.join(' · ')}${factCount ? ` · ${factCount} fact${factCount === 1 ? '' : 's'}` : ''}${state.growth === 'closed' ? ' (closed world)' : ''}</div>`);

    const ui = lastUserIndex(c.chat.length);
    const turn = ui >= 0 ? c.chat[ui].extra?.arbiter : null;
    if (turn?.record) {
        const stale = turn.h !== A.hashString(c.chat[ui].mes);
        html.push(`<div class="arbiter-heading">Last turn${stale ? ' <span class="arbiter-warn">(message edited: re-resolved on next generation)</span>' : ''}</div>`);
        if (turn.parsed?.parseFailed) html.push('<div class="arbiter-warn">The parser could not read this message; no rules applied.</div>');
        html.push('<ul class="arbiter-list">');
        for (const a of turn.record.arrivals || []) html.push(`<li>⇢ ${escapeHtml(A.fixCaps(a.text))}</li>`);
        for (const r of turn.record.results || []) html.push(resultLine(state, r));
        for (const re of turn.record.reactions || []) html.push(`<li>↳ ${escapeHtml(A.fixCaps(re.text))}<div class="arbiter-dice">considered: ${escapeHtml((re.considered || []).join(', '))}</div></li>`);
        for (const st of turn.record.storylets || []) html.push(`<li>✦ ${escapeHtml(st.directive)}</li>`);
        html.push('</ul>');

        const reply = c.chat.slice(ui + 1).find(m => !m.is_user && !m.is_system);
        const ai = reply?.extra?.arbiter_ai;
        const busy = [...runtime.busy].some(k => k.startsWith(`${c.getCurrentChatId()}|`));
        if (busy) html.push('<div class="arbiter-heading">Reply</div><div>⏳ checking…</div>');
        else if (reply && ai && ai.h === A.hashString(reply.mes)) {
            html.push('<div class="arbiter-heading">Reply</div>');
            if (ai.check) {
                const ok = ai.check.violations.length === 0;
                html.push(`<div class="${ok ? 'arbiter-ok' : 'arbiter-warn'}">${ok ? '✔' : '✘'} ${ai.check.total - ai.check.violations.length}/${ai.check.total} checks passed (attempt ${ai.check.attempt})</div>`);
                for (const v of ai.check.violations) html.push(`<div class="arbiter-sub arbiter-warn">✘ ${escapeHtml(v)}</div>`);
                for (const w of ai.check.warnings) html.push(`<div class="arbiter-sub">⚠ ${escapeHtml(w)}</div>`);
            }
            if (ai.ingest) {
                if (ai.ingest.accepted.length) html.push(`<div class="arbiter-sub">＋ ${escapeHtml(A.fixCaps(ai.ingest.accepted.join('; ')))}</div>`);
                if (ai.ingest.flagged.length) html.push(`<div class="arbiter-sub arbiter-warn">⚑ not accepted: ${escapeHtml(ai.ingest.flagged.join('; '))}</div>`);
                for (const x of ai.ingest.skipped || []) html.push(`<div class="arbiter-sub arbiter-dice">– left out: ${escapeHtml(x)}</div>`);
            }
        }
    }
    html.push(factsHtml(state));
    if (runtime.log.length) {
        html.push(`<details class="arbiter-log" id="arbiter_log"${runtime.logOpen ? ' open' : ''}><summary>Activity (${runtime.log.length} lines)</summary>
          <div class="arbiter-buttons"><div class="menu_button" data-arbiter-log="copy">Copy</div><div class="menu_button" data-arbiter-log="clear">Clear</div></div>
          <pre>${escapeHtml(runtime.log.join('\n'))}</pre></details>`);
    }
    el.innerHTML = html.join('');
    const pre = el.querySelector('#arbiter_log pre');
    if (pre) pre.scrollTop = pre.scrollHeight; // newest at the bottom
}

/** The fact list: what the engine holds true, who knows it, and buttons to correct it by hand. */
function factsHtml(state) {
    const facts = Object.values(state.facts);
    const retired = Object.values(state.retired || {});
    if (!facts.length && !retired.length) return '';
    const everyone = Object.values(state.entities).filter(e => e.kind === 'person').length;
    const rows = facts.map(f => {
        const knowers = A.knowersOf(state, f.id);
        const who = knowers.length === 0 ? 'nobody knows' : knowers.length === everyone && everyone > 2 ? 'everyone knows'
            : `known to ${knowers.map(k => k.name + (k.val === f.truth ? '' : ' (believes otherwise)')).join(', ')}`;
        return `<li class="arbiter-fact${f.truth ? '' : ' arbiter-fact-false'}">
          <span class="arbiter-fact-text">${escapeHtml(A.fixCaps(f.text))}${f.secret ? ' <span class="arbiter-mood">(secret)</span>' : ''}
            <div class="arbiter-dice">${escapeHtml(who)}</div></span>
          <button type="button" class="menu_button" data-arbiter-fact="${escapeHtml(f.id)}" data-act="toggle" title="Switch between true and false">${f.truth ? 'true' : 'false'}</button>
          <button type="button" class="menu_button" data-arbiter-fact="${escapeHtml(f.id)}" data-act="delete" title="Delete this fact. It will not be learned again.">✕</button>
        </li>`;
    });
    const gone = retired.map(f => `<li class="arbiter-fact arbiter-fact-deleted">
          <span class="arbiter-fact-text">${escapeHtml(A.fixCaps(f.text))}</span>
          <button type="button" class="menu_button" data-arbiter-fact="${escapeHtml(f.id)}" data-act="restore" title="Bring this fact back">restore</button>
        </li>`);
    return `<details class="arbiter-facts" id="arbiter_facts"${runtime.factsOpen ? ' open' : ''}><summary>Facts (${facts.length})</summary>
      <ul class="arbiter-list">${rows.join('')}</ul>
      ${gone.length ? `<div class="arbiter-dice">Deleted</div><ul class="arbiter-list">${gone.join('')}</ul>` : ''}</details>`;
}

async function editFact(id, act) {
    const meta = chatMeta();
    if (!meta?.scenario) return;
    const state = rebuild();
    const edits = (meta.factEdits ||= {});
    const e = { ...(Object.hasOwn(edits, id) ? edits[id] : {}) };
    if (act === 'toggle' && Object.hasOwn(state.facts, id)) e.truth = !state.facts[id].truth;
    else if (act === 'delete') e.deleted = true;
    else if (act === 'restore') delete e.deleted;
    else return;
    if (Object.keys(e).length) edits[id] = e;
    else delete edits[id];
    await ctx().saveMetadata();
    renderPanel();
}

async function showText(title, text) {
    const c = ctx();
    await c.callGenericPopup(`<h3>${escapeHtml(title)}</h3><pre class="arbiter-pre">${escapeHtml(text)}</pre>`, c.POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true });
}

function lastTurnDetails() {
    const c = ctx();
    const ui = lastUserIndex(c.chat.length);
    const turn = ui >= 0 ? c.chat[ui].extra?.arbiter : null;
    if (!turn) return 'No resolved turn yet.';
    const { ops, ...record } = turn.record;
    return JSON.stringify({ parsed: turn.parsed, record, changes: ops }, null, 2);
}

// ---------------------------------------------------------------------------------------------
// Settings UI

function profileOptions() {
    const c = ctx();
    let profiles = [];
    try {
        profiles = c.ConnectionManagerRequestService.getSupportedProfiles();
    } catch { /* connection manager disabled */ }
    const s = settings();
    return [`<option value="">Same as the main connection</option>`,
        ...profiles.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === s.helperProfile ? 'selected' : ''}>${escapeHtml(p.name)}</option>`)].join('');
}

function settingsHtml() {
    return `
<div id="arbiter_settings" class="arbiter-settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>Arbiter (rules engine)</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <label class="checkbox_label"><input type="checkbox" id="arbiter_enabled"> Enabled</label>
      <div class="arbiter-row">This chat: <b id="arbiter_chat_status">No scenario in this chat.</b></div>
      <div class="arbiter-buttons">
        <div class="menu_button" id="arbiter_open_world" title="No preparation: the world is built from the story as it goes">Start open world</div>
        <div class="menu_button" id="arbiter_load_demo">Load demo: The Keep Gate</div>
        <div class="menu_button" id="arbiter_edit">Edit scenario</div>
        <div class="menu_button" id="arbiter_remove">Remove</div>
      </div>
      <hr>
      <div id="arbiter_state" class="arbiter-state"></div>
      <div class="arbiter-buttons">
        <div class="menu_button" id="arbiter_show_report">Injected report</div>
        <div class="menu_button" id="arbiter_show_turn">Turn data</div>
        <div class="menu_button" id="arbiter_reroll">Re-roll dice</div>
      </div>
      <hr>
      <label for="arbiter_profile">Helper model for parsing and checking</label>
      <select id="arbiter_profile" class="text_pole"></select>
      <label class="checkbox_label"><input type="checkbox" id="arbiter_check"> Check replies; regenerate when they break the rules</label>
      <label class="arbiter-inline">Automatic regenerations per turn <input type="number" id="arbiter_retries" class="text_pole" min="0" max="3" step="1"></label>
      <label class="arbiter-inline" title="Added to the answer length of every helper call. A model that thinks before answering needs this, or its answer comes back empty. Arbiter raises it by itself when that happens.">Extra tokens for helper calls (thinking models) <input type="number" id="arbiter_extra_tokens" class="text_pole" min="0" max="16000" step="500"></label>
      <label for="arbiter_agency">When a reply writes words or actions for your character</label>
      <select id="arbiter_agency" class="text_pole">
        <option value="warn">Show a warning</option>
        <option value="regenerate">Regenerate the reply</option>
        <option value="off">Ignore it</option>
      </select>
      <label class="checkbox_label"><input type="checkbox" id="arbiter_ingest"> Learn new details from replies</label>
      <label class="checkbox_label"><input type="checkbox" id="arbiter_quick"> Read simple messages locally (no parser call for "I go to the inn")</label>
      <label for="arbiter_policy">When a reply changes the stakes (items gained, doors unlocked)</label>
      <select id="arbiter_policy" class="text_pole">
        <option value="fair">Accept it, unless it contradicts something settled</option>
        <option value="flag">Don't accept it; correct it next turn (strict)</option>
        <option value="accept">Accept everything</option>
      </select>
      <label class="checkbox_label"><input type="checkbox" id="arbiter_hide"> Character mode: leave out messages this character did not witness</label>
      <label class="checkbox_label"><input type="checkbox" id="arbiter_toasts"> Show turn results as notifications</label>
    </div>
  </div>
</div>`;
}

function bindSettings() {
    const s = settings();
    const save = () => ctx().saveSettingsDebounced();
    const bindCheck = (id, key) => $(id).prop('checked', !!s[key]).on('change', function () { s[key] = !!this.checked; save(); renderPanel(); });
    bindCheck('#arbiter_enabled', 'enabled');
    bindCheck('#arbiter_check', 'checkReplies');
    $('#arbiter_agency').val(s.agencyMode).on('change', function () { s.agencyMode = this.value; save(); });
    bindCheck('#arbiter_ingest', 'ingest');
    bindCheck('#arbiter_quick', 'quickParse');
    bindCheck('#arbiter_hide', 'hideUnwitnessed');
    bindCheck('#arbiter_toasts', 'toasts');
    $('#arbiter_extra_tokens').val(s.helperExtraTokens).on('input', function () { s.helperExtraTokens = Math.max(0, Math.min(16000, Number(this.value) || 0)); save(); });
    $('#arbiter_retries').val(s.maxRetries).on('input', function () { s.maxRetries = Math.max(0, Math.min(3, Number(this.value) || 0)); save(); });
    $('#arbiter_policy').val(s.ingestPolicy).on('change', function () { s.ingestPolicy = this.value; save(); });
    $('#arbiter_profile').html(profileOptions()).on('change', function () { s.helperProfile = this.value; save(); });
    $('#arbiter_state').on('click', '[data-arbiter-fact]', function () {
        editFact(this.dataset.arbiterFact, this.dataset.act).catch(err => toastr.error(err.message, 'Arbiter'));
    });
    // "toggle" does not bubble, so also catch it on the way down.
    document.getElementById('arbiter_state')?.addEventListener('toggle', ev => {
        if (ev.target?.id === 'arbiter_facts') runtime.factsOpen = ev.target.open;
        if (ev.target?.id === 'arbiter_log') {
            runtime.logOpen = ev.target.open;
            const pre = ev.target.querySelector('pre');
            if (pre) pre.scrollTop = pre.scrollHeight;
        }
    }, true);
    $('#arbiter_state').on('click', '[data-arbiter-log]', async function () {
        if (this.dataset.arbiterLog === 'clear') {
            runtime.log = [];
            return renderPanel();
        }
        try {
            await navigator.clipboard.writeText(runtime.log.join('\n'));
            toastr.success('Activity log copied.', 'Arbiter');
        } catch {
            await showText('Activity log', runtime.log.join('\n'));
        }
    });
    $('#arbiter_load_demo').on('click', () => loadScenario(keepGate, { reset: true }));
    $('#arbiter_open_world').on('click', () => startOpenWorld());
    $('#arbiter_edit').on('click', () => editScenario());
    $('#arbiter_remove').on('click', () => removeScenario());
    $('#arbiter_show_report').on('click', () => showText('Last injected report', runtime.lastReport || 'Nothing injected yet.'));
    $('#arbiter_show_turn').on('click', () => showText('Last turn data', lastTurnDetails()));
    $('#arbiter_reroll').on('click', () => rerollLastTurn().catch(err => toastr.error(err.message, 'Arbiter')));
}

function registerCommands() {
    const c = ctx();
    const { SlashCommandParser, SlashCommand, SlashCommandNamedArgument, ARGUMENT_TYPE } = c;
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'arbiter',
        callback: async () => {
            const state = rebuild();
            if (!state) {
                toastr.warning('No scenario in this chat.', 'Arbiter');
                return '';
            }
            await showText('World state', A.describeScene(state));
            return '';
        },
        helpString: 'Show the Arbiter world state for this chat.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'arbiter-report',
        callback: async () => { await showText('Last injected report', runtime.lastReport || 'Nothing injected yet.'); return runtime.lastReport; },
        helpString: 'Show the report Arbiter injected into the last prompt.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'arbiter-reroll',
        callback: async () => { await rerollLastTurn(); return ''; },
        helpString: 'Re-roll the dice for the latest turn (keeps the parsed actions). Swipe afterwards to narrate the new outcome.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'arbiter-move',
        callback: async (args) => { await manualMove(args.who, args.to); return ''; },
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({ name: 'who', description: 'person or item', typeList: [ARGUMENT_TYPE.STRING], isRequired: true }),
            SlashCommandNamedArgument.fromProps({ name: 'to', description: 'place, person (to carry it) or container', typeList: [ARGUMENT_TYPE.STRING], isRequired: true }),
        ],
        helpString: 'Correct the world by hand, e.g. <code>/arbiter-move who=guard to=keep</code> or <code>/arbiter-move who=dagger to=player</code>. Stored on the last message, so deleting that message undoes it.',
    }));
}

// ---------------------------------------------------------------------------------------------
// Start-up

jQuery(async () => {
    settings();
    $('#extensions_settings2').append(settingsHtml());
    bindSettings();
    try {
        registerCommands();
    } catch (err) {
        console.warn('[Arbiter] slash commands unavailable', err);
    }
    const { eventSource, eventTypes } = ctx();
    eventSource.on(eventTypes.MESSAGE_RECEIVED, onMessageReceived);
    eventSource.on(eventTypes.MESSAGE_SWIPED, onMessageSwiped);
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        runtime.pendingFix = null;
        runtime.retries.clear();
        runtime.lastReport = '';
        ctx().setExtensionPrompt(INJECT_KEY, '', IN_CHAT, 0);
        renderPanel();
    });
    for (const ev of [eventTypes.MESSAGE_DELETED, eventTypes.MESSAGE_EDITED, eventTypes.MESSAGE_UPDATED, eventTypes.MESSAGE_SWIPE_DELETED]) {
        if (ev) eventSource.on(ev, () => renderPanel());
    }
    for (const ev of [eventTypes.CONNECTION_PROFILE_CREATED, eventTypes.CONNECTION_PROFILE_DELETED, eventTypes.CONNECTION_PROFILE_UPDATED]) {
        if (ev) eventSource.on(ev, () => $('#arbiter_profile').html(profileOptions()));
    }
    renderPanel();
    // For debugging from the browser console: Arbiter.world() is the current world state.
    globalThis.Arbiter = { world: () => rebuild(), runtime, engine: A };
    console.log('[Arbiter] ready');
});
