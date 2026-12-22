// Step 4 of a turn (after the reply is shown): the narrator will have invented details.
// Harmless ones (a scar, a new bystander, scenery) are accepted into the world so they stay
// consistent later. Ones that change the stakes (the player gaining an item, a door unlocking)
// are flagged instead, and the next turn's report quietly corrects them.

import { clone, extractJson, normalizeName, tokens } from './util.js';
import { diffState } from './diff.js';
import {
    addBelief, article, holderOf, makeItem, makePerson, makePlace, nameOf, placeOf, resolveRef, peopleAt, visibleItemsAt, inventory,
    CONTAINER_WORDS, makeDoor, makeUndecidedContainer, doorsAt, meetPartner, findPath, isOpenGround, closedContainersAround,
} from './world.js';
import { blockingGuards } from './actions.js';

export const INGEST_SYSTEM_PROMPT = `You extract NEW concrete facts from a roleplay narration for a game engine. Compare the narration with the KNOWN WORLD list and report only what is new.
Report only things the narration states as actually existing or happening now: not plans, not claims made in dialogue, not metaphors, not guesses.
Return JSON only, in this shape (use empty lists when there is nothing):
{"scene":{"place":"<the name of the place where the narration ends>","description":"<one short line, only if the place is new or unnamed>"},
 "new_places":[{"name":"","description":"","connected_to":"<place id, or here>","door":"<name of a door or gate on the way there, or null>"}],
 "new_people":[{"name":"","description":"","where":"here","same_as":"<id of a KNOWN WORLD person, if this is them under a new name>"}],
 "new_items":[{"name":"","description":"","where":"here","held_by":null,"container":false,"in":"<id of the container it is inside, or null>"}],
 "notable":[{"what":"<id or name>","purpose":"<one short line: what it is in the story, or nothing special>","locked":null,"contents":null,"opens":null}],
 "facts":[{"text":"<a lasting truth as a plain sentence>","known_by":["<person id>"],"secret":false}],
 "details":[{"about":"<entity id>","detail":"<a short lasting physical detail, e.g. has a scar across his cheek>"}],
 "changes":[{"kind":"moved|gained|lost|opened|unlocked|injured|other","who":"<entity id>","what":"<item or door id or name>","to":"<place id>","text":"<short description>"}]}
scene.place: if the narration ends in a KNOWN WORLD place, give that place's id. Give a new name only when the characters have actually gone somewhere that is not in the list.
new_places: places the narration says exist and can be reached (a tavern down the road, a stair to the cellar), not ones only mentioned in passing.
facts: lasting truths the narration establishes about the world, its people or their history (the bridge is out; the innkeeper is the mayor's brother). A character's words count only when the narration treats them as true. "secret": true if only some characters know it; list them in known_by.
container: true for anything that can be opened and hold things (a chest, a box, a wardrobe).
notable: decide, as a fair game master would, what certain things are, before anyone touches them. Only for: doors, containers, named people, and items the narration singles out as a point of interest (described closely, glinting, lingered on). Never for furniture, scenery or passing objects.
- purpose: what it is in the story, including things the characters don't know (a trap, a curse, a hidden loyalty). "nothing special" is a good and common answer: most chests hold old blankets and most strangers are just strangers. Make something significant only if the narration hints at it.
- locked: true or false, for doors and containers. contents: for containers, a short list of what is inside ([] if empty).
- opens: for a key, the id of the door or container it opens (see LOCKS), if any.
- Under DECIDE NOW the narration was asked to settle these: report exactly what it said (whether it was locked, what was inside), in notable.
At most 4 notable, 5 details and 3 facts. Do not repeat anything the KNOWN WORLD already says. Do not report changes listed under ENGINE OUTCOME; those are already applied.`;

function boxState(e) {
    const l = e.kind === 'door' ? e : e.container;
    if (!l) return '';
    if (e.kind === 'door' ? e.undecided : l.undecided) return `, ${l.open ? 'open' : 'closed'}, lock undecided`;
    return `, ${l.open ? 'open' : 'closed'}${l.locked ? ', locked' : ''}${e.container?.contentsDecided === false ? ', contents undecided' : ''}`;
}

export function buildIngestPrompt(state, { reply, outcomeLines = [], decide = [] }) {
    const here = placeOf(state, state.player);
    const people = peopleAt(state, here, { includeDown: true }).map(id => {
        const p = state.entities[id];
        return `${id}: ${p.name} [person${p.notes?.length ? `; ${p.notes.join('; ')}` : ''}]`;
    });
    const items = [...visibleItemsAt(state, here), ...inventory(state, state.player)].map(id => {
        const e = state.entities[id];
        return `${id}: ${e.name} [${e.container ? 'container' : 'item'}${holderOf(state, id) ? `, held by ${nameOf(state, holderOf(state, id))}` : ''}${boxState(e)}]`;
    });
    const places = Object.values(state.entities).filter(e => e.kind === 'place' && !e.offstage).map(e => `${e.id}: ${e.name} [place${e.id === here ? ', here' : ''}]`);
    const doors = Object.values(state.entities).filter(e => e.kind === 'door' && e.between.includes(here))
        .map(e => `${e.id}: ${e.name} [door${boxState(e)}]`);
    const facts = Object.values(state.facts).map(f => `"${f.text}"`);
    // Locked or lockable things anywhere, so a key found here can be tied to a lock somewhere else.
    const locks = Object.values(state.entities).filter(e => (e.kind === 'door' || e.container) && !e.hidden && !e.key && !e.container?.key
        && (e.kind === 'door' ? e.locked || e.undecided : e.container.locked || e.container.undecided)
        && (e.kind !== 'door' || !e.between.includes(here)) && placeOf(state, e.id) !== here)
        .slice(0, 8).map(e => `${e.id}: ${e.name}${e.kind === 'door' ? ' [door]' : ` [container, in ${nameOf(state, placeOf(state, e.id))}]`}`);
    const user = [
        `KNOWN WORLD: ${[...places, ...people, ...doors, ...items].join(' | ')}`,
        facts.length ? `KNOWN FACTS: ${facts.join(' | ')}` : '',
        state.character && !resolveRef(state, state.character, { kinds: ['person'], minScore: 0.75 })
            ? `WRITTEN BY: ${state.character}. If ${state.character} is a person in the scene (speaking as "I", or acting in it), not only a narrator, list them in new_people under that name.` : '',
        locks.length ? `LOCKS ELSEWHERE: ${locks.join(' | ')}` : '',
        outcomeLines.length ? `ENGINE OUTCOME (already applied): ${outcomeLines.join(' ')}` : '',
        decide.length ? `DECIDE NOW (the narration settles these; report them in notable): ${decide.filter(id => state.entities[id]).map(id => {
            const e = state.entities[id];
            const q = [e.kind === 'door' ? (e.undecided ? 'is it locked' : '') : (e.container?.undecided ? 'is it locked' : ''),
                e.container?.contentsDecided === false ? 'what is inside' : ''].filter(Boolean).join('; ');
            return `${id}: ${e.name} (${q || 'what it is'})`;
        }).join(' | ')}` : '',
        `NARRATION: """${reply}"""`,
        'JSON:',
    ].filter(Boolean).join('\n');
    return { system: INGEST_SYSTEM_PROMPT, user };
}

/**
 * Is this "new" person someone already known, now named? Either the extractor says so (same_as), or its
 * description names an unnamed known person ("the pedlar") who is in the same place.
 */
function sameAs(s, p) {
    const byId = p.same_as ? resolveRef(s, p.same_as, { kinds: ['person'], minScore: 0.75 }) : null;
    if (byId && byId !== s.player) return byId;
    if (resolveRef(s, p.name, { kinds: ['person'], minScore: 0.5 })) return null;
    const desc = ` ${normalizeName(p.description || '')} `;
    const here = placeOf(s, s.player);
    const unnamed = Object.values(s.entities).filter(e => e.kind === 'person' && e.id !== s.player && /^the\s/i.test(e.name)
        && desc.includes(` ${normalizeName(e.name)} `));
    // Prefer someone in the scene; otherwise only an unambiguous match anywhere.
    const nearby = unnamed.filter(e => placeOf(s, e.id) === here);
    if (nearby.length === 1) return nearby[0].id;
    return !nearby.length && unnamed.length === 1 ? unnamed[0].id : null;
}

function cleanName(text) {
    return String(text).trim().replace(/^(the|a|an)\s+/i, '').replace(/[.!?]+$/, '').slice(0, 60);
}

function addNote(entity, detail) {
    entity.notes = entity.notes || [];
    const n = normalizeName(detail);
    if (!n || entity.notes.some(x => normalizeName(x) === n)) return false;
    entity.notes.push(String(detail).trim().slice(0, 120));
    if (entity.notes.length > 5) entity.notes = entity.notes.slice(-5);
    return true;
}

/**
 * Apply extracted details according to policy.
 * @param {object} state current world (not modified)
 * @param {object|string} extracted parsed JSON or raw LLM text
 * @param {{policy?: 'fair'|'flag'|'accept', openMove?: boolean, delegated?: string[], reply?: string}} [opts]
 *   policy, for things the narrator did on its own (moved the scene, handed something over, hurt someone):
 *     'fair'   accept them unless they contradict something settled (a locked door, a guard, a closed box) or
 *              touch what a scenario author wrote; that stays strict.
 *     'flag'   strict: never applied, only reported, and the next report corrects them.
 *     'accept' everything is applied.
 *   delegated: things the engine asked the narrator to settle this turn; what the reply says is accepted.
 * @returns {{ops: object[], accepted: string[], flagged: string[], state: object}}
 */
export function applyIngest(state, extracted, { policy = 'flag', openMove = false, delegated = [], reply = '' } = {}) {
    const json = extractJson(extracted);
    const data = json || {};
    const s = clone(state);
    const accepted = [];
    const flagged = [];
    const here = placeOf(s, s.player);
    const player = s.entities[s.player];
    const placeRef = where => {
        const id = where && !/^here$/i.test(String(where)) ? resolveRef(s, where, { kinds: ['place'] }) : null;
        return id || placeOf(s, s.player);
    };

    const open = s.growth !== 'closed';
    const list = v => (Array.isArray(v) ? v : []);
    // Everything the helper reported that was left out, with the reason. Nothing is dropped silently.
    const skipped = [];
    const skip = (what, why) => skipped.push(`${what}: ${why}`);
    const q = v => `"${String(v ?? '').trim().slice(0, 80)}"`;
    const over = (label, arr, max) => { for (const x of list(arr).slice(max)) skip(`${label} ${q(x?.name ?? x?.text ?? x?.detail ?? x?.what)}`, `only ${max} ${label}s are taken from one reply`); };
    if (!open) {
        for (const [key, label] of [['new_places', 'place'], ['facts', 'fact']]) {
            for (const x of list(data[key])) skip(`${label} ${q(x?.name ?? x?.text)}`, 'this is a closed world, which does not grow');
        }
    }
    const decided = new Set(list(delegated).filter(id => s.entities[id]));
    const fair = policy === 'fair';
    const grownThing = id => !!id && !!s.entities[id]?.origin; // made during play, not by a scenario author
    /** Could the player simply have walked there? No locked or unsettled door, no guard in the way. */
    const wayIsClear = (from, to) => {
        const path = findPath(s, from, to);
        // No route on the map: a scene cut between places that both grew during play is the narrator's to make.
        if (!path) return isOpenGround(s, from) && s.entities[to]?.origin === 'grown';
        let at = from;
        for (const exit of path) {
            const door = exit.door ? s.entities[exit.door] : null;
            if (door && !door.open && (door.locked || door.undecided)) return false;
            if (blockingGuards(s, s.player, at, { door: exit.door, to: exit.to }).length) return false;
            at = exit.to;
        }
        return true;
    };
    /** The narrator moved the scene: companions and people the reply names as coming along are there too. */
    const bringAlong = (from, to) => {
        for (const id of peopleAt(s, from, { includeDown: true })) {
            const p = s.entities[id];
            if (id === s.player) continue;
            const first = String(p.name).replace(/^(the|a|an)\s+/i, '').split(/\s+/)[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const named = !!p.origin && !!first && new RegExp(`(^|[^A-Za-z])${first}([^A-Za-z]|$)`, 'i').test(String(reply || ''));
            if (p.following === s.player || named) {
                p.parent = to;
                accepted.push(`${p.name} is there too`);
            }
        }
    };

    // Where the scene ends: names an unnamed opening, or settles where an open-ended move ("I leave") went.
    const scene = data.scene && typeof data.scene === 'object' ? data.scene : null;
    if (scene?.place) {
        const sceneName = cleanName(scene.place);
        // A looser match counts when it points at where we already are ("the anime and gaming store" for "anime store").
        const loose = resolveRef(s, scene.place, { kinds: ['place'], minScore: 0.5 });
        const known = loose === here ? here : resolveRef(s, scene.place, { kinds: ['place'], minScore: 0.7 });
        const place = s.entities[here];
        if (known && known !== here) {
            if (openMove || policy === 'accept' || (fair && wayIsClear(here, known))) {
                player.parent = known;
                accepted.push(`${player.name} is now in ${nameOf(s, known)}`);
                if (!openMove) bringAlong(here, known);
                for (const d of doorsAt(s, here).map(id => s.entities[id])) {
                    if (decided.has(d.id) && d.between.includes(known)) Object.assign(d, { open: true, locked: false, undecided: false });
                }
            } else {
                flagged.push(`${player.name} is shown in ${nameOf(s, known)}, but is still in ${nameOf(s, here)}`);
            }
        } else if (!known && open && place?.unnamed) {
            place.aliases = [...new Set([...(place.aliases || []), place.name])];
            place.name = sceneName;
            place.proper = !/^(the|a|an)\s/i.test(String(scene.place).trim()) && /^[A-Z]/.test(String(scene.place).trim());
            place.unnamed = false;
            if (!place.desc && scene.description) place.desc = String(scene.description).slice(0, 200);
            accepted.push(`This place is ${sceneName}`);
        } else if (!known && open && (openMove || (fair && isOpenGround(s, here)))) {
            const id = makePlace(s, { name: scene.place, from: here, desc: String(scene.description || '').slice(0, 200) });
            player.parent = id;
            accepted.push(`New place: ${sceneName}; ${player.name} is now there`);
            if (!openMove) bringAlong(here, id);
        } else if (known === here && place && !place.desc && scene.description) {
            place.desc = String(scene.description).slice(0, 200);
        }
    }
    // Places the narration says exist: added to the map, reachable from where they were mentioned.
    if (open) {
        over('place', data.new_places, 3);
        for (const pl of list(data.new_places).slice(0, 3)) {
            if (!pl?.name) { skip('place', 'no name given'); continue; }
            const same = resolveRef(s, pl.name, { kinds: ['place'], minScore: 0.75 });
            if (same) { skip(`place ${q(pl.name)}`, `already known as ${q(nameOf(s, same))}`); continue; }
            const from = placeRef(pl.connected_to);
            const id = makePlace(s, { name: pl.name, from, desc: String(pl.description || '').slice(0, 200) });
            accepted.push(`New place: ${s.entities[id].name} (reached from ${nameOf(s, from)})`);
            const doorName = typeof pl.door === 'string' ? pl.door.trim() : '';
            if (doorName && !/^(none|null|no|n\/a)$/i.test(doorName)) {
                const d = makeDoor(s, { name: doorName, between: [from, id] });
                accepted.push(`New door: ${s.entities[d].name}`);
            }
        }
    }

    const sceneHere = placeOf(s, s.player);

    over('detail', data.details, 5);
    for (const d of list(data.details).slice(0, 5)) {
        const id = resolveRef(s, d?.about, { near: s.player });
        if (!d?.detail) { skip(`detail about ${q(d?.about)}`, 'no detail text'); continue; }
        if (!id) { skip(`detail ${q(d.detail)}`, `nothing in the world matches ${q(d.about)}`); continue; }
        if (addNote(s.entities[id], d.detail)) accepted.push(`${s.entities[id].name}: ${d.detail}`);
        else skip(`detail ${q(d.detail)}`, `${s.entities[id].name} already has this note`);
    }

    for (const p of Array.isArray(data.new_people) ? data.new_people : []) {
        if (!p?.name) { skip('character', 'no name given'); continue; }
        const named = sameAs(s, p);
        if (named) {
            // "the pedlar" turns out to be Tobin: one person, now with a name.
            const e = s.entities[named];
            e.aliases = [...new Set([...(e.aliases || []), e.name])];
            accepted.push(`${e.name} is ${String(p.name).trim()}`);
            e.name = String(p.name).trim();
            continue;
        }
        const match = resolveRef(s, p.name, { kinds: ['person'], minScore: 0.5 });
        if (match) {
            const e = s.entities[match];
            if (normalizeName(e.name) !== normalizeName(p.name)) {
                const oldTokens = tokens(e.name);
                const newTokens = new Set(tokens(p.name));
                if (oldTokens.every(t => newTokens.has(t))) {
                    // "Sergeant" -> "Sergeant Brann": the narrator gave them a fuller name. Keep it.
                    e.aliases = [...new Set([...(e.aliases || []), e.name])];
                    accepted.push(`${e.name} is now called ${p.name}`);
                    e.name = String(p.name).trim();
                } else if (!(e.aliases || []).some(a => normalizeName(a) === normalizeName(p.name))) {
                    e.aliases = [...(e.aliases || []), String(p.name).trim()];
                }
            }
            if (p.description) addNote(e, p.description);
            skip(`character ${q(p.name)}`, `already known as ${q(e.name)}`);
            continue;
        }
        const id = makePerson(s, { name: p.name, parent: placeRef(p.where), desc: p.description || '' });
        accepted.push(`New character: ${s.entities[id].name}`);
    }

    for (const it of Array.isArray(data.new_items) ? data.new_items : []) {
        if (!it?.name) { skip('item', 'no name given'); continue; }
        const existing = resolveRef(s, it.name, { kinds: ['item'], near: s.player, includeHidden: true, minScore: 0.75 });
        if (existing) { skip(`item ${q(it.name)}`, `already known as ${q(nameOf(s, existing))} (${nameOf(s, placeOf(s, existing)) || 'nowhere'})`); continue; }
        const holder = it.held_by ? resolveRef(s, it.held_by, { kinds: ['person'] }) : null;
        // The player gaining something from nowhere: fine where the world is open, not in a place an author wrote.
        if (holder === s.player && policy !== 'accept' && !(fair && isOpenGround(s, placeOf(s, s.player)))) {
            flagged.push(`${player.name} suddenly has ${article(it.name)}`);
            continue;
        }
        const box = it.in ? resolveRef(s, it.in, { kinds: ['item'], near: s.player, includeHidden: true, minScore: 0.6 }) : null;
        const inside = box && s.entities[box].container ? box : null;
        makeItem(s, {
            name: cleanName(it.name), parent: inside || holder || placeRef(it.where), desc: it.description || '', origin: 'narrator',
            container: it.container === true || CONTAINER_WORDS.test(it.name),
        });
        accepted.push(`New item: ${cleanName(it.name)}${holder ? ` (held by ${nameOf(s, holder)})` : inside ? ` (in ${nameOf(s, inside)})` : ''}`);
    }

    applyNotable(s, list(data.notable), decided, accepted, skip, q);

    for (const c of Array.isArray(data.changes) ? data.changes : []) {
        if (!c) continue;
        const who = resolveRef(s, c.who, { near: s.player });
        const what = c.what ? resolveRef(s, c.what, { near: s.player, includeHidden: true }) : null;
        const to = c.to ? resolveRef(s, c.to, { kinds: ['place'] }) : null;
        const desc = c.text || `${c.kind} ${c.what || ''}`.trim();
        let consistent = false;
        let apply = null;
        let ok = false; // under the fair policy: nothing settled stands in its way
        switch (c.kind) {
            case 'moved':
                consistent = !!who && !!to && placeOf(s, who) === to;
                if (who && to && s.entities[who].kind === 'person') apply = () => { s.entities[who].parent = to; };
                // People made during play go where the narrator sends them; the player only where the way is clear.
                ok = !!who && !!to && (who === s.player ? wayIsClear(placeOf(s, who), to) : grownThing(who));
                break;
            case 'gained':
                consistent = !!who && !!what && holderOf(s, what) === who;
                if (who && what) apply = () => { s.entities[what].parent = who; s.entities[what].hidden = false; };
                ok = grownThing(what) && !s.entities[what].hidden && closedContainersAround(s, what).length === 0;
                break;
            case 'lost':
                consistent = !!who && !!what && holderOf(s, what) !== who;
                if (who && what) apply = () => { s.entities[what].parent = placeOf(s, who); };
                ok = grownThing(what);
                break;
            case 'opened': case 'unlocked': {
                const e = what ? s.entities[what] : null;
                const l = e ? (e.kind === 'door' ? e : e.container) : null;
                consistent = !!l && (c.kind === 'opened' ? l.open : !l.locked);
                if (l) apply = () => { if (c.kind === 'opened') l.open = true; l.locked = false; l.undecided = false; };
                // Among things made during play, anyone can open what is not locked. A settled lock does not open
                // by narration alone, and an author's doors and boxes (which may be guarded) stay with the rules.
                ok = !!l && grownThing(what) && (l.undecided || (c.kind === 'opened' && !l.locked));
                break;
            }
            default: {
                // "injured", "other": nothing the rules track. Fair: keep it as a note on whoever it happened to.
                consistent = false;
                const e = who ? s.entities[who] : null;
                if (fair && c.text) {
                    if (e && grownThing(who)) addNote(e, c.text);
                    accepted.push(`Noted: ${String(c.text).slice(0, 120)}`);
                    continue;
                }
            }
        }
        if (consistent) continue;
        if ((policy === 'accept' || (fair && ok) || (what && decided.has(what))) && apply) {
            apply();
            accepted.push(`Change accepted: ${desc}`);
        } else {
            flagged.push(desc);
        }
    }

    // Lasting truths the narration established. Everyone present learns a public one.
    if (open) {
        over('fact', data.facts, 3);
        for (const f of list(data.facts).slice(0, 3)) {
            const text = String(f?.text || '').trim().replace(/\.$/, '');
            if (!text) { skip('fact', 'no text'); continue; }
            if (text.length > 200) { skip(`fact ${q(text)}`, `too long (${text.length} characters; the limit is 200)`); continue; }
            const words = new Set(tokens(text));
            const alike = x => {
                const other = new Set(tokens(x.text));
                const shared = [...words].filter(w => other.has(w)).length;
                return shared / Math.max(1, new Set([...words, ...other]).size) >= 0.6;
            };
            const held = Object.values(s.facts).find(alike);
            // Also against facts the user deleted by hand: those are not to come back.
            const gone = held ? null : Object.values(s.retired || {}).find(alike);
            if (held) { skip(`fact ${q(text)}`, `too similar to the fact ${q(held.text)}`); continue; }
            if (gone) { skip(`fact ${q(text)}`, `too similar to ${q(gone.text)}, which you deleted`); continue; }
            let id = `fact_${tokens(text).slice(0, 4).join('_') || 'x'}`;
            for (let n = 2; s.facts[id]; n++) id = `${id.replace(/_\d+$/, '')}_${n}`;
            const secret = f.secret === true;
            s.facts[id] = { id, text, truth: true, secret, reveals: null, origin: 'narrator' };
            const knowers = new Set(list(f.known_by).map(k => resolveRef(s, k, { kinds: ['person'] })).filter(Boolean));
            if (!secret) for (const p of peopleAt(s, sceneHere)) knowers.add(p);
            for (const who of knowers) addBelief(s, who, { src: 'saw', fact: id, val: true, text });
            accepted.push(`Fact: ${text}`);
        }
    }

    // An opened box the narrator was asked about: whatever the reply put in it (maybe nothing) is now all there is.
    for (const id of decided) {
        const c = s.entities[id].container;
        if (c && c.open && c.contentsDecided === false) c.contentsDecided = true;
    }

    // Whatever the helper managed: the chat's own character, named in the reply, is in the scene.
    const partner = meetPartner(s, reply);
    if (partner) accepted.push(`${s.entities[partner].name} is here`);

    // How much the helper reported, by kind, so the log can say "it found nothing" apart from "it was all left out".
    const reported = {};
    for (const k of ['new_places', 'new_people', 'new_items', 'details', 'facts', 'notable', 'changes']) {
        if (list(data[k]).length) reported[k.replace('new_', '')] = list(data[k]).length;
    }
    if (scene?.place) reported.scene = String(scene.place).slice(0, 60);
    return { ops: diffState(state, s), accepted, flagged, skipped, reported, state: s, unreadable: !json && !!String(extracted ?? '').trim() };
}

const NOTHING = /^(nothing|none|empty|n\/a|-)$/i;

/** Settle what notable things are: purpose, whether locked, what is inside. Never overrides what the author wrote. */
function applyNotable(s, notes, decided, accepted, skip = () => {}, q = String) {
    for (const n of notes.slice(4)) skip(`notable ${q(n?.what)}`, 'only 4 notable things are taken from one reply');
    for (const n of notes.slice(0, 4)) {
        if (!n || !n.what) continue;
        const id = resolveRef(s, n.what, { kinds: ['item', 'door', 'person'], near: s.player, includeHidden: true, minScore: 0.6 });
        const e = id ? s.entities[id] : null;
        if (!e) { skip(`notable ${q(n.what)}`, 'nothing in the world matches it'); continue; }
        if (id === s.player) { skip(`notable ${q(n.what)}`, 'that is your own character'); continue; }
        if (!e.origin) { skip(`notable ${q(n.what)}`, 'it comes from the written scenario, which keeps what its author gave it'); continue; }
        const said = String(n.purpose ?? '').trim().replace(/\.$/, '');
        if (said && e.purpose && said.slice(0, 200) !== e.purpose) skip(`purpose ${q(said)} for ${e.name}`, `its purpose was already settled: ${q(e.purpose)}`);
        const lk = e.kind === 'door' ? e : e.container;
        if (typeof n.locked === 'boolean' && lk && !lk.undecided && lk.locked !== n.locked) {
            skip(`${e.name} ${n.locked ? 'locked' : 'not locked'}`, `already settled as ${lk.locked ? 'locked' : 'not locked'}`);
        }
        const purpose = String(n.purpose ?? '').trim().replace(/\.$/, '');
        if (purpose && !e.purpose) {
            e.purpose = purpose.slice(0, 200);
            accepted.push(`${e.name}: ${e.purpose}`);
        }
        if (e.kind === 'item' && n.opens) {
            // A key the narrator gave a purpose: it now really opens that lock (never an author's lock).
            const lockId = resolveRef(s, n.opens, { kinds: ['door', 'item'], includeHidden: true, minScore: 0.6 });
            const target = lockId ? s.entities[lockId] : null;
            const tl = target ? (target.kind === 'door' ? target : target.container) : null;
            if (tl && target.origin && !tl.key) {
                tl.key = e.id;
                accepted.push(`${e.name} opens ${nameOf(s, lockId)}`);
            }
        }
        const lockGiven = typeof n.locked === 'boolean';
        const contents = Array.isArray(n.contents) ? n.contents : null;
        if (e.kind === 'item' && !e.container && (lockGiven || contents)) makeUndecidedContainer(e);
        const l = e.kind === 'door' ? e : e.container;
        if (!l) continue;
        if (lockGiven && l.undecided) {
            l.locked = n.locked;
            l.undecided = false;
            if (n.locked) l.open = false;
            accepted.push(`${e.name} is ${n.locked ? 'locked' : 'not locked'}`);
        }
        if (e.container && contents && e.container.contentsDecided === false) {
            const names = contents.map(x => cleanName(typeof x === 'string' ? x : x?.name || '')).filter(x => x && !NOTHING.test(x)).slice(0, 5);
            for (const name of names) {
                if (Object.values(s.entities).some(x => x.parent === e.id && normalizeName(x.name) === normalizeName(name))) continue;
                makeItem(s, { name, parent: e.id, origin: 'narrator' });
            }
            e.container.contentsDecided = true;
            accepted.push(`${e.name} holds ${names.length ? names.map(article).join(', ') : 'nothing'}`);
        }
    }
}
