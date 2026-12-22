// Public API of the Arbiter engine. Pure JavaScript, no dependencies, no I/O:
// the host (SillyTavern extension, a proxy, a test) makes the LLM calls and stores the records.
//
// A turn, end to end:
//   1. quickParse(state, userText)                 -> simple messages, no LLM call (null otherwise)
//      buildParsePrompt(state, {userText})        -> ask a (cheap) LLM
//      normalizeParsed(state, llmText)            -> attempted actions
//   2. resolveTurn(state, parsed, {seed})          -> {state, record}; store record.ops with the message
//   3. buildReport(state, record)                  -> inject into the narrator's prompt
//   4. buildChecks + buildCheckPrompt              -> ask a (cheap) LLM about the reply
//      parseCheckAnswers + evaluateChecks          -> violations => regenerate
//   5. buildIngestPrompt + applyIngest             -> accept harmless new details, flag the rest
//   Rebuild any time with replay(createState(scenario), listOfOps).

export { createState, placeOf, holderOf, holds, inventory, peopleAt, resolveRef, nameOf, factText, makePlace, isOpenGround, isUndecided, applyFactEdits, knowersOf } from './world.js';
export { resolveTurn } from './turn.js';
export { buildParsePrompt, normalizeParsed, PARSER_SYSTEM_PROMPT, knownEntities } from './parse.js';
export { quickParse } from './quickparse.js';
export { buildReport, buildChecks, buildCheckPrompt, parseCheckAnswers, evaluateChecks, describeScene, summaryLine, moodWords, fixCaps } from './narrate.js';
export { buildIngestPrompt, applyIngest } from './ingest.js';
export { applyOps, diffState, replay } from './diff.js';
export { evalCondition, applyEffects } from './story.js';
export { makeRng, scriptedRng } from './rng.js';
export { extractJson, hashString, clone } from './util.js';
export { ACTION_TYPES, SAY_INTENTS } from './actions.js';
