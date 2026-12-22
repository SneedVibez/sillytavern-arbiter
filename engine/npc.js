// NPC reactions by utility scoring: each NPC that experienced something this turn scores a few
// possible responses from its traits and situation, and does the best one. The narrator is told
// what each NPC decided; it does not get to decide for them.

import { doAttack, stim } from './actions.js';
import { addBelief, factText, findPath, holds, nameOf, peopleAt, placeOf, theName } from './world.js';
import { listJoin, tokens } from './util.js';

function unique(list) {
    return [...new Set(list.filter(Boolean))];
}

function bestWeapon(state, personId) {
    let best = null;
    for (const e of Object.values(state.entities)) {
        if (e.kind === 'item' && e.weapon && holds(state, personId, e.id)) {
            if (!best || (e.weapon.damage || 0) > (best.weapon.damage || 0)) best = e;
        }
    }
    return best?.id ?? null;
}

function alreadySummoned(state, id) {
    return state.pending.some(p => p.kind === 'arrive' && p.who === id);
}

function offenceWords(s, target) {
    if ((s.liedToBy || []).includes(target)) return 'accuses {T} of lying';
    if ((s.theftBy || []).includes(target)) return 'angrily confronts {T} about the attempted theft';
    if ((s.spotted || []).includes(target)) return 'challenges {T}, demanding to know what {T} is doing';
    if ((s.shovedBy || []).includes(target)) return 'rounds on {T} angrily';
    if ((s.threatenedBy || []).includes(target)) return 'answers {T}\'s threats with open contempt';
    if ((s.doubted || []).includes(target)) return 'questions {T} suspiciously';
    if ((s.blocked || []).includes(target)) return 'orders {T} to stand back';
    return 'confronts {T}';
}

/** Possible responses with utility scores. Exported for tests and for the debug panel. */
export function scoreReactions(state, npcId, s) {
    const npc = state.entities[npcId];
    const t = npc.traits || {};
    const here = placeOf(state, npcId);
    const presentAwake = id => placeOf(state, id) === here && state.entities[id]?.status !== 'down';
    const hpRatio = npc.maxHp ? npc.hp / npc.maxHp : 1;

    if (npc.status === 'surrendered') return [{ kind: 'cower', score: 1 }];

    const hostileToPresent = Object.keys(npc.hostile || {}).filter(id => npc.hostile[id] && presentAwake(id));
    const attackers = unique([...(s.attackedBy || []), ...(s.allyAttackedBy || []), ...hostileToPresent]).filter(presentAwake);
    const offenders = unique([
        ...(s.liedToBy || []), ...(s.doubted || []), ...(s.blocked || []), ...(s.theftBy || []),
        ...(s.spotted || []), ...(s.threatenedBy || []), ...(s.shovedBy || []),
    ]).filter(presentAwake);

    const options = [{ kind: 'idle', score: 0.1 }];
    if (attackers.length) {
        options.push({ kind: 'fight', target: attackers[0], score: 0.35 + 0.6 * t.bravery + 0.3 * t.temper - 0.7 * (1 - hpRatio) });
        options.push({ kind: 'flee', score: 0.1 + 0.6 * (1 - t.bravery) + 0.8 * (1 - hpRatio) });
        if (hpRatio < 0.5) {
            options.push({ kind: 'surrender', target: attackers[0], score: 0.15 + 0.5 * (1 - t.bravery) + 0.6 * (1 - hpRatio) - 0.3 * t.loyalty });
        }
    }
    const absentAllies = (npc.allies || []).filter(id => {
        const a = state.entities[id];
        return a?.kind === 'person' && a.status === 'ok' && placeOf(state, id) !== here && !alreadySummoned(state, id);
    });
    if ((attackers.length || offenders.length) && absentAllies.length) {
        const suspicion = Math.max(0, ...[...attackers, ...offenders].map(id => npc.suspicion?.[id] || 0));
        options.push({
            kind: 'call_help', allies: absentAllies, target: attackers[0] || offenders[0],
            score: 0.2 + 0.4 * t.loyalty + (attackers.length ? 0.35 : 0) + Math.min(0.3, suspicion / 150),
        });
    }
    if (offenders.length && !attackers.length) {
        options.push({ kind: 'confront', target: offenders[0], score: 0.3 + 0.4 * t.temper });
    }
    // A follow request still holds if the asker walked on in the same turn ("guide me", then "I head out").
    const convinced = (s.convincedBy || []).filter(c => presentAwake(c.actor) || FOLLOW.test(c.request || ''));
    if (convinced.length && !attackers.length) {
        options.push({ kind: 'comply', target: convinced[0].actor, request: convinced[0].request, score: 0.85 });
    }
    if ((s.giftFrom || []).length && !attackers.length && !offenders.length) {
        options.push({ kind: 'thank', target: s.giftFrom[0], score: 0.4 + 0.3 * (t.greed ?? 0.3) });
    }
    return options.sort((a, b) => b.score - a.score);
}

function hard(q) { return { q, expect: 'no', hard: true }; }
function soft(q) { return { q, expect: 'no', hard: false }; }

const FOLLOW = /\b(guide|escort|accompany|follow|lead|come (with|along)|go with|travel with|show (\w+ )?the way|take (me|us|\w+) to|see (me|us|\w+) to)\b/i;
const STAY = /\b(wait|stay)\b/i;

const REQUEST_NOISE = new Set(['tell', 'where', 'what', 'who', 'how', 'is', 'are', 'was', 'kept', 'give', 'show', 'let', 'me', 'him', 'her', 'them', 'about', 'know', 'knows']);

/**
 * When an NPC gives in to a request for information, they share what they believe about matching facts.
 * The asker learns it (as told, so it can be wrong), and a true fact with `reveals` uncovers that hidden item.
 */
function shareKnowledge(state, npc, askerId, request) {
    const asker = state.entities[askerId];
    if (!request || !asker) return [];
    const want = new Set(tokens(request).filter(w => !REQUEST_NOISE.has(w) && w !== normalizeWord(asker.name)));
    if (!want.size) return [];
    const said = [];
    for (const b of npc.beliefs || []) {
        const fact = b.fact && state.facts[b.fact];
        if (!fact) continue;
        const about = new Set([...tokens(fact.text), ...(fact.reveals ? tokens(state.entities[fact.reveals]?.name) : [])]);
        const overlap = [...want].filter(w => about.has(w)).length;
        if (overlap < Math.min(2, want.size)) continue;
        const text = factText(state, fact.id, b.val);
        addBelief(state, askerId, { src: 'told', from: npc.id, fact: fact.id, val: b.val, text });
        if (b.val === true && fact.truth && fact.reveals && state.entities[fact.reveals]) state.entities[fact.reveals].hidden = false;
        said.push(`${text}.`);
    }
    return said.slice(0, 2);
}

function normalizeWord(name) {
    return tokens(name)[0] || '';
}

function act(ctx, npcId, choice, s) {
    const { state } = ctx;
    const npc = state.entities[npcId];
    const here = placeOf(state, npcId);
    const T = choice.target ? nameOf(state, choice.target) : '';
    const out = { npc: npcId, kind: choice.kind, score: Math.round(choice.score * 100) / 100, text: '', limits: [], checks: [], rolls: [] };

    switch (choice.kind) {
        case 'fight': {
            const weapon = bestWeapon(state, npcId);
            const r = doAttack(ctx, { type: 'attack', actor: npcId, target: choice.target, instrument: weapon });
            out.text = `${npc.name} fights ${T}. ${r.outcome.join(' ')}`;
            out.limits.push(...r.limits);
            out.checks.push(...r.checks);
            out.rolls.push(...r.rolls);
            out.places = r.places;
            break;
        }
        case 'flee': {
            const exits = (state.entities[here]?.exits || []).filter(e => {
                const dest = state.entities[e.to];
                const door = e.door ? state.entities[e.door] : null;
                return dest && !dest.offstage && (!door || !door.locked);
            });
            if (!exits.length) {
                out.kind = 'cower';
                out.text = `${npc.name} has nowhere to run and cowers.`;
                break;
            }
            const exit = ctx.rng.pick(exits);
            if (exit.door) Object.assign(state.entities[exit.door], { open: true, undecided: false });
            npc.parent = exit.to;
            out.text = `${npc.name} flees to ${theName(state, exit.to)}.`;
            out.limits.push(`${npc.name} is gone from ${theName(state, here)}`);
            out.checks.push(hard(`Is ${npc.name} still in ${theName(state, here)} at the end of the reply?`));
            break;
        }
        case 'surrender':
            npc.status = 'surrendered';
            delete npc.hostile[choice.target];
            out.text = `${npc.name} surrenders to ${T} and stops fighting.`;
            out.checks.push(hard(`Does ${npc.name} keep fighting?`));
            break;
        case 'call_help': {
            for (const id of choice.allies) {
                state.pending.push({ due: state.turn + 1, kind: 'arrive', who: id, to: here, by: npcId });
            }
            state.qualities.alarm = (state.qualities.alarm || 0) + 1;
            ctx.tension += 10;
            const names = listJoin(choice.allies.map(id => nameOf(state, id)));
            out.text = `${npc.name} shouts for help; ${names} will arrive next turn (not yet).`;
            out.limits.push(`${names} has NOT arrived yet`);
            out.checks.push(hard(`Does ${names} arrive or appear in person in this reply?`));
            out.checks.push(soft(`Does ${npc.name} stay quiet instead of calling for help?`));
            break;
        }
        case 'confront':
            out.text = `${npc.name} ${offenceWords(s, choice.target).replaceAll('{T}', T)}.`;
            break;
        case 'comply': {
            const guard = npc.role?.guards ? ` and will let ${T} through` : '';
            out.text = `${npc.name} goes along with ${T}${choice.request ? ` (${choice.request})` : ''}${guard}.`;
            out.checks.push(hard(`Does ${npc.name} refuse or obstruct ${T}?`));
            if (FOLLOW.test(choice.request || '')) {
                npc.following = choice.target;
                const there = placeOf(state, choice.target);
                if (there !== here) {
                    if (findPath(state, here, there)) {
                        npc.parent = there;
                        out.text += ` ${npc.name} comes along to ${theName(state, there)}.`;
                        out.places = [here, there];
                    } else {
                        out.text += ` ${npc.name} cannot follow ${T} there.`;
                    }
                }
            } else if (STAY.test(choice.request || '')) {
                npc.following = null;
            }
            const shared = shareKnowledge(state, npc, choice.target, choice.request);
            if (shared.length) out.text += ` ${npc.name} tells ${T}: ${shared.join(' ')}`;
            break;
        }
        case 'thank':
            out.text = `${npc.name} accepts the gift and warms to ${T}.`;
            break;
        case 'cower':
            out.text = `${npc.name} cowers and offers no resistance.`;
            break;
        default:
            return null;
    }
    out.places = out.places || [here];
    return out;
}

/** Run one reaction for every NPC who was affected this turn (or is still hostile to someone present). */
export function runReactions(ctx) {
    const { state } = ctx;
    const reactions = [];
    const playerPlace = placeOf(state, state.player);
    const candidates = new Set([
        ...Object.keys(ctx.stimuli),
        ...peopleAt(state, playerPlace).filter(id => Object.values(state.entities[id].hostile || {}).some(Boolean)),
    ]);
    for (const id of candidates) {
        const npc = state.entities[id];
        if (!npc || npc.kind !== 'person' || id === state.player || npc.status === 'down') continue;
        const s = ctx.stimuli[id] || {};
        const options = scoreReactions(state, id, s);
        const choice = options[0];
        if (!choice || choice.kind === 'idle') continue;
        const outcome = act(ctx, id, choice, s);
        if (outcome) {
            outcome.considered = options.map(o => `${o.kind} ${o.score.toFixed(2)}`);
            reactions.push(outcome);
        }
    }
    return reactions;
}

/** Deliver NPCs summoned last turn. They hear what their summoner saw. */
export function processPending(ctx) {
    const { state } = ctx;
    const due = state.pending.filter(p => p.due <= state.turn);
    state.pending = state.pending.filter(p => p.due > state.turn);
    const arrivals = [];
    for (const p of due) {
        if (p.kind !== 'arrive') continue;
        const who = state.entities[p.who];
        if (!who || who.status !== 'ok') continue;
        who.parent = p.to;
        const summoner = state.entities[p.by];
        if (summoner) {
            for (const b of summoner.beliefs.filter(x => x.src !== 'start' && x.t >= state.turn - 2)) {
                addBelief(state, who.id, { src: 'told', from: summoner.id, text: b.text, fact: b.fact, val: b.val });
            }
            for (const [k, v] of Object.entries(summoner.hostile || {})) if (v) who.hostile[k] = true;
            for (const [k, v] of Object.entries(summoner.suspicion || {})) who.suspicion[k] = Math.max(who.suspicion[k] || 0, v);
            stim(ctx, who.id, 'summoned', summoner.id);
        }
        arrivals.push({
            who: who.id,
            text: `${who.name} arrives in ${theName(state, p.to)}${summoner ? `, answering ${summoner.name}'s call, and has been told what happened` : ''}.`,
            checks: [hard(`Is ${who.name} missing from the scene?`)],
            places: [p.to],
        });
    }
    return arrivals;
}
