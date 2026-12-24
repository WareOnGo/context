// Run against a fresh, loopback-only local PostgreSQL. No production environment is loaded.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { migrateMcpOAuthStorage } from './migrate-mcp-oauth.mjs';
import pg from 'pg';

if (!process.argv[2]) throw Error('Pass the local CallOnGo checkout as the first argument.');
const dashboard = resolve(process.argv[2]);
if (!existsSync(resolve(dashboard, 'database/migrations/023_assignment_ai_exclusions.sql')))
  throw Error('CallOnGo migration 023 is required.');
const name = 'call-insights-test-' + randomUUID();
const password = randomUUID();
const podman = (...args) => execFileSync('podman', args, { encoding: 'utf8' }).trim();
const run = (command, args, env, cwd = process.cwd()) =>
  execFileSync(command, args, { cwd, env, stdio: 'inherit', timeout: 180000 });
const base = { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test' };
podman(
  'run',
  '--rm',
  '-d',
  '--name',
  name,
  '-p',
  '127.0.0.1::5432',
  '-e',
  'POSTGRES_PASSWORD=' + password,
  '-e',
  'POSTGRES_DB=context_call_insights_test',
  'docker.io/library/postgres:17-alpine',
);
try {
  const port = podman('port', name, '5432/tcp').split(':').at(-1);
  const url = 'postgres://postgres:' + password + '@127.0.0.1:' + port + '/context_call_insights_test';
  for (let tries = 0; tries < 60; tries++) {
    try {
      podman('exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres');
      break;
    } catch (err) {
      if (tries === 59) throw err;
      await delay(500);
    }
  }
  const owner = new pg.Client({ connectionString: url });
  await owner.connect();
  try {
    // The original performance suite removes its cluster role at teardown. Run
    // that suite before installing the dedicated insights database objects.
    await owner.query('CREATE DATABASE context_call_performance_test');
    // Mirror the restricted Supabase extension namespace without granting the reader access to it.
    await owner.query('CREATE SCHEMA extensions; CREATE EXTENSION pgcrypto WITH SCHEMA extensions');
    await migrateMcpOAuthStorage(owner);
    await migrateMcpOAuthStorage(owner);
  } finally {
    await owner.end();
  }
  run('npm', ['test', '--', 'tests/call-performance-postgres.test.ts'], {
    ...base,
    CONTEXT_CALLS_TEST_DATABASE_URL: url.replace('_insights_test', '_performance_test'),
  });
  run(
    process.execPath,
    ['database/migrate.mjs', '--init'],
    { ...base, DIRECT_URL: url, DATABASE_URL: url, DATABASE_SSL: 'disable' },
    dashboard,
  );
  run(
    'npm',
    [
      'test',
      '--',
      'tests/call-insights.test.ts',
      'tests/call-insights-postgres.test.ts',
      'tests/mcp-oauth.test.ts',
      'tests/migrate-credential-scopes.test.ts',
    ],
    {
      ...base,
      CONTEXT_INSIGHTS_TEST_DATABASE_URL: url,
      CONTEXT_INSIGHTS_SCALE: process.argv.includes('--scale') ? '1' : '0',
    },
  );
} finally {
  podman('stop', '--time', '2', name);
}
