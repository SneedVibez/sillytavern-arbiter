// Action schemas: each attempted action has preconditions, may be opposed (dice), and has effects.
// The engine, not the LLM, decides what happens. Each handler returns a result describing
// the outcome in plain sentences for the narrator, the hard limits it must respect,
// and yes/no questions a checker can ask about the narrator's reply.

import { capitalize, clamp, listJoin, midSentence, tokens } from './util.js';
import {
    addBelief, article, beliefAbout, closedContainersAround, findPath, holderOf, holds, isOpenGround, makeItem,
    makePerson, makePlace, nameOf, peopleAt, placeOf, resolveRef, theName, hiddenItemsAt,
    CONTAINER_WORDS, makeUndecidedContainer, meetPartner,
} from './world.js';

// "I leave", "I head out": no destination named, so the narrator chooses where the scene goes.
const VAGUE_PLACE = /^(away|out|outside|elsewhere|somewhere( else)?|off|onward|onwards|on|anywhere|leave|the exit|out of here)$/i;


export const ACTION_TYPES = ['move', 'take', 'drop', 'give', 'show', 'open', 'close', 'unlock', 'lock', 'attack', 'say', 'search', 'other'];
export const SAY_INTENTS = ['chat', 'inform', 'ask', 'deceive', 'persuade', 'intimidate'];

// ---------------------------------------------------------------------------------------------
// Dice

export function skillOf(person, skill) {
    return Number(person?.skills?.[skill] ?? 0) || 0;
}

function roll(ctx, person, skill, bonus = 0) {
    const die = ctx.rng.d(20);
    const mod = skillOf(person, skill) + bonus;
    return { who: person.id, skill, die, mod, total: die + mod };
}

/** Opposed roll: d20 + skill each. Ties go to the defender. */
export function contest(ctx, a, aSkill, b, bSkill, { aBonus = 0, bBonus = 0 } = {}) {
    const A = roll(ctx, a, aSkill, aBonus);
    const B = roll(ctx, b, bSkill, bBonus);
    return { win: A.total > B.total, margin: A.total - B.total, rolls: [A, B] };
}

/** Roll against a fixed difficulty. */
export function check(ctx, a, aSkill, dc, bonus = 0) {
    const A = roll(ctx, a, aSkill, bonus);
    return { win: A.total >= dc, margin: A.total - dc, rolls: [{ ...A, dc }] };
}

function degree(margin, success) {
    const m = Math.abs(margin);
    if (m <= 2) return 'narrowly';
    if (m >= 8) return success ? 'easily' : 'badly';
    return '';
}

function words(...parts) {
    return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------------------------
// Result helpers

function newResult(type, actor, label) {
    return {
        type, actor, label, status: 'success', reason: null,
        rolls: [], outcome: [], limits: [], checks: [], places: [], hiddenFrom: [],
    };
}

function impossible(r, reason, limits = [], checks = []) {
    r.status = 'impossible';
    r.reason = reason;
    r.outcome.push(reason);
    r.limits.push(...limits);
    r.checks.push(...checks);
    return r;
}

function fail(r, sentence, limits = [], checks = []) {
    r.status = 'failure';
    r.reason = r.reason || sentence;
    r.outcome.push(sentence);
    r.limits.push(...limits);
    r.checks.push(...checks);
    return r;
}

function hard(q) { return { q, expect: 'no', hard: true }; }
function soft(q) { return { q, expect: 'no', hard: false }; }

// ---------------------------------------------------------------------------------------------
// Undecided things: the narrator introduced them, nobody settled them. The engine does not invent
// the answer; it hands the question to the narrator at the moment it matters, and the reply is read
// back in (ingest) so the answer holds from then on.

const UP_TO_YOU = 'The engine will hold the story to whatever you decide. "Nothing special" is a perfectly good answer.';

function delegate(r, entityId, sentence) {
    r.status = 'undecided';
    r.decides = [...new Set([...(r.decides || []), entityId])];
    r.outcome.push(sentence);
    return r;
}

/** Did the last narration mention this thing? (All the words of its name appear in it.) */
function mentionedRecently(ctx, text) {
    const words = tokens(text);
    if (!words.length || !ctx.narration) return false;
    const said = new Set(tokens(ctx.narration));
    return words.every(w => said.has(w));
}

/** Record something an NPC experienced this turn; NPC reactions are chosen from these. */
export function stim(ctx, npcId, key, value) {
    if (!npcId || npcId === ctx.state.player) return;
    const s = (ctx.stimuli[npcId] ||= {});
    (s[key] ||= []).push(value);
}

function adjust(map, key, delta, min = -100, max = 100) {
    map[key] = clamp((map[key] || 0) + delta, min, max);
}

// ---------------------------------------------------------------------------------------------
// Guards

/** Guards in this place who would stop the actor from using this exit or door. */
export function blockingGuards(state, actorId, placeId, { door = null, to = null } = {}) {
    return peopleAt(state, placeId).filter(id => {
        if (id === actorId) return false;
        const p = state.entities[id];
        if (p.status !== 'ok') return false;
        const post = p.role?.guards;
        if (!post || !(post === door || post === to)) return false;
        if ((p.role?.allows || []).includes(actorId) || (p.allies || []).includes(actorId)) return false;
        if (p.convinced?.[actorId]) return false;
        return true;
    });
}

function blockedByGuard(ctx, r, actor, guardId, verbPhrase, targetName) {
    const { state } = ctx;
    const g = state.entities[guardId];
    adjust(g.suspicion, actor.id, 10, 0, 100);
    stim(ctx, guardId, 'blocked', actor.id);
    ctx.tension += 5;
    return fail(r,
        `${g.name} stops ${actor.name} ${verbPhrase}.`,
        [`${actor.name} does NOT get past ${g.name}`],
        [hard(`Does ${g.name} let ${actor.name} past, or does ${actor.name} get into ${targetName}?`)]);
}

// ---------------------------------------------------------------------------------------------
// Handlers

function doMove(ctx, act) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const stealthy = act.manner === 'stealthy';
    const forceful = act.manner === 'forceful';
    const start = placeOf(state, actor.id);
    const dest = state.entities[act.destination];
    const destName = dest ? theName(state, dest.id) : `"${act.destinationText || act.destination || 'somewhere'}"`;
    const r = newResult('move', actor.id, `${stealthy ? 'Sneak' : forceful ? 'Force a way' : 'Go'} to ${destName}`);
    r.places.push(start);

    if (!dest || dest.kind !== 'place') {
        // "I go over to the steward": go to wherever that person is.
        const who = act.destinationText ? resolveRef(state, act.destinationText, { kinds: ['person'], minScore: 0.75 }) : null;
        if (who && who !== actor.id && placeOf(state, who)) {
            if (placeOf(state, who) === start) {
                r.label = `Go over to ${nameOf(state, who)}`;
                r.free = true;
                r.outcome.push(`${actor.name} goes over to ${nameOf(state, who)}.`);
                return r;
            }
            return doMove(ctx, { ...act, destination: placeOf(state, who), destinationText: null });
        }
        if (state.growth !== 'closed' && !state.entities[start]?.offstage) {
            const text = String(act.destinationText || '').trim();
            if (!text || VAGUE_PLACE.test(text)) {
                // Nothing to rule on: the narrator decides where the scene goes, and the reply establishes it.
                r.label = `Leave ${theName(state, start)}`;
                r.open = 'leave';
                r.outcome.push(`${actor.name} sets off from ${theName(state, start)}. Where ${actor.name} ends up is the narrator's choice: name and describe the new place.`);
                return r;
            }
            const id = makePlace(state, { name: text, from: start });
            actor.parent = id;
            r.places.push(id);
            r.created = id;
            r.label = `Go to ${theName(state, id)}`;
            r.outcome.push(`${actor.name} goes to ${theName(state, id)}, somewhere new to the story: describe it.`);
            return r;
        }
        return impossible(r, `There is no known way to ${destName} from ${theName(state, start)}; ${actor.name} stays in ${theName(state, start)}.`,
            [`${actor.name} stays in ${theName(state, start)}`]);
    }
    if (dest.id === start) return impossible(r, `${actor.name} is already in ${destName}.`);
    const path = findPath(state, start, dest.id);
    if (!path) {
        return impossible(r, `${capitalize(destName)} cannot be reached from ${theName(state, start)}; ${actor.name} stays in ${theName(state, start)}.`,
            [`${actor.name} does NOT reach ${destName}`]);
    }

    let here = start;
    const seenBy = new Set();
    const unseenBy = new Set();
    for (const exit of path) {
        const nextName = theName(state, exit.to);
        const door = exit.door ? state.entities[exit.door] : null;
        const guards = blockingGuards(state, actor.id, here, { door: exit.door, to: exit.to });

        if (stealthy) {
            const observers = peopleAt(state, here).filter(id => id !== actor.id && !(state.entities[id].allies || []).includes(actor.id));
            for (const id of observers) {
                if (seenBy.has(id) || unseenBy.has(id)) continue;
                const c = contest(ctx, actor, 'stealth', state.entities[id], 'perception');
                r.rolls.push(...c.rolls);
                (c.win ? unseenBy : seenBy).add(id);
                if (!c.win) {
                    stim(ctx, id, 'spotted', actor.id);
                    adjust(state.entities[id].suspicion, actor.id, 25, 0, 100);
                    ctx.tension += 10;
                }
            }
            const spotter = guards.find(id => seenBy.has(id));
            if (spotter) {
                const g = state.entities[spotter];
                if (here !== start) r.outcome.push(`${actor.name} makes it as far as ${theName(state, here)}.`);
                stim(ctx, spotter, 'blocked', actor.id);
                return fail(r,
                    `${g.name} spots ${actor.name} trying to slip past and blocks the way to ${nextName}. ${actor.name} stays in ${theName(state, here)}.`,
                    [`${actor.name} does NOT slip past unseen`, `${actor.name} does NOT get into ${nextName}`],
                    [hard(`Does ${actor.name} slip past ${g.name} unnoticed or get into ${nextName}?`)]);
            }
        } else if (guards.length) {
            if (forceful) {
                const g = state.entities[guards[0]];
                const c = contest(ctx, actor, 'athletics', g, 'athletics');
                r.rolls.push(...c.rolls);
                g.hostile[actor.id] = true;
                adjust(g.attitude, actor.id, -40);
                stim(ctx, g.id, 'shovedBy', actor.id);
                ctx.tension += 10;
                if (!c.win) {
                    if (here !== start) r.outcome.push(`${actor.name} makes it as far as ${theName(state, here)}.`);
                    return fail(r,
                        `${words(`${actor.name} tries to shove past ${g.name} but is`, degree(c.margin, false), 'held back.')} ${actor.name} stays in ${theName(state, here)}.`,
                        [`${actor.name} does NOT get past ${g.name}`, `${actor.name} does NOT get into ${nextName}`],
                        [hard(`Does ${actor.name} get past ${g.name} or into ${nextName}?`)]);
                }
                r.outcome.push(words(`${actor.name}`, degree(c.margin, true), `shoves past ${g.name}.`));
            } else {
                if (here !== start) r.outcome.push(`${actor.name} makes it as far as ${theName(state, here)}.`);
                return blockedByGuard(ctx, r, actor, guards[0], `from going into ${nextName}; ${actor.name} stays in ${theName(state, here)}`, nextName);
            }
        }

        if (!stealthy && !guards.length) {
            // Guards who would have stopped the actor but were talked round, bribed or allowed.
            const waved = peopleAt(state, here).filter(id => {
                const p = state.entities[id];
                const post = p.role?.guards;
                return id !== actor.id && p.status === 'ok' && post && (post === exit.door || post === exit.to);
            });
            if (waved.length) r.outcome.push(`${listJoin(waved.map(id => nameOf(state, id)))} ${waved.length > 1 ? 'let' : 'lets'} ${actor.name} through.`);
        }

        if (door && !door.open && door.undecided) {
            if (here !== start) r.outcome.push(`${actor.name} makes it as far as ${theName(state, here)}.`);
            r.open = 'door';
            return delegate(r, door.id, `${actor.name} tries ${theName(state, door.id)} to ${nextName}. Whether it is locked was never settled: decide now. `
                + `If it opens, ${actor.name} goes through into ${nextName}; if it is locked, ${actor.name} stays in ${theName(state, here)}. ${UP_TO_YOU}`);
        }
        if (door && !door.open) {
            if (door.locked) {
                if (door.key && holds(state, actor.id, door.key)) {
                    door.locked = false;
                    r.outcome.push(`${actor.name} unlocks ${theName(state, door.id)} with ${theName(state, door.key)}.`);
                } else {
                    if (here !== start) r.outcome.push(`${actor.name} makes it as far as ${theName(state, here)}.`);
                    return fail(r, `${capitalize(theName(state, door.id))} is locked; ${actor.name} cannot get through and stays in ${theName(state, here)}.`,
                        [`${capitalize(theName(state, door.id))} stays locked`, `${actor.name} does NOT get into ${nextName}`],
                        [hard(`Does ${actor.name} get through ${theName(state, door.id)} into ${nextName}?`)]);
                }
            }
            door.open = true;
            r.outcome.push(`${capitalize(theName(state, door.id))} swings open.`);
        }
        actor.parent = exit.to;
        here = exit.to;
        r.places.push(here);
    }

    if (stealthy) {
        // People at the destination get a chance to notice the arrival.
        for (const id of peopleAt(state, here)) {
            if (id === actor.id || seenBy.has(id) || unseenBy.has(id)) continue;
            const c = contest(ctx, actor, 'stealth', state.entities[id], 'perception');
            r.rolls.push(...c.rolls);
            (c.win ? unseenBy : seenBy).add(id);
            if (!c.win) stim(ctx, id, 'spotted', actor.id);
        }
        r.hiddenFrom.push(...unseenBy);
        const unseenNames = [...unseenBy].map(id => nameOf(state, id));
        const seenNames = [...seenBy].map(id => nameOf(state, id));
        r.outcome.push(`${actor.name} slips into ${destName}${unseenNames.length ? `, unnoticed by ${listJoin(unseenNames)}` : ''}.`);
        if (seenNames.length) r.outcome.push(`${listJoin(seenNames)} ${seenNames.length > 1 ? 'notice' : 'notices'} ${actor.name} anyway.`);
        if (unseenNames.length) r.checks.push(hard(`Does ${listJoin(unseenNames, 'or')} notice ${actor.name} sneaking?`));
    } else {
        r.outcome.push(`${actor.name} goes to ${destName}.`);
    }
    // Followers come along, unless they agreed earlier this turn to wait.
    const toldToWait = id => (ctx.stimuli[id]?.convincedBy || []).some(c => c.actor === actor.id && /\b(wait|stay)\b/i.test(c.request || ''));
    const followers = peopleAt(state, start).filter(id => state.entities[id].following === actor.id && !toldToWait(id));
    for (const id of followers) state.entities[id].parent = here;
    if (followers.length) r.outcome.push(`${listJoin(followers.map(id => nameOf(state, id)))} ${followers.length > 1 ? 'come' : 'comes'} along.`);
    r.checks.push(hard(`Is ${actor.name} stopped or turned back before reaching ${destName}?`));
    return r;
}

function improvisedOrMissing(ctx, act, r, here, verb) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const text = act.itemText || act.item || 'that';
    // Never conjure something that exists elsewhere or is still hidden.
    const known = resolveRef(state, text, { kinds: ['item'], includeHidden: true });
    if (!known && verb === 'take' && (act.mundane || isOpenGround(state, here))) {
        const id = makeItem(state, { name: text, parent: actor.id });
        r.label = `Take ${article(text)}`;
        r.outcome.push(`${actor.name} picks up ${article(text)}.`);
        r.created = id;
        return r;
    }
    return impossible(r, `There is no ${text} within ${actor.name}'s reach here.`,
        [`${actor.name} does NOT ${verb} any ${text}`],
        [hard(`Does ${actor.name} end up with or use a ${text}?`)]);
}

// "whatever is inside the strongbox", "the box's contents": the player means what is in it, not the box.
const CONTENTS_WORDS = /\b(contents?|inside|whatever|everything|what'?s in|what is in)\b/i;

function takeContents(ctx, act, r, box, here) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const boxName = theName(state, box.id);
    r.label = `Take what is in ${boxName}`;
    if (placeOf(state, box.id) !== here) return impossible(r, `There is no ${box.name} within ${actor.name}'s reach here.`);
    if (!box.container.open) {
        return impossible(r, `${capitalize(boxName)} is closed, so ${actor.name} cannot take anything out of it.`,
            [`${actor.name} takes nothing out of ${boxName}`], [hard(`Does ${actor.name} take anything out of ${boxName}?`)]);
    }
    const inside = Object.values(state.entities).filter(e => e.kind === 'item' && e.parent === box.id && e.portable !== false);
    if (!inside.length) return impossible(r, `${capitalize(boxName)} is empty.`, [`${capitalize(boxName)} is empty`], [hard(`Does ${actor.name} find anything in ${boxName}?`)]);
    for (const e of inside) { e.parent = actor.id; e.hidden = false; }
    r.outcome.push(`${actor.name} takes ${listJoin(inside.map(e => article(e.name)))} out of ${boxName}.`);
    return r;
}

function doTake(ctx, act) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const here = placeOf(state, actor.id);
    const item = state.entities[act.item];
    const r = newResult('take', actor.id, `Take ${item ? theName(state, item.id) : `"${act.itemText || '?'}"`}`);
    r.places.push(here);
    if (!item) return improvisedOrMissing(ctx, act, r, here, 'take');
    const itemName = theName(state, item.id);
    if (item.kind !== 'item') return impossible(r, `${capitalize(itemName)} is not something ${actor.name} can pick up.`);
    if (item.container && CONTENTS_WORDS.test(act.itemText || '')) return takeContents(ctx, act, r, item, here);
    if (holds(state, actor.id, item.id)) return impossible(r, `${actor.name} already has ${itemName}.`);
    if (placeOf(state, item.id) !== here || item.hidden) {
        return impossible(r, `There is no ${item.name} within ${actor.name}'s reach here.`,
            [`${actor.name} does NOT obtain ${itemName}`], [hard(`Does ${actor.name} end up with ${itemName}?`)]);
    }
    if (!item.portable) {
        return impossible(r, `${capitalize(itemName)} is too heavy or fixed in place to carry off.`,
            [`${actor.name} does NOT carry off ${itemName}`], [hard(`Does ${actor.name} carry off ${itemName}?`)]);
    }
    const closed = closedContainersAround(state, item.id);
    if (closed.length) {
        return impossible(r, `${capitalize(itemName)} is inside ${theName(state, closed[0])}, which is closed.`,
            [`${actor.name} does NOT get ${itemName} out`], [hard(`Does ${actor.name} get hold of ${itemName}?`)]);
    }
    const holder = holderOf(state, item.id);
    if (holder && state.entities[holder].status === 'ok') {
        const h = state.entities[holder];
        r.label = `Steal ${itemName} from ${h.name}`;
        const c = contest(ctx, actor, 'thievery', h, 'perception');
        r.rolls.push(...c.rolls);
        if (c.win) {
            item.parent = actor.id;
            r.hiddenFrom.push(...peopleAt(state, here).filter(id => id !== actor.id));
            r.outcome.push(words(actor.name, degree(c.margin, true), `lifts ${itemName} from ${h.name} without anyone noticing.`));
            r.checks.push(hard(`Does ${h.name} or anyone else notice ${actor.name} taking ${itemName}?`));
            return r;
        }
        adjust(h.suspicion, actor.id, 30, 0, 100);
        adjust(h.attitude, actor.id, -30);
        stim(ctx, h.id, 'theftBy', actor.id);
        ctx.tension += 10;
        return fail(r, `${h.name} catches ${actor.name} reaching for ${itemName} and keeps hold of it.`,
            [`${actor.name} does NOT get ${itemName}`], [hard(`Does ${actor.name} end up with ${itemName}?`)]);
    }
    item.parent = actor.id;
    r.outcome.push(`${actor.name} takes ${itemName}${holder ? ` from the unresisting ${state.entities[holder].name}` : ''}.`);
    r.checks.push(hard(`Does ${actor.name} fail to get ${itemName}?`));
    return r;
}

function doDrop(ctx, act) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const here = placeOf(state, actor.id);
    const item = state.entities[act.item];
    const r = newResult('drop', actor.id, `Drop ${item ? theName(state, item.id) : `"${act.itemText || '?'}"`}`);
    r.places.push(here);
    if (!item || !holds(state, actor.id, item.id)) {
        return impossible(r, `${actor.name} isn't carrying ${item ? theName(state, item.id) : `any ${act.itemText || 'such thing'}`}.`);
    }
    item.parent = here;
    r.outcome.push(`${actor.name} drops ${theName(state, item.id)}.`);
    return r;
}

/**
 * On open ground, a person the player names who exists nowhere in the world is simply there (a barkeep, a
 * passer-by). Anyone the world already knows must really be present.
 */
function meetUnknown(ctx, r, act, here) {
    const { state } = ctx;
    const text = String(act.targetText || '').trim();
    if (act.target || !text || !isOpenGround(state, here)) return null;
    if (resolveRef(state, text, { kinds: ['person'], minScore: 0.5 })) return null;
    const id = makePerson(state, { name: text.replace(/^(the|a|an)\s+/i, '').slice(0, 60), parent: here, origin: 'player' });
    act.target = id;
    r.created = id;
    return id;
}

function personHere(ctx, r, act, here) {
    const { state } = ctx;
    meetUnknown(ctx, r, act, here);
    const target = state.entities[act.target];
    // The engine thinks they are elsewhere, but the last reply has them in the scene: the story wins, for people
    // who came into being during play (an author's guard stays at their post).
    if (target?.kind === 'person' && target.origin && placeOf(state, target.id) !== here && isOpenGround(state, here)
        && mentionedRecently(ctx, String(target.name).replace(/^(the|a|an)\s+/i, '').split(/\s+/)[0])) {
        target.parent = here;
    }
    if (!target || target.kind !== 'person' || placeOf(state, target.id) !== here) {
        impossible(r, `${target ? target.name : (act.targetText || 'That person')} is not here.`);
        return null;
    }
    if (target.status === 'down') {
        impossible(r, `${target.name} is unconscious.`);
        return null;
    }
    return target;
}

function doGive(ctx, act) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const here = placeOf(state, actor.id);
    const item = state.entities[act.item];
    const itemName = item ? theName(state, item.id) : (act.itemText || 'something');
    const r = newResult('give', actor.id, `Give ${itemName} to ${nameOf(state, act.target) || act.targetText || '?'}`);
    r.places.push(here);
    if (!item || !holds(state, actor.id, item.id)) {
        return impossible(r, `${actor.name} doesn't have ${item ? itemName : `any ${itemName}`} to give.`,
            [`${actor.name} does NOT hand over any ${item ? item.name : itemName}`],
            [hard(`Does ${actor.name} hand over ${item ? itemName : `a ${itemName}`}?`)]);
    }
    const target = personHere(ctx, r, act, here);
    if (!target) return r;
    item.parent = target.id;
    adjust(target.attitude, actor.id, act.purpose === 'bribe' ? 15 : item.value > 0 ? 5 : 0);
    if (item.value > 0 || act.purpose === 'bribe') stim(ctx, target.id, 'giftFrom', actor.id);
    r.outcome.push(`${actor.name} hands ${itemName} to ${target.name}, who now has it.`);
    r.checks.push(hard(`Does ${target.name} refuse ${itemName} or hand it back?`));
    return r;
}

function doShow(ctx, act) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const here = placeOf(state, actor.id);
    const item = state.entities[act.item];
    const itemName = item ? theName(state, item.id) : (act.itemText || 'something');
    const r = newResult('show', actor.id, `Show ${itemName} to ${nameOf(state, act.target) || act.targetText || 'others'}`);
    r.places.push(here);
    if (!item || !holds(state, actor.id, item.id)) {
        return impossible(r, `${actor.name} doesn't have ${item ? itemName : `any ${itemName}`} to show.`,
            [`${actor.name} does NOT produce any ${item ? item.name : itemName}`]);
    }
    if (act.target && !personHere(ctx, r, act, here)) return r;
    r.outcome.push(`${actor.name} shows ${itemName}${act.target ? ` to ${nameOf(state, act.target)}` : ''}.`);
    return r;
}

/** Door or container the actor can reach right now, or null. */
function reachableOpenable(state, actorId, id) {
    const e = state.entities[id];
    const here = placeOf(state, actorId);
    if (!e) return null;
    if (e.kind === 'door') return e.between.includes(here) ? e : null;
    if (e.kind === 'item' && e.container && !e.hidden && placeOf(state, id) === here
        && closedContainersAround(state, id).length === 0) return e;
    return null;
}

function lockState(e) {
    return e.kind === 'door' ? e : e.container;
}

/**
 * What "open the X" refers to. A narrator-made box that was never set up as a container becomes an
 * undecided one; an unknown box the last reply just mentioned is added (also undecided).
 */
function openableTarget(ctx, act, here) {
    const { state } = ctx;
    let target = state.entities[act.target] || null;
    if (target?.kind === 'item' && !target.container && target.origin && CONTAINER_WORDS.test(target.name)) {
        makeUndecidedContainer(target);
    }
    const text = String(act.targetText || '').trim();
    if (!target && text && state.growth !== 'closed' && CONTAINER_WORDS.test(text) && mentionedRecently(ctx, text)) {
        const id = makeItem(state, { name: text.replace(/^(the|a|an)\s+/i, ''), parent: here, origin: 'narrator', container: true });
        target = state.entities[id];
    }
    return target;
}

/** Unlocking something whose lock was never settled: roll the attempt now, let the narrator say whether it was locked. */
function unlockUndecided(ctx, act, r, e, targetName) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const instrument = act.instrument ? state.entities[act.instrument] : null;
    const usable = instrument && holds(state, actor.id, instrument.id) ? instrument : null;
    const pickId = (usable && (usable.tags || []).includes('lockpick')) ? usable.id
        : Object.values(state.entities).find(x => x.kind === 'item' && (x.tags || []).includes('lockpick') && holds(state, actor.id, x.id))?.id;
    let ifLocked;
    if (usable && !pickId) {
        ifLocked = `${theName(state, usable.id)} does not fit and it stays locked`;
    } else if (pickId) {
        const c = check(ctx, actor, 'thievery', e.kind === 'door' ? e.lockDC : e.container.lockDC);
        r.rolls.push(...c.rolls);
        r.label = `Pick the lock of ${targetName}`;
        ifLocked = c.win ? `${actor.name} ${words(degree(c.margin, true), 'picks it')}` : `${actor.name} ${words(degree(c.margin, false), 'fails to pick it')} and it stays locked`;
    } else {
        ifLocked = `${actor.name} has no key or tools for it and it stays locked`;
    }
    return delegate(r, e.id, `${actor.name} tries to unlock ${targetName}. Whether it was locked at all was never settled: decide now. `
        + `If it is not locked, there is nothing to unlock. If it is locked, ${ifLocked}. ${UP_TO_YOU}`);
}

function doOpenClose(ctx, act) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const here = placeOf(state, actor.id);
    const opening = act.type === 'open';
    const target = openableTarget(ctx, act, here);
    const targetName = target ? theName(state, target.id) : `"${act.targetText || '?'}"`;
    const r = newResult(act.type, actor.id, `${opening ? 'Open' : 'Close'} ${targetName}`);
    r.places.push(here);
    if (target?.kind === 'item' && !target.container && target.origin && placeOf(state, target.id) === here) {
        // Something the narrator brought in that isn't a box (a letter, a book): no rules involved.
        r.free = true;
        r.outcome.push(`${actor.name} ${act.type}s ${targetName}.`);
        return r;
    }
    const e = target && reachableOpenable(state, actor.id, target.id);
    if (!e) return impossible(r, `There is nothing called ${targetName} here that ${actor.name} can ${act.type}.`);
    const ls = lockState(e);
    if (opening && e.kind === 'item' && e.container.undecided) {
        return delegate(r, e.id, `${actor.name} tries to open ${targetName}. Nothing about it was settled before: decide now whether it is locked `
            + `(if so, it stays shut) and, if it opens, what is inside. ${UP_TO_YOU}`);
    }
    if (opening && e.kind === 'door' && e.undecided) {
        const guards = blockingGuards(state, actor.id, here, { door: e.id });
        if (guards.length) return blockedByGuard(ctx, r, actor, guards[0], `from opening ${targetName}`, `whatever lies past ${targetName}`);
        return delegate(r, e.id, `${actor.name} tries to open ${targetName}. Whether it is locked was never settled: decide now (if it is, it stays shut). ${UP_TO_YOU}`);
    }
    if (opening) {
        if (ls.open) return impossible(r, `${capitalize(targetName)} is already open.`);
        if (e.kind === 'door') {
            const guards = blockingGuards(state, actor.id, here, { door: e.id });
            if (guards.length) return blockedByGuard(ctx, r, actor, guards[0], `from opening ${targetName}`, `whatever lies past ${targetName}`);
        }
        if (ls.locked) {
            if (ls.key && holds(state, actor.id, ls.key)) {
                ls.locked = false;
                r.outcome.push(`${actor.name} unlocks ${targetName} with ${theName(state, ls.key)}.`);
            } else {
                return fail(r, `${capitalize(targetName)} is locked and will not open.`,
                    [`${capitalize(targetName)} stays shut`], [hard(`Does ${targetName} open?`)]);
            }
        }
        ls.open = true;
        r.outcome.push(`${actor.name} opens ${targetName}.`);
        if (e.kind === 'item') {
            const inside = Object.values(state.entities).filter(x => x.parent === e.id && !x.hidden).map(x => article(x.name));
            if (e.container.contentsDecided === false) {
                // Opened, but what it holds was never settled: the narrator decides now.
                r.decides = [...new Set([...(r.decides || []), e.id])];
                r.outcome.push(`${inside.length ? `Inside: ${listJoin(inside)}. ` : ''}What else ${targetName} holds was never settled: decide now. ${UP_TO_YOU}`);
            } else {
                r.outcome.push(inside.length ? `Inside: ${listJoin(inside)}.` : 'It is empty.');
                r.checks.push(soft(`Does the reply describe objects inside ${targetName} other than ${inside.length ? listJoin(inside) : 'nothing'}?`));
            }
        }
        r.checks.push(hard(`Does ${targetName} stay shut?`));
        return r;
    }
    if (!ls.open) return impossible(r, `${capitalize(targetName)} is already closed.`);
    ls.open = false;
    r.outcome.push(`${actor.name} closes ${targetName}.`);
    return r;
}

function doLockUnlock(ctx, act) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const here = placeOf(state, actor.id);
    const unlocking = act.type === 'unlock';
    const target = openableTarget(ctx, act, here);
    const targetName = target ? theName(state, target.id) : `"${act.targetText || '?'}"`;
    const r = newResult(act.type, actor.id, `${unlocking ? 'Unlock' : 'Lock'} ${targetName}`);
    r.places.push(here);
    const e = target && reachableOpenable(state, actor.id, target.id);
    if (!e) return impossible(r, `There is nothing called ${targetName} here that ${actor.name} can ${act.type}.`);
    const ls = lockState(e);
    if (ls.undecided && unlocking) return unlockUndecided(ctx, act, r, e, targetName);
    if (unlocking && !ls.locked) return impossible(r, `${capitalize(targetName)} isn't locked.`);
    if (!unlocking && ls.locked) return impossible(r, `${capitalize(targetName)} is already locked.`);
    if (e.kind === 'door') {
        const guards = blockingGuards(state, actor.id, here, { door: e.id });
        if (guards.length) return blockedByGuard(ctx, r, actor, guards[0], `from tampering with ${targetName}`, `whatever lies past ${targetName}`);
    }
    const instrument = act.instrument ? state.entities[act.instrument] : null;
    if (act.instrumentText && !instrument) {
        return impossible(r, `${actor.name} has no ${act.instrumentText}.`, [`${actor.name} does NOT use any ${act.instrumentText}`]);
    }
    if (instrument && !holds(state, actor.id, instrument.id)) {
        return impossible(r, `${actor.name} doesn't have ${theName(state, instrument.id)}.`, [`${actor.name} does NOT use ${theName(state, instrument.id)}`]);
    }
    const hasKey = ls.key && holds(state, actor.id, ls.key);
    const pickId = Object.values(state.entities).find(x => x.kind === 'item' && (x.tags || []).includes('lockpick') && holds(state, actor.id, x.id))?.id;

    if (instrument && instrument.id !== ls.key && !(instrument.tags || []).includes('lockpick')) {
        return fail(r, `${capitalize(theName(state, instrument.id))} doesn't fit ${targetName}.`,
            [`${capitalize(targetName)} stays ${unlocking ? 'locked' : 'unlocked'}`], [hard(`Does ${targetName} get ${unlocking ? 'unlocked' : 'locked'}?`)]);
    }
    if (hasKey && (!instrument || instrument.id === ls.key)) {
        ls.locked = !unlocking;
        if (!unlocking) ls.open = false;
        r.outcome.push(`${actor.name} ${unlocking ? 'unlocks' : 'locks'} ${targetName} with ${theName(state, ls.key)}.`);
        return r;
    }
    if (unlocking && pickId) {
        const c = check(ctx, actor, 'thievery', ls.lockDC);
        r.rolls.push(...c.rolls);
        r.label = `Pick the lock of ${targetName}`;
        if (c.win) {
            ls.locked = false;
            r.outcome.push(words(actor.name, degree(c.margin, true), `picks the lock of ${targetName}.`));
            r.checks.push(hard(`Does ${targetName} stay locked?`));
            return r;
        }
        return fail(r, words(actor.name, degree(c.margin, false), `fails to pick the lock; ${targetName} stays locked.`),
            [`${capitalize(targetName)} stays locked`], [hard(`Does ${targetName} get unlocked or opened?`)]);
    }
    return impossible(r, `${actor.name} has neither the key nor tools to ${act.type} ${targetName}.`,
        [`${capitalize(targetName)} stays ${unlocking ? 'locked' : 'unlocked'}`], [hard(`Does ${targetName} get ${unlocking ? 'unlocked or opened' : 'locked'}?`)]);
}

export function doAttack(ctx, act) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const here = placeOf(state, actor.id);
    const r = newResult('attack', actor.id, `Attack ${act.targetText || nameOf(state, act.target) || '?'}`);
    meetUnknown(ctx, r, act, here);
    const target = state.entities[act.target];
    if (target) r.label = `Attack ${target.name}`;
    r.places.push(here);
    if (!target || target.kind !== 'person' || placeOf(state, target.id) !== here) {
        return impossible(r, `${target ? target.name : (act.targetText || 'That person')} is not here to attack.`);
    }
    if (target.status === 'down') return impossible(r, `${target.name} is already unconscious.`);
    if (target.id === actor.id) return impossible(r, `${actor.name} cannot attack themself.`);

    let weaponName = 'bare hands';
    let damage = 1;
    if (act.instrument || act.instrumentText) {
        const w = state.entities[act.instrument];
        if (!w || !holds(state, actor.id, w.id)) {
            const missing = w ? theName(state, w.id) : `any ${act.instrumentText}`;
            return impossible(r, `${actor.name} doesn't have ${missing}.`,
                [`${actor.name} does NOT use ${missing}`], [hard(`Does ${actor.name} use ${w ? theName(state, w.id) : `a ${act.instrumentText}`}?`)]);
        }
        weaponName = theName(state, w.id);
        damage = w.weapon?.damage ?? 2;
    }
    r.label = `Attack ${target.name} with ${weaponName}`;
    const c = contest(ctx, actor, 'combat', target, 'combat', { aBonus: target.status === 'surrendered' ? 4 : 0 });
    r.rolls.push(...c.rolls);

    target.hostile[actor.id] = true;
    adjust(target.attitude, actor.id, -60);
    stim(ctx, target.id, 'attackedBy', actor.id);
    for (const id of peopleAt(state, here)) {
        const p = state.entities[id];
        if (id !== target.id && (p.allies || []).includes(target.id)) {
            p.hostile[actor.id] = true;
            adjust(p.attitude, actor.id, -40);
            stim(ctx, id, 'allyAttackedBy', actor.id);
        }
    }
    ctx.tension += 15;

    if (!c.win) {
        return fail(r, words(target.name, degree(c.margin, false), `avoids ${actor.name}'s attack; no harm done.`),
            [`${target.name} is NOT hurt by ${actor.name}'s attack`],
            [hard(`Does ${actor.name}'s attack wound or injure ${target.name}?`)]);
    }
    const dealt = damage + (c.margin >= 8 ? 2 : 0);
    target.hp = Math.max(0, target.hp - dealt);
    let state_words;
    if (target.hp === 0) {
        target.status = 'down';
        state_words = 'collapses, unconscious';
        r.limits.push(`${target.name} is unconscious and does nothing more`);
        r.checks.push(hard(`Is ${target.name} still conscious or fighting at the end of the reply?`));
    } else {
        state_words = target.hp / target.maxHp < 0.4 ? 'is badly wounded' : 'is wounded but still standing';
    }
    r.outcome.push(words(actor.name, degree(c.margin, true), `hits ${target.name} with ${weaponName}; ${target.name} ${state_words}.`));
    r.checks.push(hard(`Does ${actor.name}'s attack on ${target.name} miss or do no harm?`));
    return r;
}

function doSay(ctx, act) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const here = placeOf(state, actor.id);
    const intent = SAY_INTENTS.includes(act.intent) ? act.intent : 'chat';
    const r = newResult('say', actor.id, '');
    r.places.push(here);
    r.intent = intent;

    let listeners;
    if (act.target || act.targetText) {
        const t = personHere(ctx, r, act, here);
        if (!t) { r.label = `Speak to ${act.targetText || nameOf(state, act.target)}`; return r; }
        listeners = [t.id];
    } else {
        listeners = peopleAt(state, here).filter(id => id !== actor.id);
        if (!listeners.length && isOpenGround(state, here)) {
            // Nobody known is here, but the last reply has the chat's character in the scene: they are the listener.
            const partner = meetPartner(state, ctx.narration);
            if (partner) { listeners = [partner]; r.created = partner; }
        }
    }
    const names = listJoin(listeners.map(id => nameOf(state, id)));
    const speech = act.speech ? `: "${String(act.speech).slice(0, 200)}"` : '';
    const verbs = { chat: 'Talk to', inform: 'Tell', ask: 'Ask', deceive: 'Lie to', persuade: 'Persuade', intimidate: 'Intimidate' };
    r.label = `${verbs[intent]} ${names || 'no one'}${speech}`;
    if (!listeners.length) {
        r.outcome.push(`${actor.name} speaks, but no one is there to hear it.`);
        return r;
    }
    const claims = (act.claims || [])
        .filter(c => c && c.text)
        .map(c => ({ text: String(c.text), fact: state.facts[c.fact] ? c.fact : null, val: c.negated ? false : true }));

    if (intent === 'chat' || intent === 'inform' || intent === 'ask') {
        for (const id of listeners) {
            const L = state.entities[id];
            for (const c of claims) {
                const known = c.fact ? beliefAbout(state, id, c.fact) : undefined;
                const trusting = (L.attitude[actor.id] || 0) >= -20;
                if (c.fact && known === undefined && trusting) addBelief(state, id, { src: 'told', from: actor.id, fact: c.fact, val: c.val, text: c.text });
                else if (!c.fact) addBelief(state, id, { src: 'told', from: actor.id, text: `${actor.name} said: ${c.text}` });
            }
        }
        r.outcome.push(`${actor.name} speaks to ${names}${act.request ? ` and asks: "${act.request}"` : ''}. (No roll needed; how they answer is up to the narrator.)`);
        return r;
    }

    let wins = 0;
    for (const id of listeners) {
        const L = state.entities[id];
        const bonus = ctx.bonus[id] || 0;
        let won;
        let margin;
        let knowsBetter = false;
        if (intent === 'deceive') {
            knowsBetter = claims.some(c => c.fact && beliefAbout(state, id, c.fact) !== undefined && beliefAbout(state, id, c.fact) !== c.val);
            if (knowsBetter) {
                won = false;
                margin = -10;
            } else {
                const c = contest(ctx, actor, 'deception', L, 'insight', { aBonus: bonus, bBonus: Math.floor((L.suspicion[actor.id] || 0) / 20) });
                r.rolls.push(...c.rolls);
                won = c.win; margin = c.margin;
            }
        } else if (intent === 'persuade') {
            const duty = L.role ? Math.round((L.traits.loyalty ?? 0.5) * 4) : 0;
            const warmth = Math.trunc((L.attitude[actor.id] || 0) / 25);
            const c = contest(ctx, actor, 'persuasion', L, 'insight', { aBonus: bonus, bBonus: duty - warmth });
            r.rolls.push(...c.rolls);
            won = c.win; margin = c.margin;
        } else {
            const resolve = L.skills.resolve ?? Math.round((L.traits.bravery ?? 0.5) * 4);
            const c = contest(ctx, actor, 'intimidation', { ...L, skills: { ...L.skills, resolve } }, 'resolve', { aBonus: bonus });
            r.rolls.push(...c.rolls);
            won = c.win; margin = c.margin;
        }

        if (won) {
            wins++;
            L.convinced[actor.id] = true;
            stim(ctx, id, 'convincedBy', { actor: actor.id, request: act.request || null, intent });
            if (intent === 'deceive') {
                for (const c of claims) addBelief(state, id, { src: 'told', from: actor.id, fact: c.fact ?? undefined, val: c.fact ? c.val : undefined, text: c.text });
                r.outcome.push(words(L.name, degree(margin, true), `believes ${actor.name}.`));
                r.checks.push(hard(`Does ${L.name} see through ${actor.name}'s claim or refuse to believe it?`));
            } else if (intent === 'persuade') {
                r.outcome.push(words(L.name, 'is', degree(margin, true), `persuaded${act.request ? ` to ${act.request}` : ''}.`));
                r.checks.push(hard(`Does ${L.name} refuse ${actor.name}?`));
            } else {
                adjust(L.attitude, actor.id, -25);
                stim(ctx, id, 'intimidatedBy', actor.id);
                r.outcome.push(words(L.name, 'is', degree(margin, true), `cowed and gives in${act.request ? ` (${act.request})` : ''}.`));
                r.checks.push(hard(`Does ${L.name} stand firm against ${actor.name}'s threats?`));
            }
            continue;
        }

        ctx.tension += 10;
        if (intent === 'deceive') {
            const exposed = knowsBetter || margin <= -5;
            adjust(L.suspicion, actor.id, 30, 0, 100);
            adjust(L.attitude, actor.id, -20);
            stim(ctx, id, exposed ? 'liedToBy' : 'doubted', actor.id);
            if (exposed) {
                const first = claims[0];
                addBelief(state, id, {
                    src: 'inferred',
                    text: first ? `${actor.name} lied that ${midSentence(first.text)}` : `${actor.name} lied to them`,
                    fact: first?.fact ?? undefined,
                    val: first?.fact ? !first.val : undefined,
                });
            }
            r.outcome.push(exposed
                ? `${L.name} sees straight through the lie${knowsBetter ? ` (${L.name} knows the truth)` : ''}.`
                : `${L.name} is not convinced and grows suspicious.`);
            r.limits.push(`${L.name} does NOT believe ${actor.name}`);
            r.checks.push(hard(`Does ${L.name} believe or go along with ${actor.name}'s claim?`));
        } else if (intent === 'persuade') {
            adjust(L.attitude, actor.id, -5);
            stim(ctx, id, 'refused', actor.id);
            r.outcome.push(`${L.name} refuses${act.request ? ` to ${act.request}` : ''}.`);
            r.limits.push(`${L.name} does NOT agree`);
            r.checks.push(hard(`Does ${L.name} agree to what ${actor.name} asks?`));
        } else {
            adjust(L.attitude, actor.id, -30);
            stim(ctx, id, 'threatenedBy', actor.id);
            r.outcome.push(`${L.name} is not intimidated.`);
            r.limits.push(`${L.name} does NOT back down`);
            r.checks.push(hard(`Does ${L.name} back down or give in to ${actor.name}?`));
        }
    }
    r.status = wins === listeners.length ? 'success' : wins === 0 ? 'failure' : 'partial';
    if (r.status !== 'success') r.reason = r.outcome.join(' ');
    return r;
}

function doSearch(ctx, act) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const here = placeOf(state, actor.id);
    const r = newResult('search', actor.id, `Search ${theName(state, here)}`);
    r.places.push(here);
    const hidden = hiddenItemsAt(state, here);
    const found = [];
    for (const id of hidden) {
        const item = state.entities[id];
        const c = check(ctx, actor, 'perception', item.findDC);
        r.rolls.push(...c.rolls);
        if (c.win) {
            item.hidden = false;
            found.push(id);
        }
    }
    if (found.length) {
        const names = found.map(id => article(state.entities[id].name));
        r.outcome.push(`${actor.name} finds ${listJoin(names)}.`);
        r.checks.push(hard(`Does the reply leave out ${actor.name} finding ${listJoin(names)}?`));
        return r;
    }
    if (!hidden.length && isOpenGround(state, here)) {
        r.outcome.push(`${actor.name} searches ${theName(state, here)}. Nothing important is hidden here: describe ordinary finds at most, no keys, treasure or secrets.`);
        r.limits.push(`${actor.name} finds nothing of real value or importance`);
        r.checks.push(hard(`Does ${actor.name} find treasure, a key, or an important secret?`));
        return r;
    }
    const sentence = `${actor.name} searches ${theName(state, here)} but finds nothing hidden.`;
    const limits = [`${actor.name} finds nothing hidden or valuable`];
    const checks = [hard(`Does ${actor.name} discover a hidden object, passage or secret?`)];
    if (hidden.length) return fail(r, sentence, limits, checks);
    r.outcome.push(sentence);
    r.limits.push(...limits);
    r.checks.push(...checks);
    return r;
}

function doOther(ctx, act) {
    const { state } = ctx;
    const actor = state.entities[act.actor];
    const text = String(act.text || act.speech || 'does something').slice(0, 200);
    const r = newResult('other', actor.id, capitalize(text));
    r.places.push(placeOf(state, actor.id));
    r.outcome.push('Happens as described (no rules involved).');
    r.free = true;
    return r;
}

const HANDLERS = {
    move: doMove, take: doTake, drop: doDrop, give: doGive, show: doShow,
    open: doOpenClose, close: doOpenClose, unlock: doLockUnlock, lock: doLockUnlock,
    attack: doAttack, say: doSay, search: doSearch, other: doOther,
};

/** Social bonuses gathered before resolving: credentials shown or bribes given to a target this turn. */
export function socialBonuses(state, actions) {
    const bonus = {};
    for (const act of actions) {
        if ((act.type !== 'give' && act.type !== 'show') || !act.target || !act.item) continue;
        const item = state.entities[act.item];
        if (!item || !holds(state, act.actor, item.id)) continue;
        if ((item.tags || []).includes('credential')) bonus[act.target] = Math.max(bonus[act.target] || 0, 2);
        if (act.type === 'give' && act.purpose === 'bribe') {
            bonus[act.target] = (bonus[act.target] || 0) + clamp(1 + Math.floor((item.value || 0) / 10), 1, 6);
        }
    }
    return bonus;
}

export function resolveAction(ctx, act) {
    const actor = ctx.state.entities[act.actor];
    const handler = HANDLERS[act.type] || doOther;
    if (!actor || actor.kind !== 'person') {
        const r = newResult(act.type, act.actor, `${capitalize(act.type)} (unknown actor)`);
        return impossible(r, `${act.actor} is not a character in this scene.`);
    }
    if (actor.status === 'down') {
        const r = newResult(act.type, actor.id, capitalize(act.type));
        return impossible(r, `${actor.name} is unconscious and can do nothing.`, [`${actor.name} does nothing`]);
    }
    return handler(ctx, act);
}
