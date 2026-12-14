// tools.js — what the agent can do.
//
// Two tool sets, so you can compare them in Sentry:
//   v1 ("first version"):  one get_docs tool that returns the whole 27 KB guide.
//   v2 ("after Sentry"):   small, targeted tools (search, quickstart, plan,
//                          status) with size limits and a cached, time-limited
//                          status check.

import { FULL_DOCS, SECTIONS, searchDocs, getQuickstart, recommendPlan, PLATFORMS } from './knowledge.js';

const API_URL = process.env.RTC_API_URL || 'https://api.devsquarelabs.com';

// ---------------------------------------------------------------------------
// v2 tools
const statusCache = { at: 0, value: null };
const ERRORS_SECTION = SECTIONS.find((x) => /^Errors and token expiry/.test(x.title))?.text || '';

async function checkServiceStatus({ timeoutMs }) {
  if (statusCache.value && Date.now() - statusCache.at < 60_000) {
    return { ...statusCache.value, cached: true };
  }
  const probe = async (name, path) => {
    const started = Date.now();
    try {
      const r = await fetch(API_URL + path, { signal: AbortSignal.timeout(timeoutMs) });
      const body = await r.json().catch(() => ({}));
      return { component: name, ready: r.ok && body.ok === true, ms: Date.now() - started };
    } catch (e) {
      return { component: name, ready: false, ms: Date.now() - started, error: e.name === 'TimeoutError' ? `timed out after ${timeoutMs} ms` : e.message };
    }
  };
  const results = await Promise.all([probe('signaling', '/ready'), probe('media', '/sfu/ready')]);
  const value = { checkedAt: new Date().toISOString(), results, statusPage: 'https://rtc.devsquarelabs.com/status' };
  statusCache.at = Date.now();
  statusCache.value = value;
  return value;
}

export const TOOLS_V2 = {
  search_docs: {
    declaration: {
      name: 'search_docs',
      description: 'Search the official RTCExpress integration guide. Returns the 3 most relevant sections (each up to 1,500 characters). Use for any question about setup, SDK APIs, errors, tokens, push notifications, webhooks or limits.',
      parametersJsonSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Keywords, e.g. "flutter video call" or "invalid_token error"' } },
        required: ['query'],
      },
    },
    run: async ({ query }) => ({ results: searchDocs(String(query || ''), 3, { chunked: false }) }),
  },
  get_quickstart: {
    declaration: {
      name: 'get_quickstart',
      description: `Get the official install + starter code for one platform. Platforms: ${PLATFORMS.join(', ')}.`,
      parametersJsonSchema: {
        type: 'object',
        properties: { platform: { type: 'string', enum: PLATFORMS } },
        required: ['platform'],
      },
    },
    run: async ({ platform }) => getQuickstart(String(platform || '')),
  },
  recommend_plan: {
    declaration: {
      name: 'recommend_plan',
      description: 'Pick the cheapest RTCExpress plan (plus minute packs if needed) for the features and monthly usage the developer describes. Always use this for pricing questions instead of guessing.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          needsVideo: { type: 'boolean' },
          needsScreenShare: { type: 'boolean' },
          needsGroupVoice: { type: 'boolean' },
          voiceMinutesPerMonth: { type: 'number' },
          videoMinutesPerMonth: { type: 'number' },
          messagesPerMonth: { type: 'number' },
        },
      },
    },
    run: async (args) => recommendPlan(args || {}),
  },
  check_service_status: {
    declaration: {
      name: 'check_service_status',
      description: 'Check right now whether the RTCExpress signaling and media servers are reachable. Only use when the developer asks about an outage or connection problems.',
      parametersJsonSchema: { type: 'object', properties: {} },
    },
    run: async () => checkServiceStatus({ timeoutMs: 3000 }),
  },
};

// ---------------------------------------------------------------------------
// v3 tools: v2 plus two fixes found by reading v2's traces in Sentry.
//  1. search_docs returned whole sections cut at 1,500 chars, so details at the
//     end of a long section never came back. The push section (2,270 chars)
//     was cut mid-word at "rtc_missed_", right before the React Native steps,
//     so the agent re-searched 4 times (5 model calls, 16k tokens).
//     Now long sections are split into parts, each searchable on its own.
//  2. When the servers were healthy, the agent followed check_service_status
//     with vague searches ("calls not connecting"). A healthy result now carries
//     the troubleshooting section, so one tool call is enough.
export const TOOLS_V3 = {
  ...TOOLS_V2,
  search_docs: {
    declaration: {
      ...TOOLS_V2.search_docs.declaration,
      description: 'Search the official RTCExpress integration guide. Returns the 3 most relevant passages; long sections are split into parts, so a more specific query finds the exact part. Use for any question about setup, SDK APIs, errors, tokens, push notifications, webhooks or limits.',
    },
    run: async ({ query }) => ({ results: searchDocs(String(query || ''), 3, { chunked: true }) }),
  },
  check_service_status: {
    declaration: {
      ...TOOLS_V2.check_service_status.declaration,
      description: 'Check right now whether the RTCExpress signaling and media servers are reachable. If they are healthy, the result also lists the common client-side causes to check. Only use when the developer asks about an outage or connection problems.',
    },
    run: async () => {
      const status = await checkServiceStatus({ timeoutMs: 3000 });
      const allHealthy = status.results.every((r) => r.ready);
      return allHealthy
        ? { ...status, allHealthy, ifHealthyCheckTheseInstead: ERRORS_SECTION }
        : { ...status, allHealthy };
    },
  },
};

// ---------------------------------------------------------------------------
// v1 tools: how the first version was built.
export const TOOLS_V1 = {
  get_docs: {
    declaration: {
      name: 'get_docs',
      description: 'Returns the complete RTCExpress documentation. Call it whenever you need information about RTCExpress.',
      parametersJsonSchema: { type: 'object', properties: {} },
    },
    run: async () => ({ docs: FULL_DOCS }),
  },
  check_service_status: {
    declaration: TOOLS_V2.check_service_status.declaration,
    // No cache and a long timeout, like the first version had.
    run: async () => { statusCache.at = 0; return checkServiceStatus({ timeoutMs: 15000 }); },
  },
};

export const toolsFor = (mode) => ({ v1: TOOLS_V1, v2: TOOLS_V2, v3: TOOLS_V3 }[mode] || TOOLS_V3);
