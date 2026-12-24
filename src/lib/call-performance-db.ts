import { DatabaseError, Pool, type PoolClient } from 'pg';
import { attachDatabasePool } from '@vercel/functions';
import { HttpError } from './errors';

const globalDatabase = globalThis as unknown as { callPerformancePool?: Pool; callInsightsPool?: Pool };
// Keep live, all-history reports bounded within the 45s route budget. The
// smaller assignment-only reader retains its original limit.
const reportTimeout = (reader: Reader) => reader === 'call_insights_reader' ? 24000 : 4000;
function logSourceError(phase: 'connect' | 'transaction' | 'rollback' | 'idle', error: unknown) {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  const sqlstate = error instanceof DatabaseError && typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
  const transportCode = typeof code === 'string'
    && ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE'].includes(code) ? code : undefined;
  const category = error instanceof DatabaseError ? 'database' : transportCode ? 'connection'
    : error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError || error instanceof SyntaxError
      ? 'programming' : 'unknown';
  // Codes and fixed categories only: driver messages, details and stacks can contain source data or credentials.
  console.error(JSON.stringify({ event: 'call_reporting_error', phase, category, sqlstate, transportCode }));
}
type Reader = 'call_performance_reader' | 'call_insights_reader';
export function callDatabaseOptions(env: Record<string, string | undefined> = process.env, reader: Reader = 'call_performance_reader') {
  let url: URL;
  try { url = new URL((reader === 'call_insights_reader' ? env.CONTEXT_CALL_INSIGHTS_DATABASE_URL : env.CONTEXT_CALLS_DATABASE_URL) ?? ''); }
  catch { throw new HttpError(503, 'CALLS_CONFIGURATION', 'The call reporting source is not configured.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname.endsWith('.pooler.supabase.com')
    || url.port !== '6543' || !new RegExp(`^${reader}(?:\\.[a-z0-9]+)?$`).test(decodeURIComponent(url.username))) {
    throw new HttpError(503, 'CALLS_CONFIGURATION', 'Call reporting requires its dedicated Supabase transaction-pooler reader.');
  }
  url.search = '';
  return {
    connectionString: url.toString(), ssl: { rejectUnauthorized: true,
      ...(env.CONTEXT_CALLS_SSL_CA ? { ca: env.CONTEXT_CALLS_SSL_CA.replace(/\\n/g, '\n') } : {}) },
    max: 1, min: 0, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000,
    maxLifetimeSeconds: 300, allowExitOnIdle: true, statement_timeout: reportTimeout(reader), query_timeout: reportTimeout(reader) + 1000,
    application_name: reader === 'call_insights_reader' ? 'context-call-insights' : 'context-call-performance',
  };
}
function getCallPool(reader: Reader) {
  const key = reader === 'call_insights_reader' ? 'callInsightsPool' : 'callPerformancePool';
  if (!globalDatabase[key]) {
    const pool = new Pool(callDatabaseOptions(process.env, reader));
    pool.on('error', error => logSourceError('idle', error));
    if (process.env.VERCEL) attachDatabasePool(pool);
    globalDatabase[key] = pool;
  }
  return globalDatabase[key];
}
export async function withCallRead<T>(work: (client: PoolClient) => Promise<T>, pool?: Pool): Promise<T> {
  return readWithRole(work, 'call_performance_reader', pool);
}
export async function withInsightRead<T>(work: (client: PoolClient) => Promise<T>, pool?: Pool): Promise<T> {
  return readWithRole(work, 'call_insights_reader', pool);
}
async function readWithRole<T>(work: (client: PoolClient) => Promise<T>, reader: Reader, pool: Pool = getCallPool(reader)): Promise<T> {
  if (pool.waitingCount >= 4) throw new HttpError(503, 'CALLS_BUSY', 'Call reporting is busy. Retry shortly.');
  let client: PoolClient;
  try { client = await pool.connect(); }
  catch (error) {
    logSourceError('connect', error);
    throw new HttpError(503, 'CALLS_SOURCE_UNAVAILABLE', 'The call reporting source is unavailable.');
  }
  let destroy = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`SET LOCAL statement_timeout = '${reportTimeout(reader)}ms'`);
    await client.query("SET LOCAL lock_timeout = '1000ms'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '6000ms'");
    const role = (await client.query(`SELECT rolname,rolsuper,rolbypassrls,rolcreaterole,rolcreatedb,rolreplication,
      EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid) AS memberships
      FROM pg_roles r WHERE rolname=current_user`)).rows[0];
    if (!role || role.rolname !== reader
      || [role.rolsuper,role.rolbypassrls,role.rolcreaterole,role.rolcreatedb,role.rolreplication,role.memberships].some(flag => flag !== false)) {
      throw new HttpError(503, 'CALLS_CONFIGURATION', 'The call reporting reader is not configured safely.');
    }
    if (reader === 'call_insights_reader') await client.query("SET LOCAL jit=off; SET LOCAL work_mem='16MB'");
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackError) { destroy = true; logSourceError('rollback', rollbackError); }
    if (error instanceof HttpError) throw error;
    logSourceError('transaction', error);
    throw new HttpError(503, 'CALLS_SOURCE_UNAVAILABLE', 'The call reporting source is unavailable.');
  } finally { client.release(destroy); }
}
