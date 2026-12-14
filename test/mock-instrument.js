// Test setup: Sentry with a fake DSN and a no-op transport; every finished
// span is collected in memory (nothing leaves the machine).
import * as Sentry from '@sentry/node';
globalThis.__spans = [];
Sentry.init({
  dsn: 'https://public@o0.ingest.sentry.io/0',
  tracesSampleRate: 1.0,
  integrations: (d) => d.filter((i) => i.name !== 'Google_GenAI' && i.name !== 'Http'),
  transport: () => ({ send: async () => ({}), flush: async () => true }),
  beforeSendSpan(span) { globalThis.__spans.push(span); return span; },
});
