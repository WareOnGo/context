import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { PoolClient } from 'pg';
import { handleMcpRequest } from '../src/lib/mcp';
import { getOpenApiDocument } from '../src/lib/openapi';
import { handleApiRequest } from '../src/lib/api';
import { INSIGHTS_SCOPE, READ_SCOPES, parseKeyRegistry, type KeyRegistration } from '../src/lib/auth';
import { callDatabaseOptions } from '../src/lib/call-performance-db';
import { insightReports } from '../src/lib/tools/call-insights';
import { validateInsights } from '../src/lib/call-insights-query';
import { RAMESH_SCOPES } from '../src/lib/ramesh-auth';

const origin = 'https://context.example.test';
const dedicated: KeyRegistration = {
  id: randomUUID(),
  employeeId: 12,
  employeeEmail: 'analyst@wareongo.com',
  hash: 'b'.repeat(64),
  expiresAt: '2099-01-01T00:00:00Z',
  scopes: [INSIGHTS_SCOPE],
};
beforeEach(() => vi.stubEnv('CONTEXT_CONSOLE_ORIGIN', origin));
afterEach(() => vi.unstubAllEnvs());
describe('read-only call insights', () => {
  it('publishes all read-only analytics operations for API clients', () => {
    const paths = getOpenApiDocument().paths as Record<string, unknown>;
    for (const report of insightReports) {
      const endpoint = paths['/calls/insights/' + report] as {
        get: { operationId: string; description: string; parameters: { name: string }[] };
      };
      expect(Object.keys(endpoint)).toEqual(['get']);
      expect(endpoint.get.operationId).toBe('call_insights_' + report);
      expect(endpoint.get.description).toContain('calls.performance:read');
      if (report !== 'capabilities')
        expect(endpoint.get.parameters.map((parameter) => parameter.name)).toContain('mode');
    }
  });
  it('keeps the insights-only scope out of ordinary credentials and rejects mixed registrations', () => {
    expect(READ_SCOPES).not.toContain(INSIGHTS_SCOPE);
    expect(RAMESH_SCOPES).not.toContain(INSIGHTS_SCOPE);
    expect(parseKeyRegistry(JSON.stringify([dedicated]))[0].scopes).toEqual([INSIGHTS_SCOPE]);
    expect(() =>
      parseKeyRegistry(JSON.stringify([{ ...dedicated, scopes: [INSIGHTS_SCOPE, 'warehouses:read'] }])),
    ).toThrow();
    const env = {
      CONTEXT_CALLS_DATABASE_URL: 'postgres://call_performance_reader.proj@aws-0.pooler.supabase.com:6543/postgres',
    };
    expect(() => callDatabaseOptions(env, 'call_insights_reader')).toThrow();
    expect(() =>
      callDatabaseOptions(
        { CONTEXT_CALL_INSIGHTS_DATABASE_URL: env.CONTEXT_CALLS_DATABASE_URL },
        'call_insights_reader',
      ),
    ).toThrow();
  });
  it.each(['claude', 'whatsapp'] as const)('enforces platform and exclusive toolset on %s', async (platform) => {
    const client = new Client({ name: 'local', version: '1' });
    const read = vi.fn();
    await client.connect(
      new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
        fetch: (url, init) =>
          handleMcpRequest(new Request(url, init), {
            authenticate: async () => dedicated,
            prompts: async () => ({ toolPlatforms: { call_insights_contacts: ['claude', 'whatsapp'] } }),
            platform,
            read,
          }),
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(
        platform === 'claude' ? insightReports.map((n) => 'call_insights_' + n).sort() : [],
      );
      for (const tool of tools) {
        expect(tool.inputSchema.additionalProperties).toBe(false);
        expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
        expect(tool._meta?.['wareongo/context-read-v1']).toMatchObject({ requiredScopes: [INSIGHTS_SCOPE] });
      }
      if (platform === 'claude') {
        for (const args of [{ phone: '8100000001' }, { source: 'private' }, { limit: 26 }, { phone_uid: '123' }])
          expect((await client.callTool({ name: 'call_insights_contacts', arguments: args })).isError).toBe(true);
        await expect(client.callTool({ name: 'read_warehouse', arguments: { id: '1' } })).rejects.toThrow();
      }
      expect(read).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });
  it.each([
    'group_by=owner_name',
    'date_field=address',
    'phone_uid=8100000001',
    'mode=rows&group_by=day',
    'cursor=x',
    'date_from=2026-01-01',
    'date_to=2026-01-01&date_from=2024-01-01',
    'mode=rows&mode=summary',
    'min_area_sqft=5&max_area_sqft=4',
    'city=Plot%2014',
    'city=Private%20Road',
    'property_type=Warehouse%20Now',
    'listing_status=Godamwale',
    'sort=id_desc',
    'caller=owner@example.com',
    '__proto__=x',
    'missing=address',
  ])('rejects %s before querying', (query) => {
    expect(() => validateInsights(['calls', 'insights', 'contacts'], new URLSearchParams(query))).toThrow();
  });
  it('checks the current roster before and after reading and denies unrelated paths', async () => {
    let analyst = false;
    const query = vi.fn(async () => ({
      rows: [{ id: 12, email: dedicated.employeeEmail, is_active: true, analystAccess: analyst }],
    }));
    const transaction = async <T>(fn: (client: PoolClient) => Promise<T>) => fn({ query } as unknown as PoolClient);
    const insights = vi.fn(async () => {
      analyst = false;
      return { private: 'must not deliver' };
    });
    const audit = vi.fn();
    const read = (path: string, key = dedicated) =>
      handleApiRequest(new Request(origin + '/api/v1/' + path), path.split('/'), {
        transaction,
        authenticate: () => key,
        insights: insights as never,
        audit,
      });
    const path = 'calls/insights/contacts';
    expect((await read(path, { ...dedicated, scopes: ['knowledge:read'] })).status).toBe(403);
    expect((await read('calls/assignments')).status).toBe(403);
    expect((await read(path, { ...dedicated, scopes: [INSIGHTS_SCOPE, 'warehouses:read'] })).status).toBe(403);
    expect((await read(path)).status).toBe(403);
    expect(insights).not.toHaveBeenCalled();
    analyst = true;
    const result = await read(path);
    expect(result.status).toBe(403);
    expect(await result.text()).not.toContain('must not deliver');
    const normal = { ...dedicated, id: randomUUID(), scopes: [...READ_SCOPES] };
    expect((await read(path, normal)).status).toBe(403);
    analyst = true;
    const denied = await read(path, normal);
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain('must not deliver');
    expect(insights).toHaveBeenCalledTimes(2);
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ operation: path, status: 403 }));
  });
});
