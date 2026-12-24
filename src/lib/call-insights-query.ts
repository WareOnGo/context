import { z } from 'zod';
import { coverage } from './call-performance-query';
import { HttpError } from './errors';
import { resolveDateQuery } from './query-time';
import { insightReports, type InsightReport } from './tools/call-insights';

const uid = z.guid();
const staff = z
  .string()
  .regex(/^[a-z][a-z0-9._+-]{0,62}@wareongo[.]com$/i)
  .refine((v) => !/\d{7}/.test(v));
const label = z.string().regex(/^[A-Za-z][A-Za-z ]{0,63}$/);
const outcome = z.enum(['Available', 'Unavailable', 'Unclear']);
const stage = z.enum([
  'inbound',
  'rnr',
  'rejected',
  'awaiting_details',
  'details_collected',
  'warehouse_created',
  'junk',
]);
const state = z.enum(['open', 'done', 'dropped']);
const disposition = z.enum([
  'connected',
  'no_answer',
  'busy',
  'switched_off',
  'owner_unresponsive',
  'callback',
  'awaiting_confirmation',
  'invalid_number',
  'leased_out',
  'no_property_for_rent',
]);
const status = z.enum([
  'completed',
  'failed',
  'busy',
  'no-answer',
  'canceled',
  'cancelled',
  'stopped',
  'error',
  'balance-low',
  'call-disconnected',
  'initiated',
  'ringing',
  'in-progress',
  'queued',
  'scheduled',
  'pending',
  'created',
  'creating',
  'sending',
  'sent',
  'scheduling',
  'unknown',
  'reconciling',
  'stubbed',
  'running',
  'paused',
  'scheduled_pending',
  'partially-completed',
  'disconnected',
  'processing',
  'retrying',
  'in_progress',
  'create_failed',
  'schedule_failed',
  'create_unknown',
  'schedule_unknown',
  'rejected',
  'timeout',
  'open',
  'closed',
  'other',
]);
const categories: Record<string, z.ZodType> = {
  city: label,
  region: label,
  property_type: label,
  listing_status: label,
  caller: staff,
  assigned_by: staff,
  actor: staff,
  created_by: staff,
  stage,
  previous_stage: stage,
  state,
  previous_state: state,
  ai_result: outcome,
  outcome,
  previous_outcome: outcome,
  status,
  provider_status: status,
  disposition,
  entity_type: z.enum(['record', 'call']),
  direction: z.enum(['inbound', 'outbound']),
  confidence: z.enum(['high', 'medium', 'low']),
  language: z.enum(['english', 'hindi']),
  kind: z.enum(['manual', 'ai']),
  distribution: z.enum(['single', 'round_robin']),
  closure_reason: z.enum(['resolved', 'escalated', 'invalid_number_verified', 'exhausted']),
  routing_mode: z.enum(['auto', 'english', 'hindi']),
  prior_category: z.enum(['available', 'unavailable', 'dead', 'unclear']),
  allocation: z.enum(['assign', 'reassign', 'owned', 'duplicate', 'missing_phone', 'warehouse_exists', 'excluded_ai']),
  call_type: z.enum(['Incoming', 'Outgoing', 'Missed', 'Rejected']),
  call_method: z.enum(['PhoneCall', 'WhatsAppCall']),
  call_mode: z.enum(['Voice', 'Video']),
};
const warehouse = 'warehouse_matched warehouse_match_needs_review';
const parts = (words: string) => words.split(' ').filter(Boolean);
// The same field lists drive the SQL projection, accepted filters, and strict response schema.
// First identifier is the stable key. First timestamp is the default reporting clock.
function report(ids: string, times: string, dimensions: string, flags: string, measures: string) {
  const keys = parts(ids),
    dates = parts(times),
    labels = parts(dimensions),
    booleans = parts(flags),
    numbers = parts(measures);
  return { keys, dates, labels, booleans, numbers, columns: [...keys, ...dates, ...labels, ...booleans, ...numbers] };
}
export const reports = {
  contacts: report(
    'phone_uid',
    'first_seen last_ai_at last_assigned_at next_due_at',
    'ai_result state stage caller outcome',
    'probable_broker needs_review has_open_assignment overdue untouched ' + warehouse,
    'listing_count executions cost_cents priced_executions attempts conversations ai_batches assignments manual_attempts warehouse_count',
  ),
  listings: report(
    'listing_uid phone_uids',
    'ingested_at',
    'city region property_type listing_status',
    'probable_broker ' + warehouse,
    'area_sqft',
  ),
  executions: report(
    'execution_uid phone_uid batch_uid agent_uid',
    'call_created_at processed_at',
    'language direction status ai_result confidence',
    'voicemail enriched needs_review rent_mentioned possession_mentioned has_transcript has_recording ' + warehouse,
    'duration_seconds cost_cents inference_version built_up_sqft carpet_sqft rent_value',
  ),
  ai_attempts: report(
    'attempt_uid phone_uid execution_uid batch_uid agent_uid',
    'initiated_at',
    'direction status',
    'connected',
    'duration_seconds conversation_seconds',
  ),
  assignments: report(
    'assignment_uid batch_uid entity_uid phone_uids',
    'assigned_at updated_at completed_at next_due_at last_attempt_at',
    'entity_type caller assigned_by state stage outcome disposition closure_reason',
    'caller_active overdue staff_marked_added has_reference needs_correction ' + warehouse,
    'open_age_days manual_attempts connected_attempts unanswered_days changes',
  ),
  board: report(
    'card_uid phone_uid',
    'updated_at first_assigned_at next_due_at',
    'caller stage',
    'closed overdue proposed_junk',
    'tasks open_tasks manual_attempts unanswered_days',
  ),
  changes: report(
    'change_uid assignment_uid',
    'changed_at',
    'actor previous_state state previous_stage stage previous_outcome outcome',
    'creation previously_added staff_marked_added',
    '',
  ),
  manual_attempts: report(
    'attempt_uid assignment_uid batch_uid phone_uids',
    'occurred_at created_at next_due_at',
    'caller actor disposition outcome',
    'correction connected',
    'duration_seconds',
  ),
  device_calls: report(
    'event_uid phone_uid',
    'occurred_at imported_at',
    'caller call_type call_method call_mode',
    '',
    'duration_seconds',
  ),
  dispatches: report(
    'dispatch_uid',
    'created_at scheduled_at',
    'created_by routing_mode',
    '',
    'candidates callable excluded_by_result held_region skipped_no_number already_queued warehouse_exists',
  ),
  batches: report(
    'batch_uid agent_uid dispatch_uid',
    'created_at scheduled_at completed_at reconciliation_checked_at',
    'kind created_by status language provider_status entity_type distribution',
    'has_error',
    'selected callable caller_count',
  ),
  ai_members: report(
    'member_uid batch_uid phone_uid listing_uid execution_uid',
    'created_at',
    'prior_category language status ai_result outcome state stage',
    'connected attempted failure blocked pending assigned_since_batch has_open_assignment ' + warehouse,
    'executions cost_cents priced_executions duration_seconds attempts conversations conversation_seconds',
  ),
  manual_members: report(
    'member_uid batch_uid entity_uid assignment_uid phone_uids',
    'created_at next_due_at',
    'entity_type caller allocation state outcome stage',
    'staff_marked_added connected overdue retry_due needs_correction',
    'manual_attempts',
  ),
} satisfies Record<Exclude<InsightReport, 'capabilities'>, ReturnType<typeof report>>;
export type Dataset = keyof typeof reports;
export type Definition = ReturnType<typeof report>;

// Validate grouped labels as strictly as row fields before releasing them.
export function checkedGroup(d: Definition, group: string | null, value: unknown) {
  if (!group || value === null) return null;
  if (d.labels.includes(group)) return categories[group].parse(value);
  if (d.booleans.includes(group)) return z.enum(['true', 'false']).parse(value);
  if (d.keys.includes(group)) return uid.parse(value);
  return z.iso.date().parse(value);
}

const paging = {
  limit: z.int().min(1).max(25).describe('Maximum rows or top groups. Defaults to 10.').optional(),
  cursor: z
    .string()
    .min(1)
    .max(1024)
    .describe('Rows only. Copy nextCursor verbatim with unchanged filters.')
    .optional(),
};
export function insightInput(name: InsightReport) {
  if (name === 'capabilities') return z.strictObject({});
  const d = reports[name];
  const filters: Record<string, z.ZodType> = {};
  for (const key of d.keys) filters[key === 'phone_uids' ? 'phone_uid' : key] = uid.optional();
  for (const field of d.labels) filters[field] = categories[field].optional();
  for (const field of d.booleans) filters[field] = z.boolean().optional();
  for (const field of d.numbers)
    for (const prefix of ['min_', 'max_']) filters[prefix + field] = z.number().min(0).max(1e10).optional();
  if (name === 'contacts') {
    for (const field of ['city', 'region', 'property_type'])
      filters[field] = label
        .describe('Requires a matching linked listing. All listing filters must match together.')
        .optional();
    filters.min_area_sqft = z.number().min(0).max(1e8).optional();
    filters.max_area_sqft = z.number().min(0).max(1e8).optional();
  }
  const groups = [
    'day',
    'week',
    'month',
    ...d.labels,
    ...d.booleans,
    ...d.keys.filter((k) => ['batch_uid', 'agent_uid', 'dispatch_uid'].includes(k)),
  ];
  return z.strictObject({
    mode: z
      .enum(['summary', 'rows'])
      .describe('Default summary over all matches. Rows return a bounded page, newest first.')
      .optional(),
    group_offset: z
      .int()
      .min(0)
      .max(1000000)
      .describe('Grouped summaries only. Copy next_group_offset to continue.')
      .optional(),
    group_by: z
      .enum(groups)
      .describe('Summary only. Top groups by count plus overall totals. Null values form their own group.')
      .optional(),
    date_field: z
      .enum(d.dates)
      .describe('Clock for date filters and ordering. Defaults to ' + d.dates[0] + '.')
      .optional(),
    date_from: z.iso.date().describe('First inclusive IST date. Pair dates, maximum 366 days.').optional(),
    date_to: z.iso.date().describe('Last inclusive IST date. Omit both for all dates.').optional(),
    missing: z
      .enum(d.columns)
      .describe('Return only rows missing this field, including an empty phone list.')
      .optional(),
    ...filters,
    ...paging,
  });
}
export const guidance =
  'Phone UIDs represent numbers. A listing can have multiple numbers and numbers can span listings. Keep episodes, executions, dials and listings distinct. Matches and manual states are current. Dates select the stated clock in IST. Missing evidence cannot prove inactivity. Nulls can mean unavailable or withheld. Never infer identity.';
const common = {
  snapshot_at: z.string().datetime(),
  timezone: z.literal('Asia/Kolkata'),
  read_only: z.literal(true),
  coverage,
  guidance: z.string(),
};
export function rowSchema(d: Definition) {
  const fields: Record<string, z.ZodType> = {};
  for (const col of d.keys) fields[col] = col === 'phone_uids' ? z.array(uid).max(25) : uid.nullable();
  for (const col of d.dates) fields[col] = z.string().datetime({ offset: true }).nullable();
  for (const col of d.labels) fields[col] = categories[col].nullable();
  for (const col of d.booleans) fields[col] = z.boolean().nullable();
  for (const col of d.numbers) fields[col] = z.number().finite().nullable();
  if (d.keys.includes('phone_uids')) fields.phone_count = z.int().nonnegative();
  return z.strictObject(fields);
}
export function insightOutput(name: InsightReport) {
  if (name === 'capabilities')
    return z.strictObject({
      ...common,
      reports: z.array(
        z.strictObject({
          tool: z.string(),
          grain: z.string(),
          default_date: z.string(),
          date_fields: z.array(z.string()),
        }),
      ),
      rules: z.array(z.string()),
    });
  const totals = z.record(z.string(), z.number().nullable());
  return z.strictObject({
    ...common,
    report: z.literal(name),
    mode: z.enum(['summary', 'rows']),
    date_field: z.string(),
    date_from: z.string().nullable(),
    date_to: z.string().nullable(),
    group_by: z.string().nullable(),
    totals: totals.optional(),
    groups: z
      .array(z.strictObject({ value: z.string().nullable(), metrics: totals }))
      .max(25)
      .optional(),
    group_count: z.int().optional(),
    groups_truncated: z.boolean().optional(),
    next_group_offset: z.int().nullable().optional(),
    items: z.array(rowSchema(reports[name])).max(25).optional(),
    nextCursor: z.string().nullable().optional(),
  });
}

export function validateInsights(path: string[], query: URLSearchParams) {
  if (
    path.length !== 3 ||
    path[0] !== 'calls' ||
    path[1] !== 'insights' ||
    !insightReports.includes(path[2] as InsightReport)
  )
    throw new HttpError(404, 'NOT_FOUND', 'Unknown call report.');
  const name = path[2] as InsightReport;
  const values: Record<string, unknown> = Object.create(null);
  const schema = insightInput(name);
  for (const [key, value] of query) {
    if (!Object.hasOwn(schema.shape, key) || Object.hasOwn(values, key)) invalid('Unsupported or duplicate parameter.');
    const numeric = key === 'group_offset' || key === 'limit' || key.startsWith('min_') || key.startsWith('max_');
    const flag = name !== 'capabilities' && reports[name].booleans.includes(key);
    values[key] =
      numeric && /^\d+(\.\d+)?$/.test(value)
        ? Number(value)
        : flag && ['true', 'false'].includes(value)
          ? value === 'true'
          : value;
  }
  const parsed = schema.safeParse(values);
  if (!parsed.success) invalid('Check the field types, supported enums, opaque UIDs and page limit (1–25).');
  const input = parsed.data as Record<string, string | number | boolean>;
  const mode = input.mode === 'rows' ? 'rows' : 'summary';
  if ((mode === 'summary' && input.cursor) || (mode === 'rows' && input.group_by))
    invalid('Use cursors only with rows and group_by only with summary.');
  if (input.group_offset !== undefined && !input.group_by) invalid('Use group_offset only with group_by.');
  for (const k of Object.keys(input))
    if (k.startsWith('min_') && input[k] > input['max_' + k.slice(4)]) invalid('Minimum exceeds maximum.');
  if (!!input.date_from !== !!input.date_to) invalid('Pair date_from and date_to.');
  const calendar = new URLSearchParams(query);
  calendar.delete('date_field');
  const dates = resolveDateQuery(calendar, ['created']);
  if (dates.start_at && dates.end_before && Date.parse(dates.end_before) - Date.parse(dates.start_at) > 366 * 86400000)
    invalid('Dated windows may span at most 366 days.');
  return { name, input, mode, dates, query };
}
function invalid(message: string): never {
  throw new HttpError(422, 'INVALID_QUERY', message);
}
export type InsightRequest = ReturnType<typeof validateInsights>;
