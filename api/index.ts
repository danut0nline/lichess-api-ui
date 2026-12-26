import { getRequestListener } from '@hono/node-server';
import { createApp } from '../server/app.ts';
import { loadConfig } from '../server/config.ts';
import { createDb, databaseLabel } from '../server/db.ts';

const config = loadConfig();
console.log(`Database: ${databaseLabel(config.databaseUrl)}`);
const db = createDb(config.databaseUrl);

export default getRequestListener(createApp({ db, config }).fetch);
