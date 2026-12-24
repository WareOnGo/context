import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { handleApiRequest } from '../src/lib/api';
import { handleMcpRequest } from '../src/lib/mcp';
import { readInsights } from '../src/lib/call-insights';
import { withInsightRead } from '../src/lib/call-performance-db';
import { READ_SCOPES, type KeyRegistration } from '../src/lib/auth';
import { insightReports } from '../src/lib/tools/call-insights';
import { reports, reviewedLabels } from '../src/lib/call-insights-query';

const connection = process.env.CONTEXT_INSIGHTS_TEST_DATABASE_URL;
const load = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const privateData =
  /810000000|1800000001|820000000|7654321|Hidden Owner|Private Road|private-batch|private-dial|private-account|hidden\.example|Godamwale|Warehouse Now|[abcd]0000000-0000-4000-8000-00000000000|listing_filters|phone_last10|phone_id|warehouse_id|owner_name|source_record_id|"(address|source|metadata|name|notes|remarks|recording_url|transcript|raw|context_details)"/i;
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
      scopes: [...READ_SCOPES],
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
        source_path: '/api/v1/calls/insights/' + name,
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
    it('serves the same reports over the normal employee API and Claude', async () => {
      const { tools } = await client.listTools();
      const insights = tools.filter((tool) => tool.name.startsWith('call_insights_'));
      expect(insights).toHaveLength(insightReports.length);
      expect(tools.some((tool) => tool.name === 'call_performance_summary')).toBe(true);
      for (const tool of insights)
        expect(tool._meta?.['wareongo/context-read-v1']).toMatchObject({ requiredScopes: ['calls.performance:read'] });
      const token = 'wog_ctx_' + randomBytes(32).toString('base64url');
      const hash = createHash('sha256').update(token).digest('hex');
      vi.stubEnv('CONTEXT_API_KEYS_JSON', JSON.stringify([{ ...key, hash }]));
      for (const name of insightReports) {
        const path = 'calls/insights/' + name;
        const url = oldUrl + '/api/v1/' + path;
        const response = await handleApiRequest(
          new Request(url, { headers: { authorization: 'Bearer ' + token } }),
          path.split('/'),
          {
            transaction: (work) => work(roster),
            audit: vi.fn(),
            insights: (input) => readInsights(input, (work) => withInsightRead(work, reader)),
          },
        );
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.data.read_only).toBe(true);
        expect(JSON.stringify(body)).not.toMatch(privateData);
        if (name !== 'capabilities') expect(body.data.totals.rows).toBeGreaterThan(0);
      }
    }, 15000);
    it('limits database privileges even without the MCP boundary', async () => {
      for (const relation of [
        'public.raw_phone_numbers',
        'public.bolna_call_logs',
        'call_insights.secret',
        'call_insights.links',
        'call_insights.phones',
        'call_insights.labels',
        'call_insights.listing_facts',
        'call_performance.assignments',
      ])
        await expect(reader.query('select * from ' + relation + ' limit 0')).rejects.toMatchObject({ code: '42501' });
      const extension = await reader.query(`SELECT n.nspname,has_schema_privilege(current_user,n.oid,'USAGE') AS usable
        FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pgcrypto'`);
      if (extension.rows[0].nspname === 'extensions') expect(extension.rows[0].usable).toBe(false);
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
      expect((await read('listings', { city: 'bangalore' })).totals.rows).toBe(1);
      const uid = (await read('contacts', { mode: 'rows', min_listing_count: 2 })).items[0].phone_uid;
      expect(row.phone_uids).toContain(uid);
      await owner.query(load('../scripts/sql/call-insights.sql'));
      expect((await read('assignments', { mode: 'rows', phone_uid: uid })).items[0].entity_uid).toBe(row.listing_uid);
      expect((await read('executions', { phone_uid: uid })).totals.rows).toBe(2);
      expect((await read('executions', { missing: 'phone_uid' })).totals.rows).toBe(1);
      expect((await read('listings', { phone_uid: uid })).totals).toMatchObject({ rows: 2, distinct_phones: 2 });
      expect((await read('listings', { missing: 'city' })).totals.rows).toBe(1);
      expect((await read('contacts', { city: 'Bengaluru', min_area_sqft: 15000 })).totals.rows).toBe(0);
      expect(
        (
          await read('contacts', {
            city: 'Bangalore',
            region: 'Karnataka',
            property_type: 'Warehouse',
            min_area_sqft: 10000,
            max_area_sqft: 10000,
          })
        ).totals.rows,
      ).toBe(2);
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
    it('keeps provider-only grouping and drops implausible numeric values before filtering and aggregation', async () => {
      const orphan = (await read('executions', { mode: 'rows', batch_link: 'unmatched' })).items[0];
      expect(orphan).toMatchObject({
        batch_uid: null,
        status: 'other',
        phone_uid: null,
        cost_cents: null,
        duration_seconds: null,
        inference_version: null,
      });
      expect(orphan.provider_batch_uid).toBeTruthy();
      expect((await read('executions', { provider_batch_uid: orphan.provider_batch_uid })).totals).toMatchObject({
        rows: 1,
        priced_executions: 0,
        cost_cents: null,
        unlinked: 1,
      });
      expect((await read('executions', { group_by: 'provider_batch_uid' })).groups.map((g) => g.metrics.rows)).toEqual([
        3, 1,
      ]);
      expect((await read('executions', { min_duration_seconds: 86401 })).totals.rows).toBe(0);
      expect((await read('ai_attempts', { min_conversation_seconds: 86401 })).totals.rows).toBe(0);
      const batch = (await read('batches', { kind: 'ai', mode: 'rows' })).items[0];
      for (const report of ['ai_members', 'ai_attempts'])
        expect((await read(report, { provider_batch_uid: batch.provider_batch_uid })).totals.rows).toBe(2);
    });
    it('keeps multi-number associations separate from actual episodes and follows the handoff to history', async () => {
      const numbers = await read('contacts');
      expect(numbers.totals).toMatchObject({
        listing_links: 4,
        assignment_links: 2,
        manual_attempt_links: 2,
        device_calls: 1,
      });
      expect(numbers.totals).not.toHaveProperty('assignments');
      const members = await read('ai_members', { caller: 'staff@wareongo.com', mode: 'rows' });
      expect(members.items).toHaveLength(2);
      const { assignment_uid, phone_uid } = members.items[0];
      const assignment = (await read('assignments', { assignment_uid, mode: 'rows' })).items[0];
      expect(assignment).toMatchObject({ unbatched: false, first_attempt_delay_seconds: 0, onboarded: false });
      expect((await read('assignments', { unbatched: true })).totals).toMatchObject({
        rows: 0,
        manual_attempts: 0,
        mean_first_attempt_delay_seconds: null,
      });
      expect((await read('changes', { phone_uid, batch_uid: assignment.batch_uid })).totals).toMatchObject({
        rows: 1,
        creation: 1,
        distinct_phones: 2,
      });
      expect((await read('manual_members', { attempted: true })).totals.rows).toBe(1);
    });
    it('removes device-only contacts from untouched without counting unrelated calls', async () => {
      try {
        await owner.query(`INSERT INTO callyzer_calls(account_key,source_id,employee_number,caller_email,client_number,occurred_at,call_type,call_mode,call_method)
        SELECT 'private-account','test-'||i,'8200000001','staff@wareongo.com','91-810000000'||i,now(),'Outgoing','Voice','PhoneCall' FROM (VALUES(3),(9)) v(i)`);
        expect((await read('contacts', { untouched: true })).totals.rows).toBe(0);
        expect((await read('contacts', { min_device_calls: 1 })).totals.rows).toBe(2);
        expect((await read('device_calls')).totals.rows).toBe(2);
      } finally {
        await owner.query(
          "DELETE FROM callyzer_calls WHERE account_key='private-account' AND source_id IN ('test-3','test-9')",
        );
      }
    });
    it('fails closed on unreviewed alphabetic labels in grouped results and rows', async () => {
      const { rows } = await owner.query('select distinct dimension,label from call_insights.labels');
      for (const [field, labels] of Object.entries(reviewedLabels)) {
        expect(
          rows
            .filter((row) => row.dimension === field)
            .map((row) => row.label)
            .sort(),
        ).toEqual([...labels].sort());
      }
      try {
        await owner.query(
          "UPDATE call_insights.labels SET label='Private Road' WHERE dimension='city' AND spelling='pune'",
        );
        for (const args of [{ group_by: 'city' }, { mode: 'rows' }]) {
          const result = await execute('listings', args);
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result)).not.toMatch(privateData);
        }
      } finally {
        await owner.query("UPDATE call_insights.labels SET label='Pune' WHERE dimension='city' AND spelling='pune'");
      }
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
    // Runs last, only in the disposable local container with --scale.
    it.skipIf(process.env.CONTEXT_INSIGHTS_SCALE !== '1')(
      'keeps grouped reports within the normal reader timeout at dashboard scale',
      async () => {
        await owner.query(load('./fixtures/call-insights-scale.sql'));
        for (const name of insightReports) {
          if (name === 'capabilities') continue;
          const start = performance.now();
          const result = await read(name, { group_by: 'day' });
          console.log('Synthetic report', name, Math.round(performance.now() - start), 'ms');
          expect(result.totals.rows).toBeGreaterThan(0);
        }
        const contacts = await read('contacts', { city: 'Bengaluru', min_area_sqft: 20000, mode: 'rows', limit: 25 });
        expect(contacts.items).toHaveLength(25);
        const page = await read('contacts', {
          city: 'Bengaluru',
          min_area_sqft: 20000,
          mode: 'rows',
          cursor: contacts.nextCursor,
          limit: 25,
        });
        expect(new Set([...contacts.items, ...page.items].map((item) => item.phone_uid)).size).toBe(50);
      },
      120000,
    );
  },
);
