import { z } from 'zod';
import { HttpError } from './errors';
import { clockContext, resolveDateQuery } from './query-time';

export const AUDIT_SCOPE = 'audit:read' as const;
// Leave room for the rest of 25 events within Ramesh's 80 KB evidence limit.
export const AUDIT_WAREHOUSE_PAGE_SIZE = 128;
export const AUDIT_GUIDANCE =
  'Recorded dashboard activity only. Dates are inclusive IST calendar days. Missing events cannot prove inactivity. Prefills can be automatic. Work accounts can run scripts. ppt_created counts successful PPT exports including retries, excluding previews and Excel. Count auto_approvals on approval decisions. Field lists alone do not prove a change. Requested warehouse IDs do not confirm slide contents or delivery. Distinct totals and overlapping field groups are not additive.';
const entities = [
  'warehouse',
  'staged_warehouse',
  'contact',
  'visit_note',
  'file',
  'micro_market',
  'verified_number',
  'auth',
  'presentation',
  'app_setting',
  'other',
] as const;
const actions = [
  'CREATE',
  'READ',
  'UPDATE',
  'DELETE',
  'APPROVE',
  'REJECT',
  'REOPEN',
  'EXPORT',
  'LOGIN',
  'LOGOUT',
  'REFRESH',
  'SEARCH',
  'IDENTITY_NORMALIZED',
  'REVIEW_CLEANUP',
  'OTHER',
] as const;
// Keep the advertised activity values and their implied filters together.
// 'other' retains unfamiliar source combinations without guessing their type.
const activityTypes = {
  warehouse_detail: ['warehouse', 'READ'],
  warehouse_list: ['warehouse', 'READ'],
  warehouse_coordinates: ['warehouse', 'READ'],
  warehouse_filters: ['warehouse', 'READ'],
  warehouse_statistics: ['warehouse', 'READ'],
  warehouse_create: ['warehouse', 'CREATE'],
  warehouse_update: ['warehouse', 'UPDATE'],
  warehouse_delete: ['warehouse', 'DELETE'],
  warehouse_search: ['warehouse', 'SEARCH'],
  warehouse_identity_normalized: ['warehouse', 'IDENTITY_NORMALIZED'],
  warehouse_review_cleanup: ['warehouse', 'REVIEW_CLEANUP'],
  contact_reveal: ['contact', 'READ'],
  visit_note_list: ['visit_note', 'READ'],
  visit_note_create: ['visit_note', 'CREATE'],
  visit_note_update: ['visit_note', 'UPDATE'],
  visit_note_delete: ['visit_note', 'DELETE'],
  submission_list: ['staged_warehouse', 'READ'],
  submission_detail: ['staged_warehouse', 'READ'],
  submission_create: ['staged_warehouse', 'CREATE'],
  submission_update: ['staged_warehouse', 'UPDATE'],
  submission_delete: ['staged_warehouse', 'DELETE'],
  submission_approve: ['staged_warehouse', 'APPROVE'],
  submission_reject: ['staged_warehouse', 'REJECT'],
  submission_reopen: ['staged_warehouse', 'REOPEN'],
  submission_identity_normalized: ['staged_warehouse', 'IDENTITY_NORMALIZED'],
  upload_url: ['file', 'CREATE'],
  file_read: ['file', 'READ'],
  file_create: ['file', 'CREATE'],
  file_update: ['file', 'UPDATE'],
  file_delete: ['file', 'DELETE'],
  micro_market_read: ['micro_market', 'READ'],
  micro_market_create: ['micro_market', 'CREATE'],
  micro_market_update: ['micro_market', 'UPDATE'],
  micro_market_delete: ['micro_market', 'DELETE'],
  verified_number_read: ['verified_number', 'READ'],
  verified_number_create: ['verified_number', 'CREATE'],
  verified_number_update: ['verified_number', 'UPDATE'],
  verified_number_delete: ['verified_number', 'DELETE'],
  app_setting_read: ['app_setting', 'READ'],
  app_setting_create: ['app_setting', 'CREATE'],
  app_setting_update: ['app_setting', 'UPDATE'],
  app_setting_delete: ['app_setting', 'DELETE'],
  login: ['auth', 'LOGIN'],
  logout: ['auth', 'LOGOUT'],
  refresh: ['auth', 'REFRESH'],
  ppt_creation: ['presentation', 'EXPORT'],
  xlsx_export: ['presentation', 'EXPORT'],
  other_export: ['presentation', 'EXPORT'],
} as const satisfies Record<string, readonly [(typeof entities)[number], (typeof actions)[number]]>;
const activities = [...(Object.keys(activityTypes) as Array<keyof typeof activityTypes>), 'other'] as const;
export const supporting = [
  'warehouse_list',
  'warehouse_coordinates',
  'warehouse_filters',
  'upload_url',
  'visit_note_list',
  'submission_list',
];
const groups = [
  'activity',
  'day',
  'actor',
  'actor_kind',
  'entity',
  'action',
  'field',
  'change_evidence',
  'reveal_kind',
  'submission_source',
  'auto_approved',
  'is_backfill',
  'variant',
  'outcome',
  'reported_by',
] as const;
const date = z.string().regex(/^[1-9]\d{3}-\d{2}-\d{2}$/);
// JSON Schema patterns do not carry JavaScript's case-insensitive flag.
const uuid = z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/);
const eventId = z.union([uuid, z.string().regex(/^legacy_[0-9a-f]{32}$/)]);
const positive = z.number().int().min(1).max(2147483647);
const workEmail = z.string().regex(/^[a-zA-Z0-9._+-]{1,64}@[Ww][Aa][Rr][Ee][Oo][Nn][Gg][Oo][.][Cc][Oo][Mm]$/);
const actorKind = z.enum(['work_email', 'system', 'webhook', 'anonymous', 'other', 'unknown']);
const evidence = z.enum(['diff', 'no_change', 'field_list_only', 'unknown']);
const fieldName = z.string().regex(/^[A-Za-z][A-Za-z0-9_.]{0,79}$/);
const reveal = z.enum(['edit_prefill', 'other_reason', 'unknown']);
const source = z.enum(['DASHBOARD', 'SCOUT', 'PARTNER_API', 'unknown']);
const variant = z.enum(['standard', 'detailed', 'v2', 'v3', 'godamwale', 'tci', 'last-mile', 'unknown']);
const outcome = z.enum(['success', 'failed', 'abandoned', 'unknown']);
const reporter = z.enum(['client', 'server', 'unknown']);
const filters = {
  period: z
    .enum(['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'last_7_days', 'last_30_days'])
    .describe('Defaults to last_7_days. Use paired IST dates instead for any historical window up to 31 days.')
    .optional(),
  date_from: date.optional(),
  date_to: date.optional(),
  activity: z
    .enum([...activities, 'export'])
    .describe('ppt_creation includes all PPT attempts. export covers PPT and Excel.')
    .optional(),
  entity: z.enum(entities).optional(),
  action: z.enum(actions).optional(),
  actor_email: workEmail
    .describe(
      'Exact work account performing the action. Use target_employee_id for the employee whose roster record changed.'
    )
    .optional(),
  actor_kind: actorKind.optional(),
  warehouse_id: positive.describe('Match direct, requested and unambiguous staged warehouse references.').optional(),
  staged_id: uuid.optional(),
  target_employee_id: positive.optional(),
  is_backfill: z.boolean().describe('Presence of a recorded backfill run ID.').optional(),
  changed_field: fieldName
    .describe(
      'Exact path such as ratePerSqft, negotiated_rent or warehouseData.powerKva. Defaults to diff. Use field_list_only for legacy mentions.'
    )
    .optional(),
  change_evidence: evidence.optional(),
  reveal_kind: reveal.optional(),
  submission_source: source.optional(),
  auto_approved: z
    .boolean()
    .describe(
      'Defaults to APPROVE decisions. With submission_create, match the flag recorded at creation. Do not add the two counts.'
    )
    .optional(),
  variant: variant.optional(),
  outcome: outcome.optional(),
  reported_by: reporter.optional(),
  has_search: z.boolean().optional(),
  zero_results: z.boolean().optional(),
  include_supporting_requests: z
    .boolean()
    .describe('True by default. False hides list, map, filter, upload URL and note-list requests.')
    .optional(),
};
export const auditSummaryInput = z
  .object({
    ...filters,
    group_by: z
      .enum(groups)
      .describe(
        'Default activity. Use change_evidence=diff with field to count actual changes. Use activity=submission_approve with auto_approved to count decisions.'
      )
      .optional(),
    include_source_coverage: z
      .boolean()
      .describe(
        'Also count the entire log before filters and return the first and last IST dates. Omit for routine reports.'
      )
      .optional(),
    group_offset: z
      .number()
      .int()
      .min(0)
      .max(1000000)
      .describe('Continue with next_group_offset and the same filters. Totals repeat on each page.')
      .optional(),
  })
  .strict();
export const auditSearchInput = z
  .object({
    ...filters,
    event_id: eventId.describe('Exact event lookup across all dates unless a window is supplied.').optional(),
    warehouse_offset: z
      .number()
      .int()
      .min(0)
      .max(2147483647 - AUDIT_WAREHOUSE_PAGE_SIZE - 1)
      .describe('With event_id only. Pass next_warehouse_offset to continue the warehouse IDs for that event.')
      .optional(),
    limit: z.number().int().min(1).max(25).optional(),
    cursor: z.string().min(1).max(1024).optional(),
  })
  .strict();

type Input = z.infer<typeof auditSummaryInput> & z.infer<typeof auditSearchInput>;
function invalid(message: string): never {
  throw new HttpError(422, 'INVALID_AUDIT_QUERY', message);
}

// Narrow implied entity/action pairs without overwriting a conflicting explicit filter.
function normalize(input: Input) {
  function requireType(entity?: Input['entity'], action?: Input['action']) {
    if ((entity && input.entity && input.entity !== entity) || (action && input.action && input.action !== action))
      invalid('Incompatible audit activity, entity, action or filters.');
    input.entity ??= entity;
    input.action ??= action;
  }
  const activity = input.activity;
  if (activity === 'export') requireType('presentation', 'EXPORT');
  else if (activity && activity !== 'other') {
    const [entity, action] = activityTypes[activity];
    requireType(entity, action);
  }
  if (input.reveal_kind) requireType('contact', 'READ');
  if (input.staged_id || input.submission_source || input.auto_approved !== undefined) requireType('staged_warehouse');
  // A single submission can have both a CREATE receipt and an APPROVE event.
  if (input.auto_approved !== undefined && !input.action) requireType('staged_warehouse', 'APPROVE');
  if (input.target_employee_id) requireType('verified_number');
  if (input.has_search !== undefined) requireType('warehouse', 'READ');
  if (input.variant || input.outcome || input.reported_by) requireType('presentation', 'EXPORT');
  if (input.variant && activity && ['ppt_creation', 'xlsx_export', 'other_export'].includes(activity)) {
    const expected =
      input.variant === 'last-mile' ? 'xlsx_export' : input.variant === 'unknown' ? 'other_export' : 'ppt_creation';
    if (activity !== expected) invalid('The export template does not match the activity.');
  }
  if (
    input.warehouse_id &&
    input.entity &&
    !['warehouse', 'staged_warehouse', 'visit_note', 'contact', 'presentation'].includes(input.entity)
  )
    invalid('Warehouse links exist on warehouse, staged submission, contact, visit note and presentation events.');
  if (input.actor_email && input.actor_kind && input.actor_kind !== 'work_email')
    invalid('An actor email requires a work account.');
  if (input.changed_field && input.change_evidence && !['diff', 'field_list_only'].includes(input.change_evidence))
    invalid('Select diff or field_list_only for a field.');
  if (input.changed_field) input.change_evidence ??= 'diff';
  if (
    (input.change_evidence && input.action && !['UPDATE', 'IDENTITY_NORMALIZED'].includes(input.action)) ||
    (input.auto_approved !== undefined && input.action && !['CREATE', 'APPROVE'].includes(input.action)) ||
    (input.zero_results !== undefined && input.action && !['READ', 'SEARCH'].includes(input.action)) ||
    (input.zero_results !== undefined &&
      activity &&
      !['warehouse_list', 'warehouse_coordinates', 'warehouse_search', 'submission_list', 'visit_note_list'].includes(
        activity
      )) ||
    (input.has_search !== undefined && activity && activity !== 'warehouse_list') ||
    (input.include_supporting_requests === false &&
      (input.has_search !== undefined || supporting.includes(activity ?? '')))
  )
    invalid('The filters conflict with the selected activity.');
  input.include_supporting_requests ??= true;
  if (input.actor_email) input.actor_email = input.actor_email.toLowerCase();
  if (input.staged_id) input.staged_id = input.staged_id.toLowerCase();
  if (input.event_id) input.event_id = input.event_id.toLowerCase();
  if (input.warehouse_offset !== undefined && (!input.event_id || input.cursor))
    invalid('Use warehouse_offset with an exact event_id and no timeline cursor.');
}

export function validateAuditRequest(path: string[], query: URLSearchParams, now = new Date()) {
  const operation =
    path.join('/') === 'audit/summary' ? 'summary' : path.join('/') === 'audit/events' ? 'events' : null;
  if (!operation) throw new HttpError(404, 'NOT_FOUND', 'Endpoint not found.');
  const schema = operation === 'events' ? auditSearchInput : auditSummaryInput;
  const raw: Record<string, unknown> = Object.create(null);
  for (const [key, value] of query) {
    if (!Object.hasOwn(schema.shape, key) || Object.hasOwn(raw, key))
      invalid('Unsupported or duplicate audit query parameter.');
    if (['limit', 'warehouse_id', 'target_employee_id', 'group_offset', 'warehouse_offset'].includes(key))
      raw[key] = /^\d+$/.test(value) ? Number(value) : NaN;
    else if (
      [
        'include_source_coverage',
        'is_backfill',
        'auto_approved',
        'include_supporting_requests',
        'has_search',
        'zero_results',
      ].includes(key)
    )
      raw[key] = value === 'true' ? true : value === 'false' ? false : null;
    else raw[key] = value;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) invalid('Invalid audit filters. Check IDs, enum values, dates and the 25-event page limit.');
  const input: Input = parsed.data;
  normalize(input);
  if (!!input.date_from !== !!input.date_to || (input.period && input.date_from))
    invalid('Use period or paired date_from and date_to.');
  const window = new URLSearchParams();
  if (input.date_from && input.date_to) {
    window.set('date_from', input.date_from);
    window.set('date_to', input.date_to);
  } else if (input.period || !input.event_id) window.set('period', input.period ?? 'last_7_days');
  const dates = resolveDateQuery(window, ['created'], now);
  if (dates.date_to && dates.period && dates.date_to > dates.local_date) {
    const today = resolveDateQuery(new URLSearchParams({ period: 'today' }), ['created'], now);
    dates.date_to = today.date_to;
    dates.end_before = today.end_before;
  }
  if (
    input.date_to &&
    (input.date_to > clockContext(now).local_date ||
      Date.parse(dates.end_before!) - Date.parse(dates.start_at!) > 31 * 86400000)
  )
    invalid('Use up to 31 inclusive IST dates without future dates. Split longer histories into consecutive windows.');
  return { operation, input, dates, query };
}
export type AuditRequest = ReturnType<typeof validateAuditRequest>;

const count = z.number().int().nonnegative();
const context = {
  source: z.literal('wag_audit_log'),
  read_only: z.literal(true),
  guidance: z.string(),
  query_context: z
    .object({
      timezone: z.literal('Asia/Kolkata'),
      action: z.enum(actions).nullable(),
      change_evidence: evidence.nullable(),
      date_from: date.nullable(),
      date_to: date.nullable(),
      start_at: z.string().nullable(),
      end_before: z.string().nullable(),
      include_supporting_requests: z.boolean(),
    })
    .strict(),
};
const commonMetrics = z.object({
  events: count,
  distinct_warehouses: count,
  events_without_warehouse: count,
  distinct_work_emails: count,
  system_events: count,
  backfill_events: count,
  auto_approvals: count,
  ppt_attempts: count,
});
const metrics = commonMetrics
  .extend({
    ppt_created: count,
    ppt_failed: count,
    ppt_abandoned: count,
    ppt_unknown_outcome: count,
    ppt_client_reported: count,
    ppt_previews: count,
    ppt_timed: count,
    ppt_median_ms: count.nullable(),
    ppt_p95_ms: count.nullable(),
    ppt_distinct_warehouses: count,
    ppt_warehouse_pairs: count,
  })
  .strict();
// The first branch strips the empty PPT breakdown from non-PPT groups.
// Keep totals and every group with a PPT attempt fully specified.
const groupMetrics = z.union([commonMetrics.extend({ ppt_attempts: z.literal(0) }), metrics]);
export const auditSummaryOutput = z
  .object({
    ...context,
    group_by: z.enum(groups),
    totals: metrics,
    source_coverage: z
      .object({ recorded_events: count, first_date: date.nullable(), last_date: date.nullable() })
      .strict()
      .describe('All recorded audit events and available IST dates before filters, on this snapshot.')
      .optional(),
    groups: z.array(z.object({ key: z.string(), metrics: groupMetrics }).strict()).max(100),
    next_group_offset: count.nullable(),
  })
  .strict();
export const auditEvent = z
  .object({
    event_id: eventId,
    occurred_at: z.string(),
    activity: z.enum(activities),
    action: z.enum(actions),
    entity: z.enum(entities),
    actor_kind: actorKind,
    actor_email: workEmail.nullable(),
    actor_source: z.enum(['recorded', 'login_metadata']),
    warehouse_ids: z.array(positive).max(AUDIT_WAREHOUSE_PAGE_SIZE),
    next_warehouse_offset: count.nullable(),
    link_basis: z.enum([
      'entity_id',
      'conflict',
      'removed',
      'previous',
      'metadata',
      'inferred_approval',
      'ambiguous',
      'requested',
      'none',
    ]),
    staged_id: uuid.nullable(),
    target_employee_id: positive.nullable(),
    note_id: positive.nullable(),
    micro_market_id: uuid.nullable(),
    is_backfill: z.boolean(),
    submission_source: source.nullable(),
    auto_approved: z.boolean().nullable(),
    reveal_kind: reveal.nullable(),
    change_evidence: evidence.nullable(),
    field_names: z.array(fieldName),
    variant: variant.nullable(),
    outcome: outcome.nullable(),
    reported_by: reporter.nullable(),
    duration_ms: count.nullable(),
    selected_image_count: count.nullable(),
    requested_warehouse_count: count.nullable(),
    is_preview: z.boolean(),
    has_search: z.boolean().nullable(),
    result_count: count.nullable(),
  })
  .strict();
export const auditSearchOutput = z
  .object({
    ...context,
    items: z.array(auditEvent).max(25),
    nextCursor: z.string().nullable(),
    pagination: z.object({ limit: count, has_more: z.boolean(), snapshot: z.literal(false) }).strict(),
  })
  .strict();
