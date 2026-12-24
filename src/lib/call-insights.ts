import type { PoolClient } from 'pg';
import { withInsightRead } from './call-performance-db';
import { sourceContext } from './call-performance';
import { buildPagination } from './query-pagination';
import { addDateConditions } from './query-time';
import {
  checkedGroup,
  guidance,
  insightOutput,
  reports,
  type Dataset,
  type InsightRequest,
} from './call-insights-query';
import { summaryMetrics } from './call-insights-metrics';
import { insightCatalog } from './tools/call-insights';

const rules = [
  'Use summary for totals, group_by for top groups, mode=rows for examples or UID lookup. Groups may overlap on distinct numbers. Never sum distinct counts across groups.',
  'All timestamps include offsets. Calendar windows include both IST dates. Week starts Monday. Rows use descending time then ascending UID. Each page is a fresh snapshot.',
  'Continue grouped summaries with group_offset=next_group_offset. Copy nextCursor unchanged with identical filters for row pages. Default 10, maximum 25. Multi-number lists show up to 25. phone_count includes all links.',
  'Use contacts for unique-number analysis. Untouched means a linked listing with no saved AI execution, retained dial, AI target, assignment, matched device call or current warehouse match in the linked data.',
  'Contact totals ending in _links count associations. A shared assignment can link to multiple numbers. Use the assignments report for episode counts and manual_attempts for effective logs. Unlinked means no eligible number.',
  'Group executions and ai_attempts by provider_batch_uid to include unmatched batches. batch_uid means a local batch. Use batch_link to distinguish unmatched from unbatched.',
  'Onboarded means staff marked Added with a recorded reference. First attempt delay uses the first effective log after assignment. Device imports and assignment history may be incomplete.',
  'Contact AI verdict uses latest conclusive result across all time. Batch member verdict uses latest execution in that batch. Balance blocks are never dials. Null UIDs cannot establish links.',
  'Use entity_uid from an assignment as listing_uid for record or execution_uid for call. Staff and property matches are current. A linked assignment does not establish which phone was contacted.',
  'Cents are summed over priced executions only. Confirm price coverage before computing unit costs. Rent values have no normalized period or unit. Device data only includes matched numbers.',
];

async function queryReport(client: PoolClient, report: Dataset, request: InsightRequest) {
  const { input, mode, dates, query } = request;
  const d = reports[report];
  // Identifiers originate only from the per-report enums in insightInput.
  const time = String(input.date_field ?? d.dates[0]);
  const group = input.group_by ? String(input.group_by) : null;
  const limit = Number(input.limit ?? 10);
  const offset = Number(input.group_offset ?? 0);
  const params: unknown[] = [];
  const bind = (value: unknown) => '$' + params.push(value);
  const where = addDateConditions(dates, 'r.' + time, bind);
  for (const col of [...d.keys, ...d.labels, ...d.booleans]) {
    if (col === 'phone_uids') {
      if (input.phone_uid) where.push(`${bind(input.phone_uid)}::uuid=ANY(r.phone_uids)`);
    } else if (input[col] !== undefined) {
      const value = bind(input[col]);
      where.push(
        ['city', 'region', 'property_type', 'listing_status', 'caller', 'actor', 'created_by', 'assigned_by'].includes(
          col,
        )
          ? `lower(r.${col})=lower(${value})`
          : `r.${col}=${value}`,
      );
    }
  }
  if (input.missing)
    where.push(input.missing === 'phone_uids' ? 'cardinality(r.phone_uids)=0' : `r.${input.missing} IS NULL`);
  const ranges = (alias: 'r' | 'l', key: string, target: string[]) => {
    const column = alias + '.' + key;
    if (input['min_' + key] !== undefined) target.push(`${column}>=${bind(input['min_' + key])}`);
    if (input['max_' + key] !== undefined) target.push(`${column}<=${bind(input['max_' + key])}`);
  };
  for (const col of d.numbers) ranges('r', col, where);
  if (report === 'contacts') {
    const listing: string[] = [];
    ranges('l', 'area_sqft', listing);
    for (const field of ['city', 'region', 'property_type', 'listing_status'])
      if (input[field]) listing.push(`lower(l.${field})=lower(${bind(input[field])})`);
    if (listing.length)
      where.push(
        `EXISTS (SELECT 1 FROM jsonb_to_recordset(r.listing_filters)
          AS l(city text,region text,property_type text,listing_status text,area_sqft numeric)
          WHERE ${listing.join(' AND ')})`,
      );
  }
  const context = {
    report,
    mode,
    date_field: time,
    date_from: dates.date_from,
    date_to: dates.date_to,
    group_by: group,
  };
  const from = () => `FROM call_insights.${report} r ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  const clock = `date_trunc('milliseconds',r.${time})`;
  if (mode === 'rows') {
    const id = d.keys[0];
    const page = buildPagination(
      query,
      {
        idColumn: 'r.' + id,
        idType: 'uuid',
        sortColumns: { time_desc: clock },
        defaultSort: 'time_desc',
        filterContext: context,
      },
      bind,
    );
    where.push(...page.where);
    const projection = d.columns.map((k) =>
      k === 'phone_uids' ? 'r.phone_uids[1:25] AS phone_uids, cardinality(r.phone_uids) AS phone_count' : 'r.' + k,
    );
    const result = await client.query(
      `SELECT to_jsonb(page) AS item FROM (
      SELECT ${projection.join(',')} ${from()} ORDER BY ${page.orderBy} LIMIT ${bind(limit + 1)}
    ) page`,
      params,
    );
    const items = result.rows.slice(0, limit).map((row) => row.item);
    const last = items.at(-1);
    return {
      ...context,
      items,
      nextCursor: result.rows.length > limit ? page.cursorFor({ id: last[id], sort_value: last[time] }) : null,
    };
  }
  const dimension =
    group === null
      ? 'NULL::text'
      : ['day', 'week', 'month'].includes(group)
        ? `date_trunc('${group}', r.${time} AT TIME ZONE 'Asia/Kolkata')::date::text`
        : `r.${group}::text`;
  // Count distinct linked phones independently. Expanding arrays in the main aggregate
  // would multiply assignments, durations and outcomes on multi-number listings.
  const metrics = Object.entries(summaryMetrics(report, d))
    .map(([field, metric]) => metric.sql + ' AS ' + field)
    .join(', ');
  const many = d.keys.includes('phone_uids');
  const sets = group ? 'GROUP BY GROUPING SETS ((),(dimension))' : '';
  const grouping = group ? 'GROUPING(dimension)' : '1';
  const key = group ? 'dimension' : 'NULL::text AS dimension';
  // Materialized multi-number sets must not generate identifiers or evaluate
  // optional attributes that the selected metrics never consume.
  const measures = d.columns.filter(
    (k) =>
      d.booleans.includes(k) ||
      (d.numbers.includes(k) && k !== 'inference_version') ||
      ['phone_uid', 'phone_uids', 'state', 'outcome', 'ai_result'].includes(k) ||
      (k === 'assignment_uid' && d.labels.includes('allocation')),
  );
  const statement = `WITH selected AS ${many ? 'MATERIALIZED' : ''} (
    SELECT ${dimension} AS dimension, ${measures.map((k) => 'r.' + k).join(',')} ${from()}
  ), totals AS (
    SELECT ${grouping} AS overall, ${key}, ${metrics} FROM selected ${sets}
  ) ${
    many
      ? `, distincts AS (
    SELECT ${grouping} AS overall, ${key}, count(DISTINCT phone)::int AS distinct_phones
    FROM selected LEFT JOIN LATERAL unnest(phone_uids) p(phone) ON true ${sets}
  )`
      : ''
  }
  SELECT * FROM (SELECT t.overall, t.dimension AS value, count(*) OVER() - 1 AS group_count,
    row_number() OVER(ORDER BY t.overall DESC,t.rows DESC,t.dimension NULLS LAST) AS position,
    (to_jsonb(t)-'overall'-'dimension') ${many ? "||jsonb_build_object('distinct_phones',p.distinct_phones)" : ''} AS metrics
  FROM totals t ${many ? 'JOIN distincts p ON p.overall=t.overall AND p.dimension IS NOT DISTINCT FROM t.dimension' : ''}
  ) ranked WHERE overall=1 OR position>${bind(offset + 1)} ORDER BY position LIMIT ${bind(limit + 1)}`;
  const { rows } = await client.query(statement, params);
  const group_count = Number(rows[0].group_count);
  return {
    ...context,
    totals: rows[0].metrics,
    groups: rows.slice(1).map(({ value, metrics }) => ({ value: checkedGroup(d, group, value), metrics })),
    group_count,
    groups_truncated: group_count > offset + limit,
    next_group_offset: group_count > offset + limit ? offset + limit : null,
  };
}

export async function readInsights(request: InsightRequest, transaction: typeof withInsightRead = withInsightRead) {
  return transaction(async (client) => {
    const { base } = await sourceContext(client, 'call_insights');
    const { name } = request;
    const result =
      name === 'capabilities'
        ? {
            rules,
            reports: Object.entries(reports).map(([id, d]) => ({
              tool: 'call_insights_' + id,
              grain: insightCatalog[`call_insights_${id as Dataset}`].description.split(' Defaults to summary.')[0],
              default_date: d.dates[0],
              date_fields: d.dates,
            })),
          }
        : await queryReport(client, name, request);
    // Fail closed before serialization if a view or output contract drifts.
    return insightOutput(name).parse({
      snapshot_at: base.snapshot_at,
      timezone: base.timezone,
      read_only: true,
      coverage: base.coverage,
      guidance,
      ...result,
    });
  });
}
