import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { formatSafeStartupSummary } from './env.js';

const { app, config, db } = createApp();

const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
    hostname: '0.0.0.0',
  },
  () => {
    console.log(formatSafeStartupSummary(config));
  },
);

const shutdown = () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
