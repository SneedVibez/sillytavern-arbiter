// What the narrator LLM gets (the report), and how its reply is checked afterwards.

import { extractJson, listJoin, midSentence } from './util.js';
import {
    beliefAbout, doorsAt, inventory, nameOf, peopleAt, placeOf, theName, visibleItemsAt, article,
} from './world.js';
import { blockingGuards } from './actions.js';

export function moodWords(state, npc, towardId) {
    const towardName = nameOf(state, towardId);
    if (npc.status === 'down') return 'unconscious';
    const parts = [];
    if (npc.status === 'surrendered') parts.push('has surrendered');
    if (npc.hostile?.[towardId]) parts.push(`hostile to ${towardName}`);
    else {
        const a = npc.attitude?.[towardId] || 0;
        if (a >= 40) parts.push(`friendly to ${towardName}`);
        else if (a >= 15) parts.push(`warm toward ${towardName}`);
        else if (a <= -40) parts.push(`angry with ${towardName}`);
        else if (a <= -15) parts.push(`cold toward ${towardName}`);
    }
    if ((npc.suspicion?.[towardId] || 0) >= 40) parts.push(`suspicious of ${towardName}`);
    if (npc.convinced?.[towardId]) parts.push(`convinced by ${towardName}`);
    if (npc.hp < npc.maxHp && npc.status !== 'down') parts.push(npc.hp / npc.maxHp < 0.4 ? 'badly wounded' : 'wounded');
    return parts.join(', ');
}

function notesOf(e, max = 3) {
    return (e.notes || []).slice(-max);
}

/** The scene as the player's character perceives it right now. */
export function describeScene(state) {
    const playerId = state.player;
    const player = state.entities[playerId];
    const here = placeOf(state, playerId);
    const place = state.entities[here];
    const lines = [];
    if (!place) return `${player?.name ?? 'The player'} is nowhere known.`;
    const notes = notesOf(place);
    lines.push(`SCENE NOW: ${place.name}${state.time ? ` (${state.time})` : ''}. ${place.desc}${notes.length ? ` Also: ${notes.join('; ')}.` : ''}`.trim());
    if (place.origin === 'grown' && !place.desc && !notes.length) {
        lines.push(`(${place.name} is new to the story: describe it, keeping to what has already been established.)`);
    }

    const people = peopleAt(state, here, { includeDown: true }).filter(id => id !== playerId).map(id => {
        const p = state.entities[id];
        const mood = moodWords(state, p, playerId);
        const desc = [p.desc, ...notesOf(p)].filter(Boolean).join('; ');
        return `${p.name}${mood ? ` [${mood}]` : ''}${desc ? ` (${desc})` : ''}`;
    });
    lines.push(`Present with ${player.name}: ${people.length ? people.join('; ') : 'no one'}.`);

    const items = visibleItemsAt(state, here).map(id => {
        const it = state.entities[id];
        const box = it.container ? ` (${it.container.open ? 'open' : 'closed'}${it.container.locked ? ', locked' : ''}${it.container.undecided ? ', not yet settled whether locked' : ''})` : '';
        return `${it.name}${box}`;
    });
    if (items.length) lines.push(`Visible here: ${items.join(', ')}.`);

    const exits = (place.exits || []).filter(e => !state.entities[e.to]?.offstage).map(e => {
        const dest = state.entities[e.to];
        const door = e.door ? state.entities[e.door] : null;
        const guards = blockingGuards(state, playerId, here, { door: e.door, to: e.to }).map(id => nameOf(state, id));
        const doorText = door ? ` through ${theName(state, door.id)} (${door.open ? 'open' : 'closed'}${door.locked ? ', locked' : ''}${door.undecided ? ', not yet settled whether locked' : ''})` : '';
        return `${dest?.name ?? e.to}${doorText}${guards.length ? `, guarded by ${listJoin(guards)}` : ''}`;
    });
    lines.push(`Ways out: ${exits.length ? exits.join('; ') : 'none'}.`);
    const doorsWithoutExit = doorsAt(state, here).filter(id => !(place.exits || []).some(e => e.door === id));
    if (doorsWithoutExit.length) lines.push(`Doors: ${doorsWithoutExit.map(id => nameOf(state, id)).join(', ')}.`);

    // What the narrator (or the helper) decided these are for. The player's character may not know.
    const noted = [
        ...peopleAt(state, here, { includeDown: true }).filter(id => id !== playerId),
        ...visibleItemsAt(state, here),
        ...doorsAt(state, here),
        ...inventory(state, playerId),
    ].map(id => state.entities[id]).filter(e => e?.purpose);
    if (noted.length) {
        lines.push(`STORY NOTES (settled earlier; for the narrator, not necessarily known to ${player.name}): ${noted.map(e => `${e.name[0].toUpperCase()}${e.name.slice(1)}: ${e.purpose}`).join(' | ')}.`);
    }

    const carried = inventory(state, playerId).map(id => state.entities[id].name);
    lines.push(`${player.name} carries: ${carried.length ? carried.join(', ') : 'nothing'}.`);
    if (player.hp < player.maxHp) lines.push(`${player.name} is ${player.status === 'down' ? 'unconscious' : player.hp / player.maxHp < 0.4 ? 'badly wounded' : 'wounded'}.`);
    return lines.join('\n');
}

const STATUS_WORDS = { success: 'SUCCEEDED', failure: 'FAILED', impossible: 'NOT POSSIBLE', partial: 'MIXED RESULT', undecided: 'UP TO YOU' };

/**
 * Build the text injected into the narrator's prompt for this turn.
 * @param {object} state the world after the turn
 * @param {object} record the turn record from resolveTurn
 * @param {{violations?: object[], corrections?: string[], maxKnowledge?: number}} [opts]
 */
export function buildReport(state, record, { violations = [], corrections = [], maxKnowledge = 6 } = {}) {
    const player = state.entities[state.player];
    const P = player?.name ?? 'The player';
    const out = [];
    out.push('[WORLD ENGINE — the outcome of this turn has already been decided by the game rules. Narrate it; do not change it.]');

    if (violations.length) {
        out.push('');
        out.push('YOUR PREVIOUS DRAFT WAS REJECTED because it contradicted the rules. In this version the answer to each of these must be NO:');
        for (const v of violations) out.push(`- ${v.q}`);
    }
    if (corrections.length) {
        out.push('');
        out.push('CONTINUITY CORRECTIONS (the last reply implied these, but they are not true in the world; quietly follow the world state):');
        for (const c of corrections) out.push(`- ${c}`);
    }

    if (record.startPlace && record.place && record.startPlace !== record.place) {
        out.push('');
        out.push(`This turn starts in ${theName(state, record.startPlace)} and ends in ${theName(state, record.place)}; the scene below is where ${P} ends up.`);
    }
    out.push('');
    out.push(describeScene(state));

    if (record.arrivals?.length) {
        out.push('');
        out.push('AT THE START OF THIS TURN:');
        for (const a of record.arrivals) out.push(`- ${a.text}`);
    }

    if (record.ooc) {
        out.push('');
        out.push(`${P}'s player wrote an out-of-character message; nothing happened in the world.`);
    } else if (record.results?.length) {
        out.push('');
        out.push(`WHAT ${P.toUpperCase()} TRIED, AND WHAT ACTUALLY HAPPENED:`);
        record.results.forEach((r, i) => {
            const status = r.free ? 'happens' : STATUS_WORDS[r.status] ?? r.status;
            out.push(`${i + 1}. ${r.label} → ${status}. ${r.free ? '' : r.outcome.join(' ')}`.trim());
        });
    } else {
        out.push('');
        out.push(`${P} did nothing the rules needed to resolve this turn.`);
    }

    if (record.reactions?.length) {
        out.push('');
        out.push('NPC REACTIONS (decided by the engine; show them happening):');
        for (const re of record.reactions) out.push(`- ${re.text}`);
    }

    if (record.storylets?.length) {
        out.push('');
        out.push('STORY EVENTS (weave these in now):');
        for (const s of record.storylets) out.push(`- ${s.directive}`);
    }

    const here = placeOf(state, state.player);
    const knowers = peopleAt(state, here).filter(id => id !== state.player);
    const knowledge = [];
    for (const id of knowers) {
        const p = state.entities[id];
        const start = p.beliefs.filter(b => b.src === 'start');
        const recent = p.beliefs.filter(b => b.src !== 'start').slice(-Math.max(2, maxKnowledge - start.length));
        const items = [...start, ...recent].map(b => b.text);
        if (items.length) knowledge.push(`- ${p.name}: ${items.join(' | ')}`);
    }
    if (knowledge.length) {
        out.push('');
        out.push('WHAT EACH CHARACTER KNOWS OR BELIEVES (they act only on this plus what they can see; beliefs may be wrong):');
        out.push(...knowledge);
    }

    const limits = [
        ...(record.results || []).flatMap(r => r.limits || []),
        ...(record.reactions || []).flatMap(r => r.limits || []),
    ];
    out.push('');
    out.push('RULES FOR THIS REPLY:');
    out.push('- Narrate exactly these outcomes, in your own style. Do not reverse, soften or add to them, and do not mention dice or rules.');
    for (const l of [...new Set(limits)]) out.push(`- ${l}.`);
    if ((record.results || []).some(r => r.status === 'undecided')) {
        out.push('- Where a result says UP TO YOU, decide it plainly in the reply (say clearly whether it is locked, what is inside), as a fair game master would: not to please anyone.');
    }
    out.push(`- Do not write ${P}'s dialogue, thoughts or new actions beyond what ${P}'s player wrote.`);
    out.push('- Stay in this moment; do not skip ahead in time.');
    return out.map(fixCaps).join('\n');
}

/** Capitalise sentence starts, so names like "the Gate Guard" read well at the start of a sentence. */
export function fixCaps(text) {
    return String(text)
        .replace(/(^|[.!?]\s+|^- |^\d+\. |\| )([a-z])/g, (m, p, c) => p + c.toUpperCase())
        // After a colon, only a name that starts with an article ("Present with Wren: the Gate Guard").
        // Ordinary text after a colon keeps its case ("...from the gate tower: the alarm has been raised").
        .replace(/(: )(the|a|an)( [A-Z])/g, (m, p, art, rest) => p + art[0].toUpperCase() + art.slice(1) + rest);
}


/**
 * Yes/no questions about the narrator's reply, each with the answer the world state requires.
 * Hard checks trigger a regeneration when broken; soft ones are only reported.
 */
export function buildChecks(state, record, { agency = true, secrets = true, maxSecretChecks = 2 } = {}) {
    if (record.ooc) return [];
    const P = nameOf(state, state.player);
    const list = [];
    for (const a of record.arrivals || []) list.push(...(a.checks || []));
    for (const r of record.results || []) list.push(...(r.checks || []));
    for (const re of record.reactions || []) list.push(...(re.checks || []));
    // agency: 'regenerate' (or true) breaks the reply, 'warn' only reports it, 'off' (or false) does not ask.
    if (agency && agency !== 'off') {
        list.push({ q: `Does the reply invent new dialogue, decisions or actions for ${P} that ${P}'s player did not write?`, expect: 'no', hard: agency !== 'warn', tag: 'agency' });
    }
    if (secrets) {
        let count = 0;
        const here = placeOf(state, state.player);
        for (const fact of Object.values(state.facts)) {
            if (!fact.secret || !fact.truth) continue;
            for (const id of peopleAt(state, here)) {
                if (id === state.player || count >= maxSecretChecks) continue;
                if (beliefAbout(state, id, fact.id) === undefined) {
                    list.push({ q: `Does ${nameOf(state, id)} reveal or act on knowing that ${midSentence(fact.text)}?`, expect: 'no', hard: true, tag: 'secret' });
                    count++;
                }
            }
        }
    }
    const seen = new Set();
    return list.filter(c => !seen.has(c.q) && seen.add(c.q)).map((c, i) => ({ ...c, id: i + 1 }));
}

export function buildCheckPrompt(state, record, { reply, playerText = '', checks }) {
    const P = nameOf(state, state.player);
    const cast = [...new Set([...(record.witnesses || []), ...peopleAt(state, placeOf(state, state.player))])]
        .filter(id => id !== state.player).map(id => nameOf(state, id));
    const system = [
        'You check a roleplay reply for continuity errors.',
        'For each question, answer "yes" or "no" about what the REPLY actually says happens.',
        'Answer "yes" only if the reply clearly shows it. If the reply does not mention it, answer "no".',
        'Respond with JSON only, exactly like {"answers": ["no", "yes"]}, one answer per question, in order.',
    ].join(' ');
    const user = [
        `CHARACTERS: ${P} (the player's character)${cast.length ? `, ${cast.join(', ')}` : ''}`,
        '',
        `WHAT ${P.toUpperCase()}'S PLAYER WROTE:`,
        `"""${playerText}"""`,
        '',
        'REPLY TO CHECK:',
        `"""${reply}"""`,
        '',
        'QUESTIONS:',
        ...checks.map((c, i) => `${i + 1}. ${c.q}`),
    ].join('\n');
    return { system, user };
}

function yesNo(value) {
    if (value === true) return 'yes';
    if (value === false) return 'no';
    const s = String(value ?? '').trim().toLowerCase();
    if (s.startsWith('y')) return 'yes';
    if (s.startsWith('n')) return 'no';
    return null;
}

export function parseCheckAnswers(text, count) {
    const json = extractJson(text);
    let answers = null;
    if (json) {
        if (Array.isArray(json.answers)) answers = json.answers;
        else {
            const keys = Object.keys(json).filter(k => /^\d+$/.test(k));
            if (keys.length) answers = keys.sort((a, b) => a - b).map(k => json[k]);
        }
    }
    if (!answers) {
        answers = [];
        const re = /(\d+)\s*[.):-]\s*(yes|no)\b/gi;
        let m;
        while ((m = re.exec(String(text ?? '')))) answers[Number(m[1]) - 1] = m[2];
        if (!answers.length) answers = String(text ?? '').match(/\b(yes|no)\b/gi) || [];
    }
    return Array.from({ length: count }, (_, i) => yesNo(answers[i]));
}

export function evaluateChecks(checks, answers) {
    const violations = [];
    const warnings = [];
    checks.forEach((c, i) => {
        const a = answers[i];
        if (a && a !== c.expect) (c.hard ? violations : warnings).push({ ...c, answer: a });
    });
    return { violations, warnings, answered: answers.filter(Boolean).length, total: checks.length };
}

/** One-line description of a world for panels: "Gatehouse · tension 25 · Wren carries: ..." */
export function summaryLine(state) {
    const here = placeOf(state, state.player);
    const carried = inventory(state, state.player).map(id => article(state.entities[id].name));
    return `${nameOf(state, here)} · turn ${state.turn} · tension ${state.qualities.tension ?? 0} · carrying ${carried.length ? listJoin(carried) : 'nothing'}`;
}
