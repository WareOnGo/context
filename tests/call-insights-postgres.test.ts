import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { handleApiRequest } from '../src/lib/api';
import { handleMcpRequest } from '../src/lib/mcp';
import { readInsights } from '../src/lib/call-insights';
import { withInsightRead } from '../src/lib/call-performance-db';
import { INSIGHTS_SCOPE, type KeyRegistration } from '../src/lib/auth';
import { insightReports } from '../src/lib/tools/call-insights';
import { reports } from '../src/lib/call-insights-query';

const connection = process.env.CONTEXT_INSIGHTS_TEST_DATABASE_URL;
const load = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const privateData =
  /810000000|820000000|7654321|Hidden Owner|Private Road|private-batch|private-dial|private-account|hidden\.example|Godamwale|Warehouse Now|[abcd]0000000-0000-4000-8000-00000000000|phone_last10|phone_id|warehouse_id|owner_name|source_record_id|"(address|source|metadata|name|notes|remarks|recording_url|transcript|raw|context_details)"/i;
const oldUrl = 'https://context.example.test';
describe.skipIf(!connection)(
  'Claude reports via MCP, real dashboard migrations and restricted PostgreSQL reader',
  () => {
    let owner: pg.Pool, reader: pg.Pool, client: Client;
    const key: KeyRegistration = {
      id: randomUUID(),
      employeeEmail: 'analyst@wareongo.com',
      employeeId: 1,
      hash: 'a'.repeat(64),
      expiresAt: '2099-01-01T00:00:00Z',
      scopes: [INSIGHTS_SCOPE],
    };
    beforeEach(() => {
      key.id = randomUUID();
    });
    const roster = {
      query: async () => ({ rows: [{ id: 1, email: key.employeeEmail, is_active: true, adminAccess: true }] }),
    } as unknown as pg.PoolClient;
    const execute = async (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name: 'call_insights_' + name, arguments: args });
    const read = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await execute(name, args);
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(JSON.stringify(result)).not.toMatch(privateData);
      expect(result.structuredContent).toMatchObject({
        status: 200,
        meta: { toolName: 'call_insights_' + name },
        data: { read_only: true, coverage: { callyzer_status: 'stale' } },
      });
      return (result.structuredContent as { data: unknown }).data as {
        items: Record<string, unknown>[];
        nextCursor: string | null;
        totals: Record<string, number>;
        groups: { value: string; metrics: Record<string, number> }[];
        groups_truncated: boolean;
      };
    };
    beforeAll(async () => {
      const url = new URL(connection!);
      if (url.hostname !== '127.0.0.1' || url.pathname !== '/context_call_insights_test' || url.search)
        throw Error('LOCAL_TEST_DATABASE_REQUIRED');
      vi.stubEnv('CONTEXT_CONSOLE_ORIGIN', oldUrl);
      owner = new pg.Pool({ connectionString: url.toString(), max: 1 });
      await owner.query(load('../scripts/sql/call-performance.sql'));
      await owner.query(load('../scripts/sql/call-insights.sql'));
      if (!(await owner.query('select 1 from raw_records limit 1')).rowCount)
        await owner.query(load('./fixtures/call-insights.sql'));
      const password = randomUUID();
      await owner.query(`ALTER ROLE call_insights_reader LOGIN PASSWORD '${password}'`);
      url.username = 'call_insights_reader';
      url.password = password;
      reader = new pg.Pool({ connectionString: url.toString(), max: 1 });
      client = new Client({ name: 'claude-local', version: '1' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(oldUrl + '/mcp'), {
          fetch: (url, init) =>
            handleMcpRequest(new Request(url, init), {
              prompts: async () => ({}),
              authenticate: async () => key,
              revalidateKey: async () => {},
              read: (request, path, deps) =>
                handleApiRequest(request, path, {
                  ...deps,
                  audit: vi.fn(),
                  transaction: (work) => work(roster),
                  insights: (input) => readInsights(input, (work) => withInsightRead(work, reader)),
                }),
            }),
        }),
      );
    }, 15000);
    afterAll(async () => {
      await client?.close();
      await reader?.end();
      await owner?.end();
      vi.unstubAllEnvs();
    });
    it('limits database privileges even without the MCP boundary', async () => {
      for (const relation of [
        'public.raw_phone_numbers',
        'public.bolna_call_logs',
        'call_insights.secret',
        'call_insights.links',
        'call_insights.phones',
        'call_insights.labels',
        'call_performance.assignments',
      ])
        await expect(reader.query('select * from ' + relation + ' limit 0')).rejects.toMatchObject({ code: '42501' });
      await expect(reader.query('delete from call_insights.contacts')).rejects.toThrow();
      expect((await reader.query('show transaction_read_only')).rows[0].transaction_read_only).toBe('on');
    });
    it.each(insightReports)(
      'returns bounded, typed and sanitized %s data',
      async (name) => {
        if (name === 'capabilities') {
          await read(name);
          return;
        }
        const result = await read(name, { group_by: 'day' });
        const rows = await read(name, { mode: 'rows', limit: 25 });
        expect(result.totals.rows).toBeGreaterThan(0);
        expect(rows.items.length).toBe(result.totals.rows);
        expect(result.groups.reduce((sum, group) => sum + group.metrics.rows, 0)).toBe(rows.items.length);
        const columns = reports[name].columns;
        expect(columns.every((k) => Object.hasOwn(rows.items[0], k))).toBe(true);
      },
      10000,
    );
    it('uses the same stable token across reports and migration reapplication without joining foreign numbers', async () => {
      const row = (await read('listings', { city: 'Bengaluru', mode: 'rows' })).items[0];
      expect(row.phone_count).toBe(2);
      const uid = (await read('contacts', { mode: 'rows', min_listing_count: 2 })).items[0].phone_uid;
      expect(row.phone_uids).toContain(uid);
      await owner.query(load('../scripts/sql/call-insights.sql'));
      expect((await read('assignments', { mode: 'rows', phone_uid: uid })).items[0].entity_uid).toBe(row.listing_uid);
      expect((await read('executions', { phone_uid: uid })).totals.rows).toBe(2);
      expect((await read('executions', { missing: 'phone_uid' })).totals.rows).toBe(1);
      expect((await read('listings', { phone_uid: uid })).totals).toMatchObject({ rows: 2, distinct_phones: 2 });
      expect((await read('listings', { missing: 'city' })).totals.rows).toBe(1);
      expect((await read('contacts', { city: 'Bengaluru', min_area_sqft: 15000 })).totals.rows).toBe(0);
      expect((await read('contacts', { untouched: true })).totals.rows).toBe(1);
      expect((await read('contacts', { warehouse_matched: true })).totals.rows).toBe(1);
    });
    it('keeps latest conclusive, latest batch, blocked targets, deduplicated dials and allocation skips distinct', async () => {
      expect((await read('contacts', { ai_result: 'Available' })).totals.rows).toBe(1);
      expect((await read('ai_attempts')).totals.rows).toBe(2);
      expect((await read('ai_members')).totals).toMatchObject({
        rows: 2,
        blocked: 1,
        attempted: 1,
        connected: 1,
        attempts: 2,
        ai_result_available: 0,
        ai_result_unclear: 1,
        cost_cents: 14,
        priced_executions: 2,
        assigned_since_batch: 2,
        open: 2,
      });
      expect((await read('manual_members')).totals).toMatchObject({ rows: 2, assigned: 1, manual_attempts: 1 });
      expect((await read('manual_members', { allocation: 'excluded_ai' })).totals.rows).toBe(1);
      expect((await read('assignments')).totals).toMatchObject({ rows: 1, distinct_phones: 2, manual_attempts: 1 });
    });
    it('uses IST bounds, typed booleans, stable keyset ties, limited groups and bound cursors', async () => {
      const input = { date_from: '2026-10-02', date_to: '2026-10-02' };
      expect((await read('executions', input)).totals.rows).toBe(2);
      expect((await read('contacts', { untouched: false })).totals.rows).toBe(3);
      const group = await read('listings', { group_by: 'city', limit: 1 });
      expect(group.totals.rows).toBe(3);
      expect(group.groups_truncated).toBe(true);
      const second = await read('listings', { group_by: 'city', limit: 1, group_offset: 1 });
      expect(second.groups[0].value).not.toEqual(group.groups[0].value);
      expect(second.totals.rows).toBe(group.totals.rows);
      expect((await read('board')).totals).toMatchObject({ rows: 1, open_tasks: 1, unanswered_days: 1 });
      const args = { mode: 'rows', limit: 1 };
      const first = await read('listings', args);
      const next = await read('listings', { ...args, cursor: first.nextCursor });
      expect(next.items[0].listing_uid).not.toBe(first.items[0].listing_uid);
      for (const name of ['listings', 'contacts'])
        expect((await execute(name, { ...args, cursor: first.nextCursor, region: 'Delhi' })).isError).toBe(true);
      expect((await read('listings', { region: 'Delhi' })).totals.rows).toBe(0);
    });
  },
);
