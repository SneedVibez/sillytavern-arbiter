// Simple messages don't need an LLM to be understood. This recognises a few plain shapes locally
// ("I go to the inn", "I search the room", "(OOC: brb)") and returns null for everything else,
// which then goes to the parser LLM as usual. It is deliberately timid: when in doubt, it says null.

import { normalizeName } from './util.js';
import { peopleAt, placeOf, resolveRef } from './world.js';

const OOC = /^\s*(\(\(.*\)\)|\(\s*ooc\b.*\)|ooc\s*:.*|\/\/.*|\[\s*ooc\b.*\])\s*$/is;
const MOVE = /^(?:i\s+|{actor}\s+)?(?:go|goes|walk|walks|head|heads|run|runs|return|returns|step|steps|move|moves|wander|wanders|make my way|makes (?:his|her|their) way)\s+(?:back\s+)?(?:(?:in)?to|into|toward|towards|over to|across to|down to|up to|out to|inside|in)\s+(.+)$/i;
const LEAVE = /^(?:i\s+|{actor}\s+)?(?:leave|leaves|head out|heads out|set off|sets off|walk away|walks away|move on|moves on)$/i;
const SEARCH = /^(?:i\s+|{actor}\s+)?(?:search|searches|look around|looks around|rummage around|rummages around)(?:\s+(?:the\s+)?(?:room|area|place|here|around|everywhere|carefully|thoroughly))*$/i;
const WAIT = /^(?:i\s+|{actor}\s+)?(?:wait|waits|nod|nods|shrug|shrugs|smile|smiles|sigh|sighs|laugh|laughs|sit down|sits down|stand up|stands up|listen|listens|yawn|yawns|stretch|stretches)(?:\s+(?:quietly|silently|patiently|a moment|for a moment|for a while|again))*$/i;
const GREETING = /^(?:hi|hello|hey|greetings|good (?:morning|evening|day|afternoon)|thanks|thank you|bye|goodbye|farewell|cheers)(?:\s+(?:there|again|all|everyone|friend))*$/i;

/** One plain sentence, without asterisk or quote wrapping, or null when the message is more than that. */
function oneSentence(text) {
    const t = String(text).trim().replace(/^\*+|\*+$/g, '').trim();
    const body = t.replace(/[.!]+$/, '').trim();
    if (!body || body.length > 120 || /[.!?;:"\u201c\u201d*\n]/.test(body) || /,/.test(body)) return null;
    return body;
}

/**
 * @param {object} state world before the turn
 * @param {string} text the user's message
 * @returns {{actions: object[], ooc: boolean, quick: true}|null}
 */
export function quickParse(state, text) {
    const raw = String(text ?? '').trim();
    if (!raw) return null;
    if (OOC.test(raw)) return { actions: [], ooc: true, quick: true };
    const player = state.entities[state.player];
    const actorPattern = player ? player.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : 'nobody';
    const re = r => new RegExp(r.source.replace('{actor}', actorPattern), r.flags);
    const act = (a) => ({ actions: [{ actor: state.player, ...a }], ooc: false, quick: true });

    // A lone short greeting in quotes: plain chat to everyone present.
    const quoted = raw.match(/^["\u201c]([^"\u201c\u201d]+)["\u201d]$/);
    if (quoted) {
        const words = quoted[1].trim().replace(/[.!,]+$/, '');
        // Nobody else here: who is being greeted is a judgement call (the chat partner?), so the parser makes it.
        const others = peopleAt(state, placeOf(state, state.player)).filter(id => id !== state.player);
        if (!others.length) return null;
        return GREETING.test(words) ? act({ type: 'say', target: null, targetText: '', speech: words, intent: 'chat', claims: [], request: null }) : null;
    }

    const body = oneSentence(raw);
    if (!body) return null;
    if (re(LEAVE).test(body)) return act({ type: 'move', destination: null, destinationText: 'away', manner: 'normal' });
    if (re(SEARCH).test(body)) return act({ type: 'search' });
    if (re(WAIT).test(body)) return act({ type: 'other', text: body.replace(/^i\s+/i, '') });
    const m = body.match(re(MOVE));
    if (m) {
        // Only a place the world already knows, matched closely. Anything else ("the old mill", "north",
        // "after the thief") needs the parser's judgement.
        const target = m[1].trim();
        if (/\b(and|then|with|after|while|but)\b/i.test(target)) return null;
        const id = resolveRef(state, target, { kinds: ['place'], minScore: 0.75 });
        const place = id ? state.entities[id] : null;
        if (!place || place.offstage) return null;
        if (normalizeName(place.name) !== normalizeName(target) && !(place.aliases || []).some(a => normalizeName(a) === normalizeName(target))) {
            // Close but not exact ("the castle" for "Castle Road"): leave it to the parser.
            if (resolveRef(state, target, { kinds: ['place'], minScore: 0.95 }) !== id) return null;
        }
        return act({ type: 'move', destination: id, destinationText: target, manner: 'normal' });
    }
    return null;
}
