// Emails the @mentions no assistant passed on within the hour.
//
// A mention reaches people through their own assistant, riding on its next
// call to BrainStack. Someone whose assistant does not call BrainStack all
// day never hears of it, so this runs on a schedule and emails those instead
// (`MentionService.emailUnheard`). The long-lived server does the same on a
// timer (`apps/server/src/serve.ts`); Netlify has no process to keep one, so
// this is its timer.
//
// One file, importing the server source directly, for the reason `api.mts`
// gives: Netlify's bundler does not rewrite a relative `.mjs` import between
// two functions.

import { createBrainStack } from '../../apps/server/src/boot.js';
import { loadConfig } from '../../apps/server/src/config/env.js';
import { getLogger } from '../../apps/server/src/lib/logger.js';

import type { Config } from '@netlify/functions';

export default async (): Promise<Response> => {
  const logger = getLogger();
  const bs = await createBrainStack({ config: loadConfig(), logger, sameOrigin: true });
  try {
    const sent = await bs.services.mentions.emailUnheard();
    if (sent > 0) logger.info({ mentions: sent }, 'emailed mentions no assistant passed on');
  } finally {
    await bs.close();
  }
  return new Response(null, { status: 204 });
};

// Hourly: a mention is emailed one to two hours after it was written, if no
// assistant was handed it by then. Not more often: every run wakes the
// database, and a serverless Postgres bills the time it stays awake.
export const config: Config = { schedule: '@hourly' };
