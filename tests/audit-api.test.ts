import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { handleApiRequest } from '../src/lib/api';
import { handleMcpRequest } from '../src/lib/mcp';
import { getOpenApiDocument } from '../src/lib/openapi';
import { validateAuditRequest } from '../src/lib/audit-query';
import type { KeyRegistration } from '../src/lib/auth';
import { HttpError } from '../src/lib/errors';

const origin = 'https://context.example.test';
const names = ['audit_log_summary', 'search_audit_events'];
beforeEach(() => {
  vi.stubEnv('CONTEXT_CONSOLE_ORIGIN', origin);
  vi.stubEnv('CONTEXT_AUDIT_ENABLED', 'true');
});
afterEach(() => vi.unstubAllEnvs());
function fixture() {
  const key: KeyRegistration = {
    id: randomUUID(),
    employeeId: 7,
    employeeEmail: 'analyst@wareongo.com',
    hash: 'a'.repeat(64),
    scopes: ['knowledge:read', 'audit:read'],
    expiresAt: '2099-01-01T00:00:00Z',
  };
  const employee = {
    id: 7,
    email: key.employeeEmail,
    dashboardAccess: true,
    adminAccess: false,
    analystAccess: true,
    is_active: true,
  };
  const source = vi.fn(async (sql: string, _args: unknown[]) => ({
    rows: sql.includes('context_audit_reporting.coverage')
      ? [{ recorded_events: 0, first_date: null, last_date: null }]
      : [],
  }));
  const client = {
    query: async (sql: string, args: unknown[]) =>
      sql.includes('VerifiedNumber') ? { rows: [employee] } : source(sql, args),
  } as unknown as PoolClient;
  const deps = {
    authenticate: () => key,
    transaction: async <T>(work: (db: PoolClient) => Promise<T>) => work(client),
    audit: vi.fn(),
    revalidateKey: vi.fn(async () => {}),
  };
  const request = (path: string, method = 'GET') =>
    handleApiRequest(new Request(origin + '/api/v1/' + path, { method }), path.split('?')[0].split('/'), deps);
  const mcp = async () => {
    const sdk = new Client({ name: 'audit-test', version: '1' });
    await sdk.connect(
      new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
        fetch: (url, init) =>
          handleMcpRequest(new Request(url, init), {
            authenticate: async () => key,
            prompts: async () => ({}),
            read: (req, path, overrides) =>
              handleApiRequest(req, path, { ...overrides, transaction: deps.transaction, audit: deps.audit }),
          }),
      })
    );
    return sdk;
  };
  return { key, employee, source, deps, request, mcp };
}
describe('dashboard audit REST access', () => {
  it.each(['audit/summary', 'audit/events'])(
    'intersects the current role with the credential grant on every %s call',
    async (path) => {
      const f = fixture();
      for (const [admin, analyst] of [
        [true, false],
        [false, true],
        [true, true],
      ]) {
        Object.assign(f.employee, { adminAccess: admin, analystAccess: analyst });
        const response = await f.request(path);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
      }
      f.source.mockClear();
      f.employee.adminAccess = f.employee.analystAccess = false;
      expect((await f.request(path)).status).toBe(403);
      f.employee.analystAccess = true;
      f.employee.is_active = false;
      expect((await f.request(path)).status).toBe(403);
      f.employee.is_active = true;
      f.key.scopes = ['knowledge:read', 'reviews:read', 'analytics:read'];
      expect((await f.request(path)).status).toBe(403);
      expect((await (await f.request('context')).json()).data).not.toHaveProperty('audit_discovery');
      f.key.scopes = ['audit:read'];
      f.deps.revalidateKey.mockRejectedValueOnce(new HttpError(401, 'UNAUTHORIZED', 'Revoked'));
      expect((await f.request(path)).status).toBe(401);
      expect((await f.request(path, 'POST')).status).toBe(405);
      expect(f.source).not.toHaveBeenCalled();
    }
  );
  it.each([
    'limit=26',
    'sql=test',
    'action=DELETE&activity=contact_reveal',
    'variant=last-mile&activity=ppt_creation',
    'activity=warehouse_detail&has_search=true',
    'activity=contact_reveal&zero_results=true',
    'warehouse_id=20&target_employee_id=20',
    'include_source_coverage=true',
    'include_supporting_requests=1',
    'include_supporting_requests=false&activity=submission_list',
    'warehouse_offset=128',
    'event_id=00000000-0000-4000-8000-000000000001&warehouse_offset=128&cursor=test',
    'event_id=00000000-0000-4000-8000-000000000001&warehouse_offset=-1',
    'warehouse_id=1&warehouse_id=2',
    'staged_id=1',
    'reveal_kind=unknown&outcome=success',
    'date_from=2026-01-01',
    'period=today&date_from=2026-01-01&date_to=2026-01-02',
    'date_from=2025-01-01&date_to=2025-02-01',
    'changed_field=media&change_evidence=no_change',
    'sort=id_asc',
  ])('rejects invalid filters before querying activity: %s', async (query) => {
    const f = fixture();
    expect((await f.request('audit/events?' + query)).status).toBe(422);
    expect(f.source).not.toHaveBeenCalled();
  });
  it.each(['audit/summary', 'audit/events'])(
    'withholds %s if the employee is demoted while the report runs',
    async (path) => {
      const f = fixture();
      f.source.mockImplementationOnce(async () => {
        f.employee.analystAccess = false;
        return { rows: [] };
      });
      const res = await f.request(path);
      expect(res.status).toBe(403);
      expect((await res.json()).data).toBeUndefined();
    }
  );
  it('refuses a partial summary if a later week times out', async () => {
    const f = fixture();
    f.source.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce({ code: '57014' });
    const res = await f.request('audit/summary?period=last_30_days');
    expect(res.status).toBe(503);
    expect((await res.json()).data).toBeUndefined();
  });
  it('binds inclusive IST dates and keeps recorded email filters out of logs and SQL text', async () => {
    const f = fixture();
    const date = validateAuditRequest(['audit', 'summary'], new URLSearchParams(), new Date('2026-12-25T19:00:00Z'));
    expect(date.dates).toMatchObject({
      date_from: '2026-12-20',
      date_to: '2026-12-26',
      start_at: '2026-12-19T18:30:00.000Z',
      end_before: '2026-12-26T18:30:00.000Z',
    });
    expect((await f.request('audit/events?actor_email=NAME@wareongo.com')).status).toBe(200);
    const [sql, args] = f.source.mock.calls[0];
    expect(args).toContain('name@wareongo.com');
    expect(sql).not.toContain('@wareongo');
    expect(JSON.stringify(f.deps.audit.mock.calls)).not.toContain('@wareongo');
  });
  it.each([
    ['42501', 'AUDIT_REPORTING_SETUP_REQUIRED'],
    ['42P01', 'AUDIT_REPORTING_SETUP_REQUIRED'],
    ['57014', 'AUDIT_SOURCE_UNAVAILABLE'],
  ])('reports %s separately from zero activity', async (code, expected) => {
    const f = fixture();
    f.source.mockRejectedValueOnce(Object.assign(new Error('private'), { code }));
    const res = await f.request('audit/summary');
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe(expected);
    expect(body.data).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('private');
  });
});
describe('Claude MCP and OpenAPI audit contract', () => {
  it('keeps both tools unavailable before activation even with a scoped credential', async () => {
    vi.stubEnv('CONTEXT_AUDIT_ENABLED', undefined);
    const f = fixture();
    const sdk = await f.mcp();
    try {
      expect((await sdk.listTools()).tools.some((t) => names.includes(t.name))).toBe(false);
      expect((await f.request('audit/events')).status).toBe(403);
      expect((await f.request('audit/summary')).status).toBe(403);
      expect(f.source).not.toHaveBeenCalled();
    } finally {
      await sdk.close();
    }
  });
  it('discovers and calls both read-only tools, rechecks authorization and conceals citation filters', async () => {
    const f = fixture(),
      sdk = await f.mcp();
    try {
      const { tools } = await sdk.listTools();
      for (const name of names) {
        const descriptor = tools.find((t) => t.name === name)!;
        expect(descriptor.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
        expect(descriptor._meta?.['wareongo/context-read-v1']).toEqual({
          requiredScopes: ['audit:read'],
          sourceFamily: 'audit',
        });
        expect(descriptor.inputSchema.additionalProperties).toBe(false);
        expect(descriptor.outputSchema).toBeDefined();
        const result = await sdk.callTool({
          name,
          arguments: { activity: 'ppt_creation', actor_email: 'staff@wareongo.com' },
        });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          status: 200,
          data: { read_only: true },
          meta: { toolName: name, argumentsSha256: expect.any(String) },
        });
        expect((result.structuredContent as { source_path: string }).source_path).not.toContain('?');
        expect(f.source.mock.calls.at(-1)?.[1]).toContain('ppt_creation');
      }
      f.employee.analystAccess = false;
      for (const name of names) expect((await sdk.callTool({ name, arguments: {} })).isError).toBe(true);
      f.key.scopes = ['knowledge:read'];
      expect((await sdk.listTools()).tools.some((t) => names.includes(t.name))).toBe(false);
      await expect(sdk.callTool({ name: names[0], arguments: {} })).rejects.toThrow('not found');
      expect(f.source).toHaveBeenCalledTimes(2);
    } finally {
      await sdk.close();
    }
  });
  it('returns actionable MCP errors for conflicting filters without reading the log', async () => {
    const f = fixture(),
      sdk = await f.mcp();
    try {
      const result = await sdk.callTool({
        name: 'audit_log_summary',
        arguments: { activity: 'ppt_creation', variant: 'last-mile' },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ status: 422, error: { code: 'INVALID_AUDIT_QUERY' } });
      expect(f.source).not.toHaveBeenCalled();
    } finally {
      await sdk.close();
    }
  });
  it('publishes the same operations and page bounds in OpenAPI', () => {
    const paths = getOpenApiDocument().paths;
    expect(paths['/audit/summary'].get.operationId).toBe(names[0]);
    expect(paths['/audit/events'].get.operationId).toBe(names[1]);
    expect(paths['/audit/events'].get.parameters.find((p) => p.name === 'limit')?.schema).toMatchObject({
      maximum: 25,
    });
    expect(Object.keys(paths['/audit/events'])).toEqual(['get']);
  });
});
