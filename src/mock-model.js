// mock-model.js — a fake Gemini for trying the UI without an API key.
// Only used when MOCK_GEMINI=1. It picks a tool by keyword, then writes a
// canned answer from the tool result. Not used for the challenge traces.
export function createMockClient() {
  return {
    models: {
      async generateContent({ contents }) {
        await new Promise((r) => setTimeout(r, 400));
        const last = contents.at(-1);
        const fr = last.parts?.[0]?.functionResponse;
        const usage = { promptTokenCount: JSON.stringify(contents).length / 4 | 0, candidatesTokenCount: 120 };
        if (fr) {
          const text = `**(Mock model)** Here is what the \`${fr.name}\` tool found:\n\n\`\`\`\n${String(fr.response.content || fr.response.error).slice(0, 600)}\n\`\`\`\n\nDocs: https://rtc.devsquarelabs.com/docs`;
          return { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], text, usageMetadata: usage, modelVersion: 'mock' };
        }
        const q = (last.parts?.[0]?.text || '').toLowerCase();
        const call = /plan|price|cost|minutes/.test(q) ? { name: 'recommend_plan', args: { needsVideo: /video|screen/.test(q), needsScreenShare: /screen/.test(q) } }
          : /flutter|android|react native|web app/.test(q) && /add|start|how do i/.test(q) ? { name: 'get_quickstart', args: { platform: /flutter/.test(q) ? 'flutter' : /android/.test(q) ? 'android' : /react native/.test(q) ? 'react-native' : 'web' } }
          : /down|outage|stopped/.test(q) ? { name: 'check_service_status', args: {} }
          : { name: 'search_docs', args: { query: q.slice(0, 60) } };
        const tools = JSON.stringify(arguments[0].config.tools);
        if (!tools.includes(`"${call.name}"`)) { call.name = 'get_docs'; call.args = {}; }
        call.id = 'mock-' + Date.now();
        return { candidates: [{ content: { role: 'model', parts: [{ functionCall: call }] }, finishReason: 'STOP' }], functionCalls: [call], usageMetadata: usage, modelVersion: 'mock' };
      },
    },
  };
}
