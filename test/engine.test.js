import { test } from 'node:test';
import assert from 'node:assert/strict';
import scenario from '../scenarios/keep-gate.js';
import {
    createState, resolveTurn, normalizeParsed, buildReport, buildChecks, parseCheckAnswers, evaluateChecks,
    applyIngest, replay, applyOps, scriptedRng, placeOf, holderOf, resolveRef, buildParsePrompt, extractJson,
    evalCondition, inventory, factText, holds, clone,
} from '../engine/index.js';

const fresh = () => createState(scenario, { playerName: 'Wren' });
const turn = (state, actions, rolls = [], seed = 't') => resolveTurn(state, { actions: actions.map(a => ({ actor: 'player', ...a })) }, { seed, rng: scriptedRng(rolls) });

test('scenario loads into one containment tree', () => {
    const s = fresh();
    assert.equal(s.entities.player.name, 'Wren');
    assert.equal(placeOf(s, 'player'), 'gatehouse');
    assert.equal(holderOf(s, 'dagger'), 'player');
    assert.equal(placeOf(s, 'reliquary'), 'keep', 'item inside a container is in the container\'s place');
    assert.ok(s.entities.keep.exits.some(e => e.to === 'gatehouse'));
    assert.ok(s.entities.cellar.exits.some(e => e.to === 'keep'), 'reverse exit added');
    assert.deepEqual(s.entities.keep_gate.between.sort(), ['gatehouse', 'keep']);
    assert.equal(s.facts.dukes_son.text, 'Wren is the Duke\'s son');
    assert.equal(s.entities.sergeant.beliefs[0].val, false, 'the sergeant knows the claim is false');
});

test('names resolve through aliases and pronouns; hidden items stay hidden', () => {
    const s = fresh();
    assert.equal(resolveRef(s, 'the guard'), 'guard');
    assert.equal(resolveRef(s, 'my knife', { kinds: ['item'] }), 'dagger');
    assert.equal(resolveRef(s, 'me', { kinds: ['person'] }), 'player');
    assert.equal(resolveRef(s, 'keep', { kinds: ['place'] }), 'keep');
    assert.equal(resolveRef(s, 'brass key', { kinds: ['item'] }), null);
    assert.equal(resolveRef(s, 'brass key', { kinds: ['item'], includeHidden: true }), 'brass_key');
});

test('a guard blocks the gate with no dice involved', () => {
    const { state, record } = turn(fresh(), [{ type: 'move', destination: 'keep' }]);
    const r = record.results[0];
    assert.equal(r.status, 'failure');
    assert.equal(r.rolls.length, 0);
    assert.equal(placeOf(state, 'player'), 'gatehouse');
    assert.ok(r.limits.some(l => l.includes('does NOT get past')));
    assert.ok(r.checks.some(c => c.hard && c.expect === 'no'));
});

test('the forged letter adds +2 to the lie, which decides a close contest', () => {
    const actions = [
        { type: 'give', item: 'forged_letter', target: 'guard', purpose: 'evidence' },
        { type: 'say', target: 'guard', intent: 'deceive', speech: 'I am the Duke\'s son', claims: [{ text: 'Wren is the Duke\'s son', fact: 'dukes_son' }] },
        { type: 'move', destination: 'keep' },
    ];
    // deception 3 + letter 2 + d20 10 = 15 vs insight 2 + d20 12 = 14
    const withLetter = turn(fresh(), actions, [10, 12]);
    assert.equal(withLetter.record.results[1].status, 'success');
    assert.equal(withLetter.record.results[2].status, 'success', 'a convinced guard lets Wren through');
    assert.equal(placeOf(withLetter.state, 'player'), 'keep');
    assert.equal(holderOf(withLetter.state, 'forged_letter'), 'guard');
    assert.equal(withLetter.state.entities.guard.beliefs.find(b => b.fact === 'dukes_son').val, true, 'the guard now holds a false belief');

    const noLetter = turn(fresh(), actions.slice(1), [10, 12]);
    assert.equal(noLetter.record.results[0].status, 'failure');
    assert.equal(noLetter.record.results[1].status, 'failure');
    assert.equal(placeOf(noLetter.state, 'player'), 'gatehouse');
});

test('a failed lie makes the guard call for help; the Sergeant arrives next turn, already briefed', () => {
    const s0 = fresh();
    const lie = { type: 'say', target: 'guard', intent: 'deceive', claims: [{ text: 'Wren is the Duke\'s son', fact: 'dukes_son' }] };
    const t1 = turn(s0, [lie, { type: 'move', destination: 'keep' }], [2, 19]);
    const reaction = t1.record.reactions.find(r => r.npc === 'guard');
    assert.equal(reaction.kind, 'call_help');
    assert.equal(placeOf(t1.state, 'sergeant'), 'barracks', 'not yet');
    assert.ok(t1.record.storylets.some(s => s.id === 'alarm_bell'));
    assert.ok(t1.record.reactions[0].limits.some(l => l.includes('has NOT arrived')));

    const t2 = turn(t1.state, [{ type: 'other', text: 'waits' }]);
    assert.equal(placeOf(t2.state, 'sergeant'), 'gatehouse');
    assert.equal(t2.record.arrivals.length, 1);
    const briefed = t2.state.entities.sergeant.beliefs.some(b => b.src === 'told' && b.from === 'guard');
    assert.ok(briefed, 'the guard told the sergeant what happened');
});

test('lying to someone who knows the truth fails without a roll', () => {
    const s = fresh();
    s.entities.sergeant.parent = 'gatehouse';
    const { record } = turn(s, [{ type: 'say', target: 'sergeant', intent: 'deceive', claims: [{ text: 'Wren is the Duke\'s son', fact: 'dukes_son' }] }], [20, 1]);
    assert.equal(record.results[0].status, 'failure');
    assert.equal(record.results[0].rolls.length, 0);
    assert.match(record.results[0].outcome.join(' '), /knows the truth/);
    assert.equal(factText(s, 'dukes_son', false), "It is not true that Wren is the Duke's son", 'names keep their capital');
});

test('sneaking past: unseen on a win, blocked on a loss', () => {
    // stealth 2 + 15 = 17 vs perception 2 + 5 = 7 (guard), then the steward at the destination: 17 vs 1 + 3 = 4
    const win = turn(fresh(), [{ type: 'move', destination: 'keep', manner: 'stealthy' }], [15, 5, 15, 3]);
    assert.equal(win.record.results[0].status, 'success');
    assert.equal(placeOf(win.state, 'player'), 'keep');
    assert.ok(!win.state.entities.guard.beliefs.some(b => b.src === 'saw'), 'the guard saw nothing');

    const lose = turn(fresh(), [{ type: 'move', destination: 'keep', manner: 'stealthy' }], [3, 15]);
    assert.equal(lose.record.results[0].status, 'failure');
    assert.equal(placeOf(lose.state, 'player'), 'gatehouse');
});

test('routes are found through several places and stop at the first obstacle', () => {
    const s = fresh();
    s.entities.player.parent = 'road';
    const { state, record } = turn(s, [{ type: 'move', destination: 'keep' }]);
    assert.equal(record.results[0].status, 'failure');
    assert.equal(placeOf(state, 'player'), 'gatehouse', 'made it as far as the gatehouse');
});

test('items: hidden, boxed, improvised, and conjured-away', () => {
    const s = fresh();
    const hidden = turn(s, [{ type: 'take', itemText: 'brass key' }]);
    assert.equal(hidden.record.results[0].status, 'impossible', 'cannot take what has not been found');

    const rock = turn(s, [{ type: 'take', itemText: 'loose pebble', mundane: true }]);
    assert.equal(rock.record.results[0].status, 'success');
    assert.ok(inventory(rock.state, 'player').some(id => rock.state.entities[id].name === 'loose pebble'));

    const sneaky = turn(s, [{ type: 'take', itemText: 'small brass key', mundane: true }]);
    assert.equal(sneaky.record.results[0].status, 'impossible', 'mundane does not conjure a hidden key');

    const k = fresh();
    k.entities.player.parent = 'keep';
    const boxed = turn(k, [{ type: 'take', item: 'reliquary' }]);
    assert.equal(boxed.record.results[0].status, 'impossible');
    assert.match(boxed.record.results[0].outcome[0], /inside the strongbox/);

    const noSword = turn(fresh(), [{ type: 'attack', target: 'guard', instrumentText: 'crossbow' }]);
    assert.equal(noSword.record.results[0].status, 'impossible');
    assert.match(noSword.record.results[0].outcome[0], /doesn't have any crossbow/);
});

test('search finds hidden things on a good roll; the brass key opens the strongbox', () => {
    const miss = turn(fresh(), [{ type: 'search' }], [2]);
    assert.equal(miss.record.results[0].status, 'failure');
    assert.ok(miss.record.results[0].checks.some(c => /discover/.test(c.q)));

    const hit = turn(fresh(), [{ type: 'search' }, { type: 'take', item: 'brass_key' }], [15]);
    assert.equal(hit.record.results[0].status, 'success');
    assert.equal(holderOf(hit.state, 'brass_key'), 'player');

    const s = hit.state;
    s.entities.player.parent = 'keep';
    const open = turn(s, [{ type: 'open', target: 'strongbox' }, { type: 'take', item: 'reliquary' }]);
    assert.equal(open.record.results[0].status, 'success');
    assert.match(open.record.results[0].outcome.join(' '), /Inside: a silver reliquary/);
    assert.equal(holderOf(open.state, 'reliquary'), 'player');
    assert.ok(open.record.storylets.some(x => x.id === 'relic_warm'), 'storylet fired on holding the relic');
});

test('locks: wrong key, lockpicks, and the right key', () => {
    const s = fresh();
    s.entities.player.parent = 'keep';
    s.entities.cellar_key.parent = 'player';
    const wrong = turn(s, [{ type: 'unlock', target: 'strongbox', instrument: 'cellar_key' }]);
    assert.equal(wrong.record.results[0].status, 'failure');
    assert.match(wrong.record.results[0].outcome[0], /doesn't fit/);

    const picked = turn(s, [{ type: 'unlock', target: 'strongbox' }], [18]);
    assert.equal(picked.record.results[0].status, 'success', 'thievery 2 + 18 beats DC 16');

    const right = turn(s, [{ type: 'unlock', target: 'cellar_door' }, { type: 'move', destination: 'cellar' }]);
    assert.equal(right.record.results[0].status, 'success');
    assert.equal(placeOf(right.state, 'player'), 'cellar');
});

test('combat: damage, unconsciousness, and the guard fighting back', () => {
    // combat 1 + 19 = 20 vs combat 3 + 2 = 5: margin 15 => dagger 3 + 2
    const t1 = turn(fresh(), [{ type: 'attack', target: 'guard', instrument: 'dagger' }], [19, 2, 10, 10]);
    assert.equal(t1.record.results[0].status, 'success');
    assert.equal(t1.state.entities.guard.hp, 7);
    const fightBack = t1.record.reactions.find(r => r.npc === 'guard');
    assert.ok(['fight', 'call_help'].includes(fightBack.kind), `guard reacted with ${fightBack.kind}`);

    const s = fresh();
    s.entities.guard.hp = 2;
    const t2 = turn(s, [{ type: 'attack', target: 'guard', instrument: 'dagger' }], [15, 3]);
    assert.equal(t2.state.entities.guard.status, 'down');
    assert.ok(t2.record.results[0].checks.some(c => /still conscious/.test(c.q)));
    const t3 = turn(t2.state, [{ type: 'move', destination: 'keep' }]);
    assert.equal(t3.record.results[0].status, 'success', 'an unconscious guard blocks no one');
});

test('event sourcing: replaying stored changes rebuilds the world; dropping the last turn rolls it back', () => {
    const s0 = fresh();
    const t1 = turn(s0, [{ type: 'search' }, { type: 'take', item: 'torch' }], [15], 'one');
    const t2 = turn(t1.state, [{ type: 'drop', item: 'dagger' }, { type: 'take', item: 'brass_key' }], [], 'two');
    const full = replay(s0, [t1.record.ops, t2.record.ops]);
    assert.deepEqual(full, t2.state);
    const rolledBack = replay(s0, [t1.record.ops]);
    assert.deepEqual(rolledBack, t1.state);
    assert.equal(holderOf(rolledBack, 'dagger'), 'player');
    const again = turn(s0, [{ type: 'search' }, { type: 'take', item: 'torch' }], [15], 'one');
    assert.deepEqual(again.record.ops, t1.record.ops, 'same seed and rolls, same result');
    assert.deepEqual(applyOps(structuredClone(s0), []), s0);
});

test('seeded turns are deterministic without scripted rolls', () => {
    const parsed = { actions: [{ type: 'say', actor: 'player', target: 'guard', intent: 'deceive', claims: [{ text: 'x' }] }] };
    const a = resolveTurn(fresh(), parsed, { seed: 'same' });
    const b = resolveTurn(fresh(), parsed, { seed: 'same' });
    assert.deepEqual(a.record.results, b.record.results);
});

test('parser output is normalised: fences, synonyms, names, unknowns, ooc, garbage', () => {
    const s = fresh();
    const raw = 'Sure!\n```json\n{"actions":[{"type":"sneak","destination":"Keep Hall"},{"type":"hand","item":"letter","target":"the gate guard"},{"type":"stab","target":"guard","instrument":"crossbow"},{"type":"lie","target":"guard","speech":"hi","claims":["Wren is the Duke\'s son"]},{"type":"dance"}]}\n```';
    const p = normalizeParsed(s, raw);
    assert.deepEqual(p.actions.map(a => a.type), ['move', 'give', 'attack', 'say', 'other']);
    assert.equal(p.actions[0].manner, 'stealthy');
    assert.equal(p.actions[0].destination, 'keep');
    assert.equal(p.actions[1].item, 'forged_letter');
    assert.equal(p.actions[1].target, 'guard');
    assert.equal(p.actions[2].instrument, null);
    assert.equal(p.actions[2].instrumentText, 'crossbow');
    assert.equal(p.actions[3].intent, 'deceive');
    assert.equal(normalizeParsed(s, '{"ooc": true, "actions": []}').ooc, true);
    const garbage = normalizeParsed(s, 'I cannot do that', { userText: 'I wave' });
    assert.equal(garbage.parseFailed, true);
    assert.equal(garbage.actions[0].type, 'other');
});

test('parse prompt lists what the character can know about, not hidden things', () => {
    const { user } = buildParsePrompt(fresh(), { userText: 'I look around' });
    assert.match(user, /guard: the Gate Guard \[person, here\]/);
    assert.match(user, /dagger: dagger \[item, carried by Wren\]/);
    assert.doesNotMatch(user, /brass_key/);
    assert.doesNotMatch(user, /barracks/);
});

test('report states outcomes and limits, never dice', () => {
    const { state, record } = turn(fresh(), [{ type: 'move', destination: 'keep' }]);
    const report = buildReport(state, record);
    assert.match(report, /FAILED/);
    assert.match(report, /does NOT get past the Gate Guard/);
    assert.doesNotMatch(report, /d20|roll/i);
    const retry = buildReport(state, record, { violations: [{ q: 'Does Wren get into the Keep Hall?' }] });
    assert.match(retry, /PREVIOUS DRAFT WAS REJECTED/);
});

test('checker answers parse in several formats and become violations', () => {
    assert.deepEqual(parseCheckAnswers('{"answers": ["no", "Yes"]}', 2), ['no', 'yes']);
    assert.deepEqual(parseCheckAnswers('1. no\n2: YES', 2), ['no', 'yes']);
    assert.deepEqual(parseCheckAnswers('```json\n{"1":"no","2":"no"}\n```', 3), ['no', 'no', null]);
    const { state, record } = turn(fresh(), [{ type: 'move', destination: 'keep' }]);
    const checks = buildChecks(state, record);
    const answers = checks.map(c => (/get into the Keep Hall/.test(c.q) ? 'yes' : 'no'));
    const result = evaluateChecks(checks, answers);
    assert.equal(result.violations.length, 1);
    assert.match(result.violations[0].q, /Keep Hall/);
});

test('ingest: harmless details are kept, stakes-changing claims are flagged', () => {
    const s = fresh();
    s.entities.sergeant.parent = 'gatehouse';
    const extracted = {
        details: [{ about: 'guard', detail: 'has a scar across his cheek' }],
        new_people: [{ name: 'Sergeant Brann', description: 'grey-bearded' }, { name: 'a stable boy', where: 'here' }],
        new_items: [{ name: 'brass bell', where: 'here' }, { name: 'gold ring', held_by: 'player' }],
        changes: [
            { kind: 'unlocked', who: 'player', what: 'cellar_door', text: 'the cellar door is unlocked' },
            { kind: 'gained', who: 'player', what: 'dagger' },
        ],
    };
    const out = applyIngest(s, JSON.stringify(extracted));
    assert.ok(out.state.entities.guard.notes.includes('has a scar across his cheek'));
    assert.equal(out.state.entities.sergeant.name, 'Sergeant Brann');
    assert.ok(Object.values(out.state.entities).some(e => e.kind === 'person' && /stable boy/.test(e.name)));
    assert.ok(Object.values(out.state.entities).some(e => e.kind === 'item' && e.name === 'brass bell'));
    assert.ok(out.flagged.some(f => /gold ring/.test(f)));
    assert.ok(out.flagged.some(f => /cellar door/.test(f)));
    assert.equal(out.state.entities.cellar_door.locked, true, 'flagged changes are not applied');
    assert.equal(out.flagged.length, 2, 'the dagger change matches the world, so it is not flagged');
    const rebuilt = applyOps(structuredClone(s), out.ops);
    assert.deepEqual(rebuilt, out.state);
});

test('storylet conditions', () => {
    const s = fresh();
    assert.equal(evalCondition(s, { all: [{ at: ['player', 'gatehouse'] }, { holds: ['player', 'dagger'] }] }), true);
    assert.equal(evalCondition(s, { any: [{ quality: ['tension', '>', 50] }, { present: 'guard' }] }), true);
    assert.equal(evalCondition(s, { not: { knows: ['guard', 'dukes_son'] } }), true);
    assert.equal(evalCondition(s, { knows: ['sergeant', 'dukes_son'] }), true);
});

test('extractJson survives chatter, smart quotes, trailing commas and truncation', () => {
    assert.deepEqual(extractJson('ok: {"a": [1, 2,],}'), { a: [1, 2] });
    assert.deepEqual(extractJson('{\u201Ca\u201D: 1}'), { a: 1 });
    assert.deepEqual(extractJson('{"answers": ["no", "ye'), { answers: ['no', 'ye'] });
});

test('an NPC who gives in to a question shares what they know; the hidden item it points to is revealed', () => {
    // Replays the live session: Wren is in the keep with the steward, threatens him for the strongbox key,
    // then goes to the gatehouse to take it. Before the fix the key stayed hidden and the search could fail.
    let s = fresh();
    s.entities.player.parent = 'keep';
    const threat = [{ type: 'say', target: 'steward', intent: 'intimidate', speech: 'Where is the key?', request: 'tell Wren where the strongbox key is' }];
    const t1 = turn(s, threat, [20, 1]);
    const said = t1.record.reactions.map(r => r.text).join(' ');
    assert.match(said, /tells Wren: A small brass key/);
    assert.equal(t1.state.entities.brass_key.hidden, false, 'the key is no longer hidden');
    assert.ok(t1.state.entities.player.beliefs.some(b => b.fact === 'brass_key_hidden' && b.src === 'told'), 'Wren learned it');
    assert.ok(buildParsePrompt(t1.state, { userText: 'x' }).user.includes('brass_key'), 'the parser can now see the key and the fact');
    const t2 = turn(t1.state, [{ type: 'move', destination: 'gatehouse' }, { type: 'take', item: 'brass_key' }], []);
    assert.equal(holderOf(t2.state, 'brass_key'), 'player');

    // Asking about something the NPC knows nothing relevant about shares nothing.
    const t3 = turn(s, [{ ...threat[0], request: 'tell Wren the way to the river' }], [20, 1]);
    assert.doesNotMatch(t3.record.reactions.map(r => r.text).join(' '), /tells Wren:/);
});

test('"take whatever is inside the strongbox" means the contents, not the box', () => {
    const s = fresh();
    s.entities.player.parent = 'keep';
    const take = { type: 'take', item: 'strongbox', itemText: 'contents of the strongbox' };
    const shut = turn(s, [take], []);
    assert.equal(shut.record.results[0].status, 'impossible');
    assert.match(shut.record.results[0].outcome.join(' ') + shut.record.results[0].reason, /closed/);
    assert.doesNotMatch(shut.record.results[0].label, /^Take the strongbox$/);
    s.entities.strongbox.container.open = true;
    s.entities.strongbox.container.locked = false;
    const open = turn(s, [take], []);
    assert.equal(holderOf(open.state, 'reliquary'), 'player');
    assert.ok(open.record.storylets.some(x => x.id === 'relic_warm'), 'the relic storylet fires');
});

// ---------------------------------------------------------------------------------------------
// Open-ended play: the world grows, strict where it is tracked, permissive where it is not.

import { applyIngest as ingest2, buildParsePrompt as parsePrompt2 } from '../engine/index.js';

test('going somewhere new creates the place, linked both ways; the way back works', () => {
    const s = fresh();
    const t1 = turn(s, [{ type: 'move', destinationText: 'the village tavern' }], []);
    const r = t1.record.results[0];
    assert.equal(r.status, 'success');
    const tavern = placeOf(t1.state, 'player');
    assert.equal(t1.state.entities[tavern].name, 'village tavern');
    assert.equal(t1.state.entities[tavern].origin, 'grown');
    assert.ok(t1.state.entities.gatehouse.exits.some(e => e.to === tavern));
    assert.ok(parsePrompt2(t1.state, { userText: 'x' }).user.includes('village tavern'));
    const back = turn(t1.state, [{ type: 'move', destination: 'gatehouse' }], []);
    assert.equal(placeOf(back.state, 'player'), 'gatehouse');
});

test('a closed world refuses places that do not exist', () => {
    const s = createState({ ...scenario, growth: 'closed' }, { playerName: 'Wren' });
    const t = turn(s, [{ type: 'move', destinationText: 'the village tavern' }], []);
    assert.equal(t.record.results[0].status, 'impossible');
    assert.equal(placeOf(t.state, 'player'), 'gatehouse');
});

test('new places are permissive about people and things; authored places and inventory stay strict', () => {
    const s = fresh();
    // Authored gatehouse: no invented innkeeper, no conjured rope.
    const strict = turn(s, [{ type: 'say', targetText: 'the innkeeper', intent: 'ask', speech: 'A room?' }, { type: 'take', itemText: 'coil of rope' }], []);
    assert.deepEqual(strict.record.results.map(r => r.status), ['impossible', 'impossible']);
    // Grown tavern: the innkeeper is simply there, and so is the rope.
    const inTavern = turn(s, [{ type: 'move', destinationText: 'tavern' }], []).state;
    const open = turn(inTavern, [{ type: 'say', targetText: 'the innkeeper', intent: 'ask', speech: 'A room?' }, { type: 'take', itemText: 'coil of rope' }], []);
    assert.deepEqual(open.record.results.map(r => r.status), ['success', 'success']);
    const keeper = open.record.results[0].created;
    assert.equal(placeOf(open.state, keeper), placeOf(open.state, 'player'));
    assert.ok(holds(open.state, 'player', open.record.results[1].created));
    // But nothing that exists elsewhere is conjured, and known people must really be there.
    const still = turn(inTavern, [{ type: 'take', itemText: 'silver reliquary' }, { type: 'say', targetText: 'Steward Aldous', intent: 'chat' }, { type: 'attack', target: 'guard', instrumentText: 'crossbow' }], []);
    assert.deepEqual(still.record.results.map(r => r.status), ['impossible', 'impossible', 'impossible']);
});

test('"I leave": the narrator picks the place, and the reply settles it', () => {
    const s = fresh();
    const t = turn(s, [{ type: 'move', destinationText: 'away' }], []);
    assert.equal(t.record.results[0].open, 'leave');
    assert.equal(placeOf(t.state, 'player'), 'gatehouse', 'not decided yet');
    const reply = { scene: { place: 'the Mill Road', description: 'a rutted lane between hedges' } };
    const done = ingest2(t.state, reply, { openMove: true });
    const now = placeOf(done.state, 'player');
    assert.equal(done.state.entities[now].name, 'Mill Road');
    assert.equal(done.state.entities[now].desc, 'a rutted lane between hedges');
    // Without an open move, a reply that relocates the player is flagged, not applied.
    const sneaky = ingest2(s, { scene: { place: 'Keep Hall' } }, {});
    assert.equal(placeOf(sneaky.state, 'player'), 'gatehouse');
    assert.match(sneaky.flagged.join(' '), /Keep Hall/);
});

test('replies add places and facts; public facts are known to everyone present, secrets only to the named', () => {
    const s = fresh();
    const res = ingest2(s, {
        new_places: [{ name: 'the village', description: 'a cluster of thatched roofs', connected_to: 'road' }],
        facts: [
            { text: 'The bridge on the north road washed out last spring', secret: false },
            { text: 'The guard owes money to the moneylender', secret: true, known_by: ['guard'] },
            { text: 'The north road bridge washed out last spring.', secret: false },
        ],
    });
    const village = Object.values(res.state.entities).find(e => e.name === 'village');
    assert.ok(village && res.state.entities.road.exits.some(e => e.to === village.id));
    const facts = Object.values(res.state.facts).filter(f => f.origin === 'narrator');
    assert.equal(facts.length, 2, 'the near-duplicate is skipped');
    const bridge = facts.find(f => /bridge/.test(f.text));
    const debt = facts.find(f => /owes/.test(f.text));
    assert.ok(res.state.entities.player.beliefs.some(b => b.fact === bridge.id));
    assert.ok(res.state.entities.guard.beliefs.some(b => b.fact === bridge.id));
    assert.ok(res.state.entities.guard.beliefs.some(b => b.fact === debt.id));
    assert.ok(!res.state.entities.player.beliefs.some(b => b.fact === debt.id), 'the player does not know the secret');
});

test('an empty open world names its opening place from the first narration', () => {
    const blank = createState({
        growth: 'open', player: 'player',
        places: { start: { name: 'opening scene', origin: 'grown', unnamed: true } },
        people: { player: { name: '{{user}}', at: 'start' } },
    }, { playerName: 'Wren' });
    const res = ingest2(blank, {
        scene: { place: 'The Crossroads Inn', description: 'a smoky common room' },
        new_people: [{ name: 'Hilde the innkeeper', where: 'here' }],
        new_items: [{ name: 'walking staff', held_by: 'player' }],
    }, { policy: 'accept' });
    assert.equal(res.state.entities.start.name, 'Crossroads Inn');
    assert.ok(Object.values(res.state.entities).some(e => e.name === 'Hilde the innkeeper' && e.parent === 'start'));
    assert.ok(inventory(res.state, 'player').some(id => res.state.entities[id].name === 'walking staff'));
});

test('open-world session replays: a named stranger stays one person; a hired guide comes along; proper names read right', () => {
    const blank = () => createState({
        growth: 'open', player: 'player',
        places: { start: { name: 'opening scene', origin: 'grown', unnamed: true } },
        people: { player: { name: '{{user}}', at: 'start', skills: { persuasion: 2 } } },
    }, { playerName: 'Wren' });
    let s = ingest2(blank(), {
        scene: { place: 'the Crossroads Inn' },
        new_people: [{ name: 'the pedlar', description: 'thin man in a pedlar\'s coat' }],
        new_places: [{ name: 'the north road', connected_to: 'here' }, { name: 'Hollin Wood', connected_to: 'north road' }],
        new_items: [{ name: 'purse', held_by: 'player' }],
    }, { policy: 'accept' }).state;
    // "Tobin", described as the pedlar, is the pedlar (no same_as given).
    const named = ingest2(s, { new_people: [{ name: 'Tobin', description: 'the pedlar; heading north at first light' }] });
    const people = Object.values(named.state.entities).filter(e => e.kind === 'person' && e.id !== 'player');
    assert.equal(people.length, 1);
    assert.equal(people[0].name, 'Tobin');
    assert.ok(people[0].aliases.includes('the pedlar'));
    // The same through same_as, with an unrelated description.
    const viaId = ingest2(s, { new_people: [{ name: 'Tobin', same_as: 'pedlar', description: 'a thin man' }] });
    assert.equal(Object.values(viaId.state.entities).filter(e => e.kind === 'person').length, 2);
    s = named.state;
    const tobin = people[0].id;
    const wood = Object.values(s.entities).find(e => e.name === 'Hollin Wood').id;
    // Hire him, walk off in the same turn: he comes along. Later moves take him too; "wait here" stops it.
    const t1 = turn(s, [
        { type: 'say', target: tobin, intent: 'persuade', speech: 'Two coins to see me to the ford', request: 'guide Wren to the ford' },
        { type: 'move', destination: wood },
    ], [20, 1]);
    assert.equal(placeOf(t1.state, tobin), wood, 'he came along');
    assert.match(t1.record.reactions.map(r => r.text).join(' '), /comes along to Hollin Wood/);
    const road = Object.values(t1.state.entities).find(e => e.name === 'north road').id;
    const t2 = turn(t1.state, [{ type: 'move', destination: road }], []);
    assert.equal(placeOf(t2.state, tobin), road);
    assert.match(t2.record.results[0].outcome.join(' '), /Tobin comes along/);
    const t3 = turn(t2.state, [{ type: 'say', target: tobin, intent: 'persuade', request: 'wait here' }, { type: 'move', destination: wood }], [20, 1]);
    assert.equal(placeOf(t3.state, tobin), road, 'he stayed');
    // Articles: "Hollin Wood" is a name, "the north road" is not.
    const report = buildReport(t1.state, t1.record);
    assert.doesNotMatch(report, /the Hollin Wood/);
    assert.match(buildReport(t2.state, t2.record), /the north road/);
    // No engine wording in narrator-facing text.
    const pick = turn(t2.state, [{ type: 'take', itemText: 'flat stone', mundane: true }], []);
    assert.doesNotMatch(pick.record.results[0].outcome.join(' '), /tracked/);
});

test('a stranger named after the player has left the room is still recognised', () => {
    const s = fresh();
    const withPedlar = ingest2(s, { new_people: [{ name: 'the pedlar', description: 'thin man by the fire' }] }).state;
    const away = turn(withPedlar, [{ type: 'move', destination: 'road' }], []).state;
    const named = ingest2(away, { new_people: [{ name: 'Tobin', description: 'the pedlar back at the gatehouse' }] }).state;
    assert.equal(Object.values(named.entities).filter(e => /pedlar|Tobin/.test(e.name)).length, 1);
});

// ---------------------------------------------------------------------------------------------
// Undecided things: the narrator settles them (in advance, or when first touched); the engine holds them.

import { quickParse, buildIngestPrompt as ingestPrompt3, isUndecided } from '../engine/index.js';

const dungeon = () => createState({
    growth: 'open', player: 'player',
    places: { cell: { name: 'the old cell', origin: 'grown' } },
    people: { player: { name: '{{user}}', at: 'cell', skills: { thievery: 2 }, carrying: ['picks'] } },
    items: { picks: { name: 'lockpicks', tags: ['lockpick'] } },
}, { playerName: 'Wren' });
const itemNamed = (s, name) => Object.values(s.entities).find(e => e.name === name)?.id;

test('a box nobody mentioned cannot be opened; one the last reply mentioned can, and the narrator settles it', () => {
    const s = dungeon();
    const none = turn(s, [{ type: 'open', targetText: 'the lockbox' }]);
    assert.equal(none.record.results[0].status, 'impossible');
    const mentioned = resolveTurn(s, { actions: [{ actor: 'player', type: 'open', targetText: 'the lockbox' }] },
        { seed: 'x', rng: scriptedRng([]), narration: 'Rusted chains hang from the wall. Beneath them sits a small iron lockbox.' });
    const r = mentioned.record.results[0];
    assert.equal(r.status, 'undecided');
    const box = itemNamed(mentioned.state, 'lockbox');
    assert.deepEqual(r.decides, [box]);
    assert.ok(isUndecided(mentioned.state.entities[box]));
    const report = buildReport(mentioned.state, mentioned.record);
    assert.match(report, /UP TO YOU/);
    assert.match(report, /decide now whether it is locked/);
    assert.equal(buildChecks(mentioned.state, mentioned.record, { agency: false }).length, 0, 'nothing to contradict yet');
});

test('the narrator settles a box when it is touched: what the reply says is held afterwards', () => {
    let s = applyIngest(dungeon(), { new_items: [{ name: 'old chest', where: 'here', container: true }] }).state;
    const chest = itemNamed(s, 'old chest');
    assert.ok(isUndecided(s.entities[chest]), 'introduced without a decision');
    assert.equal(s.entities[chest].portable, false, 'a chest stays put');
    const t = turn(s, [{ type: 'open', target: chest }]);
    assert.equal(t.record.results[0].status, 'undecided');
    // The ingest prompt asks for the answer; the reply opened it and held a locket.
    const p = ingestPrompt3(t.state, { reply: '...', decide: t.record.results[0].decides });
    assert.match(p.user, /DECIDE NOW.*old chest \(is it locked; what is inside\)/);
    const settled = applyIngest(t.state, {
        notable: [{ what: chest, purpose: 'nothing special', locked: false, contents: ['silver locket'] }],
        changes: [{ kind: 'opened', who: 'player', what: chest }],
    }, { policy: 'flag', delegated: [chest] }).state;
    assert.equal(settled.entities[chest].container.open, true);
    assert.equal(isUndecided(settled.entities[chest]), false);
    const take = turn(settled, [{ type: 'take', itemText: 'silver locket', item: itemNamed(settled, 'silver locket') }]);
    assert.equal(take.record.results[0].status, 'success');
    // Same chest, but this time the reply said it was locked: it stays locked, and picking it is a real roll.
    const locked = applyIngest(t.state, { notable: [{ what: chest, locked: true }] }, { delegated: [chest] }).state;
    const again = turn(locked, [{ type: 'open', target: chest }]);
    assert.equal(again.record.results[0].status, 'failure');
    const pick = turn(locked, [{ type: 'unlock', target: chest }], [2]);
    assert.equal(pick.record.results[0].status, 'failure');
    // The helper said nothing useful: still undecided, so the next try asks again.
    const silent = applyIngest(t.state, {}, { delegated: [chest] }).state;
    assert.equal(turn(silent, [{ type: 'open', target: chest }]).record.results[0].status, 'undecided');
});

test('notable things are decided when introduced: purpose, lock and contents, without anyone touching them', () => {
    const res = applyIngest(dungeon(), {
        new_items: [{ name: 'iron-bound chest', where: 'here', container: true }, { name: 'gleaming gem', where: 'here' }, { name: 'stool', where: 'here' }],
        new_people: [{ name: 'Maud', description: 'a hunched gaoler' }],
        notable: [
            { what: 'iron-bound chest', purpose: 'holds the bandits\' ledger; trapped with a needle', locked: true, contents: ['ledger'] },
            { what: 'gleaming gem', purpose: 'cursed: whoever carries it hears whispers' },
            { what: 'Maud', purpose: 'informant who will sell Wren to the bandits' },
        ],
    }, { policy: 'flag' });
    const s = res.state;
    const chest = s.entities[itemNamed(s, 'iron-bound chest')];
    assert.equal(chest.container.locked, true);
    assert.equal(isUndecided(chest), false);
    assert.ok(Object.values(s.entities).some(e => e.name === 'ledger' && e.parent === chest.id));
    assert.equal(s.entities[itemNamed(s, 'stool')].purpose, undefined, 'furniture gets nothing');
    const report = buildReport(s, { results: [], reactions: [], storylets: [] });
    assert.match(report, /STORY NOTES.*gleaming gem: cursed/i);
    assert.match(report, /Maud: informant/);
    assert.doesNotMatch(report.split('\n').find(l => l.startsWith('Visible here')), /ledger/, 'what is inside a closed chest is not on show');
    assert.equal(turn(s, [{ type: 'open', target: chest.id }]).record.results[0].status, 'failure');
    // Authored things keep what the author gave them.
    const authored = applyIngest(fresh(), { notable: [{ what: 'strongbox', locked: false, purpose: 'a mimic' }] }).state;
    assert.equal(authored.entities.strongbox.purpose, undefined);
    assert.deepEqual(authored.entities.strongbox.container, fresh().entities.strongbox.container);
});

test('picking an undecided lock is rolled now; the narrator only says whether it was locked', () => {
    const s = applyIngest(dungeon(), { new_items: [{ name: 'strongbox', where: 'here' }] }).state;
    const box = itemNamed(s, 'strongbox');
    const good = turn(s, [{ type: 'unlock', target: box }], [18]);
    assert.equal(good.record.results[0].status, 'undecided');
    assert.equal(good.record.results[0].rolls.length, 1);
    assert.match(good.record.results[0].outcome.join(' '), /If it is locked, Wren (easily )?picks it/);
    const bad = turn(s, [{ type: 'unlock', target: box }], [1]);
    assert.match(bad.record.results[0].outcome.join(' '), /fails to pick it and it stays locked/);
});

test('a door the narrator described is settled when tried; going through moves the player', () => {
    const s = applyIngest(dungeon(), { new_places: [{ name: 'the guardroom', connected_to: 'here', door: 'a heavy oak door' }] }).state;
    const room = Object.values(s.entities).find(e => e.name === 'guardroom').id;
    const door = Object.values(s.entities).find(e => e.kind === 'door').id;
    assert.equal(s.entities.cell.exits.find(e => e.to === room).door, door);
    const t = turn(s, [{ type: 'move', destination: room }]);
    assert.equal(t.record.results[0].status, 'undecided');
    assert.equal(placeOf(t.state, 'player'), 'cell', 'not through yet');
    // The reply has Wren push it open and step through.
    const through = applyIngest(t.state, { scene: { place: 'the guardroom' } }, { openMove: true, delegated: [door] }).state;
    assert.equal(placeOf(through, 'player'), room);
    assert.equal(through.entities[door].open, true);
    assert.equal(through.entities[door].undecided, false);
    // Or the reply said it was barred: it stays that way.
    const barred = applyIngest(t.state, { notable: [{ what: 'oak door', locked: true }] }, { openMove: true, delegated: [door] }).state;
    assert.equal(turn(barred, [{ type: 'move', destination: room }]).record.results[0].status, 'failure');
});

test('opening a narrated thing that is not a box is free; a narrated box name becomes a box on first use', () => {
    let s = applyIngest(dungeon(), { new_items: [{ name: 'sealed letter', where: 'here' }] }).state;
    const letter = turn(s, [{ type: 'open', target: itemNamed(s, 'sealed letter') }]);
    assert.equal(letter.record.results[0].free, true);
    // An item from an older save that was never marked as a container.
    s.entities[itemNamed(s, 'sealed letter')].name = 'travel trunk';
    const trunk = turn(s, [{ type: 'open', target: itemNamed(s, 'travel trunk') }]);
    assert.equal(trunk.record.results[0].status, 'undecided');
});

test('decisions survive a replay from stored ops', () => {
    const start = dungeon();
    const a = applyIngest(start, { new_items: [{ name: 'chest', where: 'here' }], notable: [{ what: 'chest', purpose: 'bait', locked: true, contents: ['rusty knife'] }] });
    const rebuilt = replay(start, [a.ops]);
    assert.deepEqual(rebuilt, a.state);
});

test('simple messages are read locally; anything uncertain goes to the parser', () => {
    const s = fresh();
    const q = t => quickParse(s, t);
    assert.equal(q('I go to the keep hall.').actions[0].destination, 'keep');
    assert.equal(q('Wren walks to the castle road').actions[0].destination, 'road');
    assert.equal(q('*I search the room*').actions[0].type, 'search');
    assert.equal(q('I leave.').actions[0].destinationText, 'away');
    assert.equal(q('(OOC: back in five)').ooc, true);
    assert.equal(q('"Hello there!"').actions[0].intent, 'chat');
    for (const t of ['I walk to the old mill', 'I go to the castle', 'I sneak to the keep hall', 'I walk to the yard and grab the key',
        '"Hello, can you guide me?"', '"Where is the key?"', 'I go north', 'I tell the guard I am the Duke\'s son.']) {
        assert.equal(q(t), null, t);
    }
});

test('lockpicks the narrator mentions work as lockpicks', () => {
    const s = applyIngest(dungeon(), { new_items: [{ name: 'roll of lockpicks', held_by: 'player' }, { name: 'coffer', where: 'here' }] }, { policy: 'accept' }).state;
    delete s.entities.picks;
    const t = turn(s, [{ type: 'unlock', target: itemNamed(s, 'coffer') }], [15]);
    assert.equal(t.record.results[0].rolls.length, 1, 'rolled with the narrated picks');
});

test('undercroft session replay: a key found in another room is tied to the chest; a barrel is only asked what it holds', () => {
    let s = applyIngest(dungeon(), {
        new_places: [{ name: 'the far vault', connected_to: 'here', door: 'heavy oak door' }],
        new_items: [{ name: 'old chest', where: 'here', container: true }, { name: 'rotted barrel', where: 'here', container: true }],
        notable: [{ what: 'old chest', locked: true, contents: ['pouch of tarnished copper coins'] }, { what: 'heavy oak door', locked: false }],
    }).state;
    const chest = itemNamed(s, 'old chest');
    const vault = Object.values(s.entities).find(e => e.name === 'far vault').id;
    // The barrel has no lock to settle; opening it asks only what is inside.
    const barrel = turn(s, [{ type: 'open', target: itemNamed(s, 'rotted barrel') }]);
    assert.equal(barrel.record.results[0].status, 'success');
    assert.match(barrel.record.results[0].outcome.join(' '), /What else the rotted barrel holds was never settled/);
    assert.doesNotMatch(barrel.record.results[0].outcome.join(' '), /locked/);
    // In the vault the helper sees the chest under LOCKS ELSEWHERE and ties the key to it.
    s = turn(s, [{ type: 'move', destination: vault }]).state;
    const p = ingestPrompt3(s, { reply: 'a small iron key on a thong' });
    assert.match(p.user, /LOCKS ELSEWHERE: old_chest: old chest \[container, in the old cell\]/);
    s = applyIngest(s, { new_items: [{ name: 'small iron key', where: 'here' }], notable: [{ what: 'small iron key', purpose: 'opens the chest', opens: 'old_chest' }] }).state;
    const key = itemNamed(s, 'small iron key');
    assert.equal(s.entities[chest].container.key, key);
    const t = turn(s, [{ type: 'take', item: key }, { type: 'move', destination: 'cell' }, { type: 'unlock', target: chest, instrument: key }]);
    assert.deepEqual(t.record.results.map(r => r.status), ['success', 'success', 'success']);
    const open = turn(t.state, [{ type: 'open', target: chest }]);
    assert.match(open.record.results[0].outcome.join(' '), /Inside: a pouch of tarnished copper coins/);
    // An author's lock is never re-keyed.
    const authored = applyIngest(fresh(), { new_items: [{ name: 'bent key', where: 'here' }], notable: [{ what: 'bent key', opens: 'strongbox' }] }).state;
    assert.equal(authored.entities.strongbox.container.key, fresh().entities.strongbox.container.key);
});

test('a key unlocks and locks for real (the state changes, not just the wording)', () => {
    const s = fresh();
    s.entities.brass_key.hidden = false;
    s.entities.brass_key.parent = 'player';
    s.entities.player.parent = 'keep';
    const lockId = Object.values(s.entities).find(e => e.container?.key === 'brass_key' || e.key === 'brass_key').id;
    const ls = e => (e.kind === 'door' ? e : e.container);
    const was = ls(s.entities[lockId]).locked;
    assert.equal(was, true);
    const un = turn(s, [{ type: 'unlock', target: lockId, instrument: 'brass_key' }]);
    assert.equal(ls(un.state.entities[lockId]).locked, false);
    const re = turn(un.state, [{ type: 'lock', target: lockId, instrument: 'brass_key' }]);
    assert.equal(ls(re.state.entities[lockId]).locked, true);
});

// A character card (not a narrator): the greeting is her talking, in her room.
const herRoom = () => createState({
    growth: 'open', player: 'player',
    places: { start: { name: 'opening scene', origin: 'grown', unnamed: true } },
    people: { player: { name: '{{user}}', at: 'start' } },
}, { playerName: 'Wren', characterName: 'Mira' });

test('a character card: the helper is told who is writing, and is asked to add her if she is in the scene', () => {
    const p = ingestPrompt3(herRoom(), { reply: '"Oh! You\'re early," I say, pushing a stack of books off the bed so you can sit.' });
    assert.match(p.user, /WRITTEN BY: Mira\. If Mira is a person in the scene/);
    const seeded = applyIngest(herRoom(), { scene: { place: 'Mira\'s room' }, new_people: [{ name: 'Mira', where: 'here' }] }, { policy: 'accept' }).state;
    assert.doesNotMatch(ingestPrompt3(seeded, { reply: 'x' }).user, /WRITTEN BY/, 'not asked again once she exists');
    // The parser is told that "you" is her; "you" as a listener resolves to her, not to the player.
    assert.match(buildParsePrompt(seeded, { userText: 'I sit down. "Thanks."' }).user, /CHAT PARTNER: mira: Mira\. In the MESSAGE, "you" means Mira/);
    const parsed = normalizeParsed(seeded, '{"actions":[{"type":"say","target":"you","speech":"Thanks","intent":"chat"}]}');
    const t = resolveTurn(seeded, parsed, { seed: 's', rng: scriptedRng([]) });
    assert.match(t.record.results[0].label, /Talk to Mira/);
});

test('if the opening missed her, speaking to her by name meets her instead of "not here"', () => {
    const s = herRoom(); // the helper never added her
    const parsed = normalizeParsed(s, '{"actions":[{"type":"say","target":"Mira","speech":"Nice room","intent":"chat"}]}');
    const t = resolveTurn(s, parsed, { seed: 's', rng: scriptedRng([]) });
    assert.notEqual(t.record.results[0].status, 'impossible');
    assert.match(t.record.results[0].label, /Talk to Mira/);
    assert.equal(placeOf(t.state, resolveRef(t.state, 'Mira', { kinds: ['person'] })), 'start');
    // In a place the author wrote, an unknown listener is still "not here".
    const authored = normalizeParsed(fresh(), '{"actions":[{"type":"say","target":"Mira","speech":"hi","intent":"chat"}]}');
    assert.equal(resolveTurn(fresh(), authored, { seed: 's', rng: scriptedRng([]) }).record.results[0].status, 'impossible');
});

test('before she is in the world, the parser is still told who "you" is', () => {
    assert.match(buildParsePrompt(herRoom(), { userText: '"Hi!"' }).user, /CHAT PARTNER \(not in the ENTITY LIST yet\): Mira\. .*use target "Mira"/);
});

test('a greeting to an empty room goes to the parser, which knows who the chat partner is', () => {
    assert.equal(quickParse(herRoom(), '"Hi!"'), null);
    assert.equal(quickParse(fresh(), '"Hello there!"').actions[0].intent, 'chat', 'with people present it is still read locally');
});

// Reported: a card for Mei (third-person opening, she leads Shun into a shop). The helper's reading of the
// opening produced nothing usable, so the world held only Shun, and his reply to her went to "no one".
const MEI_OPENING = 'Mei practically bounces with each step as she leads Shun into the cramped anime and gaming store, her usual sleepy demeanor completely transformed. "Oh! Oh! You have to see this!" She tugs excitedly at Shun\'s sleeve.';
const meiWorld = () => createState({
    growth: 'open', player: 'player',
    places: { start: { name: 'opening scene', origin: 'grown', unnamed: true } },
    people: { player: { name: '{{user}}', at: 'start' } },
}, { playerName: 'Shun', characterName: 'Mei' });

test('Mei report: an unreadable helper answer still leaves the chat\'s character in the scene, and says it was unreadable', () => {
    const res = applyIngest(meiWorld(), '*Mei grins* Sure! Here is the store...', { policy: 'accept', reply: MEI_OPENING });
    assert.equal(res.unreadable, true);
    const mei = resolveRef(res.state, 'Mei', { kinds: ['person'] });
    assert.ok(mei);
    assert.equal(placeOf(res.state, mei), 'start');
    // Narrator cards are not turned into people.
    const narr = createState({ growth: 'open', player: 'player', places: { start: { name: 'x', origin: 'grown' } }, people: { player: { name: 'Wren', at: 'start' } } },
        { characterName: 'The Undercroft' });
    assert.equal(Object.values(applyIngest(narr, '{}', { reply: 'Water drips in The Undercroft.' }).state.entities).filter(e => e.kind === 'person').length, 1);
});

test('Mei report: speaking to "no one" right after her opening reaches her', () => {
    const s = meiWorld();
    const parsed = normalizeParsed(s, '{"actions":[{"type":"say","speech":"I always preferred the mass produced evas","intent":"chat"}]}');
    const t = resolveTurn(s, parsed, { seed: 's', rng: scriptedRng([]), narration: MEI_OPENING });
    assert.match(t.record.results[0].label, /^Talk to Mei/);
    assert.doesNotMatch(buildReport(t.state, t.record), /no one is there/);
});

// ---------------------------------------------------------------------------------------------
// Audit fixes

test('audit: stored changes cannot reach JavaScript built-ins, and a model answering "constructor" matches nothing', () => {
    const s = fresh();
    applyOps(s, [{ p: ['__proto__', 'polluted'], v: 'yes' }, { p: ['entities', 'constructor', 'prototype', 'x'], v: 1 }]);
    assert.equal(({}).polluted, undefined);
    assert.equal(resolveRef(s, 'constructor'), null);
    assert.equal(resolveRef(s, 'toString'), null);
    const res = applyIngest(s, { details: [{ about: 'constructor', detail: 'has a scar' }] });
    assert.deepEqual(res.accepted, []);
    assert.equal(Object.notes, undefined);
});

test('audit: deleting the message that created something does not leave a broken leftover', () => {
    const base = dungeon();
    const made = applyIngest(base, { new_items: [{ name: 'old chest', where: 'here', container: true }] });
    const later = applyIngest(made.state, { notable: [{ what: 'old chest', locked: true, contents: ['coin'] }] });
    const rebuilt = replay(base, [later.ops]); // the first reply was deleted, the second kept
    assert.equal(rebuilt.entities.old_chest, undefined);
    assert.doesNotThrow(() => { resolveRef(rebuilt, 'chest'); buildReport(rebuilt, { results: [], reactions: [], storylets: [] }); });
    // The coin's own creation is a whole-value change, so it survives; with its chest gone it is simply nowhere.
    assert.doesNotThrow(() => turn(rebuilt, [{ type: 'search' }]));
});

test('audit: a scenario without a usable player is refused when it is loaded', () => {
    assert.throws(() => createState({ places: { a: { name: 'A' } }, people: {} }), /player/);
    assert.throws(() => createState({ places: { a: { name: 'A' } }, people: { player: { name: 'W', at: 'nowhere' } } }), /starting place/);
});

// ---------------------------------------------------------------------------------------------
// The fair policy: the narrator may make things happen, unless they contradict something settled.

const meiStore = () => applyIngest(meiWorld(), {
    scene: { place: 'the anime store' }, new_people: [{ name: 'Mei', where: 'here' }],
    new_places: [{ name: 'the cafe next door', connected_to: 'here' }],
    new_items: [{ name: 'Unit-01 figure', where: 'here' }, { name: 'display case', where: 'here', container: true }],
    notable: [{ what: 'display case', locked: true, contents: ['signed art book'] }],
}, { policy: 'accept' }).state;
const fairly = (s, data, opts = {}) => applyIngest(s, data, { policy: 'fair', ...opts });

test('fair: the narrator can lead the scene somewhere, hand things over and hurt people', () => {
    const s = meiStore();
    const cafe = Object.values(s.entities).find(e => e.name === 'cafe next door').id;
    const mei = resolveRef(s, 'Mei', { kinds: ['person'] });
    const moved = fairly(s, { scene: { place: 'the cafe next door' } }, { reply: 'Mei drags Shun next door to the cafe.' });
    assert.deepEqual(moved.flagged, []);
    assert.equal(placeOf(moved.state, 'player'), cafe);
    assert.equal(placeOf(moved.state, mei), cafe, 'she is named in the reply, so she came too');
    const gift = fairly(s, { changes: [{ kind: 'gained', who: 'player', what: 'Unit-01 figure', text: 'Mei hands Shun the figure' }], new_items: [{ name: 'keychain', held_by: 'player' }] });
    assert.deepEqual(gift.flagged, []);
    assert.ok(holds(gift.state, 'player', resolveRef(gift.state, 'Unit-01 figure')));
    assert.ok(inventory(gift.state, 'player').some(id => gift.state.entities[id].name === 'keychain'));
    const hurt = fairly(s, { changes: [{ kind: 'injured', who: mei, text: 'Mei twists her ankle' }] });
    assert.deepEqual(hurt.flagged, []);
    assert.ok(hurt.state.entities[mei].notes.includes('Mei twists her ankle'));
    const off = fairly(s, { changes: [{ kind: 'moved', who: mei, to: cafe, text: 'Mei heads to the cafe' }] });
    assert.equal(placeOf(off.state, mei), cafe);
    // A slightly different name for where we already are is not a new place.
    const same = fairly(s, { scene: { place: 'the anime and gaming store' } });
    assert.equal(placeOf(same.state, 'player'), placeOf(s, 'player'));
    assert.equal(Object.values(same.state.entities).filter(e => e.kind === 'place').length, Object.values(s.entities).filter(e => e.kind === 'place').length);
    // Somewhere entirely new: the place is added and the scene moves there.
    const park = fairly(s, { scene: { place: 'Ueno Park' } }, { reply: 'Later, Mei and Shun wander through Ueno Park.' });
    assert.equal(park.state.entities[placeOf(park.state, 'player')].name, 'Ueno Park');
    assert.equal(placeOf(park.state, mei), placeOf(park.state, 'player'));
});

test('fair: what is settled still holds (locked things, closed boxes) and an authored scenario stays strict', () => {
    const s = meiStore();
    const box = resolveRef(s, 'display case');
    const book = Object.values(s.entities).find(e => e.name === 'signed art book').id;
    const r = fairly(s, { changes: [
        { kind: 'opened', who: 'player', what: box, text: 'The case swings open' },
        { kind: 'gained', who: 'player', what: book, text: 'Shun takes the art book' },
    ] });
    assert.equal(r.flagged.length, 2);
    assert.equal(r.state.entities[box].container.open, false);
    // The keep gate: authored place, authored guard, authored items. Nothing changes without the rules.
    const keep = fresh();
    const k = fairly(keep, {
        scene: { place: 'Keep Hall' },
        new_items: [{ name: 'gold ring', held_by: 'player' }],
        changes: [{ kind: 'moved', who: 'guard', to: 'road', text: 'The guard wanders off' }, { kind: 'opened', who: 'player', what: 'keep_gate', text: 'The gate opens' }],
    });
    assert.equal(placeOf(k.state, 'player'), 'gatehouse');
    assert.equal(placeOf(k.state, 'guard'), 'gatehouse');
    assert.equal(k.flagged.length, 4);
});

test('speaking to someone the engine lost track of, whom the last reply has in the scene, finds them here', () => {
    let s = meiStore();
    const mei = resolveRef(s, 'Mei', { kinds: ['person'] });
    const cafe = Object.values(s.entities).find(e => e.name === 'cafe next door').id;
    s.entities.player.parent = cafe; // the engine moved Shun; nobody told it Mei came
    const t = resolveTurn(s, { actions: [{ actor: 'player', type: 'say', target: mei, speech: 'What are you having?', intent: 'ask' }] },
        { seed: 's', narration: 'Mei slides into the booth across from Shun and grabs a menu.' });
    assert.notEqual(t.record.results[0].status, 'impossible');
    assert.equal(placeOf(t.state, mei), cafe);
    const absent = resolveTurn(s, { actions: [{ actor: 'player', type: 'say', target: mei, speech: 'Hello?', intent: 'chat' }] },
        { seed: 's', narration: 'The cafe is empty apart from a bored waiter.' });
    assert.equal(absent.record.results[0].status, 'impossible', 'not mentioned: still not here');
});

import { applyFactEdits, knowersOf } from '../engine/index.js';

test('facts can be corrected by hand: a deleted fact is forgotten and does not come back; a flipped one corrects eyewitnesses', () => {
    let s = meiStore();
    s = applyIngest(s, { facts: [{ text: 'The store closes at nine' }, { text: 'Mei owes the owner money', secret: true, known_by: ['mei'] }] }).state;
    const [closes, owes] = Object.values(s.facts);
    assert.deepEqual(knowersOf(s, closes.id).map(k => k.name).sort(), ['Mei', 'Shun']);
    assert.deepEqual(knowersOf(s, owes.id).map(k => k.name), ['Mei']);
    // Delete: gone from the list, from everyone's head, from the parser's prompt; and not learned again.
    const del = applyFactEdits(clone(s), { [closes.id]: { deleted: true } });
    assert.equal(del.facts[closes.id], undefined);
    assert.equal(knowersOf(del, closes.id).length, 0);
    assert.doesNotMatch(buildParsePrompt(del, { userText: 'hi' }).user, /closes at nine/);
    const again = applyIngest(del, { facts: [{ text: 'The store closes at nine' }] });
    assert.deepEqual(again.accepted, []);
    assert.deepEqual(again.ops, []);
    // Flip: the fact is now false, and those who saw it know so.
    const flip = applyFactEdits(clone(s), { [closes.id]: { truth: false } });
    assert.equal(flip.facts[closes.id].truth, false);
    assert.ok(knowersOf(flip, closes.id).every(k => k.val === false));
    assert.match(flip.entities.player.beliefs.find(b => b.fact === closes.id).text, /^It is not true that/);
    // Unknown ids and odd keys are ignored.
    assert.doesNotThrow(() => applyFactEdits(clone(s), { nope: { deleted: true }, constructor: { deleted: true }, __proto__: { truth: false } }));
});

test('everything the reader reported but the world did not take is listed with its reason', () => {
    let s = meiStore();
    s = applyIngest(s, { facts: [{ text: 'The store closes at nine' }, { text: 'Mei collects limited edition figures' }] }).state;
    const gone = Object.values(s.facts).find(f => /collects/.test(f.text)).id;
    s = applyFactEdits(s, { [gone]: { deleted: true } });
    const r = applyIngest(s, {
        facts: [{ text: 'The store closes at nine sharp' }, { text: 'Mei collects limited edition figures' }, { text: 'x'.repeat(201) }, { text: 'A fourth fact about trains' }],
        details: [{ about: 'the dragon', detail: 'is green' }],
        new_items: [{ name: 'Unit-01 figure', where: 'here' }],
        new_people: [{ name: 'Mei', where: 'here' }],
        new_places: [{ name: 'the cafe next door', connected_to: 'here' }],
        notable: [{ what: 'the vending machine', purpose: 'sells drinks' }, { what: 'display case', locked: false }],
    }, { policy: 'fair' });
    const has = re => assert.ok(r.skipped.some(x => re.test(x)), `${re} not in:\n${r.skipped.join('\n')}`);
    has(/fact "The store closes at nine sharp": too similar to the fact "The store closes at nine"/);
    has(/fact "Mei collects.*which you deleted/);
    has(/too long \(201 characters/);
    has(/fact "A fourth fact about trains": only 3 facts/);
    has(/detail "is green": nothing in the world matches "the dragon"/);
    has(/item "Unit-01 figure": already known/);
    has(/character "Mei": already known/);
    has(/place "the cafe next door": already known/);
    has(/notable "the vending machine": nothing in the world matches/);
    has(/display case not locked: already settled as locked/);
    assert.deepEqual(r.accepted, []);
    assert.equal(r.reported.facts, 4);
    // A clean reply leaves nothing out.
    assert.deepEqual(applyIngest(s, { facts: [{ text: 'The owner is called Mr Sato' }] }).skipped, []);
    // A closed world says why it took no facts.
    assert.match(applyIngest({ ...fresh(), growth: 'closed' }, { facts: [{ text: 'The moat is dry' }] }).skipped[0], /closed world/);
});
