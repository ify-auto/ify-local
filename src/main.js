/**
 * The local client's process entry point.
 *
 * It opens the database, composes the application, serves the local control API on the loopback
 * interface, and shuts everything down cleanly on a signal — the browser, the update stream and the
 * database. The saved access key is sealed in the database (auth/credential-store.js) and is never
 * held by this file.
 */

import { createApplication } from './app.js';
import { createLocalServer } from './server.js';
import { createLogger } from './log.js';
import { SERVICE_NAME, SERVICE_VERSION } from './version.js';
import { DEFAULT_MAIN_URL } from './config/main-server.js';
import { databaseFile, dataDir, payloadDir } from './paths.js';

const log = createLogger('main');

/** The bind address: loopback unless the operator deliberately changed it. */
const host = process.env.LOCAL_HOST || '127.0.0.1';

/** The local API port. */
const port = Number(process.env.LOCAL_PORT || 4319);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`[ify-local] LOCAL_PORT is not a usable port: ${process.env.LOCAL_PORT}`);
  process.exit(1);
}

const application = createApplication({ log: createLogger('app') });
const server = createLocalServer({ app: application, port });

const listener = server.listen(port, host, () => {
  // THE BANNER NAMES THE PACKAGE THIS PROCESS IS, version included: it is the same value `/api/status`
  // publishes, so the console and the panel can never disagree about what is running.
  log.info('listening', { host, port, version: SERVICE_VERSION });
  console.log(`\n  ${SERVICE_NAME} ${SERVICE_VERSION} is running at http://${host}:${port}`);
  console.log(`  main server: ${application.mainServer().url} (${application.mainServer().source})`);
  console.log(`  data:        ${dataDir}`);
  console.log(`  database:    ${databaseFile}`);
  console.log(`  payloads:    ${payloadDir}\n`);
});

listener.on('error', (error) => {
  log.error('listen-failed', { code: error?.code ?? null });
  console.error(`[ify-local] the local server could not start: ${error?.code ?? error?.message}`);
  application.shutdown().finally(() => process.exit(1));
});

let shuttingDown = false;

/** One clean shutdown, whatever asks for it. */
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  log.info('shutdown', { signal });
  await new Promise((resolve) => listener.close(() => resolve()));
  try {
    await application.shutdown();
  } catch (error) {
    log.problem('shutdown', { message: error?.message ?? 'unknown error' });
  }
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    shutdown(signal).catch(() => process.exit(1));
  });
}

process.on('unhandledRejection', (reason) => {
  log.problem('unhandled-rejection', { message: String(reason).slice(0, 300) });
});

process.on('uncaughtException', (error) => {
  log.error('uncaught-exception', { message: error?.message ?? String(error) });
  shutdown('uncaughtException').catch(() => process.exit(1));
});

// The default base is resolved lazily on every call, so this line only records what one COULD be when
// nothing else is configured: it is never used as a fallback header or a quiet second source of truth.
log.info('startup', { defaultMainUrl: DEFAULT_MAIN_URL, host, port });
