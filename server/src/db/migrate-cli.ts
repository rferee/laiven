// `npm run db:migrate`: the same locked, rc2-aware migration run the server does at startup.
import { runMigrations } from './migrate.js';

await runMigrations();
console.log('Migrations are up to date.');
