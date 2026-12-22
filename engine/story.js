// Storylets (quality-based narrative): content cards that fire when their conditions hold.
// Replaces keyword-triggered lore with conditions over the actual world state.

import { beliefAbout, holderOf, placeOf } from './world.js';

function compare(a, op, b) {
    switch (op) {
        case '>': return a > b;
        case '>=': return a >= b;
        case '<': return a < b;
        case '<=': return a <= b;
        case '!=': return a !== b;
        case '=': case '==': default: return a === b;
    }
}

function lockable(state, id) {
    const e = state.entities[id];
    if (!e) return null;
    return e.kind === 'door' ? e : e.container;
}

/**
 * Conditions are small JSON objects, e.g.
 *   {"all": [{"holds": ["player", "relic"]}, {"at": ["player", "capital"]}, {"quality": ["reputation", "<", 0]}]}
 */
export function evalCondition(state, cond) {
    if (!cond) return true;
    if (Array.isArray(cond)) return cond.every(c => evalCondition(state, c));
    if (cond.all) return cond.all.every(c => evalCondition(state, c));
    if (cond.any) return cond.any.some(c => evalCondition(state, c));
    if (cond.not) return !evalCondition(state, cond.not);
    if (cond.at) return placeOf(state, cond.at[0]) === cond.at[1];
    if (cond.holds) return holderOf(state, cond.holds[1]) === cond.holds[0];
    if (cond.present) {
        const here = placeOf(state, state.player);
        return [].concat(cond.present).every(id => placeOf(state, id) === here && state.entities[id]?.status !== 'down');
    }
    if (cond.quality) return compare(state.qualities[cond.quality[0]] ?? 0, cond.quality[1], cond.quality[2]);
    if (cond.status) return (state.entities[cond.status[0]]?.status ?? null) === cond.status[1];
    if (cond.believes) return beliefAbout(state, cond.believes[0], cond.believes[1]) === (cond.believes[2] ?? true);
    if (cond.knows) {
        const fact = state.facts[cond.knows[1]];
        return !!fact && beliefAbout(state, cond.knows[0], fact.id) === fact.truth;
    }
    if (cond.turn) return compare(state.turn, cond.turn[0], cond.turn[1]);
    if (cond.quiet) return compare(state.quiet, cond.quiet[0], cond.quiet[1]);
    if (cond.fired) return state.fired.includes(cond.fired);
    if (cond.open) return !!lockable(state, cond.open)?.open;
    if (cond.locked) return !!lockable(state, cond.locked)?.locked;
    if (cond.found) return state.entities[cond.found]?.hidden === false;
    return false;
}

/** Effects: {"quality": ["alarm", "+", 1]}, {"move": ["steward", "gatehouse"]}, {"status": [...]}, {"open": id}, {"unlock": id}, {"reveal": id} */
export function applyEffects(state, effects) {
    for (const fx of effects || []) {
        if (fx.quality) {
            const [name, op, value] = fx.quality;
            const cur = state.qualities[name] ?? 0;
            state.qualities[name] = op === '+' ? cur + value : op === '-' ? cur - value : value;
        } else if (fx.move) {
            const [who, where] = fx.move;
            if (state.entities[who] && state.entities[where]) state.entities[who].parent = where;
        } else if (fx.status) {
            const [who, st] = fx.status;
            if (state.entities[who]) state.entities[who].status = st;
        } else if (fx.open || fx.close) {
            const l = lockable(state, fx.open || fx.close);
            if (l) l.open = !!fx.open;
        } else if (fx.unlock || fx.lock) {
            const l = lockable(state, fx.unlock || fx.lock);
            if (l) l.locked = !!fx.lock;
        } else if (fx.reveal) {
            if (state.entities[fx.reveal]) state.entities[fx.reveal].hidden = false;
        }
    }
}

/** Fire up to `limit` eligible storylets, highest priority first. */
export function runStorylets(state, limit = 2) {
    state.firedAt = state.firedAt || {};
    const eligible = (state.storylets || []).filter(s => {
        const last = state.firedAt[s.id];
        if (last !== undefined) {
            if (!s.repeat) return false;
            if (state.turn - last < s.repeat) return false;
        }
        return evalCondition(state, s.when);
    }).sort((a, b) => (b.priority || 0) - (a.priority || 0));
    const fired = [];
    for (const s of eligible.slice(0, limit)) {
        state.firedAt[s.id] = state.turn;
        if (!state.fired.includes(s.id)) state.fired.push(s.id);
        applyEffects(state, s.effects);
        fired.push({ id: s.id, directive: s.directive || '' });
    }
    return fired;
}
