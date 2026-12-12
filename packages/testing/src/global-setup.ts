import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { ADMIN_URL_ENV, APP_PASSWORD, APP_ROLE, MIGRATOR_PASSWORD, MIGRATOR_ROLE } from './constants';
import { composeImages } from './compose';

declare global {
  var __PICKET_PG__: StartedPostgreSqlContainer | undefined;
}

/** Jest globalSetup: one PostgreSQL instance for the entire integration suite. */
export default async function globalSetup(): Promise<void> {
  const container = await new PostgreSqlContainer(composeImages().postgres!)
    .withUsername('postgres')
    .withPassword('postgres')
    .withDatabase('postgres')
    .start();
  globalThis.__PICKET_PG__ = container;

  const admin = new Client({ connectionString: container.getConnectionUri() });
  await admin.connect();
  try {
    await admin.query(`CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}' NOSUPERUSER NOBYPASSRLS`);
    // Non-superuser table owner: FORCE RLS applies as in production.
    await admin.query(`CREATE ROLE ${MIGRATOR_ROLE} LOGIN PASSWORD '${MIGRATOR_PASSWORD}' NOSUPERUSER NOBYPASSRLS CREATEDB`);
  } finally {
    await admin.end();
  }
  process.env[ADMIN_URL_ENV] = container.getConnectionUri();
}
