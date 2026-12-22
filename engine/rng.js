import { hashString } from './util.js';

/**
 * Seeded random numbers (mulberry32). Every turn gets its own seed, stored with the turn,
 * so a turn always resolves the same way when replayed.
 */
export function makeRng(seed) {
    let a = parseInt(hashString(String(seed)), 16) >>> 0;
    const next = () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
        next,
        /** Roll one die with `sides` faces: 1..sides */
        d(sides = 20) {
            return 1 + Math.floor(next() * sides);
        },
        pick(list) {
            return list.length ? list[Math.floor(next() * list.length)] : undefined;
        },
    };
}

/**
 * A scripted roller for tests and for "what if" previews: returns the given rolls in order.
 */
export function scriptedRng(rolls) {
    const queue = [...rolls];
    return {
        next: () => 0.5,
        d(sides = 20) {
            const value = queue.length ? queue.shift() : Math.ceil(sides / 2);
            return Math.max(1, Math.min(sides, value));
        },
        pick(list) {
            return list[0];
        },
    };
}
