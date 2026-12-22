// Scripted OpenAI-compatible backend for testing the Arbiter extension inside real SillyTavern.
// It recognises which Arbiter step is calling (parser, checker, detail extractor) by the system prompt,
// otherwise acts as the narrator. Every request is logged to mock-log.jsonl for assertions.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.MOCK_PORT || 5005);
const LOG = process.env.MOCK_LOG || path.join(os.tmpdir(), 'arbiter-mock-log.jsonl');
fs.writeFileSync(LOG, '');
let checkerCalls = 0;

function kindOf(messages) {
    const all = messages.map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
    if (all.includes('input parser for a roleplay game engine')) return 'parser';
    if (all.includes('check a roleplay reply for continuity errors')) return 'checker';
    if (all.includes('extract NEW concrete facts')) return 'ingest';
    return 'narrator';
}

function lastText(messages) {
    return messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
}

function parserReply(text) {
    // The system prompt has its own worked example, so take the last MESSAGE block.
    const all = [...text.matchAll(/MESSAGE: ([\s\S]*?)\nOUTPUT:/g)];
    const msg = all.length ? all[all.length - 1][1] : '';
    if (/OOC/i.test(msg)) return JSON.stringify({ ooc: true, actions: [] });
    if (/forged letter/i.test(msg)) {
        return '```json\n' + JSON.stringify({
            ooc: false,
            actions: [
                { type: 'give', item: 'forged_letter', target: 'guard', purpose: 'evidence' },
                { type: 'say', target: 'guard', speech: "I'm the Duke's son", intent: 'deceive', claims: [{ text: 'Wren is the Duke\'s son', fact: 'dukes_son' }], request: 'let Wren into the keep' },
                { type: 'move', destination: 'keep', manner: 'normal' },
            ],
        }) + '\n```';
    }
    if (/search/i.test(msg)) return JSON.stringify({ actions: [{ type: 'search' }] });
    if (/crossbow/i.test(msg)) return JSON.stringify({ actions: [{ type: 'attack', target: 'guard', instrument: 'crossbow' }] });
    return JSON.stringify({ actions: [{ type: 'other', text: msg.slice(0, 80) }] });
}

function checkerReply(text) {
    checkerCalls++;
    const count = (text.match(/^\d+\. /gm) || []).length;
    // First check of the session: claim the reply broke rule 1, to exercise auto-regeneration.
    const answers = Array.from({ length: count }, (_, i) => (checkerCalls === 1 && i === 0 ? 'yes' : 'no'));
    return JSON.stringify({ answers });
}

function ingestReply() {
    return JSON.stringify({
        new_people: [],
        new_items: [{ name: 'gold ring', where: 'here', held_by: 'player' }],
        details: [{ about: 'guard', detail: 'has a scar across his cheek' }],
        changes: [],
    });
}

function narratorReply(text) {
    if (text.includes('PREVIOUS DRAFT WAS REJECTED')) return 'CORRECTED NARRATION. The guard, a scar across his cheek, weighs the letter and the claim. Everything happens exactly as the engine decided.';
    if (text.includes('[WORLD ENGINE')) return 'FIRST NARRATION. The torchlight flickers across the guard\'s scarred cheek as the moment plays out.';
    return 'PLAIN NARRATION without any engine report.';
}

function respond(res, content, stream, model) {
    const id = `mock-${Date.now()}`;
    if (!stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
            choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }));
        return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const pieces = content.match(/.{1,24}/gs) || [''];
    for (const piece of pieces) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
}

http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
        if (req.method === 'GET' && req.url.endsWith('/models')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] }));
            return;
        }
        if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
            const data = JSON.parse(body || '{}');
            const messages = data.messages || [];
            const kind = kindOf(messages);
            const text = lastText(messages);
            const content = kind === 'parser' ? parserReply(text)
                : kind === 'checker' ? checkerReply(text)
                    : kind === 'ingest' ? ingestReply()
                        : narratorReply(text);
            fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), kind, stream: !!data.stream, messages, reply: content }) + '\n');
            respond(res, content, !!data.stream, data.model || 'mock-model');
            return;
        }
        res.writeHead(404);
        res.end('not found');
    });
}).listen(PORT, '127.0.0.1', () => console.log(`mock LLM on http://127.0.0.1:${PORT}/v1`));
