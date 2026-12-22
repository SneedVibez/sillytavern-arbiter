// Small helpers shared by the engine. No dependencies; runs in browsers and Node.

export function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function deepEqual(a, b) {
    if (a === b) return true;
    if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
        return true;
    }
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
    return true;
}

/** FNV-1a 32-bit hash, hex encoded. Used for seeds and for detecting edited messages. */
export function hashString(input) {
    const s = String(input ?? '');
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}

const STOP_WORDS = new Set(['the', 'a', 'an', 'my', 'his', 'her', 'their', 'its', 'this', 'that', 'of', 'to', 'some', 'your', 'our']);

/** Lower-case, strip punctuation and articles: "The Gate-Guard's" -> "gate guard's". */
export function normalizeName(value) {
    return String(value ?? '')
        .toLowerCase()
        .replace(/[\u2018\u2019]/g, '\'')
        .replace(/[^a-z0-9' ]+/g, ' ')
        .split(/\s+/)
        .filter(w => w && !STOP_WORDS.has(w))
        .join(' ')
        .replace(/'s\b/g, '')
        .trim();
}

export function tokens(value) {
    return normalizeName(value).split(' ').filter(Boolean);
}

export function slug(value) {
    const s = normalizeName(value).replace(/'/g, '').replace(/\s+/g, '_');
    return s || 'thing';
}

/** "a", "a and b", "a, b and c" */
export function listJoin(items, conjunction = 'and') {
    const list = items.filter(Boolean);
    if (list.length <= 1) return list.join('');
    return `${list.slice(0, -1).join(', ')} ${conjunction} ${list[list.length - 1]}`;
}

export function capitalize(text) {
    const s = String(text ?? '');
    return s.charAt(0).toUpperCase() + s.slice(1);
}

export function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

/**
 * Pull the first JSON object out of an LLM reply. Handles code fences, chatter before/after,
 * smart quotes and trailing commas. Returns null if nothing parseable is found.
 */
export function extractJson(text) {
    if (text && typeof text === 'object') return text;
    let s = String(text ?? '');
    s = s.replace(/```(?:json)?/gi, '');
    const start = s.indexOf('{');
    if (start === -1) return null;
    // Scan for the matching closing brace, respecting strings.
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < s.length; i++) {
        const ch = s[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') inString = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) { end = i; break; }
        }
    }
    const candidate = end === -1 ? s.slice(start) : s.slice(start, end + 1);
    const attempts = [
        candidate,
        candidate.replace(/[\u201C\u201D]/g, '"').replace(/,\s*([}\]])/g, '$1'),
    ];
    if (end === -1) {
        // Truncated output: try closing open brackets.
        let fixed = attempts[1];
        const opens = [];
        let str = false; let esc = false;
        for (const ch of fixed) {
            if (str) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') str = false; continue; }
            if (ch === '"') str = true;
            else if (ch === '{' || ch === '[') opens.push(ch);
            else if (ch === '}' || ch === ']') opens.pop();
        }
        if (str) fixed += '"';
        fixed = fixed.replace(/,\s*$/, '');
        while (opens.length) fixed += opens.pop() === '{' ? '}' : ']';
        attempts.push(fixed);
    }
    for (const attempt of attempts) {
        try {
            const parsed = JSON.parse(attempt);
            if (parsed && typeof parsed === 'object') return parsed;
        } catch { /* try next */ }
    }
    return null;
}

const LEADING_LOWER = new Set(['the', 'a', 'an', 'it', 'there', 'this', 'that', 'these', 'those', 'some', 'his', 'her', 'their', 'its', 'one', 'no', 'every', 'all']);

/** Lower-case a sentence's first letter for use after "that ...", but keep names: "that Wren is the Duke's son". */
export function midSentence(text) {
    const s = String(text ?? '');
    const first = s.split(/\s/)[0].toLowerCase();
    return LEADING_LOWER.has(first) ? s.charAt(0).toLowerCase() + s.slice(1) : s;
}
