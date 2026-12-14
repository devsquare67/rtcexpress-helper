# RTCExpress Helper

An AI agent that helps developers add voice calls, video calls and in-app chat with
[RTCExpress](https://rtc.devsquarelabs.com). It runs on **Google Gemini** and every step
is traced with **Sentry Agent Tracing**: model calls, tool calls, token usage, latency and errors.

## What it does

Ask it things like *"How do I add 1:1 video calls to my Flutter app?"* or *"Which plan do I
need for screen share and 8,000 video minutes?"*. The agent decides which tools to call, reads
the results and answers with the right code and links.

| Tool | What it does |
| --- | --- |
| `search_docs` | BM25 search over the official RTCExpress guide (`knowledge/rtcexpress-docs.md`, a copy of [llms-full.txt](https://rtc.devsquarelabs.com/llms-full.txt)); returns the 3 best sections |
| `get_quickstart` | Exact install + starter code for web, React Native, Flutter, Android or a Node/Python/HTTP backend |
| `recommend_plan` | Picks the cheapest plan plus minute packs from structured pricing data |
| `check_service_status` | Checks the live signaling and media servers (3 s timeout, cached for 60 s) |

## Three versions, compared in Sentry

The app keeps every version side by side, so the difference shows up in Sentry. Switch in
the page header, or run the evaluation.

| | v1 (first version) | v2 (redesigned tools) |
| --- | --- | --- |
| Knowledge | `get_docs` returns the whole 27 KB guide | 4 small tools, 3 sections max per search |
| Step limit | 12 | 5 |
| Tool results | sent in full | capped at 6,000 characters |
| Chat history | all of it | last 6 turns |
| Rate limits (429) | request fails | retried with backoff (recorded on the span) |
| Status check | 15 s timeout, no cache | 3 s timeout, 60 s cache |

**v3** is v2 plus two fixes found by reading v2's traces:

- **Search cut off long sections.** One question (React Native ringing) took 5 model calls and
  16,012 tokens. Its trace showed 4 searches in a row, each returning the same push section cut
  at 1,500 characters, mid-word at `rtc_missed_`, right before the React Native steps. Long
  sections are now split into parts that can each be found.
- **Healthy status led to vague searches.** For "calls stopped connecting" the trace showed the
  status check, then searches like "calls not connecting". A healthy status result now includes
  the troubleshooting section, so one tool call is enough.

## Trace structure

```
gen_ai.invoke_agent   invoke_agent RTCExpress Helper
├─ gen_ai.chat          chat gemini-3.8-flash      model, tokens, finish reason
├─ gen_ai.execute_tool  execute_tool search_docs   arguments, result, size
└─ gen_ai.chat          chat gemini-3.8-flash
```

Spans follow Sentry's agent-tracing conventions (`gen_ai.operation.name`, `gen_ai.agent.name`,
`gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.*`, `gen_ai.tool.*`). Every chat
in the web app sets a conversation ID, so Sentry groups it under Conversations. Each trace is
tagged `agent.version` (`v1`, `v2` or `v3`).

The model and tool spans are added by hand in `src/agent.js` (with `@google/genai` 3.x), and the
automatic Google Gen AI integration is switched off in `src/instrument.js` so no call is recorded twice.

## Run it

Requirements: Node.js 20+, a [Gemini API key](https://aistudio.google.com/apikey) and a free
[Sentry](https://sentry.io) project (platform: Node.js).

```bash
npm install
cp .env.example .env      # then fill in GEMINI_API_KEY and SENTRY_DSN
npm start                 # http://localhost:3000
```

No key yet? `MOCK_GEMINI=1 npm start` runs the UI with a fake model (not for real traces).

### Evaluation

```bash
npm run eval:v1     # 10 real developer questions through the first version
npm run eval:v2     # the same questions through the redesigned version
npm run eval:v3     # and through v3, with the fixes found in the traces
```

Each run prints correctness, seconds, tokens, model calls and tool calls per question, and
sends one trace per question to Sentry. On the free Gemini tier the runner waits 6 seconds
between questions (`EVAL_PAUSE_MS`).

### Tests

```bash
npm test            # offline: fake model, checks the agent loop and every gen_ai span
```

## Privacy

Prompts, tool arguments and answers are recorded on the spans for debugging. The agent has no
user accounts and sends no personal data. `sendDefaultPii` is off.

## License

MIT
