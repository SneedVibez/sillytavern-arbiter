// Event sourcing: a turn is stored as the list of changes it made to the state.
// Replaying the changes of the messages that are still in the chat rebuilds the world,
// so deleting or swiping a message rolls the world back with no extra bookkeeping.

import { clone, deepEqual, isPlainObject } from './util.js';

/**
 * Compute the operations that turn `before` into `after`.
 * Ops: {p: path, v: value} set, {p: path, d: 1} delete, {p: path, a: items} append to array.
 */
export function diffState(before, after, path = [], ops = []) {
    if (deepEqual(before, after)) return ops;
    if (isPlainObject(before) && isPlainObject(after)) {
        const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
        for (const key of keys) {
            if (!(key in after)) ops.push({ p: [...path, key], d: 1 });
            else if (!(key in before)) ops.push({ p: [...path, key], v: clone(after[key]) });
            else diffState(before[key], after[key], [...path, key], ops);
        }
        return ops;
    }
    if (Array.isArray(before) && Array.isArray(after) && after.length > before.length
        && before.every((item, i) => deepEqual(item, after[i]))) {
        ops.push({ p: path, a: clone(after.slice(before.length)) });
        return ops;
    }
    ops.push({ p: path, v: clone(after) });
    return ops;
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Apply operations in place. Returns the state.
 * Ops come from chat files, which can be edited or imported, so paths are not trusted: keys that reach
 * JavaScript's built-in objects are refused. An op whose parent no longer exists is skipped: that happens
 * when the message that created something was deleted but a later message still changes it, and a
 * half-made leftover would be worse than nothing.
 */
export function applyOps(state, ops) {
    for (const op of Array.isArray(ops) ? ops : []) {
        if (!op || !Array.isArray(op.p) || op.p.length === 0) continue;
        if (op.p.some(k => UNSAFE_KEYS.has(String(k)))) continue;
        let target = state;
        for (let i = 0; i < op.p.length - 1 && target; i++) {
            const key = op.p[i];
            const next = Object.hasOwn(target, key) ? target[key] : null;
            target = next !== null && typeof next === 'object' ? next : null;
        }
        if (!target) continue;
        const last = op.p[op.p.length - 1];
        if (op.d) {
            if (Array.isArray(target)) target.splice(Number(last), 1);
            else delete target[last];
        } else if (op.a) {
            if (!Array.isArray(target[last])) target[last] = [];
            target[last].push(...clone(op.a));
        } else if ('v' in op) {
            target[last] = clone(op.v);
        }
    }
    return state;
}

/** Rebuild a state: initial state + each entry's ops, in order. */
export function replay(initialState, opLists) {
    const state = clone(initialState);
    for (const ops of opLists) applyOps(state, ops);
    return state;
}
