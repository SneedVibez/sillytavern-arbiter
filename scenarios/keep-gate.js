// Demo scenario: the forged-letter example from the design discussion.
// "{{user}}" is replaced by the player's persona name when the scenario is loaded.

export default {
    id: 'keep-gate',
    title: 'The Keep Gate',
    player: 'player',
    start: { time: 'dusk' },
    qualities: { tension: 10, alarm: 0 },

    places: {
        road: {
            name: 'Castle Road',
            desc: 'A muddy road climbing to the castle gatehouse.',
            exits: [{ to: 'gatehouse' }],
        },
        gatehouse: {
            name: 'Gatehouse',
            desc: 'A torch-lit stone arch. A heavy oak gate leads into the keep.',
            exits: [{ to: 'road' }, { to: 'keep', door: 'keep_gate' }],
        },
        keep: {
            name: 'Keep Hall',
            desc: 'A long hall hung with faded banners. A strongbox sits beneath the dais; a narrow door leads down to the cellar.',
            exits: [{ to: 'gatehouse', door: 'keep_gate' }, { to: 'cellar', door: 'cellar_door' }],
        },
        cellar: {
            name: 'Wine Cellar',
            desc: 'Cold and damp, lined with casks.',
            exits: [{ to: 'keep', door: 'cellar_door' }],
        },
        barracks: {
            name: 'Barracks',
            desc: 'Off-stage quarters of the garrison.',
            offstage: true,
            exits: [],
        },
    },

    doors: {
        keep_gate: { name: 'keep gate', aliases: ['gate', 'oak gate', 'heavy gate'], open: false, locked: false },
        cellar_door: { name: 'cellar door', aliases: ['narrow door'], open: false, locked: true, key: 'cellar_key', lockDC: 14 },
    },

    people: {
        player: {
            name: '{{user}}',
            aliases: ['me', 'myself'],
            at: 'gatehouse',
            hp: 10,
            skills: { deception: 3, stealth: 2, thievery: 2, persuasion: 1, intimidation: 0, combat: 1, perception: 1, athletics: 1 },
            carrying: ['forged_letter', 'dagger', 'coin_purse', 'lockpicks'],
        },
        guard: {
            name: 'the Gate Guard',
            aliases: ['guard', 'sentry', 'gatekeeper'],
            desc: 'broad-shouldered, in a dented helm',
            at: 'gatehouse',
            hp: 12,
            skills: { insight: 2, perception: 2, combat: 3, athletics: 2 },
            traits: { bravery: 0.7, loyalty: 0.8, temper: 0.5, greed: 0.4 },
            role: { guards: 'keep_gate', allows: ['sergeant', 'steward'] },
            allies: ['sergeant'],
            carrying: ['spear'],
        },
        sergeant: {
            name: 'the Sergeant',
            aliases: ['sarge', 'sergeant of the guard'],
            desc: 'grizzled veteran of the garrison',
            at: 'barracks',
            hp: 14,
            skills: { insight: 4, perception: 3, combat: 4, athletics: 3 },
            traits: { bravery: 0.85, loyalty: 0.9, temper: 0.6 },
            role: { guards: 'keep_gate', allows: ['guard', 'steward'] },
            allies: ['guard'],
            carrying: ['sword', 'cellar_key'],
        },
        steward: {
            name: 'Steward Aldous',
            aliases: ['steward', 'aldous'],
            desc: 'nervous, ink-stained, clutching a ledger',
            at: 'keep',
            hp: 6,
            skills: { insight: 1, perception: 1 },
            traits: { bravery: 0.2, loyalty: 0.4, temper: 0.2, greed: 0.8 },
            allies: ['guard'],
        },
    },

    items: {
        forged_letter: { name: 'forged letter', aliases: ['letter', 'papers', 'forgery', 'document'], tags: ['credential', 'forged'] },
        dagger: { name: 'dagger', aliases: ['knife', 'blade'], weapon: { damage: 3 } },
        coin_purse: { name: 'coin purse', aliases: ['purse', 'coins', 'money', 'silver'], value: 30 },
        lockpicks: { name: 'lockpicks', aliases: ['picks', 'lock picks'], tags: ['lockpick'] },
        spear: { name: 'spear', weapon: { damage: 4 } },
        sword: { name: 'sword', weapon: { damage: 4 } },
        cellar_key: { name: 'iron cellar key', aliases: ['cellar key', 'iron key'] },
        torch: { name: 'wall torch', aliases: ['torch'], at: 'gatehouse' },
        brass_key: { name: 'small brass key', aliases: ['brass key', 'small key'], at: 'gatehouse', hidden: true, findDC: 13 },
        strongbox: {
            name: 'strongbox', aliases: ['box', 'chest', 'lockbox'], at: 'keep', portable: false,
            container: { open: false, locked: true, key: 'brass_key', lockDC: 16 },
        },
        reliquary: { name: 'silver reliquary', aliases: ['reliquary', 'relic'], in: 'strongbox', value: 200, tags: ['treasure'] },
    },

    facts: {
        dukes_son: { text: '{{user}} is the Duke\'s son', truth: false, knownBy: ['sergeant'] },
        relic_in_strongbox: { text: 'The silver reliquary is locked in the strongbox in the Keep Hall', truth: true, secret: true, knownBy: ['guard', 'sergeant', 'steward'] },
        brass_key_hidden: { text: 'A small brass key to the strongbox is hidden behind a loose stone in the gatehouse', truth: true, secret: true, knownBy: ['steward'], reveals: 'brass_key' },
    },

    storylets: [
        {
            id: 'alarm_bell',
            when: { quality: ['alarm', '>=', 1] },
            directive: 'A bell starts clanging from the gate tower: the alarm has been raised.',
            effects: [{ quality: ['tension', '+', 15] }],
            priority: 2,
        },
        {
            id: 'relic_warm',
            when: { holds: ['player', 'reliquary'] },
            directive: 'The silver reliquary is faintly warm in {{user}}\'s hands, as if it were alive.',
            priority: 1,
        },
        {
            id: 'steward_wanders',
            when: { all: [{ quiet: ['>=', 2] }, { at: ['player', 'gatehouse'] }, { status: ['steward', 'ok'] }] },
            directive: 'Steward Aldous wanders out of the keep, muttering over his ledger.',
            effects: [{ move: ['steward', 'gatehouse'] }],
        },
        {
            id: 'night_falls',
            when: { turn: ['>=', 5] },
            directive: 'Night falls fully; the torches gutter in a cold wind.',
        },
    ],
};
