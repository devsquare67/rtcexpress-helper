// agent.js — the RTCExpress Helper agent loop, instrumented for Sentry
// Agent Tracing.
//
// Span tree for one question (what you see in Sentry):
//
//   gen_ai.invoke_agent   "invoke_agent RTCExpress Helper"
//   ├─ gen_ai.chat          "chat gemini-…"        tokens, model, finish reason
//   ├─ gen_ai.execute_tool  "execute_tool search_docs"   arguments + result
//   ├─ gen_ai.chat          "chat gemini-…"
//   └─ …
//
// Spans follow Sentry's agent-tracing conventions (gen_ai.operation.name,
// gen_ai.agent.name, gen_ai.request.model, gen_ai.usage.*, gen_ai.tool.*), so
// Sentry's AI Agents dashboard can show model calls, tool calls, tokens and
// cost per run.

import * as Sentry from '@sentry/node';
import { GoogleGenAI } from '@google/genai';
import { toolsFor } from './tools.js';
import { createMockClient } from './mock-model.js';

export const AGENT_NAME = 'RTCExpress Helper';
export const MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
const PROVIDER = 'gcp.gemini';

let client;
function gemini() {
  if (!client && process.env.MOCK_GEMINI === '1') client = createMockClient();
  if (!client) {
    if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is missing. Put it in .env (see .env.example).');
    client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }
  return client;
}
export function setClientForTests(c) { client = c; }

// Settings for each version. v1 is the first version; v2 is the version after
// fixing what the Sentry traces showed.
export const MODES = {
  v1: { maxSteps: 12, historyTurns: Infinity, maxToolResultChars: Infinity, retries: 0 },
  v2: { maxSteps: 5, historyTurns: 6, maxToolResultChars: 6000, retries: 2 },
  v3: { maxSteps: 5, historyTurns: 6, maxToolResultChars: 6000, retries: 2 },
};

const SYSTEM = {
  v1: `You are RTCExpress Helper, an assistant for developers adding voice calls, video calls and chat with RTCExpress.
Use your tools to look things up before answering.`,
  v2: `You are RTCExpress Helper, an assistant for developers adding voice calls, video calls and in-app chat with RTCExpress (https://rtc.devsquarelabs.com).

How to work:
- Use tools before answering anything specific about RTCExpress. Never invent API names, prices or limits.
- Pricing or "which plan" questions: call recommend_plan with what the developer needs.
- "How do I start on <platform>": call get_quickstart for that platform.
- Anything else: call search_docs with short keywords. One or two searches are usually enough.
- Only call check_service_status if they report an outage or connection problem.
- Be honest about limits the docs mention (single US West region, TURN over UDP 3478 only, iOS experimental in Flutter/React Native, video and screen share need Pro).

Answer format: short and practical. Lead with the answer, then the code (only the lines they need), then one link to the relevant docs page.`,
};
SYSTEM.v3 = SYSTEM.v2; // v3 changes the tools, not the prompt

const truncate = (s, n) => (s.length > n ? `${s.slice(0, n)}…[truncated ${s.length - n} chars]` : s);

function usageAttributes(usage = {}) {
  const input = (usage.promptTokenCount || 0) + (usage.toolUsePromptTokenCount || 0);
  const reasoning = usage.thoughtsTokenCount || 0;
  const output = (usage.candidatesTokenCount || 0) + reasoning;
  const attrs = {
    'gen_ai.usage.input_tokens': input,
    'gen_ai.usage.output_tokens': output,
    'gen_ai.usage.total_tokens': input + output,
  };
  if (reasoning) attrs['gen_ai.usage.reasoning.output_tokens'] = reasoning;
  if (usage.cachedContentTokenCount) attrs['gen_ai.usage.cache_read.input_tokens'] = usage.cachedContentTokenCount;
  return attrs;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One model request = one gen_ai.chat span.
async function callModel({ contents, tools, mode, step }) {
  const cfg = MODES[mode];
  const toolDefs = Object.values(tools).map((t) => t.declaration);
  return Sentry.startSpan(
    {
      op: 'gen_ai.chat',
      name: `chat ${MODEL}`,
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': PROVIDER,
        'gen_ai.system': PROVIDER,
        'gen_ai.request.model': MODEL,
        'gen_ai.agent.name': AGENT_NAME,
        'gen_ai.request.temperature': 0.2,
        'gen_ai.system_instructions': SYSTEM[mode],
        'gen_ai.tool.definitions': JSON.stringify(toolDefs),
        'gen_ai.input.messages': truncate(JSON.stringify(contents), 20000),
        'agent.version': mode,
        'agent.step': step,
      },
    },
    async (span) => {
      let attempt = 0;
      for (;;) {
        try {
          const response = await gemini().models.generateContent({
            model: MODEL,
            contents,
            config: { systemInstruction: SYSTEM[mode], tools: [{ functionDeclarations: toolDefs }], temperature: 0.2 },
          });
          const candidate = response.candidates?.[0];
          span.setAttributes({
            'gen_ai.response.model': response.modelVersion || MODEL,
            'gen_ai.response.id': response.responseId || '',
            'gen_ai.response.finish_reasons': JSON.stringify([candidate?.finishReason || 'unknown']),
            'gen_ai.output.messages': truncate(JSON.stringify(candidate?.content || {}), 20000),
            'gen_ai.retry.count': attempt,
            ...usageAttributes(response.usageMetadata),
          });
          return response;
        } catch (err) {
          const status = err.status || err.code;
          const retryable = status === 429 || status === 503 || status === 500;
          if (retryable && attempt < cfg.retries) {
            attempt++;
            const wait = 1500 * 2 ** (attempt - 1);
            span.addEvent?.('retry', { 'http.status_code': status, 'retry.wait_ms': wait });
            await sleep(wait);
            continue;
          }
          span.setStatus({ code: 2, message: status === 429 ? 'resource_exhausted' : 'internal_error' });
          span.setAttribute('error.type', status ? `HTTP ${status}` : err.name);
          throw err;
        }
      }
    },
  );
}

// One tool run = one gen_ai.execute_tool span.
async function runTool({ tools, call, mode }) {
  const tool = tools[call.name];
  return Sentry.startSpan(
    {
      op: 'gen_ai.execute_tool',
      name: `execute_tool ${call.name}`,
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.agent.name': AGENT_NAME,
        'gen_ai.tool.name': call.name,
        'gen_ai.tool.type': 'function',
        'gen_ai.tool.description': tool?.declaration.description || '',
        'gen_ai.tool.call.arguments': JSON.stringify(call.args || {}),
        'agent.version': mode,
      },
    },
    async (span) => {
      try {
        if (!tool) throw Object.assign(new Error(`Unknown tool ${call.name}`), { name: 'UnknownTool' });
        const result = await tool.run(call.args || {});
        let text = JSON.stringify(result);
        const fullSize = text.length;
        text = truncate(text, MODES[mode].maxToolResultChars);
        span.setAttributes({
          'gen_ai.tool.call.result': truncate(text, 8000),
          'tool.result.chars': fullSize,
          'tool.result.truncated': text.length < fullSize,
        });
        return { name: call.name, response: { content: text } };
      } catch (err) {
        span.setStatus({ code: 2, message: 'internal_error' });
        span.setAttribute('error.type', err.name || 'ToolError');
        Sentry.captureException(err, { tags: { tool: call.name, 'agent.version': mode } });
        return { name: call.name, response: { error: err.message } };
      }
    },
  );
}

/**
 * Answer one question.
 * @param {object} p
 * @param {string} p.question
 * @param {Array}  p.history          earlier Gemini contents for this chat
 * @param {'v1'|'v2'|'v3'} p.mode
 * @param {string} p.conversationId
 * @param {(event: object) => void} [p.onEvent]  progress callback for the UI
 */
export async function runAgent({ question, history = [], mode = 'v3', conversationId, onEvent = () => {} }) {
  if (!MODES[mode]) mode = 'v3';
  const cfg = MODES[mode];
  const tools = toolsFor(mode);
  if (conversationId) Sentry.setConversationId(conversationId);

  return Sentry.startSpan(
    {
      op: 'gen_ai.invoke_agent',
      name: `invoke_agent ${AGENT_NAME}`,
      attributes: {
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.agent.name': AGENT_NAME,
        'gen_ai.request.model': MODEL,
        'gen_ai.provider.name': PROVIDER,
        'gen_ai.system_instructions': SYSTEM[mode],
        'gen_ai.input.messages': JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: question }] }]),
        'agent.version': mode,
      },
    },
    async (span) => {
      Sentry.setTag('agent.version', mode);
      const started = Date.now();
      const trimmed = Number.isFinite(cfg.historyTurns) ? history.slice(-cfg.historyTurns * 2) : history;
      const contents = [...trimmed, { role: 'user', parts: [{ text: question }] }];
      const totals = { input: 0, output: 0, modelCalls: 0, toolCalls: 0 };
      const toolLog = [];
      let answer = '';
      let stopReason = 'answered';

      for (let step = 1; ; step++) {
        if (step > cfg.maxSteps) {
          stopReason = 'max_steps';
          answer = 'Sorry, I could not finish that within my step limit. Try asking a more specific question.';
          span.setAttribute('agent.max_steps_hit', true);
          break;
        }
        onEvent({ type: 'thinking', step });
        const response = await callModel({ contents, tools, mode, step });
        totals.modelCalls++;
        const u = usageAttributes(response.usageMetadata);
        totals.input += u['gen_ai.usage.input_tokens'];
        totals.output += u['gen_ai.usage.output_tokens'];

        const content = response.candidates?.[0]?.content;
        const calls = response.functionCalls || [];
        if (!calls.length) {
          answer = response.text || '(no answer)';
          break;
        }
        // Keep the model turn exactly as returned (it can carry thought
        // signatures that Gemini needs back on the next request).
        contents.push(content);
        const parts = [];
        for (const call of calls) {
          totals.toolCalls++;
          onEvent({ type: 'tool', name: call.name, args: call.args || {} });
          const t0 = Date.now();
          const fr = await runTool({ tools, call, mode });
          toolLog.push({ name: call.name, args: call.args || {}, ms: Date.now() - t0, chars: fr.response.content?.length || 0 });
          parts.push({ functionResponse: { id: call.id, name: fr.name, response: fr.response } });
        }
        contents.push({ role: 'user', parts });
      }

      const ms = Date.now() - started;
      span.setAttributes({
        'gen_ai.response.model': MODEL,
        'gen_ai.output.messages': JSON.stringify([{ role: 'assistant', parts: [{ type: 'text', content: truncate(answer, 8000) }] }]),
        // Totals go on custom keys: the per-request gen_ai.usage.* values live on
        // the chat spans, so Sentry doesn't count the same tokens twice.
        'agent.input_tokens': totals.input,
        'agent.output_tokens': totals.output,
        'agent.total_tokens': totals.input + totals.output,
        'agent.model_calls': totals.modelCalls,
        'agent.tool_calls': totals.toolCalls,
        'agent.stop_reason': stopReason,
      });

      const newHistory = [...trimmed, { role: 'user', parts: [{ text: question }] }, { role: 'model', parts: [{ text: answer }] }];
      return { answer, history: newHistory, stats: { ms, ...totals, stopReason, tools: toolLog, mode, model: MODEL } };
    },
  );
}
