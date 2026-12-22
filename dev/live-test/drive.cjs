// Drives a real SillyTavern (with the Arbiter extension installed) through three turns against the
// scripted mock model, and checks what reached the model, what was stored on the messages, and that
// swiping, reloading and deleting messages roll the world state back and forth correctly.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const BASE = process.env.ST_URL || 'http://127.0.0.1:8123/';
const CARD = process.env.CARD || path.join(__dirname, '../../examples/keep-gate-narrator.json');
const LOG = process.env.MOCK_LOG || path.join(require('os').tmpdir(), 'arbiter-mock-log.jsonl');
const OUT = process.env.ARBITER_LIVE_OUT || path.join(require('os').tmpdir(), 'arbiter-live-out');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
    results.push({ name, ok: !!ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}
const mockLog = () => fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitUntil(fn, what, timeout = 90000) {
    const start = Date.now();
    let last;
    while (Date.now() - start < timeout) {
        try {
            last = await fn();
            if (last) return last;
        } catch (err) { last = err.message; }
        await sleep(250);
    }
    throw new Error(`Timed out waiting for ${what} (last: ${JSON.stringify(last)?.slice(0, 300)})`);
}

function promptText(entry) {
    return entry.messages.map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
}

(async () => {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 }, deviceScaleFactor: 2 });
    const consoleLines = [];
    page.on('console', m => consoleLines.push(`[${m.type()}] ${m.text()}`));
    page.on('pageerror', e => consoleLines.push(`[pageerror] ${e.message}\n${e.stack}`));

    const st = (fn, arg) => page.evaluate(fn, arg);
    const world = () => st(() => window.Arbiter.world());
    const chat = () => st(() => SillyTavern.getContext().chat.map(m => ({ is_user: m.is_user, is_system: m.is_system, mes: m.mes, swipe_id: m.swipe_id, swipes: m.swipes, extra: m.extra })));
    const idle = () => st(() => document.body.dataset.generating !== 'true' && window.Arbiter.runtime.busy.size === 0);

    // SillyTavern ignores Enter while any popup is open; note and accept any popup that appears.
    async function closePopups(where) {
        for (let i = 0; i < 5; i++) {
            const open = await st(() => [...document.querySelectorAll('dialog.popup[open]')].map(d => d.innerText.trim().slice(0, 120)));
            if (!open.length) return;
            console.log(`      (popup ${where}: ${JSON.stringify(open)})`);
            await st(() => document.querySelector('dialog.popup[open] .popup-button-ok')?.click());
            await sleep(500);
        }
    }

    async function sendAndSettle(text, expectedCalls, label) {
        await closePopups(`before ${label}`);
        const before = mockLog().length;
        const chatLen = await st(() => SillyTavern.getContext().chat.length);
        await page.fill('#send_textarea', text);
        // SillyTavern ignores Enter while it is still busy (e.g. building the prompt preview after a chat opens),
        // leaving the text in the box. Press again until the message is in the chat.
        for (let attempt = 1; ; attempt++) {
            await page.press('#send_textarea', 'Enter');
            try {
                await waitUntil(() => st(n => SillyTavern.getContext().chat.length > n, chatLen), `${label}: message sent`, 10000);
                break;
            } catch (err) {
                const stillThere = await st(() => document.querySelector('#send_textarea').value.trim().length > 0);
                if (attempt >= 4 || !stillThere) throw err;
                console.log(`      (${label}: Enter was ignored, pressing again)`);
            }
        }
        await waitUntil(async () => mockLog().length >= before + expectedCalls && await idle(), `${label}: ${expectedCalls} model calls`);
        await sleep(1500); // let any trailing save finish
        await waitUntil(idle, `${label}: idle`);
        return mockLog().slice(before);
    }

    try {
        await page.goto(BASE, { waitUntil: 'domcontentloaded' });
        await waitUntil(() => st(() => !!(window.SillyTavern?.getContext && window.Arbiter && document.querySelector('#arbiter_settings'))), 'SillyTavern and Arbiter to load', 180000);
        check('extension loads and adds its settings panel', true);
        check('generate interceptor registered', await st(() => typeof globalThis.arbiterInterceptor === 'function'));

        // Connect to the mock model.
        if (await st(() => SillyTavern.getContext().onlineStatus === 'no_connection')) {
            await st(() => $('#api_button_openai').trigger('click'));
        }
        await waitUntil(() => st(() => SillyTavern.getContext().onlineStatus !== 'no_connection'), 'API connection');

        // Import the narrator card and open its chat.
        await page.setInputFiles('#character_import_file', CARD);
        const chid = await waitUntil(() => st(() => {
            const i = SillyTavern.getContext().characters.findIndex(c => c.name === 'The Keep Gate');
            return i >= 0 ? String(i) : null;
        }), 'character import');
        await closePopups('after import');
        await st(id => SillyTavern.getContext().selectCharacterById(id), chid);
        await waitUntil(() => st(() => SillyTavern.getContext().chat.length >= 1 && !!SillyTavern.getContext().getCurrentChatId()), 'chat to open');
        await sleep(1000);

        // Load the demo scenario into this chat.
        await st(() => $('#arbiter_load_demo').trigger('click'));
        await waitUntil(() => st(() => !!SillyTavern.getContext().chatMetadata?.arbiter?.scenario), 'scenario load');
        const w0 = await world();
        check('demo scenario loads; player starts at the gatehouse with the letter', w0.entities[w0.player].parent === 'gatehouse' && w0.entities.forged_letter.parent === w0.player, `player=${w0.player} name=${w0.entities[w0.player].name}`);
        const initialJson = JSON.stringify(w0);

        // ---------------- Turn 1: the forged letter. The mock checker rejects the first draft.
        const t1 = await sendAndSettle("I hand the guard the forged letter and tell him I'm the Duke's son, here on my father's business. Then I head into the keep.", 6, 'turn 1');
        const kinds1 = t1.map(e => e.kind);
        check('turn 1 call order: parse, narrate, check, re-narrate, check, ingest', JSON.stringify(kinds1) === JSON.stringify(['parser', 'narrator', 'checker', 'narrator', 'checker', 'ingest']), kinds1.join(','));
        const narr1 = t1.filter(e => e.kind === 'narrator');
        const p1 = narr1[0] ? promptText(narr1[0]) : '';
        check('report reached the narrator prompt', p1.includes('[WORLD ENGINE') && /WHAT .* TRIED, AND WHAT ACTUALLY HAPPENED/.test(p1));
        check('report covers the letter and the lie', /letter/i.test(p1) && /Duke's son/i.test(p1));
        check('no dice numbers in the narrator prompt', !/\bd20\b|\bDC \d+/.test(p1));
        check('first narrator prompt is not a retry', !p1.includes('PREVIOUS DRAFT WAS REJECTED'));
        const p1b = narr1[1] ? promptText(narr1[1]) : '';
        const firstCheck = t1.find(e => e.kind === 'checker');
        const q1 = firstCheck ? (promptText(firstCheck).match(/\n1\. (.*)/) || [])[1] : null;
        check('retry prompt says the draft was rejected and names the broken rule', p1b.includes('PREVIOUS DRAFT WAS REJECTED') && !!q1 && p1b.includes(q1), q1 || '(no question 1)');
        // (The card's own description also mentions [WORLD ENGINE], so count the report's header line.)
        const header = /\[WORLD ENGINE — the outcome of this turn/g;
        check('report is injected once per prompt, also after the retry', (p1.match(header) || []).length === 1 && (p1b.match(header) || []).length === 1);
        const checkPrompt = firstCheck ? promptText(firstCheck) : '';
        check('checker sees the reply it is checking', checkPrompt.includes('FIRST NARRATION'));

        let c1 = await chat();
        let reply1 = c1[c1.length - 1];
        const user1 = c1[c1.length - 2];
        check('auto-swipe produced a second swipe and kept it', reply1.swipes?.length === 2 && reply1.swipe_id === 1 && reply1.mes.startsWith('CORRECTED NARRATION'), `swipes=${reply1.swipes?.length} id=${reply1.swipe_id}`);
        check('user message carries the resolved turn', !!user1.extra?.arbiter?.record?.ops?.length && user1.extra.arbiter.record.turn === 1);
        const ai1 = reply1.extra?.arbiter_ai || {};
        check('reply check stored: attempt 2, no violations', ai1.check?.attempt === 2 && ai1.check.violations.length === 0, JSON.stringify(ai1.check));
        check('ingest stored: scar accepted, gold ring flagged', (ai1.ingest?.accepted || []).some(a => /scar/i.test(a)) && (ai1.ingest?.flagged || []).some(f => /gold ring/i.test(f)), JSON.stringify(ai1.ingest && { accepted: ai1.ingest.accepted, flagged: ai1.ingest.flagged }));
        let w1 = await world();
        const P = w1.player;
        check('world after turn 1: turn 1, letter with the guard, scar noted', w1.turn === 1 && w1.entities.forged_letter.parent === 'guard' && (w1.entities.guard.notes || []).some(n => /scar/i.test(n)));
        check('flagged gold ring is not in the world', !Object.values(w1.entities).some(e => /gold ring/i.test(e.name)));
        const outcome1 = user1.extra.arbiter.record.results.map(r => `${r.label}: ${r.status}`).join(' | ');
        console.log('      turn 1 outcome:', outcome1, '| player now at', w1.entities[P].parent);
        const panel1 = await page.locator('#arbiter_state').innerText();
        check('panel shows the turn and the retried check', /checks passed \(attempt 2\)/.test(panel1) && /Last turn/.test(panel1));

        // Swipe back to the rejected draft: its details were never ingested, so the scar disappears.
        await page.locator('#chat .mes.last_mes .swipe_left').click();
        await waitUntil(async () => (await chat()).slice(-1)[0].swipe_id === 0, 'swipe left');
        await sleep(1200);
        await waitUntil(idle, 'idle after swipe left');
        const wLeft = await world();
        check('swiping to the rejected draft drops what only the kept reply added', !(wLeft.entities.guard.notes || []).some(n => /scar/i.test(n)) && wLeft.turn === 1);
        const leftLog = mockLog().length;
        await page.locator('#chat .mes.last_mes .swipe_right').click();
        await waitUntil(async () => (await chat()).slice(-1)[0].swipe_id === 1, 'swipe right');
        await sleep(1200);
        await waitUntil(idle, 'idle after swipe right');
        const wRight = await world();
        check('swiping back restores it, without calling the model again', (wRight.entities.guard.notes || []).some(n => /scar/i.test(n)) && mockLog().length === leftLog);

        // Screenshot of the panel for the write-up.
        await st(() => { $('#extensions-settings-button .drawer-toggle').trigger('click'); });
        await sleep(600);
        await st(() => { const d = $('#arbiter_settings .inline-drawer-content'); if (!d.is(':visible')) $('#arbiter_settings .inline-drawer-toggle').trigger('click'); });
        await sleep(800);
        await page.locator('#arbiter_settings').screenshot({ path: path.join(OUT, 'panel-turn1.png') });
        await st(() => { $('#extensions-settings-button .drawer-toggle').trigger('click'); });
        await sleep(400);

        // ---------------- Turn 2: search. The checker passes; the report corrects the flagged ring.
        const t2 = await sendAndSettle('I look around the room carefully, searching for anything useful.', 4, 'turn 2');
        check('turn 2 call order: parse, narrate, check, ingest', JSON.stringify(t2.map(e => e.kind)) === JSON.stringify(['parser', 'narrator', 'checker', 'ingest']), t2.map(e => e.kind).join(','));
        const p2 = promptText(t2.find(e => e.kind === 'narrator'));
        check('turn 2 report corrects the gold ring the last reply invented', p2.includes('CONTINUITY CORRECTIONS') && /gold ring/i.test(p2));
        const parse2 = promptText(t2.find(e => e.kind === 'parser'));
        check('parser prompt gets the previous narration as context', parse2.includes('CORRECTED NARRATION'));
        check('parser prompt does not leak the hidden brass key', !/brass/i.test(parse2));
        const c2 = await chat();
        const rec2 = c2[c2.length - 2].extra?.arbiter?.record;
        check('turn 2 resolved as a search', rec2?.turn === 2 && rec2.results.some(r => /search/i.test(r.label)), rec2 && rec2.results.map(r => `${r.label}: ${r.status}`).join(' | '));
        const w2 = await world();
        check('scar detail is not duplicated by the second ingest', (w2.entities.guard.notes || []).filter(n => /scar/i.test(n)).length === 1);

        // Re-roll command keeps the parse and changes the seed.
        const seedBefore = rec2.seed;
        await st(() => SillyTavern.getContext().executeSlashCommandsWithOptions('/arbiter-reroll'));
        await waitUntil(async () => (await chat()).slice(-2)[0].extra?.arbiter?.salt === 1, 'reroll');
        const rr = (await chat()).slice(-2)[0].extra.arbiter;
        check('/arbiter-reroll changes the seed and reuses the parse', rr.seed !== seedBefore && rr.parsed.actions[0].type === 'search' && mockLog().filter(e => e.kind === 'parser').length === 2);

        // ---------------- Turn 3: out of character, recognised locally. No parser call, no rules, no checks, no ingest.
        const t3 = await sendAndSettle('(OOC: quick question, how long until dawn in this story?)', 1, 'turn 3');
        check('OOC turn: read locally, only the narrator is called', JSON.stringify(t3.map(e => e.kind)) === JSON.stringify(['narrator']), t3.map(e => e.kind).join(','));
        const w3 = await world();
        check('OOC turn does not advance the world', w3.turn === 2);

        // ---------------- Reload: the world is rebuilt from what the saved chat carries.
        const beforeReload = JSON.stringify(await world());
        const chatLen = (await chat()).length;
        await page.reload({ waitUntil: 'domcontentloaded' });
        // SillyTavern opens on its welcome screen after a reload; open the character's latest chat again.
        await waitUntil(() => st(() => !!(window.Arbiter && SillyTavern.getContext().characters.length)), 'SillyTavern after reload', 180000);
        await sleep(1000);
        await st(id => SillyTavern.getContext().selectCharacterById(id), chid);
        await waitUntil(() => st(n => !!window.Arbiter && SillyTavern.getContext().chat.length === n && !!SillyTavern.getContext().chatMetadata?.arbiter, chatLen), 'chat after reload', 180000);
        await sleep(1000);
        const afterReload = JSON.stringify(await world());
        check('after a page reload the rebuilt world is identical', afterReload === beforeReload);

        // ---------------- Delete messages: each deletion rolls the world back.
        const del = () => st(() => SillyTavern.getContext().deleteLastMessage());
        await del(); await del(); // OOC pair
        check('deleting the OOC turn changes nothing', (await world()).turn === 2);
        await del(); await del(); // turn 2 pair
        const wd2 = await world();
        check('deleting turn 2 rolls back to turn 1', wd2.turn === 1 && wd2.entities.forged_letter.parent === 'guard');
        await del(); await del(); // turn 1 pair
        const wd1 = await world();
        check('deleting turn 1 returns to the exact starting world', JSON.stringify(wd1) === initialJson, `turn=${wd1.turn} letter=${wd1.entities.forged_letter.parent}`);
    } catch (err) {
        check('run completed', false, err.stack || err.message);
        await page.screenshot({ path: path.join(OUT, 'failure.png') }).catch(() => {});
    } finally {
        fs.writeFileSync(path.join(OUT, 'console.log'), consoleLines.join('\n'));
        try { fs.writeFileSync(path.join(OUT, 'chat.json'), JSON.stringify(await chat(), null, 2)); } catch { /* page gone */ }
        fs.copyFileSync(LOG, path.join(OUT, 'mock-log.jsonl'));
        await browser.close();
        const failed = results.filter(r => !r.ok);
        console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
        const errors = consoleLines.filter(l => /\[pageerror\]|\[Arbiter\].*(fail|could not)/i.test(l));
        if (errors.length) console.log('Console problems:\n' + errors.join('\n'));
        process.exit(failed.length ? 1 : 0);
    }
})();
