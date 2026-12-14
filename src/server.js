// server.js — small web app around the agent.
//   GET  /            chat page
//   POST /api/chat    { question, conversationId, mode } -> streamed events (NDJSON)

import * as Sentry from '@sentry/node';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runAgent, MODEL } from './agent.js';

const here = dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: '32kb' }));
app.use(express.static(join(here, '..', 'public')));

// In-memory chat history per conversation (cleared on restart).
const conversations = new Map();
const MAX_CONVERSATIONS = 500;

app.get('/api/info', (_req, res) => res.json({ model: MODEL, sentry: Boolean(process.env.SENTRY_DSN) }));

app.post('/api/chat', async (req, res) => {
  const question = String(req.body?.question || '').trim().slice(0, 2000);
  const mode = ['v1', 'v2', 'v3'].includes(req.body?.mode) ? req.body.mode : 'v3';
  const conversationId = /^[\w-]{8,64}$/.test(req.body?.conversationId || '') ? req.body.conversationId : randomUUID();
  if (!question) return res.status(400).json({ error: 'Ask a question first.' });

  res.setHeader('Content-Type', 'application/x-ndjson');
  const send = (obj) => res.write(`${JSON.stringify(obj)}\n`);
  send({ type: 'start', conversationId, mode });

  try {
    const history = conversations.get(conversationId) || [];
    const result = await runAgent({ question, history, mode, conversationId, onEvent: send });
    if (conversations.size >= MAX_CONVERSATIONS) conversations.delete(conversations.keys().next().value);
    conversations.set(conversationId, result.history);
    send({ type: 'answer', answer: result.answer, stats: result.stats, traceId: Sentry.getActiveSpan()?.spanContext().traceId });
  } catch (err) {
    Sentry.captureException(err);
    const status = err.status || err.code;
    send({ type: 'error', message: status === 429 ? 'The Gemini free tier is busy (rate limit). Wait a few seconds and try again.' : `Something went wrong: ${err.message}` });
  }
  res.end();
});

Sentry.setupExpressErrorHandler(app);

const port = Number(process.env.PORT || 3000);
app.listen(port, () => console.log(`RTCExpress Helper running on http://localhost:${port} (model ${MODEL})`));
