import { createApp } from "./app.js";
import { db } from "./providers/db.provider.js";
import { createModuleLogger } from "./logger/index.js";
import { startRetention } from "./retention.js";

const logger = createModuleLogger(main);
const port = 3000;

async function main() {
  logger.info('Initializing Privacy Pools Relayer', { port });

  await db.init();
  logger.info('Database initialized successfully');
  startRetention(db);
  const app = await createApp();

  // Start the server
  app.listen(port, () => {
    logger.info(`Server running at http://localhost:${port}`, { port });
  });

}

main().catch((e) => {
  logger.error(e, { context: 'server_startup' });
  process.exit(1);
});
