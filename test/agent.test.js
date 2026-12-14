// Offline test with a scripted fake Gemini model.
import assert from 'node:assert/strict';
import * as Sentry from '@sentry/node';
import { runAgent, setClientForTests } from '../src/agent.js';

function fakeResponse({ calls, text, usage }) {
  return {
    candidates: [{ content: { role: 'model', parts: calls ? calls.map((c) => ({ functionCall: c })) : [{ text }] }, finishReason: 'STOP' }],
    functionCalls: calls,
    text,
    usageMetadata: usage,
    modelVersion: 'fake-model-001',
    responseId: 'resp-1',
  };
}

function scripted(script) {
  const seen = [];
  return {
    seen,
    models: {
      async generateContent(req) {
        seen.push(req);
        const next = script.shift();
        if (next instanceof Error) throw next;
        return fakeResponse(next);
      },
    },
  };
}

async function test(name, fn) {
  globalThis.__spans.length = 0;
  try { await fn(); console.log('ok  -', name); } catch (e) { console.log('FAIL-', name); console.error(e); process.exitCode = 1; }
}

const flush = async () => { await Sentry.flush(2000); await new Promise((r) => setTimeout(r, 50)); };
const allSpans = () => globalThis.__spans.map((s) => ({ op: s.attributes['sentry.op'], description: s.name, data: s.attributes, status: s.status }));

await test('v2: tool call then answer, with correct gen_ai spans', async () => {
  const client = scripted([
    { calls: [{ id: 'c1', name: 'search_docs', args: { query: 'flutter video call' } }], usage: { promptTokenCount: 800, candidatesTokenCount: 20, thoughtsTokenCount: 30 } },
    { text: 'Use the Pro plan and `rtcexpress` from pub.dev.', usage: { promptTokenCount: 2200, candidatesTokenCount: 120 } },
  ]);
  setClientForTests(client);
  const r = await runAgent({ question: 'How do I add video calls in Flutter?', mode: 'v2', conversationId: 'conv-test-1' });
  assert.match(r.answer, /Pro plan/);
  assert.equal(r.stats.modelCalls, 2);
  assert.equal(r.stats.toolCalls, 1);
  assert.equal(r.stats.input, 3000);
  assert.equal(r.stats.output, 170);
  // The second request must include the function response for the call.
  const second = client.seen[1].contents;
  const fr = second.at(-1).parts[0].functionResponse;
  assert.equal(fr.name, 'search_docs');
  assert.match(fr.response.content, /Flutter/);
  await flush();
  const spans = allSpans();
  const agent = spans.find((s) => s.op === 'gen_ai.invoke_agent');
  const chats = spans.filter((s) => s.op === 'gen_ai.chat');
  const tools = spans.filter((s) => s.op === 'gen_ai.execute_tool');
  assert.ok(agent, 'invoke_agent span');
  assert.equal(agent.data['gen_ai.agent.name'], 'RTCExpress Helper');
  assert.equal(chats.length, 2);
  assert.equal(chats[0].data['gen_ai.operation.name'], 'chat');
  assert.ok(chats[0].data['gen_ai.request.model']);
  assert.equal(chats[0].data['gen_ai.response.model'], 'fake-model-001');
  assert.equal(chats[0].data['gen_ai.usage.input_tokens'], 800);
  assert.equal(chats[0].data['gen_ai.usage.output_tokens'], 50);
  assert.equal(chats[0].data['gen_ai.usage.reasoning.output_tokens'], 30);
  assert.equal(chats[0].data['gen_ai.agent.name'], 'RTCExpress Helper');
  assert.equal(tools.length, 1);
  assert.equal(tools[0].description, 'execute_tool search_docs');
  assert.equal(tools[0].data['gen_ai.tool.name'], 'search_docs');
  assert.match(tools[0].data['gen_ai.tool.call.arguments'], /flutter/);
  assert.ok(tools[0].data['gen_ai.tool.call.result']);
  assert.equal(agent.data['agent.tool_calls'], 1);
  assert.equal(agent.data['gen_ai.usage.input_tokens'], undefined, 'no double counting on agent span');
});

await test('v1: get_docs sends the whole guide back to the model', async () => {
  const client = scripted([
    { calls: [{ id: 'c1', name: 'get_docs', args: {} }], usage: { promptTokenCount: 300, candidatesTokenCount: 10 } },
    { text: 'Answer', usage: { promptTokenCount: 7300, candidatesTokenCount: 100 } },
  ]);
  setClientForTests(client);
  const r = await runAgent({ question: 'q', mode: 'v1' });
  const fr = client.seen[1].contents.at(-1).parts[0].functionResponse;
  assert.ok(fr.response.content.length > 25000, 'full docs returned');
  assert.equal(r.stats.toolCalls, 1);
});

await test('v2: step limit stops a looping model', async () => {
  const loop = Array.from({ length: 10 }, () => ({ calls: [{ id: 'x', name: 'search_docs', args: { query: 'token' } }], usage: { promptTokenCount: 100, candidatesTokenCount: 5 } }));
  setClientForTests(scripted(loop));
  const r = await runAgent({ question: 'q', mode: 'v2' });
  assert.equal(r.stats.stopReason, 'max_steps');
  assert.equal(r.stats.modelCalls, 5);
});

await test('v2: retries a 429 and records the retry', async () => {
  const err = Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 });
  setClientForTests(scripted([err, { text: 'ok', usage: { promptTokenCount: 10, candidatesTokenCount: 2 } }]));
  const r = await runAgent({ question: 'q', mode: 'v2' });
  assert.equal(r.answer, 'ok');
  await flush();
  const chat = allSpans().find((s) => s.op === 'gen_ai.chat');
  assert.equal(chat.data['gen_ai.retry.count'], 1);
});

await test('v1: a 429 fails the chat span with error status', async () => {
  const err = Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 });
  setClientForTests(scripted([err]));
  await assert.rejects(() => runAgent({ question: 'q', mode: 'v1' }));
  await flush();
  const chat = allSpans().find((s) => s.op === 'gen_ai.chat');
  assert.equal(chat.data['error.type'], 'HTTP 429');
});

await test('unknown tool is reported as a failed tool span, agent continues', async () => {
  setClientForTests(scripted([
    { calls: [{ id: 'c', name: 'delete_everything', args: {} }], usage: {} },
    { text: 'done', usage: {} },
  ]));
  const r = await runAgent({ question: 'q', mode: 'v2' });
  assert.equal(r.answer, 'done');
  await flush();
  const tool = allSpans().find((s) => s.op === 'gen_ai.execute_tool');
  assert.equal(tool.data['error.type'], 'UnknownTool');
});

await test('v3: React Native push steps are found on the first search (v2 cut them off)', async () => {
  const { searchDocs } = await import('../src/knowledge.js');
  const q = 'push notifications incoming call react native';
  const v2 = searchDocs(q, 3, { chunked: false });
  const v3 = searchDocs(q, 3, { chunked: true });
  assert.ok(!v2.some((r) => r.text.includes('notifee')), 'v2 should miss it');
  assert.ok(v3.some((r) => r.text.includes('notifee')), 'v3 should find it');
});

await test('v3: tools are v2 tools with the two fixes', async () => {
  const { toolsFor } = await import('../src/tools.js');
  assert.deepEqual(Object.keys(toolsFor('v3')).sort(), Object.keys(toolsFor('v2')).sort());
  assert.notEqual(toolsFor('v3').search_docs.run, toolsFor('v2').search_docs.run);
});
