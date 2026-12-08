import { defineConfig } from 'drizzle-kit';

// `npm run db:generate` writes a SQL migration to drizzle/ after schema.ts changes; the server applies them at start.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/server/schema.ts',
  out: './drizzle',
});
