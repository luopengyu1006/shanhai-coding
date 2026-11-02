#!/usr/bin/env node
import { loadConfig } from '../config.ts';
import { BrowserHost } from '../host/browser-host.ts';
import { createLogger } from '../util/logger.ts';
import { Redactor } from '../util/redact.ts';
import { startStdioServer } from './server.ts';

async function main(): Promise<void> {
  const loaded = loadConfig();
  const redactor = new Redactor();
  const logger = createLogger({
    level: loaded.config.logging.level,
    redactor,
    scope: 'browser-host',
  });
  for (const warning of loaded.warnings) logger.warn(warning);

  const host = new BrowserHost({ config: loaded.config, logger, redactor });
  const server = await startStdioServer(host);
  logger.info('MCP server ready', { config: loaded.sourcePath });

  let shuttingDown = false;
  const shutdown = async (reason: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutting down', { reason });
    try {
      await host.shutdown();
    } catch (error) {
      logger.error('shutdown failed', { error: (error as Error).message });
    }
    try {
      await server.close();
    } catch {
      // ignore
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.stdin.on('end', () => {
    void shutdown('stdin end');
  });
  process.on('uncaughtException', (error) => {
    logger.error('uncaught exception', { error: error.message, stack: error.stack });
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled rejection', { reason: String(reason) });
  });
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({
      level: 'error',
      scope: 'browser-host',
      message: 'fatal startup error',
      error: error instanceof Error ? error.message : String(error),
    })}\n`,
  );
  process.exit(1);
});
