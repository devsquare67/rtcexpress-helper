// instrument.js — load Sentry before anything else.
// Started with: node --import ./src/instrument.js src/server.js

import 'dotenv/config';
import * as Sentry from '@sentry/node';

if (!process.env.SENTRY_DSN) {
  console.warn('[sentry] SENTRY_DSN is not set: the agent works, but no traces are sent.');
}

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.SENTRY_ENVIRONMENT || 'development',
  release: 'rtcexpress-helper@1.0.0',
  // Agent tracing needs tracing on. Keep every trace while you test.
  tracesSampleRate: 1.0,
  // Prompts, tool arguments and answers are recorded on the spans so the
  // traces are useful for debugging. This app has no user accounts and sends
  // no personal data to the model.
  sendDefaultPii: false,
  // Model and tool spans are added by hand in agent.js. Turn off the automatic
  // Google Gen AI integration so the same call is never recorded twice.
  integrations: (defaults) => defaults.filter((i) => i.name !== 'Google_GenAI'),
});
