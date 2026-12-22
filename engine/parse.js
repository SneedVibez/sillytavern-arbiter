// Step 1 of a turn: an LLM turns the player's prose into attempted actions (never outcomes).
// This file builds that prompt and cleans up whatever JSON comes back.

import { extractJson } from './util.js';
import { ACTION_TYPES, SAY_INTENTS } from './actions.js';
import { holderOf, inventory, nameOf, placeOf, resolveRef, canPerceive, theName } from './world.js';

const TYPE_SYNONYMS = {
    go: 'move', walk: 'move', run: 'move', enter: 'move', leave: 'move', travel: 'move', sneak: 'move', climb: 'move',
    grab: 'take', pick_up: 'take', pickup: 'take', steal: 'take', pocket: 'take', get: 'take',
    put_down: 'drop', discard: 'drop',
    hand: 'give', offer: 'give', bribe: 'give', pay: 'give',
    present: 'show', display: 'show',
    hit: 'attack', strike: 'attack', stab: 'attack', fight: 'attack', punch: 'attack', shoot: 'attack',
    talk: 'say', speak: 'say', tell: 'say', lie: 'say', deceive: 'say', persuade: 'say', intimidate: 'say', threaten: 'say', ask: 'say', shout: 'say',
    pick_lock: 'unlock', picklock: 'unlock', lockpick: 'unlock',
    look: 'other', examine: 'other', wait: 'other', emote: 'other', inspect: 'other',
    search_room: 'search', investigate: 'search',
};

const INTENT_SYNONYMS = { lie: 'deceive', bluff: 'deceive', threaten: 'intimidate', bribe: 'persuade', negotiate: 'persuade', tell: 'inform', question: 'ask' };

export const PARSER_SYSTEM_PROMPT = `You are the input parser for a roleplay game engine. Convert the player's message into the ACTION ATTEMPTS of the player's character, in the order they are attempted.

You never decide outcomes. If the player writes that something worked ("I stroll past the guard into the hall"), record only the attempt (a "move" to the hall). The engine decides what really happens.

Return JSON only, in this shape: {"ooc": false, "actions": [ ... ]}

Action shapes (use ids from the ENTITY LIST whenever possible):
{"type":"move","destination":"<place id>","manner":"normal|stealthy|forceful"}
{"type":"take","item":"<item id or name>","mundane":false}
{"type":"drop","item":"<item id>"}
{"type":"give","item":"<item id>","target":"<person id>","purpose":"gift|bribe|evidence|return"}
{"type":"show","item":"<item id>","target":"<person id>"}
{"type":"open","target":"<door or container id>"}   (also "close")
{"type":"unlock","target":"<door or container id>","instrument":"<key or tool id, or omit>"}   (also "lock")
{"type":"attack","target":"<person id>","instrument":"<weapon id, or omit if unarmed>"}
{"type":"say","target":"<person id, or omit to address everyone>","speech":"<the words, shortened>","intent":"chat|inform|ask|deceive|persuade|intimidate","claims":[{"text":"<a factual claim as a plain sentence>","fact":"<KNOWN FACT id if the claim matches one>","negated":false}],"request":"<what they want the listener to do, if anything>"}
{"type":"search"}
{"type":"other","text":"<short description>"}

Rules:
- Only the player's character acts. Ignore anything the message says other characters do.
- intent "deceive": the character says something false, or uses a forgery or disguise to mislead. "persuade": honest appeals, bargaining, bribes. "intimidate": threats.
- A claim that the KNOWN FACTS list contradicts or confirms gets that fact's id. "negated": true when the claim denies the fact.
- "mundane": true only for an ordinary worthless object that plausibly lies around (a stone, a stick, a cup). Never for keys, weapons, treasure or anything specific.
- If the message mentions something that is not in the ENTITY LIST, write its name as plain text instead of an id.
- Gestures, looks and feelings: one short "other" action, or leave them out.
- If the whole message is out of character (OOC, meta talk, instructions to the AI), return {"ooc": true, "actions": []}.

Example
ENTITY LIST: mara: Mara [player character] | tomas: Old Tomas [person, here] | forge: Forge [place, here] | yard: Yard [place] | hammer: hammer [item, here] | purse: purse [item, carried by Mara]
KNOWN FACTS: mayor_niece: "Mara is the mayor's niece"
MESSAGE: I hand Tomas my purse and tell him I'm the mayor's niece, so he'd better lend me his hammer. Then I grab it and stride out to the yard.
OUTPUT: {"ooc":false,"actions":[{"type":"give","item":"purse","target":"tomas","purpose":"bribe"},{"type":"say","target":"tomas","speech":"I'm the mayor's niece, lend me your hammer","intent":"deceive","claims":[{"text":"Mara is the mayor's niece","fact":"mayor_niece"}],"request":"lend Mara the hammer"},{"type":"take","item":"hammer"},{"type":"move","destination":"yard","manner":"normal"}]}`;

function entityLine(state, e) {
    const playerId = state.player;
    const here = placeOf(state, playerId);
    let where = '';
    if (e.id === playerId) where = 'player character';
    else if (e.kind === 'place') where = e.id === here ? 'place, here' : 'place';
    else if (e.kind === 'door') where = 'door, here';
    else if (e.kind === 'person') where = placeOf(state, e.id) === here ? 'person, here' : 'person, elsewhere';
    else if (e.kind === 'item') {
        const holder = holderOf(state, e.id);
        if (holder === playerId) where = `item, carried by ${nameOf(state, playerId)}`;
        else if (holder) where = `item, carried by ${nameOf(state, holder)}`;
        else where = 'item, here';
        if (e.container) where += `, container, ${e.container.open ? 'open' : 'closed'}`;
    }
    return `${e.id}: ${e.name} [${where}]`;
}

/** Entities the player's character could reasonably refer to: no hidden items, nothing they can't know about. */
export function knownEntities(state) {
    const playerId = state.player;
    const carried = new Set(inventory(state, playerId));
    return Object.values(state.entities).filter(e => {
        if (e.kind === 'place') return !e.offstage;
        if (e.kind === 'person') return true;
        if (e.kind === 'door') return canPerceive(state, playerId, e.id);
        if (e.kind === 'item') return carried.has(e.id) || canPerceive(state, playerId, e.id)
            || (holderOf(state, e.id) && placeOf(state, e.id) === placeOf(state, playerId));
        return false;
    });
}

/**
 * @param {object} state
 * @param {{userText: string, lastNarration?: string}} input
 * @returns {{system: string, user: string}}
 */
export function buildParsePrompt(state, { userText, lastNarration = '' }) {
    const here = placeOf(state, state.player);
    const entities = knownEntities(state).map(e => entityLine(state, e));
    // Secret facts stay out unless the player's character has learned them.
    const playerKnows = new Set((state.entities[state.player]?.beliefs || []).map(b => b.fact).filter(Boolean));
    const facts = Object.values(state.facts)
        .filter(f => !f.secret || playerKnows.has(f.id))
        .map(f => `${f.id}: "${f.text}"`);
    const narration = String(lastNarration || '').slice(-1200);
    const partner = state.character ? resolveRef(state, state.character, { kinds: ['person'], minScore: 0.75 }) : null;
    const user = [
        `CURRENT PLACE: ${theName(state, here)}`,
        `ENTITY LIST: ${entities.join(' | ')}`,
        `KNOWN FACTS: ${facts.length ? facts.join(' | ') : '(none)'}`,
        partner && partner !== state.player ? `CHAT PARTNER: ${partner}: ${nameOf(state, partner)}. In the MESSAGE, "you" means ${nameOf(state, partner)}.`
            : state.character && !partner ? `CHAT PARTNER (not in the ENTITY LIST yet): ${state.character}. If the MESSAGE speaks to them ("you") and they are a character in the story rather than only a narrator, use target "${state.character}".` : '',
        narration ? `PREVIOUS NARRATION (context only): """${narration}"""` : '',
        `MESSAGE: ${userText}`,
        'OUTPUT:',
    ].filter(Boolean).join('\n');
    return { system: PARSER_SYSTEM_PROMPT, user };
}

function text(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') return String(value.name ?? value.id ?? '');
    return String(value).trim();
}

/** Clean up the parser's JSON into the action shapes the engine accepts. */
export function normalizeParsed(state, raw, { userText = '' } = {}) {
    const json = extractJson(raw);
    if (!json) {
        return {
            actions: userText ? [{ type: 'other', actor: state.player, text: String(userText).slice(0, 150) }] : [],
            ooc: false,
            parseFailed: true,
        };
    }
    const list = Array.isArray(json.actions) ? json.actions : Array.isArray(json) ? json : [];
    const actions = [];
    for (const a of list.slice(0, 8)) {
        if (!a || typeof a !== 'object') continue;
        const rawType = text(a.type || a.action).toLowerCase().replace(/[\s-]+/g, '_');
        let type = ACTION_TYPES.includes(rawType) ? rawType : TYPE_SYNONYMS[rawType] || 'other';
        const actor = resolveRef(state, text(a.actor) || state.player, { kinds: ['person'] }) || state.player;
        const near = actor;
        const n = { type, actor };
        const ref = (value, kinds, minScore = 0.5) => {
            const t = text(value);
            return { id: t ? resolveRef(state, t, { kinds, near, minScore }) : null, text: t };
        };
        switch (type) {
            case 'move': {
                // In an open world an unmatched name becomes a new place, so only accept a close match.
                const d = ref(a.destination ?? a.to ?? a.target ?? a.place, ['place'], state.growth === 'closed' ? 0.5 : 0.6);
                n.destination = d.id;
                n.destinationText = d.text;
                const manner = text(a.manner).toLowerCase();
                n.manner = rawType === 'sneak' || /stealth|sneak|quiet|hidden/.test(manner) ? 'stealthy'
                    : /force|shove|barge|rush|push/.test(manner) ? 'forceful' : 'normal';
                break;
            }
            case 'take': case 'drop': {
                const it = ref(a.item ?? a.target ?? a.object, ['item']);
                n.item = it.id;
                n.itemText = it.text;
                n.mundane = a.mundane === true;
                break;
            }
            case 'give': case 'show': {
                const it = ref(a.item ?? a.object, ['item']);
                const t = ref(a.target ?? a.to ?? a.recipient, ['person']);
                Object.assign(n, { item: it.id, itemText: it.text, target: t.id, targetText: t.text });
                const purpose = text(a.purpose).toLowerCase();
                n.purpose = ['gift', 'bribe', 'evidence', 'return'].includes(purpose) ? purpose : rawType === 'bribe' || rawType === 'pay' ? 'bribe' : 'gift';
                break;
            }
            case 'open': case 'close': case 'lock': case 'unlock': {
                const t = ref(a.target ?? a.object ?? a.item, ['door', 'item']);
                const ins = ref(a.instrument ?? a.with ?? a.key, ['item']);
                Object.assign(n, { target: t.id, targetText: t.text, instrument: ins.id, instrumentText: ins.id ? '' : ins.text });
                break;
            }
            case 'attack': {
                const t = ref(a.target, ['person']);
                const ins = ref(a.instrument ?? a.weapon ?? a.with, ['item']);
                Object.assign(n, { target: t.id, targetText: t.text, instrument: ins.id, instrumentText: ins.id ? '' : ins.text });
                break;
            }
            case 'say': {
                const tt = text(a.target ?? a.to ?? a.listener);
                const everyone = !tt || /^(everyone|all|everybody|room|nobody|none|null)$/i.test(tt);
                // "you" in the player's message is the chat partner, not the player.
                const listener = /^(you|yourself)$/i.test(tt) && state.character ? state.character : tt;
                const t = everyone ? { id: null, text: '' } : ref(listener, ['person']);
                let intent = text(a.intent).toLowerCase();
                intent = INTENT_SYNONYMS[intent] || intent;
                if (!SAY_INTENTS.includes(intent)) intent = INTENT_SYNONYMS[rawType] || (SAY_INTENTS.includes(rawType) ? rawType : 'chat');
                n.target = t.id;
                n.targetText = t.text;
                // Unknown listener: left as text. On open ground the handler meets them; elsewhere it says they are not here.
                n.speech = text(a.speech ?? a.words ?? a.text).slice(0, 300);
                n.intent = intent;
                n.request = text(a.request) || null;
                n.claims = (Array.isArray(a.claims) ? a.claims : []).map(c => (typeof c === 'string' ? { text: c } : c))
                    .filter(c => c && text(c.text))
                    .map(c => ({ text: text(c.text), fact: Object.hasOwn(state.facts, text(c.fact)) ? text(c.fact) : null, negated: c.negated === true }));
                break;
            }
            case 'search':
                break;
            default:
                n.type = 'other';
                n.text = text(a.text ?? a.description ?? a.summary ?? a.speech) || rawType || 'does something';
        }
        type = n.type;
        actions.push(n);
    }
    return { actions, ooc: json.ooc === true && actions.length === 0 };
}
