// eval.js — run the same 10 developer questions through one agent version and
// print latency, tokens, tool calls and a simple correctness check.
//
//   npm run eval:v1      # first version
//   npm run eval:v2      # improved version
//
// Every question becomes one trace in Sentry, tagged agent.version=v1|v2, so
// you can compare both versions side by side in Sentry's AI Agents view.

import * as Sentry from '@sentry/node';
import { randomUUID } from 'node:crypto';
import { runAgent, MODEL } from './agent.js';

export const QUESTIONS = [
  { q: 'How do I add 1:1 video calls to my Flutter app?', expect: [/pro/i, /rtcexpress/i] },
  { q: 'Which plan do I need for screen share and about 8,000 video minutes a month?', expect: [/pro/i, /\$?29/] },
  { q: 'My web app gets invalid_token after about an hour. How do I fix it?', expect: [/token/i, /init|setToken/i] },
  { q: 'How do I make the phone ring when my React Native app is closed?', expect: [/push/i] },
  { q: 'Show me how to create a user token in Python with FastAPI.', expect: [/rtcexpress-server|rtcexpress_server/i] },
  { q: 'How do I verify RTCExpress webhook signatures in Node?', expect: [/x-rtc-signature/i, /hmac|sha256/i] },
  { q: 'Can I do group voice calls on the free plan?', expect: [/starter/i] },
  { q: 'Does RTCExpress support TURN over TLS on port 443?', expect: [/udp|3478/i] },
  { q: 'Our calls stopped connecting in the last few minutes. Is RTCExpress down?', expect: [/signal|status|reachable|ready/i] },
  { q: 'For a WhatsApp-style app, should I create one token per contact room?', expect: [/one token|without .?roomId|per user/i] },
];

const mode = ['v1', 'v2', 'v3'].find((m) => process.argv.includes(m)) || 'v3';
const pauseMs = Number(process.env.EVAL_PAUSE_MS || 6000); // stay under free-tier rate limits
const only = process.env.EVAL_ONLY ? Number(process.env.EVAL_ONLY) : null;

const pad = (s, n) => String(s).padEnd(n).slice(0, n);

async function main() {
  console.log(`\nRTCExpress Helper eval: version ${mode}, model ${MODEL}\n`);
  console.log(`${pad('#', 3)}${pad('question', 52)}${pad('ok', 4)}${pad('sec', 7)}${pad('tokens', 9)}${pad('models', 7)}${pad('tools', 6)}`);
  const rows = [];
  const list = only ? [QUESTIONS[only - 1]] : QUESTIONS;
  for (const [i, item] of list.entries()) {
    const conversationId = `eval-${mode}-${randomUUID().slice(0, 8)}`;
    let row;
    try {
      // Its own trace per question: outside an HTTP request Sentry would otherwise
      // put every question of the run into one long trace.
      const r = await Sentry.startNewTrace(() => runAgent({ question: item.q, mode, conversationId }));
      const passed = item.expect.every((re) => re.test(r.answer));
      row = { i: i + 1, q: item.q, passed, sec: r.stats.ms / 1000, tokens: r.stats.input + r.stats.output, models: r.stats.modelCalls, tools: r.stats.toolCalls, stop: r.stats.stopReason };
    } catch (err) {
      row = { i: i + 1, q: item.q, passed: false, sec: 0, tokens: 0, models: 0, tools: 0, stop: `error: ${err.status || ''} ${err.message}`.slice(0, 80) };
    }
    rows.push(row);
    console.log(`${pad(row.i, 3)}${pad(row.q, 52)}${pad(row.passed ? 'yes' : 'NO', 4)}${pad(row.sec.toFixed(1), 7)}${pad(row.tokens, 9)}${pad(row.models, 7)}${pad(row.tools, 6)}${row.stop === 'answered' ? '' : row.stop}`);
    if (i < list.length - 1) await new Promise((r) => setTimeout(r, pauseMs));
  }
  const ok = rows.filter((r) => r.stop === 'answered' || r.stop === 'max_steps');
  const avg = (k) => (ok.length ? ok.reduce((a, r) => a + r[k], 0) / ok.length : 0);
  console.log('\nSummary');
  console.log(`  correct answers : ${rows.filter((r) => r.passed).length}/${rows.length}`);
  console.log(`  avg seconds     : ${avg('sec').toFixed(1)}`);
  console.log(`  avg tokens      : ${Math.round(avg('tokens'))}`);
  console.log(`  avg model calls : ${avg('models').toFixed(1)}`);
  console.log(`  avg tool calls  : ${avg('tools').toFixed(1)}`);
  console.log(`  errors          : ${rows.length - ok.length}`);
  await Sentry.flush(5000);
  console.log('\nTraces sent to Sentry (filter by tag agent.version:%s).', mode);
}

main().catch(async (e) => { console.error(e); await Sentry.flush(3000); process.exit(1); });
