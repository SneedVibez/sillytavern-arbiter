# Arbiter: a rules engine for SillyTavern (prototype)

**The engine decides; the LLM narrates.**

Arbiter is a SillyTavern extension. It puts a small, deterministic game engine between your message and the
model. Before the model writes anything, the engine works out what your character's message actually
*achieves* — who sees it, whether the lie works, whether the gate is locked, what the guard does
about it — and tells the model the outcome. After the reply arrives, Arbiter checks it against that outcome
and regenerates it if it broke the rules.

It is a working prototype, not a finished product. It works two ways:

- **Open world**: no preparation. Click **Start open world** in any chat. Arbiter reads the opening message
  into a world, then grows it from the story: new places, people, items and facts as they come up.
- **Prepared scenario**: you write the world in advance (places, locks, guards, secrets, story events), as in
  the demo, *The Keep Gate*. The world still grows beyond what you wrote.

## What happens on each turn

```
 your message
     │
 1. PARSE    a helper LLM turns the prose into attempted actions (JSON):
     │       give letter → guard · say "I'm the Duke's son" (deceive) · move → keep
     │       (simple messages such as "I go to the inn" are read locally, with no call)
 2. RESOLVE  the engine applies the rules: world model, seeded dice, NPC reactions, story events
     │       letter +2 · deception 14 vs insight 11 → believed · guard opens the gate
 3. INJECT   a plain-language report of the outcome goes into the prompt (no dice numbers)
     │
     ▼ the narrator model writes the reply
 4. CHECK    the helper answers yes/no questions about the reply
     │       "Does the Gate Guard refuse the forged letter or hand it back?" → if a hard rule is
     │       broken: regenerate once, with the broken rule spelled out. A turn of plain talk with
     │       nothing at stake skips this call
 5. LEARN    the helper lists what the reply added or changed. Details (a scar, scenery) are kept so
             they stay consistent. Things the narrator made happen (it led you to the café, someone
             handed you something) are accepted, unless they contradict something settled: a locked
             chest that "opens" is not accepted and is corrected in the next report
```

There is no separate save file. The world state is rebuilt from the scenario and the changes stored on the
chat messages, so deleting a message, swiping to another reply, or editing your message rolls the world
back with it. Dice are seeded per message, so swiping or regenerating a reply re-narrates the same outcome.
To roll again, use **Re-roll dice**.

## Install

**From SillyTavern:** Extensions → **Install extension**, paste
`https://github.com/SneedVibez/sillytavern-arbiter`, and install for yourself. The repository is private, so
this only works if git on the machine running SillyTavern is signed in to GitHub. If it isn't, use one of
the other two ways, or make the repository public.

**With git:** from the SillyTavern folder,

```
git clone https://github.com/SneedVibez/sillytavern-arbiter data/default-user/extensions/sillytavern-arbiter
```

Update later with `git pull` in that folder.

**By hand:** download the repository as a zip from GitHub (Code → Download ZIP) and unpack it into
`SillyTavern/data/default-user/extensions/`. The folder name doesn't matter.

Then reload SillyTavern. **Arbiter (rules engine)** appears in the Extensions panel.

Tested in SillyTavern 1.19.1 (release branch, chat completion with streaming), driven by a browser against a
scripted stand-in model (see [Development](#development)). It uses the extension API: `SillyTavern.getContext()`,
a generate interceptor, extension prompts and the connection manager. It has not been played with a real
LLM yet, so how well a given model follows the reports is still an open question.

## Open world

1. Open any chat (`examples/open-world-narrator.json`, *The Road North*, is a ready-made one).
2. Click **Extensions → Arbiter → Start open world**. The helper model reads the latest message: where the
   scene is, who is there, what exists, what you carry, and any facts.
3. Play. The world grows as you go:
   - **Going somewhere new** adds that place, linked to where you came from, and you can go back.
     "I leave" lets the narrator choose where you end up; the reply settles it.
   - **The narrator's replies** add places they say exist (a tavern down the road), people, items, lasting
     details, and facts. Everyone present learns a public fact; a secret only goes to the people named.
   - **A stranger who gets a name** ("the pedlar" → Tobin) stays one person.
   - **Hired guides and companions** follow you until you ask them to wait.
   - **Notable things are decided as they appear.** When a reply introduces a door, a container, a named
     person, or an item it singles out ("a large gem gleaming on the table"), the helper decides, in the same
     call that reads the reply, what it is in the story: whether it is locked, what is inside, what it is for.
     "Nothing special" is a common and valid answer. A secret, such as a curse, a trap or a hidden loyalty, is
     shown to the narrator, not to your character.
   - **Anything else is decided when it matters.** Opening a box nobody settled, trying an unsettled door,
     or picking its lock hands the question to the narrator ("UP TO YOU" in the report). A lock pick is
     still rolled first: the narrator only says whether there was a lock. The reply's answer is read back in
     and held from then on.

### Undecided until it matters

Arbiter doesn't plan unplanned things. A chest the narrator mentions has no lock state until someone tries
it. Then the narrator decides, and the engine remembers:

```
reply:   "...and an old chest in the corner."      → chest added; notable: locked, holds a ledger
you:     "I open the chest."                       → FAILED: it is locked
you:     "I pick the lock."                        → thievery 9+2 vs 15: FAILED
(40 messages later) "I open the chest."            → still locked
```

A key the narrator introduces can be tied to a lock elsewhere: the helper sees the unkeyed locks in other
places, and when it says which one the key opens, that key really opens it. Locks you wrote yourself are never
re-keyed. Barrels, sacks and similar have no lock, so only what is inside them is ever left to decide.

If the helper didn't decide it in advance, the first "I open the chest" comes back UP TO YOU and the
narrator settles it in that reply. A box nobody has mentioned can't be opened. One the last reply just
mentioned can, even before the helper has read that reply.

The rule is: **strict where the world is tracked, open where it isn't.** In places that grew during play you
can talk to a barkeep or pick up a rope that nobody mentioned, and the narrator fills in the rest. But you
can't use something you don't carry, conjure something that exists elsewhere, talk to a known person who
isn't there, or get through a lock without the key. Places you wrote yourself stay as you wrote them: no
invented people or things in them unless the narrator introduces them.

**What the narrator may do on its own.** In places that grew during play, the narrator can move the scene
(people named in the reply come along), have people come and go, hand things over, and hurt people. What is
already settled still holds: a locked door or box does not open by narration, and nobody walks past a guard.
Places, people and items from a written scenario stay strict: they only change through the rules. The
setting "When a reply makes something happen on its own" switches this to fully strict or fully permissive.

The panel shows the map as it grows (🗺) and the list of facts the world holds.

## Try the demo

1. Import `examples/keep-gate-narrator.json` as a character (*The Keep Gate*, a narrator card).
2. Start a chat with it.
3. Open **Extensions → Arbiter** and click **Load demo: The Keep Gate**.
4. Play. Things to try:
   - *I hand the guard the forged letter and tell him I'm the Duke's son.* (The forged letter gives +2 to the lie.)
   - *I search the gatehouse.* (Something is hidden there.)
   - When a lie fails, see who the guard calls for, and what that person has been told when they arrive.
   - *I shoot the guard with my crossbow.* (You don't have one.)

The scenario's player character takes your persona name.

### Helper model

Parsing and checking are short, structured tasks. By default they use the same connection as the chat. To use
a different (cheaper, faster) model, create a connection profile with the Connection Manager extension and
choose it under **Helper model for parsing and checking**. A model that follows JSON instructions reliably
works best. With the default settings a turn costs three helper calls (parse, check, learn). A regenerated
reply adds one narrator call and one more check.

## The panel

- Where you are, the turn, the tension, what you carry, and who is present (with their mood towards you).
- **Last turn**: each attempted action with its result (✔ ✘ ⊘ ◐), the outcome text, and the dice
  (🎲 `deception 9+5=14 vs the Gate Guard insight 9+2=11`).
- NPC reactions, with the options each NPC weighed (`considered: call_help 0.79, confront 0.50, …`).
- The reply check (`5/5 checks passed (attempt 2)`), what was learned, and what was not accepted.
- **Facts**: every fact the engine holds, and who knows it. The **true/false** button flips a fact (people
  who saw it for themselves are corrected; what someone was told stays as told). **✕** deletes it: everyone
  forgets it, and it is not learned again. Deleted facts are listed underneath with **restore**. These
  corrections are kept with the chat, so swiping or deleting messages does not undo them.
- **Activity**: a step-by-step log of each turn (the last 400 lines, kept until the page reloads). It shows
  how your message was read, each result with its dice, what each NPC weighed, every helper call with its
  duration and size, each check question with the answer, and what the reader reported from the reply:
  what was learned, what was not accepted, and what was **left out, with the reason** (for example
  `fact "…": too similar to the fact "…"`). **Copy** puts the log on the clipboard.
- **Injected report** shows exactly what the narrator was told. **Turn data** shows the parsed actions and the full record.

Slash commands:

| Command | What it does |
|---|---|
| `/arbiter` | Show the current world state |
| `/arbiter-report` | Show the last injected report |
| `/arbiter-reroll` | Re-roll the dice for the latest turn (then swipe to narrate the new outcome) |
| `/arbiter-move who=guard to=keep` | Correct the world by hand. Stored on the last message, so deleting it undoes the fix |

In the browser console, `Arbiter.world()` returns the full state.

## Settings

| Setting | Default | Notes |
|---|---|---|
| Check replies; regenerate when they break the rules | on | Hard rules (action outcomes, arrivals, secrets) trigger a regeneration. Minor ones only show as warnings. No call is made on a turn with no hard rule to check |
| Automatic regenerations per turn | 1 | 0 keeps every reply and only reports problems |
| When a reply writes words or actions for your character | Show a warning | Or regenerate the reply, or ignore it. Many character cards narrate small actions for you, so regenerating can trigger often |
| Extra tokens for helper calls (thinking models) | 0 | Added to every helper call's answer length. A model that reasons before answering can spend the whole allowance thinking and return nothing; when that happens Arbiter retries with more room and raises this by itself. Turning reasoning off for the helper's connection is faster |
| Learn new details from replies | on | Also decides what notable new things are (see Open world) |
| Read simple messages locally | on | "I go to the inn", "I search the room", "I leave", a plain greeting, OOC: no parser call. Anything else still goes to the helper |
| When a reply makes something happen on its own | Accept it, unless it contradicts something settled | Or strict (never accept; correct it next turn), or accept everything. See Open world |
| Character mode | off | For a card that plays one of the scenario's characters: leaves out of the prompt the messages that character did not witness |

## Writing a scenario

**Edit scenario** opens the chat's scenario as JSON. `scenarios/keep-gate.js` is a complete example. The
shape:

```js
{
  id, title, player: 'player', start: { time: 'dusk' }, qualities: { tension: 10, alarm: 0 },
  places: { gatehouse: { name, desc, exits: [{ to: 'keep', door: 'keep_gate' }], offstage: false } },
  doors:  { keep_gate: { name, aliases, open: false, locked: false, key: 'item id', lockDC: 15 } },
  people: { guard: { name, aliases, desc, at: 'gatehouse', hp, skills: { insight: 2 },
                     traits: { bravery, loyalty, temper, greed },        // 0..1, drive NPC reactions
                     role: { guards: 'keep_gate', allows: ['sergeant'] },
                     allies: ['sergeant'], carrying: ['spear'] } },
  items:  { brass_key: { name, aliases, at: 'gatehouse', hidden: true, findDC: 13 },
            strongbox: { at: 'keep', portable: false, container: { open: false, locked: true, key: 'brass_key', lockDC: 16 } },
            reliquary: { in: 'strongbox', value: 200, tags: ['treasure'] } },
  facts:  { dukes_son: { text: "{{user}} is the Duke's son", truth: false, knownBy: ['sergeant'], secret: false },
            key_hidden: { text: 'A brass key is behind a loose stone', truth: true, secret: true, knownBy: ['steward'], reveals: 'brass_key' } },
  storylets: [ { id, when: <condition>, directive: 'text for the narrator', effects: [<effect>], priority: 0, repeat: 0 } ],
  growth: 'open'   // or 'closed': only what the scenario defines exists
}
```

- `reveals`: when someone who knows the fact tells it (for example a threatened steward), the item it points
  to is no longer hidden. Anyone who gives in to a request for information shares what they know about it.
- Exits only need to be written once; the way back is added automatically. An `offstage` place is where
  reinforcements wait; it never appears to the player.
- Item tags: `credential` gives +2 when talking someone round (lying, persuading, threatening) in the same
  turn you show or hand it to them. `lockpick` lets the holder pick locks. `forged` and `treasure` are
  descriptive. `weapon: { damage }` makes an item usable in a fight. An item handed over as a bribe adds
  1 + `value`/10 (at most +6).
- `{{user}}` is replaced with the persona name everywhere.
- Skills used: `deception`, `persuasion` and `intimidation` (against `insight`, or resolve for threats),
  `stealth` and `thievery` (against `perception`), `perception` (finding hidden things), `combat`,
  `athletics` (forcing past a guard). A contest is d20 + skill against d20 + skill; ties go to the defender.

Storylet conditions (combine with `all`, `any`, `not`):

| Condition | True when |
|---|---|
| `{"at": ["guard", "keep"]}` | the entity is in that place |
| `{"holds": ["player", "reliquary"]}` | the person carries the item |
| `{"present": ["steward"]}` | they are conscious and in the player's place |
| `{"quality": ["alarm", ">=", 1]}` | a quality compares true (`> >= < <= = !=`) |
| `{"status": ["guard", "down"]}` | status is `ok`, `down` or `surrendered` |
| `{"believes": ["guard", "dukes_son", true]}` | the person believes that about the fact |
| `{"knows": ["steward", "brass_key_hidden"]}` | the person believes the truth about the fact |
| `{"turn": [">=", 5]}`, `{"quiet": [">=", 2]}` | turn number; turns in a row without conflict |
| `{"fired": "alarm_bell"}`, `{"open": "keep_gate"}`, `{"locked": "cellar_door"}`, `{"found": "brass_key"}` | |

Effects: `{"quality": ["tension", "+", 15]}`, `{"move": ["steward", "gatehouse"]}`, `{"status": ["guard", "down"]}`,
`{"open": id}`, `{"close": id}`, `{"unlock": id}`, `{"lock": id}`, `{"reveal": id}`.

## What the engine models

- **One containment tree.** Every person, item and container has one parent, so location and inventory cannot
  disagree. You can't pick up something that isn't there, use a crossbow you don't carry, or walk through a
  locked door. Ordinary worthless objects ("a stone") are allowed and created on the spot.
- **Doors, locks, guards.** Moves follow the map one step at a time. Guards block until convinced. Keys open
  their locks; lockpicks roll against the lock.
- **Beliefs.** Each person has their own beliefs, and they can be wrong. A lie told to someone who knows the
  truth fails outright. Witnesses learn what they saw. Someone called for help arrives next turn already told
  what happened.
- **NPC reactions.** Utility scoring over traits, wounds and what just happened: fight, flee, surrender, call
  for help, confront, comply, thank, cower.
- **Storylets and pacing.** Content fires on world conditions instead of keywords. A tension and quiet counter
  lets scenes breathe or push.

**Start open world** and **Load demo** start from nothing: if the chat already has an Arbiter world, they ask
first, then erase what Arbiter recorded on the messages (the messages themselves are not touched).

## Limits of this prototype

- Long chats: every known fact, person and place is sent to the helper each turn, so its prompts grow with
  the story. Deleting facts you no longer need (panel → Facts) keeps them down.
- Facts are not replaced automatically: if the bridge was out and is now mended, flip or delete the old fact.

- The open world depends on the helper model reading replies well. A missed detail is simply not tracked;
  a wrong one can be fixed with `/arbiter-move` or by deleting the message. Place names that differ only
  slightly ("castle keep" vs "Keep Hall") can become two places.
- New people get ordinary stats (no special skills), and new items have no special properties: a horse the
  narrator mentions is an item, not a mount. A person's or item's purpose ("an informant", "cursed") is a
  note for the narrator: the engine doesn't act on it.
- The helper that decides what new things are may be a different, smaller model than the narrator. Its
  decisions are only as good as that model.
- Companions follow and can be talked to, but don't act on their own beyond the usual reactions.
- The parser and checker are LLMs too. A misread message becomes a plain "other" action with no rules applied,
  and the panel says so. The checker can miss a contradiction or invent one, so regeneration is capped.
- With streaming on, you see the rejected draft until the regenerated reply replaces it.
- Tested against a scripted model, not yet with real LLMs; the prompts may need tuning per model. Group chats
  are not handled. Text-completion backends go through the same `generateRaw` call but are untested.
- Combat is deliberately simple (one exchange per action, no initiative or armour). There is no clock beyond
  the turn counter.

## Development

The engine (`engine/`) has no SillyTavern dependencies. Its tests run with Node 18 or later, from this
folder:

```
npm test
```

`index.js` is the SillyTavern glue; `engine/index.js` lists the engine's public API.

`dev/glue-test/run.cjs` runs the glue in headless Chromium against a stand-in for SillyTavern's context
(needs Playwright, and a SillyTavern checkout for its copy of jQuery):

```
ST_DIR=/path/to/SillyTavern node dev/glue-test/run.cjs
```

### Live test in SillyTavern

`dev/live-test/run.sh` starts SillyTavern with its own config file and data folder, so your settings and
chats are not touched. It installs this folder as an extension, then plays three turns in a headless browser
against a scripted stand-in model (`mock-llm.mjs`). It checks what reaches the model, the automatic
regeneration, the data stored on the messages, and that swiping, reloading and deleting roll the world back.
It needs a SillyTavern checkout with its packages installed (`npm ci`) and Playwright with Chromium:

```
ST_DIR=/path/to/SillyTavern bash dev/live-test/run.sh
```
