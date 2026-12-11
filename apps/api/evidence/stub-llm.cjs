// LOCAL STUB MODEL for the MVP-012 mechanics run. It is NOT an AI: it speaks the OpenAI chat
// protocol on 127.0.0.1 only, records every request it gets (so the thread the worker sent can be
// checked) and answers with a fixed, labelled draft. It exists to prove the pipeline (enquiry ->
// queue -> worker -> DRAFT row -> card -> Send/Edit/Dismiss), never the quality of a draft.
const http = require('http');
const fs = require('fs');
const PORT = Number(process.env.STUB_PORT || 4410);
const LOG = process.env.STUB_LOG;

function lastUserText(body) {
  const msgs = body.messages || [];
  const u = [...msgs].reverse().find((m) => m.role === 'user' || m.role === 'human');
  const c = u && u.content;
  return typeof c === 'string' ? c : JSON.stringify(c);
}

function draftFor(prompt) {
  const m = /Email thread \(oldest-first\): (\[.*\])\. Draft the reply\./s.exec(prompt);
  let thread = [];
  try { thread = JSON.parse(m[1]); } catch { /* keep empty */ }
  const last = thread[thread.length - 1] || {};
  const subject = String(last.subject || 'your enquiry').replace(/^re:\s*/i, '');
  return {
    draftSubject: `Re: ${subject}`,
    draftBody: `[STUB MODEL, NOT AI: mechanics test only]\nThanks for your message about "${subject}". This text is written by a local stub, so it says nothing about the work or the price.`,
    tone: 'friendly',
    confidence: 0.9,
  };
}

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
    if (LOG) fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), url: req.url, model: body.model, prompt: lastUserText(body) }) + '\n');
    const out = draftFor(lastUserText(body));
    if (/\/api\/chat/.test(req.url)) {
      // Ollama protocol (what the app's local default talks to): NDJSON stream, or one JSON object.
      const useTool = Array.isArray(body.tools) && body.tools.length;
      const message = useTool
        ? { role: 'assistant', content: '', tool_calls: [{ function: { name: body.tools[0].function.name, arguments: out } }] }
        : { role: 'assistant', content: JSON.stringify(out) };
      const first = { model: body.model || 'stub', created_at: new Date().toISOString(), message, done: false };
      const last = { model: body.model || 'stub', created_at: new Date().toISOString(), message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', total_duration: 1, load_duration: 1, prompt_eval_count: 1, prompt_eval_duration: 1, eval_count: 1, eval_duration: 1 };
      if (body.stream === false) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ...last, message })); return; }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(JSON.stringify(first) + '\n' + JSON.stringify(last) + '\n');
      return;
    }
    if (!/chat\/completions/.test(req.url)) { res.writeHead(404).end('{}'); return; }
    const base = { id: 'stub-1', object: 'chat.completion', created: 0, model: body.model || 'stub', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    let message;
    if (Array.isArray(body.tools) && body.tools.length) {
      message = { role: 'assistant', content: null, tool_calls: [{ id: 'call_stub', type: 'function', function: { name: body.tools[0].function.name, arguments: JSON.stringify(out) } }] };
    } else {
      message = { role: 'assistant', content: JSON.stringify(out) };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...base, choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }));
  });
}).listen(PORT, '127.0.0.1', () => console.log('stub llm on', PORT));
