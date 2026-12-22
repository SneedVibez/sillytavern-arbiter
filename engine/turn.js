// One turn: arrivals -> the player's attempted actions -> NPC reactions -> storylets.
// Returns the new state and a record. The record holds everything the narrator, the checker
// and the panel need, plus `ops`: the state changes, which is what gets stored and replayed.

import { clone } from './util.js';
import { makeRng } from './rng.js';
import { diffState } from './diff.js';
import { resolveAction, socialBonuses } from './actions.js';
import { processPending, runReactions } from './npc.js';
import { runStorylets } from './story.js';
import { addBelief, nameOf, peopleAt, placeOf, theName } from './world.js';

function witnessText(state, r, act) {
    const actor = nameOf(state, r.actor);
    if (r.type === 'say') {
        const speech = act?.speech ? `: "${String(act.speech).slice(0, 160)}"` : ' something';
        const to = act?.target ? ` to ${nameOf(state, act.target)}` : '';
        return `${actor} said${to}${speech}`;
    }
    if (r.free) return `${actor}: ${r.label}`;
    return r.outcome.join(' ');
}

function recordWitnesses(ctx, r, act) {
    if (r.status === 'impossible') return [];
    const { state } = ctx;
    const text = witnessText(state, r, act);
    const seen = new Set();
    (r.places || []).forEach((place, i) => {
        // People further along a route only see the arrival, not what happened before it.
        const seenText = i === 0 || r.type !== 'move' ? text : `${nameOf(state, r.actor)} arrives in ${theName(state, place)}.`;
        for (const id of peopleAt(state, place)) {
            if (id === r.actor || (r.hiddenFrom || []).includes(id) || seen.has(id)) continue;
            seen.add(id);
            if (id !== state.player) addBelief(state, id, { src: 'saw', text: seenText });
        }
    });
    return [...seen];
}

function slim(r) {
    const { type, actor, label, status, reason, rolls, outcome, limits, checks, places, free, intent, created, open, decides } = r;
    return { type, actor, label, status, reason, rolls, outcome, limits, checks, places, free, intent, created, open, decides };
}

/**
 * @param {object} prevState state before the turn (not modified)
 * @param {{actions: object[], ooc?: boolean}} parsed normalised parser output (see parse.js)
 * @param {{seed?: string, rng?: object, narration?: string}} [opts]
 * @returns {{state: object, record: object}}
 */
export function resolveTurn(prevState, parsed, { seed = 'arbiter', rng = null, narration = '' } = {}) {
    const state = clone(prevState);
    const actions = Array.isArray(parsed?.actions) ? parsed.actions : [];
    const ooc = !!parsed?.ooc;

    if (ooc) {
        // Out-of-character messages change nothing in the world.
        const record = { v: 1, turn: state.turn, seed, ooc: true, actions: [], results: [], arrivals: [], reactions: [], storylets: [], witnesses: [], place: placeOf(state, state.player), ops: [] };
        return { state, record };
    }

    state.turn += 1;
    // narration: the last reply, so things it just mentioned can be acted on before ingest has caught up.
    const ctx = { state, rng: rng || makeRng(seed), stimuli: {}, bonus: {}, tension: 0, narration: String(narration || '').slice(-3000) };
    const startPlace = placeOf(state, state.player);
    const witnesses = new Set(peopleAt(state, startPlace));

    const arrivals = processPending(ctx);
    ctx.bonus = socialBonuses(state, actions);

    const results = [];
    for (const act of actions) {
        const r = resolveAction(ctx, act);
        results.push(slim(r));
        for (const id of recordWitnesses(ctx, r, act)) witnesses.add(id);
    }

    const reactions = runReactions(ctx);
    for (const re of reactions) {
        for (const place of re.places || []) {
            for (const id of peopleAt(state, place)) {
                if (id !== re.npc && id !== state.player) addBelief(state, id, { src: 'saw', text: re.text });
            }
        }
    }

    // Director: tension rises with conflict and cools off otherwise.
    const q = state.qualities;
    if (ctx.tension > 0) {
        q.tension = Math.min(100, (q.tension || 0) + ctx.tension);
        state.quiet = 0;
    } else {
        q.tension = Math.max(0, (q.tension || 0) - 5);
        state.quiet = (state.quiet || 0) + 1;
    }

    const storylets = runStorylets(state);
    for (const id of peopleAt(state, placeOf(state, state.player))) witnesses.add(id);

    const record = {
        v: 1,
        turn: state.turn,
        seed,
        ooc: false,
        actions,
        results,
        arrivals,
        reactions,
        storylets,
        witnesses: [...witnesses],
        startPlace,
        place: placeOf(state, state.player),
        ops: diffState(prevState, state),
    };
    return { state, record };
}
