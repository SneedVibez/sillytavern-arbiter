// World model: everything is an entity in one containment tree.
// A person's parent is a place; an item's parent is a place, a person or a container item.
// Moving something means changing its parent, so inventory and location can never disagree.

import { clone, midSentence, normalizeName, tokens, slug } from './util.js';

export const DEFAULT_TRAITS = { bravery: 0.5, loyalty: 0.5, temper: 0.5, greed: 0.3 };
const MAX_BELIEFS = 40;

function substitutePlayerName(scenario, playerName) {
    if (!playerName) return scenario;
    const escaped = JSON.stringify(String(playerName)).slice(1, -1);
    return JSON.parse(JSON.stringify(scenario).replace(/\{\{user\}\}/gi, escaped));
}

/**
 * Build the initial world state from a scenario description (see scenarios/keep-gate.js for the format).
 * @param {object} scenario
 * @param {{playerName?: string}} [options] playerName replaces {{user}} everywhere in the scenario.
 */
export function createState(scenario, { playerName, characterName } = {}) {
    const sc = substitutePlayerName(clone(scenario), playerName);
    const state = {
        v: 1,
        scenarioId: sc.id || 'scenario',
        title: sc.title || 'Untitled scenario',
        player: sc.player || 'player',
        turn: 0,
        time: sc.start?.time ?? null,
        quiet: 0,
        qualities: { tension: 0, alarm: 0, ...(sc.qualities || {}) },
        entities: {},
        facts: {},
        // Facts the user deleted by hand. Kept aside so the same fact is not simply learned again.
        retired: {},
        storylets: clone(sc.storylets || []),
        fired: [],
        firedAt: {},
        pending: [],
        style: sc.style || '',
        // 'open': the world grows during play (new places, people, items, facts). 'closed': only what the scenario defines.
        growth: sc.growth === 'closed' ? 'closed' : 'open',
        // The name the chat's other side writes as (the SillyTavern character): a person in the scene, or just a narrator.
        character: sc.character || characterName || null,
    };

    for (const [id, p] of Object.entries(sc.places || {})) {
        state.entities[id] = {
            id, kind: 'place', name: p.name || id, aliases: p.aliases || [], desc: p.desc || '', notes: [], origin: p.origin || 'author', unnamed: !!p.unnamed,
            parent: null, offstage: !!p.offstage,
            exits: (p.exits || []).map(e => ({ to: e.to, door: e.door || null, guard: e.guard || null })),
        };
    }
    // Add missing reverse exits so authors only have to describe a connection once.
    for (const place of Object.values(state.entities)) {
        for (const exit of place.exits) {
            const other = state.entities[exit.to];
            if (other?.kind === 'place' && !other.exits.some(e => e.to === place.id)) {
                other.exits.push({ to: place.id, door: exit.door, guard: null });
            }
        }
    }

    for (const [id, d] of Object.entries(sc.doors || {})) {
        let between = d.between;
        if (!Array.isArray(between) || between.length !== 2) {
            between = Object.values(state.entities)
                .filter(e => e.kind === 'place' && e.exits.some(x => x.door === id))
                .map(e => e.id)
                .slice(0, 2);
        }
        state.entities[id] = {
            id, kind: 'door', name: d.name || id, aliases: d.aliases || [], desc: d.desc || '', notes: [],
            parent: null, between, open: !!d.open, locked: !!d.locked, key: d.key || null, lockDC: d.lockDC ?? 15,
        };
    }

    for (const [id, p] of Object.entries(sc.people || {})) {
        const hp = p.hp ?? 8;
        state.entities[id] = {
            id, kind: 'person', name: p.name || id, aliases: p.aliases || [], desc: p.desc || '', notes: [],
            parent: p.at || null,
            hp, maxHp: p.maxHp ?? hp,
            status: p.status || 'ok',
            skills: { ...(p.skills || {}) },
            traits: { ...DEFAULT_TRAITS, ...(p.traits || {}) },
            role: p.role || null,
            allies: p.allies || [],
            attitude: { ...(p.attitude || {}) },
            suspicion: {},
            convinced: {},
            hostile: {},
            beliefs: [],
            goal: p.goal || '',
        };
    }

    for (const [id, it] of Object.entries(sc.items || {})) {
        state.entities[id] = {
            id, kind: 'item', name: it.name || id, aliases: it.aliases || [], desc: it.desc || '', notes: [],
            parent: it.in || it.at || null,
            portable: it.portable !== false,
            hidden: !!it.hidden,
            findDC: it.findDC ?? 12,
            tags: it.tags || [],
            value: it.value ?? 0,
            weapon: it.weapon || null,
            container: it.container ? {
                open: !!it.container.open,
                locked: !!it.container.locked,
                key: it.container.key || null,
                lockDC: it.container.lockDC ?? 15,
            } : null,
        };
    }
    for (const [id, p] of Object.entries(sc.people || {})) {
        for (const itemId of p.carrying || []) {
            if (state.entities[itemId]) state.entities[itemId].parent = id;
        }
    }

    for (const [id, f] of Object.entries(sc.facts || {})) {
        const truth = f.truth !== false;
        state.facts[id] = { id, text: f.text || id, truth, secret: !!f.secret, reveals: f.reveals || null };
        for (const who of f.knownBy || []) {
            addBelief(state, who, { src: 'start', fact: id, val: truth, text: factText(state, id, truth) });
        }
    }
    // A scenario that cannot be played is refused here, not discovered later as a crash.
    const player = state.entities[state.player];
    if (!player || player.kind !== 'person') throw new Error(`The scenario's player ("${state.player}") is not one of its people.`);
    if (!placeOf(state, state.player)) throw new Error(`The player's starting place ("${player.parent ?? 'none'}") is not one of the scenario's places.`);
    return state;
}

/**
 * Corrections the user made to the fact list by hand: {factId: {deleted?: true, truth?: boolean}}.
 * Applied on top of a rebuilt state, so they hold however the messages are swiped or deleted.
 * A deleted fact is forgotten by everyone and set aside; flipping a fact's truth also corrects everyone
 * who saw it for themselves (what someone was merely told stays as they were told it).
 */
export function applyFactEdits(state, edits) {
    for (const [id, e] of Object.entries(edits || {})) {
        const fact = Object.hasOwn(state.facts, id) ? state.facts[id] : null;
        if (!fact || !e) continue;
        const people = Object.values(state.entities).filter(p => p.kind === 'person' && Array.isArray(p.beliefs));
        if (e.deleted) {
            (state.retired ||= {})[id] = fact;
            delete state.facts[id];
            for (const p of people) p.beliefs = p.beliefs.filter(b => b.fact !== id);
        } else if (typeof e.truth === 'boolean' && e.truth !== fact.truth) {
            fact.truth = e.truth;
            for (const p of people) {
                for (const b of p.beliefs) {
                    if (b.fact === id && b.src === 'saw') { b.val = e.truth; b.text = factText(state, id, e.truth); }
                }
            }
        }
    }
    return state;
}

/** Who holds a belief about this fact, and what they think: [{id, name, val}]. */
export function knowersOf(state, factId) {
    return Object.values(state.entities)
        .filter(p => p.kind === 'person')
        .map(p => ({ id: p.id, name: p.name, val: p.beliefs?.find(b => b.fact === factId)?.val }))
        .filter(k => k.val !== undefined);
}

/** Text for "fact X is true/false", e.g. "It is not true that Wren is the Duke's son". */
export function factText(state, factId, value = true) {
    const fact = state.facts[factId];
    if (!fact) return String(factId);
    if (value) return fact.text;
    return `It is not true that ${midSentence(fact.text)}`;
}

export function entity(state, id) {
    return id ? state.entities[id] ?? null : null;
}

export function nameOf(state, id) {
    return state.entities[id]?.name ?? String(id ?? 'someone');
}

/** "the Gatehouse" for places/items/doors, plain name for people. */
export function theName(state, id) {
    const e = state.entities[id];
    if (!e) return String(id);
    if (e.kind === 'person' || e.proper || /^the\s/i.test(e.name)) return e.name;
    return `the ${e.name}`;
}

/** Place an entity is ultimately in (walks up the containment tree). */
export function placeOf(state, id) {
    let cur = state.entities[id];
    const seen = new Set();
    while (cur && cur.kind !== 'place') {
        if (seen.has(cur.id)) return null;
        seen.add(cur.id);
        cur = cur.parent ? state.entities[cur.parent] : null;
    }
    return cur ? cur.id : null;
}

/** Person carrying an item (directly or inside a container they carry), or null. */
export function holderOf(state, itemId) {
    let cur = state.entities[itemId];
    const seen = new Set();
    while (cur && cur.parent) {
        if (seen.has(cur.id)) return null;
        seen.add(cur.id);
        const parent = state.entities[cur.parent];
        if (!parent) return null;
        if (parent.kind === 'person') return parent.id;
        if (parent.kind === 'place') return null;
        cur = parent;
    }
    return null;
}

export function holds(state, personId, itemId) {
    return !!itemId && holderOf(state, itemId) === personId;
}

/** Closed containers between an item and the open air (nearest first). */
export function closedContainersAround(state, itemId) {
    const result = [];
    let cur = state.entities[itemId];
    const seen = new Set();
    while (cur && cur.parent && !seen.has(cur.id)) {
        seen.add(cur.id);
        const parent = state.entities[cur.parent];
        if (!parent || parent.kind !== 'item') break;
        if (parent.container && !parent.container.open) result.push(parent.id);
        cur = parent;
    }
    return result;
}

export function isConscious(person) {
    return !!person && person.kind === 'person' && person.status !== 'down';
}

/** People in a place. By default only those awake. */
export function peopleAt(state, placeId, { includeDown = false } = {}) {
    return Object.values(state.entities)
        .filter(e => e.kind === 'person' && e.parent === placeId && (includeDown || e.status !== 'down'))
        .map(e => e.id);
}

export function inventory(state, personId) {
    return Object.values(state.entities)
        .filter(e => e.kind === 'item' && holderOf(state, e.id) === personId)
        .map(e => e.id);
}

/** Items lying in a place that anyone there could see (not carried, not hidden, not in a closed box). */
export function visibleItemsAt(state, placeId) {
    return Object.values(state.entities)
        .filter(e => e.kind === 'item' && !e.hidden && placeOf(state, e.id) === placeId && !holderOf(state, e.id)
            && closedContainersAround(state, e.id).length === 0)
        .map(e => e.id);
}

export function hiddenItemsAt(state, placeId) {
    return Object.values(state.entities)
        .filter(e => e.kind === 'item' && e.hidden && placeOf(state, e.id) === placeId && !holderOf(state, e.id))
        .map(e => e.id);
}

export function doorsAt(state, placeId) {
    return Object.values(state.entities)
        .filter(e => e.kind === 'door' && e.between.includes(placeId))
        .map(e => e.id);
}

export function exitsFrom(state, placeId) {
    return state.entities[placeId]?.exits ?? [];
}

/** Shortest route between two places (breadth-first), as a list of exits. Off-stage places are skipped. */
export function findPath(state, from, to) {
    if (from === to) return [];
    const queue = [from];
    const prev = new Map([[from, null]]);
    while (queue.length) {
        const cur = queue.shift();
        for (const exit of exitsFrom(state, cur)) {
            const next = state.entities[exit.to];
            if (!next || next.kind !== 'place' || prev.has(exit.to)) continue;
            if (next.offstage && exit.to !== to) continue;
            prev.set(exit.to, { from: cur, exit });
            if (exit.to === to) {
                const path = [];
                let step = exit.to;
                while (prev.get(step)) {
                    path.unshift(prev.get(step).exit);
                    step = prev.get(step).from;
                }
                return path;
            }
            queue.push(exit.to);
        }
    }
    return null;
}

/** Can the person perceive the entity from where they are? */
export function canPerceive(state, observerId, targetId) {
    const target = state.entities[targetId];
    if (!target) return false;
    const here = placeOf(state, observerId);
    if (target.kind === 'door') return target.between.includes(here);
    if (target.kind === 'place') return target.id === here;
    if (target.kind === 'item' && target.hidden) return false;
    if (placeOf(state, targetId) !== here) return false;
    if (target.kind === 'item' && closedContainersAround(state, targetId).length) return holderOf(state, targetId) === observerId;
    return true;
}

// ---------------------------------------------------------------------------------------------
// Beliefs: every person has their own list of things they know or believe, which can be wrong.

export function addBelief(state, personId, belief) {
    const person = state.entities[personId];
    if (!person || person.kind !== 'person') return;
    const entry = { t: state.turn, ...belief };
    if (entry.fact) {
        const existing = person.beliefs.find(b => b.fact === entry.fact);
        if (existing && existing.src === 'start' && existing.val === entry.val) return;
        person.beliefs = person.beliefs.filter(b => b.fact !== entry.fact);
    } else if (person.beliefs.some(b => b.text === entry.text)) {
        return;
    }
    person.beliefs.push(entry);
    if (person.beliefs.length > MAX_BELIEFS) {
        const keep = person.beliefs.filter(b => b.src === 'start');
        const rest = person.beliefs.filter(b => b.src !== 'start');
        person.beliefs = [...keep, ...rest.slice(-(MAX_BELIEFS - keep.length))];
    }
}

/** What a person believes about a fact: true/false, or undefined if they have no idea. */
export function beliefAbout(state, personId, factId) {
    const person = state.entities[personId];
    return person?.beliefs?.find(b => b.fact === factId)?.val;
}

// ---------------------------------------------------------------------------------------------
// Entity resolution: map the names an LLM (or player) uses onto entity ids.

function nameScore(query, candidateNames) {
    const q = normalizeName(query);
    if (!q) return 0;
    const qTokens = new Set(tokens(q));
    let best = 0;
    for (const name of candidateNames) {
        const n = normalizeName(name);
        if (!n) continue;
        if (n === q) return 1;
        const nTokens = new Set(tokens(n));
        let shared = 0;
        for (const t of qTokens) if (nTokens.has(t)) shared++;
        if (shared) {
            const union = new Set([...qTokens, ...nTokens]).size;
            // A short reference inside a fuller name ("brann" -> "sergeant brann") is nearly exact. The other way
            // round ("road" inside "mill road") is weak: the longer phrase may well name something else.
            const contained = shared === qTokens.size ? 0.75 : shared === nTokens.size ? 0.5 : 0;
            best = Math.max(best, shared / union, contained);
        }
    }
    return best;
}

/**
 * Find the entity a reference points at.
 * @param {object} state
 * @param {string} ref id or name
 * @param {{kinds?: string[], near?: string, includeHidden?: boolean, minScore?: number}} [opts]
 *   near: a person id; entities they can perceive or carry win ties.
 */
export function resolveRef(state, ref, { kinds = null, near = null, includeHidden = false, minScore = 0.5 } = {}) {
    if (ref === null || ref === undefined || ref === '') return null;
    const raw = String(ref).trim();
    // Own entries only: a model answering "constructor" must not reach JavaScript's built-ins.
    const direct = Object.hasOwn(state.entities, raw) ? state.entities[raw] : null;
    if (direct && (!kinds || kinds.includes(direct.kind))) return raw;
    const pronoun = normalizeName(raw);
    if (['me', 'i', 'myself', 'you', 'yourself', 'player', 'user'].includes(pronoun) && (!kinds || kinds.includes('person'))) {
        return state.player;
    }
    let bestId = null;
    let bestScore = 0;
    for (const e of Object.values(state.entities)) {
        if (!e || !e.id || !e.name) continue; // never trip over a damaged entry
        if (kinds && !kinds.includes(e.kind)) continue;
        if (e.kind === 'item' && e.hidden && !includeHidden) continue;
        let score = nameScore(raw, [e.name, e.id.replace(/_/g, ' '), ...(e.aliases || [])]);
        if (!score) continue;
        if (near && (canPerceive(state, near, e.id) || holderOf(state, e.id) === near)) score += 0.15;
        if (score > bestScore) { bestScore = score; bestId = e.id; }
    }
    return bestScore >= minScore ? bestId : null;
}

/** A fresh id that is not taken yet, based on a name. */
export function freshId(state, name) {
    const base = slug(name);
    let id = base;
    let n = 2;
    while (state.entities[id]) id = `${base}_${n++}`;
    return id;
}

/** Add a place that was not in the scenario, connected both ways to `from` (no door). */
export function makePlace(state, { name, from = null, desc = '', origin = 'grown', unnamed = false }) {
    // "Hollin Wood" is a proper name (no article); "the ruined mill" and "north road" take "the".
    const raw = String(name).trim();
    const proper = !/^(the|a|an)\s/i.test(raw) && /^[A-Z]/.test(raw);
    const clean = raw.replace(/^(the|a|an)\s+/i, '').replace(/[.!?]+$/, '').slice(0, 60);
    const id = freshId(state, clean);
    state.entities[id] = {
        id, kind: 'place', name: clean, aliases: [], desc, notes: [], parent: null, offstage: false,
        origin, unnamed, proper, exits: from ? [{ to: from, door: null, guard: null }] : [],
    };
    if (from && state.entities[from]?.kind === 'place') state.entities[from].exits.push({ to: id, door: null, guard: null });
    return id;
}

/** True where the world may still grow: an open world, in a place that was not hand-written by the author. */
export function isOpenGround(state, placeId) {
    return state.growth !== 'closed' && state.entities[placeId]?.origin === 'grown';
}

// Things that can be opened and may hold something. Big ones can't be carried off.
export const CONTAINER_WORDS = /\b(chest|box|lockbox|strongbox|coffer|casket|crate|trunk|cabinet|wardrobe|cupboard|drawers?|safe|barrel|sack|satchel|bag|pouch|purse|urn|footlocker|reliquary|sarcophagus|coffin)\b/i;
// Containers that have no lock to speak of: only what is inside is ever undecided.
export const UNLOCKABLE = /\b(barrel|sack|bag|pouch|purse|satchel|urn|basket|bucket|jar|pot|crate|bundle)\b/i;
const LOCKPICK_WORDS = /\b(lock\s?picks?|picklocks?|thieves'? tools|skeleton keys?)\b/i;
const FIXED_CONTAINER = /\b(chest|trunk|cabinet|wardrobe|cupboard|drawers?|safe|barrel|crate|sarcophagus|coffin|footlocker)\b/i;

/**
 * A container or door the narrator introduced but nobody has settled yet: whether it is locked
 * (and, for a container, what is in it) is decided the first time it matters, then held.
 */
export function isUndecided(e) {
    if (!e) return false;
    if (e.kind === 'door') return !!e.undecided;
    return !!e.container && (e.container.undecided || e.container.contentsDecided === false);
}

/** Turn an item into a container whose lock and contents are still undecided. */
export function makeUndecidedContainer(e) {
    e.container = { open: false, locked: false, key: null, lockDC: 15, undecided: !UNLOCKABLE.test(e.name), contentsDecided: false };
    if (FIXED_CONTAINER.test(e.name)) e.portable = false;
    return e;
}

/** Add an item that was not in the scenario (improvised by the player or introduced by the narrator). */
export function makeItem(state, { name, parent = null, desc = '', portable = true, origin = 'improvised', container = false }) {
    const id = freshId(state, name);
    state.entities[id] = {
        id, kind: 'item', name: String(name).trim(), aliases: [], desc, notes: [], parent,
        portable, hidden: false, findDC: 12, tags: [], value: 0, weapon: null, container: null, origin,
    };
    if (container) makeUndecidedContainer(state.entities[id]);
    // Tools the rules care about, recognised by name when the narrator (not an author) brings them in.
    if (LOCKPICK_WORDS.test(name)) state.entities[id].tags.push('lockpick');
    return id;
}

/** Add a door between two connected places (the narrator described one). Undecided until settled. */
export function makeDoor(state, { name, between }) {
    const [a, b] = between;
    const id = freshId(state, String(name).replace(/^(the|a|an)\s+/i, ''));
    state.entities[id] = {
        id, kind: 'door', name: String(name).trim().replace(/^(the|a|an)\s+/i, '').slice(0, 60), aliases: [], desc: '', notes: [],
        parent: null, between: [a, b], open: false, locked: false, key: null, lockDC: 15, undecided: true, origin: 'narrator',
    };
    for (const [from, to] of [[a, b], [b, a]]) {
        const place = state.entities[from];
        const exit = place?.exits?.find(e => e.to === to);
        if (exit) exit.door = id;
        else place?.exits?.push({ to, door: id, guard: null });
    }
    return id;
}

/**
 * The chat's character (the SillyTavern card), as a person, when the text shows them in the story.
 * A rule, not a model call: in an open world, if the card's name is a personal name ("Mei", not "The Road
 * North") that is not in the world yet and the text names it, they are added where the player is.
 * Returns their id, or null.
 */
export function meetPartner(state, text) {
    const name = String(state.character || '').trim();
    if (state.growth === 'closed' || !name || name === state.entities[state.player]?.name) return null;
    if (/^(the|a|an)\s/i.test(name) || !/^[A-Z]/.test(name)) return null; // narrator cards are usually "The ..."
    if (resolveRef(state, name, { kinds: ['person'], minScore: 0.75 })) return null;
    const first = name.split(/\s+/)[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`(^|[^A-Za-z])${first}([^A-Za-z]|$)`).test(String(text || ''))) return null;
    const here = placeOf(state, state.player);
    if (!here) return null;
    return makePerson(state, { name, parent: here, origin: 'narrator' });
}

/** Add a person that was not in the scenario (introduced by the narrator). Ordinary stats. */
export function makePerson(state, { name, parent = null, desc = '', origin = 'narrator' }) {
    const id = freshId(state, name);
    state.entities[id] = {
        id, kind: 'person', name: String(name).trim(), aliases: [], desc, notes: [], parent,
        hp: 6, maxHp: 6, status: 'ok', skills: {}, traits: { ...DEFAULT_TRAITS }, role: null, allies: [],
        attitude: {}, suspicion: {}, convinced: {}, hostile: {}, beliefs: [], goal: '', origin,
    };
    return id;
}

/** "a dagger", "an iron key", "some lockpicks" (plural guess), unchanged if it already has one. */
const MASS_NOUNS = /\b(grain|water|sand|dust|ash|ashes|bread|meat|wine|ale|beer|oil|gold|silver|copper|straw|hay|food|flour|salt|tar|blood|cloth|rope|wood|coal|mud|soot|filth|rubbish|junk|treasure)$/i;

export function article(name) {
    const s = String(name ?? '').trim();
    if (/^(the|a|an|some)\s/i.test(s)) return s;
    // "pouch of copper coins": the pouch decides, not the coins.
    const head = s.split(/\s+of\s+/i)[0];
    if (/[^s]s$/i.test(head) || MASS_NOUNS.test(head)) return `some ${s}`;
    return /^[aeiou]/i.test(s) ? `an ${s}` : `a ${s}`;
}
