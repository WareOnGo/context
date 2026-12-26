import { generateKeyPairSync } from 'node:crypto';
import { handleRameshMcpRequest } from '../src/lib/ramesh-mcp';
import { handleApiRequest } from '../src/lib/api';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { auditSearchOutput, auditSummaryOutput, validateAuditRequest } from '../src/lib/audit-query';
import { READ_SCOPES } from '../src/lib/auth';
import { readAuditReport } from '../src/lib/audit-report';
import { withReadOnlyTransaction } from '../src/lib/db';

const db = process.env.CONTEXT_AUDIT_TEST_DB;
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const actor = {
  employeeId: 7,
  keyId: 'synthetic',
  email: 'analyst@wareongo.com',
  isAnalyst: true,
  scopes: ['audit:read' as const],
};
const cutoff = new Date('2026-12-26T13:00:00Z');
const day = 'date_from=2026-12-26&date_to=2026-12-26';
const stage = 'aaaaaaaa-abcd-4fff-8aaa-aaaaaaaaaaaa',
  ambiguous = uuid(902);
const timing = '2026-12-26 05:00:00.123';
const ppt = {
  variant: 'v3',
  warehouseIds: [42, 42, 51],
  warehouseCount: 3,
  reportedBy: 'server',
  outcome: 'success',
  durationMs: 900,
  clientName: 'PRIVATE',
};
type Payload = Record<string, unknown>;
type Fixture = [string, string, string | null, Payload?, string?, string?, string?];
const examples: Fixture[] = [
  ['warehouse', 'READ', '42', {}, undefined, undefined, '2026-12-25 18:30:00'],
  ['warehouse', 'READ', null, { filters: { search: 'PRIVATE' }, resultCount: 0 }, undefined, 'Listed warehouses'],
  ['warehouse', 'READ', null, {}, undefined, 'Listed warehouse coordinates'],
  ['warehouse', 'READ', null, {}, undefined, 'Listed warehouse filter options'],
  ['file', 'CREATE', 'PRIVATE', {}, undefined, 'Generated scout presigned upload URL'],
  ['visit_note', 'READ', null, { warehouseId: 42, resultCount: 0 }],
  ['contact', 'READ', '42', { reason: 'Opened warehouse record for editing' }],
  ['contact', 'READ', '42', { reason: 'PRIVATE' }],
  ['contact', 'READ', '42', {}],
  [
    'warehouse',
    'UPDATE',
    '42',
    {
      changes: [{ field: 'ratePerSqft', from: 'PRIVATE' }, { field: 'media' }, { field: 'media' }],
      requestedFields: ['address'],
    },
  ],
  ['warehouse', 'UPDATE', '42', { updatedFields: ['ratePerSqft'] }],
  ['warehouse', 'UPDATE', '42', { changes: [], updatedFields: ['media'] }],
  ['warehouse', 'UPDATE', '42', { changes: [{ field: 'PRIVATE' }], backfillRunId: 'PRIVATE' }, 'system:migrate'],
  ['warehouse', 'DELETE', '42', { snapshot: { name: 'PRIVATE' } }],
  ['auth', 'LOGIN', '42', { email: 'Tester@WareOnGo.com' }, 'anonymous'],
  ['auth', 'LOGOUT', null, {}, 'anonymous'],
  ['staged_warehouse', 'CREATE', stage, { source: 'SCOUT_FORM' }],
  ['staged_warehouse', 'CREATE', ambiguous, { source: 'PARTNER_API', autoApproved: true }, 'webhook:PRIVATE'],
  ['staged_warehouse', 'APPROVE', ambiguous, { warehouseId: 42 }, 'system:auto-approve'],
  ['staged_warehouse', 'APPROVE', ambiguous, { warehouseId: 43 }],
  ['staged_warehouse', 'REOPEN', ambiguous, { removedWarehouseId: 42, previousWarehouseId: 42 }],
  ['presentation', 'EXPORT', null, ppt],
  ['presentation', 'EXPORT', null, { ...ppt, outcome: 'abandoned', httpStatus: 200 }],
  ['presentation', 'EXPORT', null, { ...ppt, outcome: 'failed', warehouseIds: [], errorMessage: 'PRIVATE' }],
  ['presentation', 'EXPORT', null, { ...ppt, reportedBy: 'client' }],
  ['presentation', 'EXPORT', null, { ...ppt, variant: 'last-mile' }],
  ['presentation', 'EXPORT', null, { ...ppt, variant: 'tci', warehouseCount: undefined, warehouseIds: [] }],
  [
    'presentation',
    'EXPORT',
    null,
    { ...ppt, variant: 'PRIVATE', warehouseIds: { bad: 1 }, durationMs: '999999999999999' },
  ],
  ['verified_number', 'UPDATE', '42', { changes: [{ field: 'analystAccess', to: true }] }],
  ['micro_market', 'CREATE', uuid(42)],
  ['warehouse', 'IDENTITY_NORMALIZED', '55'],
  ['warehouse', 'REVIEW_CLEANUP', '55'],
  ['staged_warehouse', 'REJECT', uuid(902)],
  ['app_setting', 'UPDATE', 'PRIVATE'],
  ['PRIVATE', 'PRIVATE', 'PRIVATE', { warehouseId: 42 }, 'PRIVATE@example.net', undefined, '2026-12-26 18:29:59.999'],
  ['warehouse', 'UPDATE', '9876543210987654321', { changes: 'bad', updatedFields: 42 }],
  [
    'presentation',
    'EXPORT',
    null,
    { ...ppt, variant: 'v2', outcome: 'unexpected', warehouseIds: [null, 'PRIVATE', -1, 0, 12.5] },
  ],
  ['warehouse', 'UPDATE', null, { warehouseId: 49 }],
  ['contact', 'READ', '49', { warehouseId: 50, reason: 'PRIVATE' }],
  ['warehouse', 'UPDATE', '65', { changes: [null, 'ratePerSqft', {}, { field: '' }, { field: 5 }] }],
  ['auth', 'LOGIN', null, { email: 'system:PRIVATE' }, 'anonymous'],
  ['staged_warehouse', 'READ', null, { resultCount: 0 }],
  ['staged_warehouse', 'CREATE', uuid(903), { source: 'SCOUT_FORM' }],
  ['staged_warehouse', 'CREATE', uuid(903), { source: 'DASHBOARD' }],
  ['staged_warehouse', 'READ', uuid(903)],
  ['staged_warehouse', 'CREATE', null, { source: 'PARTNER_API' }],
];
const ids = examples.map((_, i) => (i === 35 ? 'legacy-source-private' : uuid(i + 1)));

describe.skipIf(!db)('audit coverage on isolated PostgreSQL', () => {
  let owner: pg.Pool, reader: pg.Pool;
  let installed = false;
  const run = (section: string, query: string) =>
    withReadOnlyTransaction(
      (client) =>
        readAuditReport(client, actor, validateAuditRequest(['audit', section], new URLSearchParams(query), cutoff)),
      reader
    );
  const search = async (query = '') => auditSearchOutput.parse(await run('events', day + query));
  const summary = async (query = '') => auditSummaryOutput.parse(await run('summary', day + query));
  const adapter = {
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      const c = await owner.connect();
      try {
        await c.query('BEGIN');
        const result = await work({
          $executeRawUnsafe: (sql: string) => c.query(sql),
          $queryRawUnsafe: async (sql: string) => (await c.query(sql)).rows,
        });
        await c.query('COMMIT');
        return result;
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      } finally {
        c.release();
      }
    },
  };
  const backend = resolve(process.env.AUDIT_REPORTING_BACKEND_ROOT ?? '../Backend_Repository');
  const migration = () => createRequire(resolve(backend, 'package.json'))('./scripts/migrateAuditReporting.js');
  beforeAll(async () => {
    const host = process.env.PGHOST;
    if (
      db !== 'context_audit_test' ||
      !host ||
      (!['127.0.0.1', 'localhost', '::1'].includes(host) && !host.startsWith('/tmp/'))
    )
      throw new Error('ISOLATED_LOCAL_DATABASE_REQUIRED');
    const config = { host, database: db, max: 1, connectionTimeoutMillis: 3000 };
    owner = new pg.Pool(config);
    if (
      (
        await owner.query(
          "SELECT FROM pg_class WHERE relnamespace='public'::regnamespace UNION ALL SELECT FROM pg_namespace WHERE nspname='context_audit_reporting'"
        )
      ).rowCount
    )
      throw new Error('EMPTY_TEST_DATABASE_REQUIRED');
    await owner.query(
      "CREATE ROLE context_engine_runtime LOGIN PASSWORD 'test-only' NOSUPERUSER NOBYPASSRLS NOINHERIT"
    );
    installed = true;
    await owner.query(`CREATE TABLE public.audit_logs(id text PRIMARY KEY,action text,entity text,"entityId" text,
      metadata jsonb,context text,"userEmail" text,"userName" text,"ipAddress" text,"createdAt" timestamp(3));
      CREATE TABLE public."VerifiedNumber" (id int, phone_number text, email text, name text, is_active boolean,
        "adminAccess" boolean, "analystAccess" boolean, "dashboardAccess" boolean, twenty_user_id text);
      INSERT INTO public."VerifiedNumber" VALUES (7,'919000000007','analyst@wareongo.com','Analyst',true,false,true,true,NULL);
      GRANT SELECT ON public."VerifiedNumber" TO context_engine_runtime;
      GRANT USAGE ON SCHEMA public TO context_engine_runtime`);
    const seed: Fixture[] = [
      ...examples,
      [
        'staged_warehouse',
        'APPROVE',
        stage.toUpperCase(),
        { warehouseId: 42 },
        undefined,
        undefined,
        '2026-12-25 18:29:59.999',
      ],
      ['warehouse', 'READ', '999', {}, undefined, undefined, '2026-12-26 18:30:00'],
    ];
    for (const [index, [entity, action, target, metadata, email, context, time]] of seed.entries())
      await owner.query(`INSERT INTO public.audit_logs VALUES ($1,$2,$3,$4,$5,$6,$7,'PRIVATE','PRIVATE',$8)`, [
        ids[index] ?? uuid(index + 1),
        action,
        entity,
        target,
        metadata ?? null,
        context ?? 'PRIVATE',
        email ?? 'staff@wareongo.com',
        time ?? timing,
      ]);
    const { migrate } = migration();
    await expect(migrate(adapter, false)).resolves.toMatchObject({ mode: 'dry-run' });
    await migrate(adapter, true);
    await migrate(adapter, true);
    reader = new pg.Pool({ ...config, user: 'context_engine_runtime', password: 'test-only' });
  });
  afterAll(async () => {
    await reader?.end();
    if (installed)
      await owner.query(`DROP SCHEMA IF EXISTS context_audit_reporting CASCADE;
      DROP TABLE IF EXISTS public.audit_logs,public."VerifiedNumber"; DROP OWNED BY context_engine_runtime; DROP ROLE context_engine_runtime`);
    await owner?.end();
  });
  it('round trips every source ID once across ties, unknowns, null targets and IST boundaries', async () => {
    const expected = (
      await owner.query(`SELECT CASE WHEN id LIKE 'legacy-%' THEN 'legacy_'||md5(id) ELSE id END AS id
      FROM public.audit_logs WHERE "createdAt">='2026-12-25 18:30' AND "createdAt"<'2026-12-26 18:30'
      ORDER BY "createdAt" DESC,id ASC`)
    ).rows.map((r) => r.id);
    const events = [];
    let cursor: string | null = null;
    do {
      const page = await search('&limit=3' + (cursor ? '&cursor=' + cursor : ''));
      events.push(...page.items);
      cursor = page.nextCursor;
      expect(events.length).toBeLessThanOrEqual(expected.length);
    } while (cursor);
    expect(events.map((x) => x.event_id)).toEqual(expected);
    expect(events.length).toBe(examples.length);
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE|example.net|legacy-source/i);
    const report = await summary('&include_source_coverage=true');
    expect(report.source_coverage).toEqual({
      recorded_events: examples.length + 2,
      first_date: '2026-12-25',
      last_date: '2026-12-27',
    });
    expect(report.totals.events).toBe(events.length);
    expect(report.groups.reduce((n, g) => n + g.metrics.events, 0)).toBe(events.length);
    for (const group of report.groups) {
      const result = await search('&activity=' + group.key + '&limit=25');
      expect(result.items.length).toBe(group.metrics.events);
    }
    expect(report.totals.events_without_warehouse).toBe(events.filter((e) => !e.warehouse_ids.length).length);
    expect(report.totals.distinct_warehouses).toBe(new Set(events.flatMap((e) => e.warehouse_ids)).size);
    const first = await search('&limit=1');
    await expect(search('&actor_kind=system&cursor=' + first.nextCursor)).rejects.toMatchObject({
      code: 'INVALID_QUERY',
    });
    expect(
      (await search('&include_supporting_requests=false&limit=25')).items.some((e) => e.activity === 'upload_url')
    ).toBe(false);
    expect((await summary('&include_supporting_requests=false')).totals.events).toBe(events.length - 6);
    const old = auditSearchOutput.parse(await run('events', 'event_id=' + uuid(examples.length + 1)));
    expect(old.items[0].submission_source).toBe('SCOUT');
  });
  it('counts PPT attempts exactly once and keeps distinct warehouse and delivery metrics', async () => {
    const report = await summary('&activity=ppt_creation&group_by=actor');
    expect(report.totals).toMatchObject({
      events: 6,
      ppt_attempts: 6,
      ppt_created: 2,
      ppt_failed: 1,
      ppt_abandoned: 1,
      ppt_previews: 1,
      ppt_unknown_outcome: 1,
      ppt_median_ms: 900,
      ppt_p95_ms: 900,
      ppt_timed: 1,
      ppt_client_reported: 1,
      ppt_distinct_warehouses: 2,
      ppt_warehouse_pairs: 4,
    });
    expect(report.groups[0].metrics).toEqual(report.totals);
    expect((await summary('&activity=export')).totals.events).toBe(8);
    expect((await search('&activity=ppt_creation&warehouse_id=42')).items).toHaveLength(3);
    expect((await search('&outcome=abandoned')).items[0].warehouse_ids).toEqual([42, 51]);
    expect((await summary('&activity=xlsx_export')).totals.ppt_attempts).toBe(0);
    expect((await summary('&warehouse_id=888')).totals).toMatchObject({
      events: 0,
      distinct_warehouses: 0,
      ppt_median_ms: null,
    });
  });
  it('links the correct targets across dates, avoids ambiguous inference and resolves actor evidence', async () => {
    const rows = (await search('&warehouse_id=42&limit=25')).items;
    expect(rows.map((x) => x.event_id)).toContain(uuid(17));
    expect(rows.find((x) => x.event_id === uuid(17))).toMatchObject({
      link_basis: 'inferred_approval',
      submission_source: 'SCOUT',
    });
    expect(
      rows.some((x) => x.actor_source === 'login_metadata' || x.target_employee_id || x.event_id === uuid(18))
    ).toBe(false);
    expect((await search('&activity=submission_create&staged_id=' + ambiguous)).items[0]).toMatchObject({
      link_basis: 'ambiguous',
      warehouse_ids: [],
    });
    expect((await search('&warehouse_id=49')).items.map((e) => e.link_basis)).toEqual(['metadata', 'conflict']);
    expect((await search('&warehouse_id=50')).items[0]).toMatchObject({
      link_basis: 'conflict',
      warehouse_ids: [49, 50],
    });
    expect((await search('&target_employee_id=42')).items[0].field_names).toEqual(['analystAccess']);
    expect((await search('&actor_email=TESTER@wareongo.com')).items[0].actor_source).toBe('login_metadata');
    expect((await summary('&reveal_kind=unknown')).totals.events).toBe(1);
    const approved = await summary('&auto_approved=true');
    expect(approved.totals).toMatchObject({ auto_approvals: 1, events: 1 });
    expect(approved.query_context.action).toBe('APPROVE');
    const mixed = await summary('&group_by=auto_approved');
    expect(mixed.groups.find((g) => g.key === 'APPROVE true')?.metrics.events).toBe(1);
    expect(mixed.groups.find((g) => g.key === 'CREATE true')?.metrics.events).toBe(1);
    expect((await summary('&activity=submission_create&auto_approved=true')).totals).toMatchObject({
      auto_approvals: 0,
      events: 1,
    });
    expect((await search('&activity=login&actor_kind=anonymous')).items[0]).toMatchObject({
      actor_source: 'recorded',
      actor_email: null,
    });
    expect((await search('&warehouse_id=65')).items[0]).toMatchObject({ change_evidence: 'unknown', field_names: [] });
    expect((await summary('&has_search=true&zero_results=true')).totals.events).toBe(1);
    expect((await summary('&changed_field=ratePerSqft')).totals.events).toBe(1);
    expect((await summary('&changed_field=ratePerSqft&change_evidence=field_list_only')).totals.events).toBe(1);
    const byField = await summary('&group_by=field');
    expect(byField.groups.find((g) => g.key === 'media')?.metrics.events).toBe(1);
    expect(byField.groups.find((g) => g.key === 'ratePerSqft')?.metrics.events).toBe(1);
    expect(byField.groups.find((g) => g.key === 'field_list_only')?.metrics.events).toBe(1);
    expect((await summary('&group_by=field&change_evidence=field_list_only')).groups[0].key).toBe('ratePerSqft');
    for (const fn of [summary, search])
      await expect(fn('&changed_field=rent')).rejects.toMatchObject({ code: 'UNKNOWN_AUDIT_FIELD' });
    expect((await summary('&group_by=field')).totals.events).toBe(examples.length);
    expect((await summary('&change_evidence=no_change')).totals.events).toBe(1);
  });
  it('preserves recorded submission sources and never guesses between conflicting sources', async () => {
    const rows = (await search('&staged_id=' + uuid(903))).items;
    expect(rows.map((e) => e.submission_source)).toEqual(['SCOUT', 'DASHBOARD', 'unknown']);
    expect((await search('&submission_source=unknown')).items.map((e) => e.activity)).toEqual(['submission_detail']);
    expect((await search('&activity=submission_create&submission_source=PARTNER_API')).items).toHaveLength(2);
  });
  it('fits large PPT requests in the client budget while retaining every warehouse link', async () => {
    const warehouses = Array.from({ length: 450 }, (_, i) => 2100000000 + i);
    await owner.query(
      `INSERT INTO public.audit_logs(id,action,entity,metadata,"createdAt","userEmail")
      SELECT md5('bulk-'||n)::uuid::text,'EXPORT','presentation',$1::jsonb,'2026-12-22',repeat('x',64)||'@wareongo.com'
      FROM generate_series(1,25) n`,
      [JSON.stringify({ ...ppt, warehouseIds: warehouses, warehouseCount: warehouses.length })]
    );
    try {
      const query = 'date_from=2026-12-22&date_to=2026-12-22&warehouse_id=' + warehouses.at(-1);
      const page = auditSearchOutput.parse(await run('events', query + '&limit=25'));
      expect(page.items).toHaveLength(25);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(79000);
      let event = page.items[0];
      const links = [...event.warehouse_ids];
      while (event.next_warehouse_offset != null) {
        expect(event.next_warehouse_offset).toBe(links.length);
        event = auditSearchOutput.parse(
          await run('events', 'event_id=' + event.event_id + '&warehouse_offset=' + event.next_warehouse_offset)
        ).items[0];
        links.push(...event.warehouse_ids);
        expect(links.length).toBeLessThanOrEqual(warehouses.length);
      }
      expect(links).toEqual(warehouses);
      expect(await run('summary', query)).toMatchObject({
        totals: { ppt_created: 25, ppt_distinct_warehouses: 450, ppt_warehouse_pairs: 11250 },
      });
    } finally {
      await owner.query(`DELETE FROM public.audit_logs WHERE "createdAt"='2026-12-22'`);
    }
  });
  it('merges multi-week distinct actors, warehouse references and timing samples exactly once', async () => {
    await owner.query(`INSERT INTO public.audit_logs(id,action,entity,metadata,"createdAt","userEmail")
      SELECT md5('monthly-'||n)::uuid::text,'EXPORT','presentation',
        jsonb_build_object('variant','v3','reportedBy','server','warehouseIds',jsonb_build_array(42,100+n),
          'outcome','success','durationMs',n*100),'2026-12-01'::timestamp+n*interval '8 days','staff@wareongo.com'
      FROM generate_series(0,2) n`);
    try {
      const report = auditSummaryOutput.parse(
        await run('summary', 'date_from=2026-12-01&date_to=2026-12-26&activity=ppt_creation&group_by=actor')
      );
      expect(report.totals).toMatchObject({
        events: 9,
        ppt_created: 5,
        ppt_distinct_warehouses: 5,
        distinct_work_emails: 1,
        ppt_timed: 4,
        ppt_median_ms: 100,
        ppt_p95_ms: 900,
        ppt_warehouse_pairs: 10,
      });
      expect(report.groups[0].metrics).toEqual(report.totals);
      // A page can end exactly on a weekly boundary or straddle an empty interval.
      const query = 'date_from=2026-12-01&date_to=2026-12-26&activity=ppt_creation';
      const whole = auditSearchOutput.parse(await run('events', query));
      expect(whole.items).toHaveLength(9);
      for (const limit of [6, 7]) {
        const first = auditSearchOutput.parse(await run('events', query + '&limit=' + limit));
        const last = auditSearchOutput.parse(await run('events', query + '&cursor=' + first.nextCursor));
        expect(last.nextCursor).toBeNull();
        expect([...first.items, ...last.items]).toEqual(whole.items);
      }
    } finally {
      await owner.query(`DELETE FROM public.audit_logs WHERE "createdAt"<'2026-12-20'`);
    }
  });
  it('paginates every group beyond the summary cap without dropping events', async () => {
    await owner.query(`INSERT INTO public.audit_logs(id,entity,action,"createdAt","userEmail")
      SELECT md5(n::text)::uuid::text,'warehouse','READ','2026-12-22 00:00:00','test'||n||'@wareongo.com'
      FROM generate_series(1,103) n`);
    try {
      const page = (offset: number) =>
        run('summary', 'date_from=2026-12-22&date_to=2026-12-22&group_by=actor&group_offset=' + offset).then((r) =>
          auditSummaryOutput.parse(r)
        );
      const first = await page(0);
      expect(first.totals.events).toBe(103);
      expect(first.totals.ppt_created).toBe(0);
      expect(first.groups[0].metrics.ppt_attempts).toBe(0);
      expect(first.groups[0].metrics).not.toHaveProperty('ppt_median_ms');
      expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(30000);
      expect(first.next_group_offset).toBe(100);
      const last = await page(first.next_group_offset!);
      expect(last.next_group_offset).toBeNull();
      expect(last.totals).toEqual(first.totals);
      expect(new Set([...first.groups, ...last.groups].map((g) => g.key)).size).toBe(103);
    } finally {
      await owner.query(`DELETE FROM public.audit_logs WHERE "createdAt"='2026-12-22 00:00:00'`);
    }
  });
  it.skipIf(!process.env.AUDIT_RAMESH_ROOT)(
    'runs the real signed Ramesh client in-process with the reporting role',
    async () => {
      const root = resolve(process.env.AUDIT_RAMESH_ROOT!, 'src/infrastructure/context-engine');
      const { ContextEngineMcpClient } = await import(resolve(root, 'mcp-client.ts'));
      const { toolEvidenceFingerprint, verifyToolEvidence } = await import(
        resolve(root, '../../modules/assistant/tool-evidence.ts')
      );
      const { SignedEmployeeCredentials } = await import(resolve(root, 'request-credentials.ts'));
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const org = 'https://context.example.test';
      const config = { endpoint: org + '/mcp/ramesh', timeoutMs: 10000, maxResponseBytes: 1048576 };
      const kid = 'audit-test',
        scopes = [...READ_SCOPES];
      vi.stubEnv('CONTEXT_CONSOLE_ORIGIN', org);
      vi.stubEnv('CONTEXT_AUDIT_ENABLED', 'true');
      vi.stubEnv('CONTEXT_RAMESH_AUTH_ENABLED', 'true');
      vi.stubEnv(
        'CONTEXT_RAMESH_PUBLIC_KEYS_JSON',
        JSON.stringify([
          { kid, scopes, publicKey: publicKey.export({ format: 'jwk' }), expiresAt: '2099-01-01T00:00:00Z' },
        ])
      );
      const employee = { employeeId: 7, phoneE164: '+919000000007', email: actor.email };
      const credentials = new SignedEmployeeCredentials(
        config,
        { resolvePhone: async () => employee, resolveEmployee: async () => employee },
        { kid, scopes, privateKey: privateKey.export({ format: 'jwk' }) }
      );
      const transaction = <T>(fn: (client: pg.PoolClient) => Promise<T>) => withReadOnlyTransaction(fn, reader);
      const transport = (url: Request, init: RequestInit) =>
        handleRameshMcpRequest(new Request(url, init), {
          auth: { readTransaction: transaction, consumeNonce: async () => true },
          prompts: async () => ({}),
          audit: vi.fn(),
          read: (req, path, options) => handleApiRequest(req, path, { ...options, transaction, audit: vi.fn() }),
        });
      const client = new ContextEngineMcpClient(config, credentials, transport);
      const sender = { phoneE164: employee.phoneE164, audience: 'dm' };
      try {
        const args = { activity: 'ppt_creation', date_from: '2026-12-26', date_to: '2026-12-26' };
        const summaryArgs = { ...args, group_by: 'actor', actor_email: 'Staff@WareOnGo.com' };
        const pageArgs = { ...args, warehouse_id: 42 };
        const result = await client.call(sender, 'audit_log_summary', summaryArgs);
        expect(result.data.totals).toMatchObject({ ppt_attempts: 6, ppt_created: 2 });
        const page = await client.call(sender, 'search_audit_events', { ...args, warehouse_id: 42 });
        expect(page.data.items).toHaveLength(3);
        expect(JSON.stringify(page.data)).not.toContain('PRIVATE');
        const { paginationCoverage, paginationContinuations } = await import(
          resolve(root, '../../modules/assistant/pagination.ts')
        );
        const tool = 'search_audit_events';
        const firstArgs = { ...pageArgs, limit: 2 };
        const first = { id: 'one', tool, arguments: firstArgs, result: await client.call(sender, tool, firstArgs) };
        const [next] = paginationContinuations([first]);
        const second = {
          id: 'two',
          tool,
          arguments: next.arguments,
          result: await client.call(sender, tool, next.arguments),
        };
        expect(paginationCoverage([first, second])).toMatchObject([
          { unique_records: 3, duplicate_records: 0, status: 'exhausted' },
        ]);
        // A new unrelated event changes raw coverage but not the requested facts.
        await owner.query(
          `INSERT INTO public.audit_logs(id,action,entity,"createdAt") VALUES ($1,'READ','warehouse',$2)`,
          [uuid(814), timing]
        );
        // Ramesh validates the live schema and re-reads evidence before delivery.
        const tools = await client.discover(sender);
        const nonPpt = {
          date_from: args.date_from,
          date_to: args.date_to,
          activity: 'warehouse_update',
          group_by: 'field',
        };
        const fields = await client.call(sender, 'audit_log_summary', nonPpt);
        verifyToolEvidence(
          'audit_log_summary',
          nonPpt,
          fields,
          Date.now(),
          tools.find((t: { name: string }) => t.name === 'audit_log_summary')
        );
        for (const [name, input, original] of [
          ['audit_log_summary', summaryArgs, result],
          ['search_audit_events', pageArgs, page],
        ] as const) {
          const tool = tools.find((t: { name: string }) => t.name === name);
          expect(tool).toBeDefined();
          verifyToolEvidence(name, input, original, Date.now(), tool);
          const replay = await client.call(sender, name, input);
          expect(toolEvidenceFingerprint(replay, name)).toBe(toolEvidenceFingerprint(original, name));
        }
        // Changing a matching outcome must still invalidate the response.
        await owner.query(`UPDATE public.audit_logs SET metadata=metadata || '{"outcome":"failed"}' WHERE id=$1`, [
          uuid(22),
        ]);
        const changed = await client.call(sender, 'audit_log_summary', summaryArgs);
        expect(toolEvidenceFingerprint(changed, 'audit_log_summary')).not.toBe(
          toolEvidenceFingerprint(result, 'audit_log_summary')
        );
        await owner.query('UPDATE public."VerifiedNumber" SET "analystAccess"=false');
        await expect(client.call(sender, 'audit_log_summary', args)).rejects.toMatchObject({
          code: 'TOOL_UNAVAILABLE',
        });
      } finally {
        vi.unstubAllEnvs();
        await owner.query('DELETE FROM public.audit_logs WHERE id=$1', [uuid(814)]);
        await owner.query('UPDATE public.audit_logs SET metadata=$1 WHERE id=$2', [ppt, uuid(22)]);
        await owner.query('UPDATE public."VerifiedNumber" SET "analystAccess"=true');
      }
    },
    20000
  );
  it('denies raw table and view writes and detects an unsafe source grant', async () => {
    await expect(reader.query('SELECT * FROM public.audit_logs')).rejects.toMatchObject({ code: '42501' });
    const safe = await reader.query('SELECT * FROM context_audit_reporting.events');
    expect(JSON.stringify(safe.rows)).not.toMatch(/PRIVATE|example.net|legacy-source/i);
    expect(safe.rowCount).toBe(examples.length + 2);
    const access = await reader.query(
      "SELECT has_table_privilege('context_audit_reporting.events','INSERT,UPDATE,DELETE') AS writable"
    );
    expect(access.rows[0].writable).toBe(false);
    await owner.query('GRANT SELECT (metadata) ON public.audit_logs TO context_engine_runtime');
    try {
      await expect(migration().migrate(adapter, true)).rejects.toThrow('RESTRICTED_RUNTIME_REQUIRED');
    } finally {
      await owner.query('REVOKE SELECT (metadata) ON public.audit_logs FROM context_engine_runtime');
    }
  });
});
