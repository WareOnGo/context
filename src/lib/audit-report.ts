import type { PoolClient } from 'pg';
import { requireScope, type Principal } from './auth';
import {
  AUDIT_GUIDANCE,
  AUDIT_SCOPE,
  AUDIT_WAREHOUSE_PAGE_SIZE,
  auditSummaryOutput,
  auditSearchOutput,
  supporting,
  type AuditRequest,
} from './audit-query';
import { HttpError } from './errors';
import { buildPagination } from './query-pagination';

// Scan consecutive half-open ranges, newest first. Exact event lookup can
// omit dates. The caller keeps every range of one request on one snapshot.
function* weeklyWindows(request: AuditRequest): Generator<AuditRequest> {
  const { start_at, end_before } = request.dates;
  if (!start_at || !end_before) {
    yield request;
    return;
  }
  const start = Date.parse(start_at);
  const week = 7 * 86400000;
  for (let to = Date.parse(end_before); to > start; to -= week) {
    yield {
      ...request,
      dates: {
        ...request.dates,
        start_at: new Date(Math.max(start, to - week)).toISOString(),
        end_before: new Date(to).toISOString(),
      },
    };
  }
}

function selectEvents({ input, dates }: AuditRequest) {
  const values: unknown[] = [];
  const bind = (value: unknown) => {
    values.push(value);
    return '$' + values.length;
  };
  const where: string[] = [];
  // The source is a UTC timestamp without zone. Convert the bound, leaving the source index usable.
  if (dates.start_at) where.push(`e.recorded_utc >= (${bind(dates.start_at)}::timestamptz AT TIME ZONE 'UTC')`);
  if (dates.end_before) where.push(`e.recorded_utc < (${bind(dates.end_before)}::timestamptz AT TIME ZONE 'UTC')`);
  for (const key of [
    'entity',
    'action',
    'actor_email',
    'actor_kind',
    'staged_id',
    'target_employee_id',
    'is_backfill',
    'change_evidence',
    'reveal_kind',
    'submission_source',
    'auto_approved',
    'variant',
    'outcome',
    'reported_by',
    'has_search',
  ] as const)
    if (input[key] !== undefined) where.push(`e.${key}=${bind(input[key])}`);
  if (input.activity && input.activity !== 'export') where.push(`e.activity=${bind(input.activity)}`);
  if (!input.include_supporting_requests) where.push(`e.activity <> ALL(${bind(supporting)}::text[])`);
  if (input.event_id) where.push(`e.id=${bind(input.event_id)}`);
  if (input.warehouse_id) where.push(`${bind(input.warehouse_id)}::int=ANY(e.warehouse_ids)`);
  if (input.changed_field) where.push(`${bind(input.changed_field)}=ANY(e.field_names)`);
  if (input.zero_results !== undefined) where.push(input.zero_results ? 'e.result_count=0' : 'e.result_count>0');
  return { values, bind, where };
}
function context({ dates, input }: AuditRequest) {
  // The envelope carries meta.generatedAt. A second retrieval clock inside
  // the data would invalidate Ramesh's evidence on every delivery replay.
  const { timezone, date_from, date_to, start_at, end_before } = dates;
  return {
    source: 'wag_audit_log',
    read_only: true,
    guidance: AUDIT_GUIDANCE,
    query_context: {
      timezone,
      action: input.action ?? null,
      change_evidence: input.change_evidence ?? null,
      date_from,
      date_to,
      start_at,
      end_before,
      include_supporting_requests: input.include_supporting_requests,
    },
  };
}

const groupExpressions = {
  activity: 'e.activity',
  entity: 'e.entity',
  action: 'e.action',
  actor: 'coalesce(e.actor_email,e.actor_kind)',
  day: "to_char(e.recorded_utc + interval '330 minutes','YYYY-MM-DD')",
  actor_kind: 'e.actor_kind',
  // Legacy lists name requested fields. Only group those by name if the
  // caller explicitly selected that evidence, never merge them with diffs.
  field: "CASE WHEN e.change_evidence='field_list_only' THEN ARRAY['field_list_only'] ELSE e.field_names END",
  change_evidence: 'e.change_evidence',
  reveal_kind: 'e.reveal_kind',
  submission_source: 'e.submission_source',
  // Keep the creation receipt separate from its approval decision.
  auto_approved: "e.action || ' ' || e.auto_approved::text",
  is_backfill: 'e.is_backfill::text',
  variant: 'e.variant',
  outcome: 'e.outcome',
  reported_by: 'e.reported_by',
};
const preview = "coalesce(e.variant='tci' AND e.requested_warehouse_count=0,false)";

type PartialCounts = {
  bucket: string | null;
  events: number;
  events_without_warehouse: number;
  system_events: number;
  backfill_events: number;
  auto_approvals: number;
  ppt_attempts: number;
  ppt_created: number;
  ppt_failed: number;
  ppt_abandoned: number;
  ppt_unknown_outcome: number;
  ppt_previews: number;
  ppt_client_reported: number;
  ppt_warehouse_pairs: number;
  actors: string[] | null;
  warehouses: number[] | null;
  ppt_warehouses: number[] | null;
  timings: number[] | null;
};

// The bounded source transaction has a four-second limit per statement. Split
// long windows within that same snapshot. Distinct sets and timing samples
// must be merged before counting or calculating percentiles across windows.
function accumulator() {
  const actors = new Set<string>(),
    warehouses = new Set<number>(),
    pptWarehouses = new Set<number>();
  const timings: number[] = [];
  const totals = {
    events: 0,
    events_without_warehouse: 0,
    system_events: 0,
    backfill_events: 0,
    auto_approvals: 0,
    ppt_attempts: 0,
    ppt_created: 0,
    ppt_failed: 0,
    ppt_abandoned: 0,
    ppt_unknown_outcome: 0,
    ppt_client_reported: 0,
    ppt_previews: 0,
    ppt_warehouse_pairs: 0,
  };
  return {
    add(row: PartialCounts) {
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += row[key];
      for (const id of row.actors ?? []) actors.add(id);
      for (const id of row.warehouses ?? []) warehouses.add(id);
      for (const id of row.ppt_warehouses ?? []) pptWarehouses.add(id);
      for (const ms of row.timings ?? []) timings.push(ms);
    },
    result() {
      timings.sort((a, b) => a - b);
      const percentile = (fraction: number) => timings[Math.ceil(timings.length * fraction) - 1] ?? null;
      return {
        ...totals,
        distinct_work_emails: actors.size,
        distinct_warehouses: warehouses.size,
        ppt_distinct_warehouses: pptWarehouses.size,
        ppt_timed: timings.length,
        ppt_median_ms: percentile(0.5),
        ppt_p95_ms: percentile(0.95),
      };
    },
  };
}

async function summary(client: PoolClient, request: AuditRequest) {
  const group = request.input.group_by ?? 'activity';
  const offset = request.input.group_offset ?? 0;
  const labels =
    group === 'field'
      ? request.input.change_evidence === 'field_list_only'
        ? 'e.field_names'
        : groupExpressions.field
      : `ARRAY[coalesce(${groupExpressions[group]},'unspecified')]`;
  // Unrelated new events should not alter a historical report on replay.
  let sourceCoverage;
  if (request.input.include_source_coverage) {
    const {
      rows: [source],
    } = await client.query('SELECT recorded_events,first_date,last_date FROM context_audit_reporting.coverage');
    sourceCoverage = { ...source, recorded_events: Number(source.recorded_events) };
  }
  const totals = accumulator();
  const groups = new Map<string, ReturnType<typeof accumulator>>();
  for (const interval of weeklyWindows(request)) {
    const p = selectEvents(interval);
    // Keep one fact per event for totals. Expand fields only for field groups,
    // and warehouse arrays only for their own counts. A missing link is valid.
    const { rows } = await client.query<PartialCounts>(
      `
      WITH filtered AS MATERIALIZED (
        SELECT ${labels} AS labels,
          e.actor_email,e.actor_kind='system' AS automated,e.is_backfill,e.warehouse_ids,
          e.activity='submission_approve' AND e.auto_approved AS auto_approval,
          e.activity='ppt_creation' AS ppt, ${preview} AS preview, e.outcome,e.reported_by,e.duration_ms
        FROM context_audit_reporting.events e WHERE ${p.where.join(' AND ')}
      ), buckets AS MATERIALIZED (
        SELECT bucket,actor_email,automated,is_backfill,warehouse_ids,auto_approval,ppt,preview,outcome,reported_by,duration_ms,
          ppt AND outcome='success' AND NOT preview AS created
        FROM filtered CROSS JOIN LATERAL unnest(
          ARRAY[NULL::text] || CASE WHEN cardinality(labels)=0 THEN ARRAY['unspecified'] ELSE labels END
        ) groups(bucket)
      ), counts AS (
        SELECT bucket,count(*)::int AS events,
          array_agg(DISTINCT actor_email) FILTER(WHERE actor_email IS NOT NULL) AS actors,
          count(*) FILTER(WHERE cardinality(warehouse_ids)=0)::int AS events_without_warehouse,
          count(*) FILTER(WHERE automated)::int AS system_events,
          count(*) FILTER(WHERE is_backfill)::int AS backfill_events,
          count(*) FILTER(WHERE auto_approval)::int AS auto_approvals,
          count(*) FILTER(WHERE ppt)::int AS ppt_attempts,
          count(*) FILTER(WHERE created)::int AS ppt_created,
          count(*) FILTER(WHERE ppt AND outcome='failed')::int AS ppt_failed,
          count(*) FILTER(WHERE ppt AND outcome='abandoned')::int AS ppt_abandoned,
          count(*) FILTER(WHERE ppt AND outcome='unknown')::int AS ppt_unknown_outcome,
          count(*) FILTER(WHERE ppt AND reported_by='client')::int AS ppt_client_reported,
          count(*) FILTER(WHERE preview AND outcome='success')::int AS ppt_previews,
          array_agg(duration_ms) FILTER(WHERE created AND reported_by='server' AND duration_ms IS NOT NULL) AS timings,
          coalesce(sum(cardinality(warehouse_ids)) FILTER(WHERE created),0)::int AS ppt_warehouse_pairs
        FROM buckets GROUP BY bucket
      ), refs AS (
        SELECT bucket,array_agg(DISTINCT wh) AS warehouses,
          array_agg(DISTINCT wh) FILTER(WHERE created) AS ppt_warehouses
        FROM buckets CROSS JOIN LATERAL unnest(warehouse_ids) wh GROUP BY bucket
      )
      SELECT counts.*,refs.warehouses,refs.ppt_warehouses FROM counts
      LEFT JOIN refs ON refs.bucket IS NOT DISTINCT FROM counts.bucket`,
      p.values
    );
    for (const row of rows) {
      if (row.bucket === null) totals.add(row);
      else {
        if (!groups.has(row.bucket)) groups.set(row.bucket, accumulator());
        groups.get(row.bucket)!.add(row);
      }
    }
  }
  const keys = [...groups.keys()].sort();
  return auditSummaryOutput.parse({
    ...context(request),
    group_by: group,
    ...(sourceCoverage && { source_coverage: sourceCoverage }),
    totals: totals.result(),
    groups: keys.slice(offset, offset + 100).map((key) => ({ key, metrics: groups.get(key)!.result() })),
    next_group_offset: keys.length > offset + 100 ? offset + 100 : null,
  });
}

async function events(client: PoolClient, request: AuditRequest) {
  const rows: { id: string; sort_value: Date; warehouse_ids: number[] }[] = [];
  const offset = request.input.warehouse_offset ?? 0;
  const end = offset + AUDIT_WAREHOUSE_PAGE_SIZE;
  let nextCursor: string | null = null;
  const limit = request.input.limit ?? 10;
  const occurred = "date_trunc('milliseconds',e.recorded_utc) AT TIME ZONE 'UTC'";
  for (const interval of weeklyWindows(request)) {
    const p = selectEvents(interval);
    // Bind the cursor to the public window, independent of internal slicing.
    const paging = buildPagination(
      request.query,
      {
        idColumn: 'e.id',
        idType: 'audit',
        defaultSort: 'recorded_desc',
        sortColumns: { recorded_desc: occurred },
        filterContext: [request.dates.start_at, request.dates.end_before],
      },
      p.bind
    );
    if (paging.cursorDate && interval.dates.start_at && paging.cursorDate < interval.dates.start_at) continue;
    const page = await client.query(
      `SELECT e.id,${occurred} AS sort_value,e.entity,e.action,e.activity,
      e.actor_kind,e.actor_email,e.actor_source,
      e.warehouse_ids[(${p.bind(offset + 1)}::int):(${p.bind(end + 1)}::int)] AS warehouse_ids,
      e.link_basis,e.staged_id,e.target_employee_id,e.note_id,
      e.micro_market_id,e.is_backfill,e.submission_source,e.auto_approved,e.reveal_kind,e.change_evidence,e.field_names,
      e.variant,e.outcome,e.reported_by,e.duration_ms,e.requested_warehouse_count,e.selected_image_count,
      ${preview} AS is_preview,e.has_search,e.result_count
    FROM context_audit_reporting.events e WHERE ${[...p.where, ...paging.where].join(' AND ')}
    ORDER BY ${paging.orderBy} LIMIT ${p.bind(limit + 1 - rows.length)}`,
      p.values
    );
    rows.push(...page.rows);
    if (rows.length > limit) {
      nextCursor = paging.cursorFor(rows[limit - 1]);
      break;
    }
  }
  return auditSearchOutput.parse({
    ...context(request),
    items: rows.slice(0, limit).map(({ id, sort_value, warehouse_ids, ...fields }) => ({
      ...fields,
      event_id: id,
      occurred_at: sort_value.toISOString(),
      warehouse_ids: warehouse_ids.slice(0, AUDIT_WAREHOUSE_PAGE_SIZE),
      next_warehouse_offset: warehouse_ids.length > AUDIT_WAREHOUSE_PAGE_SIZE ? end : null,
    })),
    nextCursor,
    pagination: { limit, has_more: nextCursor !== null, snapshot: false },
  });
}

export async function readAuditReport(client: PoolClient, principal: Principal, request: AuditRequest) {
  requireScope(principal, AUDIT_SCOPE);
  if (principal.isAnalyst !== true && principal.isAdmin !== true)
    throw new HttpError(403, 'FORBIDDEN', 'Current Admin or Analyst access is required.');
  try {
    if (request.input.changed_field) {
      // Use the view's own allowlist. A typo or unsupported field must not
      // look like reliable evidence that nobody changed it.
      const check = await client.query(
        'SELECT $1::text = ANY(allowed_fields) AS supported FROM context_audit_reporting.coverage',
        [request.input.changed_field]
      );
      if (check.rows[0]?.supported !== true)
        throw new HttpError(
          422,
          'UNKNOWN_AUDIT_FIELD',
          'Use an exact field path such as ratePerSqft or negotiated_rent. Discover recorded paths with group_by=field and change_evidence=diff.'
        );
    }
    return await (request.operation === 'summary' ? summary(client, request) : events(client, request));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : '';
    if (['42P01', '3F000', '42501', '42703'].includes(code))
      throw new HttpError(
        503,
        'AUDIT_REPORTING_SETUP_REQUIRED',
        'Audit reporting views or reader permissions are unavailable.'
      );
    throw new HttpError(503, 'AUDIT_SOURCE_UNAVAILABLE', 'Audit history is temporarily unavailable.');
  }
}
