// Offline check of the Arbiter glue (index.js) in Chromium, against a stand-in for the parts of
// SillyTavern's context it uses. This does not prove SillyTavern behaves as assumed; it proves the
// extension loads and its turn flow (interceptor -> check -> auto-swipe -> ingest -> rebuild) works.
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');

const EXT = process.env.EXT || path.resolve(__dirname, '../..');
// Any jQuery 3 build works; SillyTavern ships one.
if (!process.env.ST_DIR) { console.error('Set ST_DIR to a SillyTavern checkout (for its copy of jQuery).'); process.exit(2); }
const JQUERY = path.join(process.env.ST_DIR, 'public/lib/jquery-3.5.1.min.js');

const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<script src="/lib/jquery.js"></script>
<script>
const listeners = {};
const eventSource = {
  on(ev, fn) { (listeners[ev] ||= []).push(fn); },
  async emit(ev, ...args) { for (const fn of listeners[ev] || []) await fn(...args); },
};
const eventTypes = { MESSAGE_RECEIVED: 'message_received', MESSAGE_SWIPED: 'message_swiped', CHAT_CHANGED: 'chat_id_changed',
  MESSAGE_DELETED: 'message_deleted', MESSAGE_EDITED: 'message_edited', MESSAGE_UPDATED: 'message_updated',
  MESSAGE_SWIPE_DELETED: 'message_swipe_deleted', CONNECTION_PROFILE_CREATED: 'cp_created',
  CONNECTION_PROFILE_DELETED: 'cp_deleted', CONNECTION_PROFILE_UPDATED: 'cp_updated' };
window.fake = { chat: [], chatMetadata: {}, extensionSettings: {}, prompts: {}, helperCalls: [], helperReplies: [],
  swipeCalls: [], saved: 0, popups: [], commands: [], eventSource };
window.toastr = { info() {}, success() {}, warning() {}, error(m) { console.error('toastr error: ' + m); } };
window.SillyTavern = { getContext() { return {
  chat: fake.chat, chatMetadata: fake.chatMetadata, extensionSettings: fake.extensionSettings,
  name1: 'Wren', name2: 'The Keep Gate',
  getCurrentChatId: () => 'chat-1',
  setExtensionPrompt: (key, value, position, depth, scan, role) => { fake.prompts[key] = { value, position, depth, role }; },
  generateRaw: async ({ prompt }) => { fake.helperCalls.push(prompt); const r = fake.helperReplies.shift(); return typeof r === 'function' ? r(prompt) : (r ?? ''); },
  ConnectionManagerRequestService: { getSupportedProfiles: () => [], sendRequest: async () => { throw new Error('no profiles'); } },
  saveChat: async () => { fake.saved++; }, saveMetadata: async () => {}, saveSettingsDebounced: () => {},
  callGenericPopup: async (...a) => { fake.popups.push(a); return true; },
  POPUP_TYPE: { TEXT: 1, CONFIRM: 2, INPUT: 3 },
  swipe: { right: async (event, opts) => { fake.swipeCalls.push(opts && { source: opts.source, repeated: opts.repeated }); await fake.onSwipeRight?.(opts); } },
  eventSource, eventTypes,
  SlashCommandParser: { addCommandObject(cmd) { fake.commands.push(cmd); } },
  SlashCommand: { fromProps: p => p }, SlashCommandNamedArgument: { fromProps: p => p }, ARGUMENT_TYPE: { STRING: 'string' },
}; } };
</script></head><body><div id="extensions_settings2"></div>
<script type="module" src="/arbiter/index.js"></script></body></html>`;

const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    let file = null;
    if (url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(PAGE); }
    if (url === '/lib/jquery.js') file = JQUERY;
    else if (url.startsWith('/arbiter/')) file = path.join(EXT, url.slice('/arbiter/'.length));
    if (!file || !file.startsWith(EXT) && file !== JQUERY || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type });
    fs.createReadStream(file).pipe(res);
});

const results = [];
const check = (name, ok, detail = '') => { results.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`); };

const PARSE_LETTER = JSON.stringify({ ooc: false, actions: [
    { type: 'give', item: 'forged_letter', target: 'guard', purpose: 'evidence' },
    { type: 'say', target: 'guard', speech: "I'm the Duke's son", intent: 'deceive', claims: [{ text: "Wren is the Duke's son", fact: 'dukes_son' }], request: 'let Wren into the keep' },
    { type: 'move', destination: 'keep', manner: 'normal' },
] });
const INGEST = JSON.stringify({ new_people: [], new_items: [{ name: 'gold ring', where: 'here', held_by: 'player' }],
    details: [{ about: 'guard', detail: 'has a scar across his cheek' }], changes: [] });

server.listen(8765, '127.0.0.1', async () => {
    const browser = await chromium.launch();
    const page = await browser.newPage();
    const problems = [];
    page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`[${m.type()}] ${m.text()}`); });
    page.on('pageerror', e => problems.push(`[pageerror] ${e.message}`));
    const ev = (fn, arg) => page.evaluate(fn, arg);
    const waitFor = async (fn, what, arg) => {
        for (let i = 0; i < 200; i++) { if (await ev(fn, arg)) return true; await new Promise(r => setTimeout(r, 50)); }
        throw new Error(`timed out: ${what}`);
    };
    try {
        await page.goto('http://127.0.0.1:8765/');
        await waitFor(() => !!window.Arbiter && !!document.querySelector('#arbiter_settings'), 'extension start-up');
        check('extension starts, adds its panel, registers the interceptor and 4 commands',
            await ev(() => typeof window.arbiterInterceptor === 'function' && fake.commands.length === 4));

        // A chat with the card's greeting, then load the demo scenario.
        await ev(() => fake.chat.push({ name: 'The Keep Gate', is_user: false, mes: 'Gate\'s closed for the night. State your business.', send_date: 't0', extra: {}, swipes: ['x'], swipe_id: 0 }));
        await ev(() => $('#arbiter_load_demo').trigger('click'));
        await waitFor(() => !!fake.chatMetadata.arbiter?.scenario, 'scenario load');
        const w0 = await ev(() => JSON.stringify(Arbiter.world()));
        check('demo loads with the persona name as the player', JSON.parse(w0).entities.player.name === 'Wren');

        // Turn 1: the interceptor parses, resolves and injects.
        await ev(parse => {
            fake.chat.push({ name: 'Wren', is_user: true, mes: "I hand the guard the forged letter and tell him I'm the Duke's son. Then I head into the keep.", send_date: 't1', extra: {} });
            fake.helperReplies.push('```json\n' + parse + '\n```');
        }, PARSE_LETTER);
        await ev(() => window.arbiterInterceptor(fake.chat.map(m => ({ ...m })), 8000, () => {}, 'normal'));
        const inj = await ev(() => fake.prompts.arbiter_world_report);
        check('report injected in-chat at depth 0 as system', inj && inj.value.includes('[WORLD ENGINE') && inj.position === 1 && inj.depth === 0 && inj.role === 0);
        check('report has the outcome but no dice', /forged letter/i.test(inj.value) && !/d20|DC \d/.test(inj.value));
        const rec = await ev(() => fake.chat[1].extra.arbiter);
        check('turn record stored on the user message', rec?.record?.turn === 1 && rec.record.ops.length > 0 && rec.parsed.actions.length === 3,
            rec.record.results.map(r => `${r.label}: ${r.status}`).join(' | '));

        // The reply arrives; the checker rejects it; Arbiter auto-swipes; the second draft passes; details are ingested.
        await ev(ingest => {
            const countQs = p => (p[p.length - 1].content.match(/^\d+\. /gm) || []).length;
            fake.helperReplies.push(p => JSON.stringify({ answers: Array.from({ length: countQs(p) }, (_, i) => (i === 0 ? 'yes' : 'no')) }));
            fake.helperReplies.push(p => JSON.stringify({ answers: Array.from({ length: countQs(p) }, () => 'no') }));
            fake.helperReplies.push(ingest);
            fake.onSwipeRight = async () => {
                // What SillyTavern does for a swipe on the last reply: the reply is left out of the prompt,
                // the interceptor runs with type "swipe", a new swipe replaces the text, then events fire.
                const id = fake.chat.length - 1;
                const msg = fake.chat[id];
                await window.arbiterInterceptor(fake.chat.slice(0, -1).map(m => ({ ...m })), 8000, () => {}, 'swipe');
                fake.reportOnSwipe = fake.prompts.arbiter_world_report.value;
                msg.mes = 'CORRECTED NARRATION. The guard weighs the letter.';
                msg.swipes.push(msg.mes);
                msg.swipe_id = 1;
                await fake.eventSource.emit('message_swiped', id);
                await fake.eventSource.emit('message_received', id, 'swipe');
            };
            fake.chat.push({ name: 'The Keep Gate', is_user: false, mes: 'FIRST NARRATION. The guard takes the letter.', send_date: 't2', extra: {}, swipes: ['FIRST NARRATION. The guard takes the letter.'], swipe_id: 0 });
            return fake.eventSource.emit('message_received', 2, 'normal');
        }, INGEST);
        await waitFor(() => !!fake.chat[2].extra.arbiter_ai?.ingest && Arbiter.runtime.busy.size === 0, 'reply processing');
        await new Promise(r => setTimeout(r, 900)); // let the swipe handler's idle wait run
        const s = await ev(() => ({ swipes: fake.swipeCalls, report: fake.reportOnSwipe, ai: fake.chat[2].extra.arbiter_ai, calls: fake.helperCalls.length,
            firstQ: (fake.helperCalls[1][1].content.match(/\n1\. (.*)/) || [])[1] }));
        check('a broken rule triggers exactly one auto-swipe', s.swipes.length === 1 && s.swipes[0].source === 'auto_swipe');
        check('the retry report names the rejected rule', s.report?.includes('PREVIOUS DRAFT WAS REJECTED') && s.report.includes(s.firstQ), s.firstQ);
        check('the kept reply is checked again and passes (attempt 2)', s.ai.check.attempt === 2 && s.ai.check.violations.length === 0);
        check('helper calls: parse, check, check, ingest', s.calls === 4, `calls=${s.calls}`);
        check('ingest: scar accepted, gold ring flagged', s.ai.ingest.accepted.some(a => /scar/.test(a)) && s.ai.ingest.flagged.some(f => /gold ring/.test(f)),
            JSON.stringify({ accepted: s.ai.ingest.accepted, flagged: s.ai.ingest.flagged }));
        const w1 = await ev(() => Arbiter.world());
        check('world: turn 1, letter with the guard, scar noted, no ring', w1.turn === 1 && w1.entities.forged_letter.parent === 'guard'
            && w1.entities.guard.notes.some(n => /scar/.test(n)) && !Object.values(w1.entities).some(e => /gold ring/.test(e.name)));
        const panel = await ev(() => document.querySelector('#arbiter_state').innerText);
        check('panel shows the last turn and the passed re-check', /Last turn/.test(panel) && /checks passed \(attempt 2\)/.test(panel));

        // The reply's text no longer matches what was ingested (e.g. swiped to the other draft): its details drop out.
        await ev(() => { fake.chat[2].mes = 'FIRST NARRATION. The guard takes the letter.'; });
        check('a reply whose text changed no longer contributes details', !(await ev(() => Arbiter.world())).entities.guard.notes.some(n => /scar/.test(n)));
        await ev(() => { fake.chat[2].mes = 'CORRECTED NARRATION. The guard weighs the letter.'; });

        // Turn 2: the next report corrects the flagged ring.
        await ev(() => {
            fake.chat.push({ name: 'Wren', is_user: true, mes: 'I search the room for anything useful.', send_date: 't3', extra: {} });
            fake.helperReplies.push(JSON.stringify({ actions: [{ type: 'search' }] }));
        });
        await ev(() => window.arbiterInterceptor(fake.chat.map(m => ({ ...m })), 8000, () => {}, 'normal'));
        const r2 = await ev(() => ({ report: fake.prompts.arbiter_world_report.value, rec: fake.chat[3].extra.arbiter.record, parsePrompt: fake.helperCalls[fake.helperCalls.length - 1][1].content }));
        check('turn 2 report carries the continuity correction', r2.report.includes('CONTINUITY CORRECTIONS') && /gold ring/.test(r2.report));
        check('turn 2 resolved as a search; parser saw the kept narration', r2.rec.turn === 2 && r2.rec.results[0].type === 'search' && r2.parsePrompt.includes('CORRECTED NARRATION'));

        // Re-roll: same parse, new seed, no helper call.
        const before = await ev(() => ({ seed: fake.chat[3].extra.arbiter.seed, calls: fake.helperCalls.length }));
        await ev(() => fake.commands.find(c => c.name === 'arbiter-reroll').callback({}));
        const after = await ev(() => ({ seed: fake.chat[3].extra.arbiter.seed, salt: fake.chat[3].extra.arbiter.salt, calls: fake.helperCalls.length }));
        check('/arbiter-reroll: new seed, no new parse', after.seed !== before.seed && after.salt === 1 && after.calls === before.calls);

        // Editing the user message and regenerating re-parses it.
        await ev(() => {
            fake.chat[3].mes = 'I go back out to the castle road.';
            fake.helperReplies.push(JSON.stringify({ actions: [{ type: 'move', destination: 'road' }] }));
        });
        await ev(() => window.arbiterInterceptor(fake.chat.map(m => ({ ...m })), 8000, () => {}, 'regenerate'));
        const r3 = await ev(() => fake.chat[3].extra.arbiter.record);
        check('an edited message is re-parsed and re-resolved', r3.results[0].type === 'move');

        // A new AI turn with no new player message: scene only, nothing decided, no parse.
        const callsBefore = await ev(() => fake.helperCalls.length);
        await ev(() => { fake.chat.push({ name: 'The Keep Gate', is_user: false, mes: 'Some narration.', send_date: 't4', extra: {}, swipes: ['Some narration.'], swipe_id: 0 }); });
        await ev(() => window.arbiterInterceptor(fake.chat.map(m => ({ ...m })), 8000, () => {}, 'normal'));
        const scene = await ev(() => fake.prompts.arbiter_world_report.value);
        check('continue-without-input injects only the scene', scene.includes('SCENE NOW') && !scene.includes('ACTUALLY HAPPENED') && (await ev(() => fake.helperCalls.length)) === callsBefore);

        // Manual correction stored on the last message, then deleting messages rolls everything back.
        await ev(() => fake.commands.find(c => c.name === 'arbiter-move').callback({ who: 'steward', to: 'gatehouse' }));
        check('/arbiter-move applies a manual fix', (await ev(() => Arbiter.world())).entities.steward.parent === 'gatehouse');
        await ev(() => { fake.chat.splice(1); });
        check('deleting every turn returns the exact starting world', (await ev(() => JSON.stringify(Arbiter.world()))) === w0);

        // Quiet/impersonate generations are left alone; a chat without a scenario is untouched.
        await ev(() => { fake.prompts.arbiter_world_report = { value: 'stale' }; return window.arbiterInterceptor([], 8000, () => {}, 'quiet'); });
        check('quiet generations get no report', (await ev(() => fake.prompts.arbiter_world_report.value)) === '');

        // --- 0.4 ---
        // Facts panel: toggle, delete, restore.
        const fact = () => ev(() => { const w = Arbiter.world(); return { f: w.facts.relic_in_strongbox, retired: Object.keys(w.retired || {}), guard: w.entities.guard.beliefs.filter(b => b.fact === 'relic_in_strongbox').length }; });
        check('facts panel lists the facts with who knows them', await ev(() => { const d = document.querySelector('#arbiter_facts'); return !!d && /Facts \(3\)/.test(d.textContent) && /known to/.test(d.textContent); }));
        await ev(() => { document.querySelector('#arbiter_facts').open = true; });
        await ev(() => document.querySelector('[data-arbiter-fact="relic_in_strongbox"][data-act="toggle"]').click());
        await waitFor(() => Arbiter.world().facts.relic_in_strongbox?.truth === false, 'fact toggle');
        check('toggling a fact makes it false and keeps the list open', await ev(() => document.querySelector('#arbiter_facts').open && document.querySelector('[data-arbiter-fact="relic_in_strongbox"][data-act="toggle"]').textContent === 'false'));
        await ev(() => document.querySelector('[data-arbiter-fact="relic_in_strongbox"][data-act="delete"]').click());
        await waitFor(() => !Arbiter.world().facts.relic_in_strongbox, 'fact delete');
        const gone = await fact();
        check('deleting a fact removes it from the world and from what people know', !gone.f && gone.guard === 0 && gone.retired.includes('relic_in_strongbox'));
        await ev(() => document.querySelector('[data-arbiter-fact="relic_in_strongbox"][data-act="restore"]').click());
        await waitFor(() => !!Arbiter.world().facts.relic_in_strongbox, 'fact restore');
        const back = await fact();
        check('restoring brings it back (still marked false)', back.f.truth === false && back.guard === 1);

        // Plain talk: nothing at stake, so no checker call. Parse + ingest only.
        await ev(() => { fake.chat.splice(1); fake.helperReplies.length = 0; fake.extensionSettings.arbiter.quickParse = true; fake.chatMetadata.arbiter.scenario.facts = {}; fake.chatMetadata.arbiter.factEdits = {}; });
        await ev(() => {
            fake.chat.push({ name: 'Wren', is_user: true, mes: 'Cold night, isn\'t it?', send_date: 't5', extra: {} });
            fake.helperReplies.push(JSON.stringify({ actions: [{ type: 'say', target: 'guard', speech: 'Cold night, isn\'t it?', intent: 'chat' }] }));
        });
        await ev(() => window.arbiterInterceptor(fake.chat.map(m => ({ ...m })), 8000, () => {}, 'normal'));
        const callsB4 = await ev(() => fake.helperCalls.length);
        await ev(() => {
            fake.chat.push({ name: 'The Keep Gate', is_user: false, mes: 'The guard grunts. "Colder inside."', send_date: 't6', extra: {}, swipes: ['x'], swipe_id: 0 });
            fake.helperReplies.push(() => new Promise(r => setTimeout(() => r(JSON.stringify({ details: [{ about: 'guard', detail: 'has a gruff voice' }] })), 700)));
            fake.eventSource.emit('message_received', 2, 'normal'); // not awaited: the reading is in flight
        });
        await page.waitForTimeout(150);
        // The player sends the next message while that reply is still being read.
        await ev(() => {
            fake.chat.push({ name: 'Wren', is_user: true, mes: 'I wait.', send_date: 't7', extra: {} });
            return window.arbiterInterceptor(fake.chat.map(m => ({ ...m })), 8000, () => {}, 'normal');
        });
        const aft = await ev(() => ({ calls: fake.helperCalls.length, ai: fake.chat[2].extra.arbiter_ai, notes: Arbiter.world().entities.guard.notes, rec: !!fake.chat[3].extra.arbiter }));
        check('plain talk costs no checker call', aft.calls === callsB4 + 1 && !aft.ai?.check, `calls +${aft.calls - callsB4}`);
        check('the next turn waits for the previous reply to be read', aft.rec && (aft.notes || []).includes('has a gruff voice') && !!aft.ai?.ingest);

        // A second AI message in a row is read against the world after the first, with nothing to check.
        await ev(() => {
            fake.chat.push({ name: 'The Keep Gate', is_user: false, mes: 'Nothing stirs.', send_date: 't8', extra: {}, swipes: ['x'], swipe_id: 0 });
            fake.helperReplies.push(JSON.stringify({ details: [{ about: 'guard', detail: 'keeps glancing at the bell rope' }] }));
            return fake.eventSource.emit('message_received', 4, 'normal');
        });
        await waitFor(() => !!fake.chat[4].extra.arbiter_ai?.ingest, 'first reply read');
        await ev(() => {
            fake.chat.push({ name: 'The Keep Gate', is_user: false, mes: 'An owl calls.', send_date: 't9', extra: {}, swipes: ['x'], swipe_id: 0 });
            fake.helperReplies.push(JSON.stringify({ details: [{ about: 'guard', detail: 'keeps glancing at the bell rope' }, { about: 'guard', detail: 'flinches at the owl' }] }));
            return fake.eventSource.emit('message_received', 5, 'continue');
        });
        await waitFor(() => !!fake.chat[5].extra.arbiter_ai?.ingest, 'second reply read');
        const second = await ev(() => ({ acc: fake.chat[5].extra.arbiter_ai.ingest.accepted, notes: Arbiter.world().entities.guard.notes }));
        check('a second reply builds on the first (no duplicate detail)', second.acc.length === 1 && second.notes.filter(n => /bell rope/.test(n)).length === 1, JSON.stringify(second));

        // The Activity log says what happened at every step, including what was left out and why.
        await ev(() => {
            fake.chat.push({ name: 'The Keep Gate', is_user: false, mes: 'The wind drops.', send_date: 't10', extra: {}, swipes: ['x'], swipe_id: 0 });
            fake.helperReplies.push(JSON.stringify({ details: [{ about: 'the dragon', detail: 'is green' }, { about: 'guard', detail: 'flinches at the owl' }] }));
            return fake.eventSource.emit('message_received', 6, 'continue');
        });
        await waitFor(() => !!fake.chat[6].extra.arbiter_ai?.ingest, 'third reply read');
        const logText = await ev(() => Arbiter.runtime.log.join('\n'));
        if (process.env.SHOW_LOG) console.log(logText);
        const wants = [/── Your message: "Cold night/, /Parser call: \d/, /Read as: type=say/, /Report sent to the narrator/, /Check: skipped, no rule was at stake/,
            /Reader call: \d/, /Reader reported: details: 2/, /＋ learned: The Gate Guard: has a gruff voice/, /– left out: detail "is green": nothing in the world matches "the dragon"/,
            /– left out: detail "flinches at the owl": the Gate Guard already has this note/, /Parser: read locally/];
        const missing = wants.filter(re => !re.test(logText)).map(String);
        check('activity log is step by step, with reasons for what was left out', missing.length === 0, missing.join(' ') || undefined);
        check('the panel shows the log and the left-out lines', await ev(() => /Activity \(\d+ lines\)/.test(document.querySelector('#arbiter_log summary').textContent) && /left out: detail "is green"/.test(document.querySelector('#arbiter_state').textContent)));

        // A thinking model that returns nothing: asked again with more room, and the extra room is kept.
        await ev(() => {
            fake.helperReplies.length = 0;
            fake.chat.push({ name: 'Wren', is_user: true, mes: 'I ask the guard about the bell.', send_date: 't11', extra: {} });
            fake.helperReplies.push('', JSON.stringify({ actions: [{ type: 'say', target: 'guard', speech: 'What is the bell for?', intent: 'ask' }] }));
        });
        const lenses = await ev(() => { fake.lengths = []; const g = SillyTavern.getContext; const orig = g().generateRaw;
            window.SillyTavern.getContext = () => { const x = g(); x.generateRaw = a => { fake.lengths.push(a.responseLength); return orig(a); }; return x; }; return true; });
        await ev(() => window.arbiterInterceptor(fake.chat.map(m => ({ ...m })), 8000, () => {}, 'normal'));
        const boost = await ev(() => ({ lengths: fake.lengths, extra: fake.extensionSettings.arbiter.helperExtraTokens, type: fake.chat[7].extra.arbiter.record.results[0].type, log: Arbiter.runtime.log.join('\n') }));
        check('an empty helper answer is retried with more room, and the room is kept', boost.lengths[0] === 700 && boost.lengths[1] === 2700 && boost.extra === 2000 && boost.type === 'say' && /EMPTY/.test(boost.log), JSON.stringify(boost.lengths));
        await ev(() => { fake.extensionSettings.arbiter.helperExtraTokens = 0; fake.chat.splice(7); });

        // An open world whose opening could not be read is read before the first turn instead.
        await ev(() => { fake.chat.splice(1); fake.helperReplies.length = 0; fake.helperReplies.push('', '', ''); });
        await ev(() => $('#arbiter_open_world').trigger('click'));
        await waitFor(() => fake.chatMetadata.arbiter?.scenario?.growth === 'open' && fake.chatMetadata.arbiter.seedTries === 1, 'failed seed');
        await ev(() => {
            fake.extensionSettings.arbiter.helperExtraTokens = 0;
            fake.chat.push({ name: 'Wren', is_user: true, mes: 'I wait.', send_date: 't12', extra: {} });
            fake.helperReplies.push(JSON.stringify({ scene: { place: 'the gatehouse' }, new_people: [{ name: 'Old Tam', where: 'here' }] }));
            return window.arbiterInterceptor(fake.chat.map(m => ({ ...m })), 8000, () => {}, 'normal');
        });
        const seeded = await ev(() => ({ ok: fake.chatMetadata.arbiter.seeded, tam: Object.values(Arbiter.world().entities).some(e => e.name === 'Old Tam'), on: !!fake.chat[0].extra.arbiter_manual?.length }));
        check('a failed opening read is retried before the first turn', seeded.ok === true && seeded.tam && seeded.on, JSON.stringify(seeded));
        await ev(() => { fake.extensionSettings.arbiter.helperExtraTokens = 0; });

        // Starting over erases what was recorded on the messages.
        await ev(() => { fake.chatMetadata.arbiter.factEdits = { dukes_son: { deleted: true } }; });
        await ev(() => $('#arbiter_load_demo').trigger('click'));
        await waitFor(() => !fake.chat.some(m => m.extra?.arbiter || m.extra?.arbiter_ai), 'reset');
        check('starting over gives the exact starting world', (await ev(() => JSON.stringify(Arbiter.world()))) === w0);

        // Old saved settings move to the new defaults once.
        check('new defaults in place', await ev(() => { const s = fake.extensionSettings.arbiter; return s.ingestPolicy === 'fair' && s.agencyMode === 'warn' && s.settingsVersion === 2; }));
    } catch (err) {
        check('run completed', false, err.stack);
    } finally {
        if (problems.length) console.log('Console:\n' + problems.join('\n'));
        await browser.close();
        server.close();
        const failed = results.filter(r => !r).length;
        console.log(`\n${results.length - failed}/${results.length} checks passed`);
        process.exit(failed ? 1 : 0);
    }
});
