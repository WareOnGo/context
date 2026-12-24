// These descriptions also establish the unit of analysis in discovery.
const tools = {
  capabilities: [
    'Discover private call analytics',
    'Start here for report grains, clocks, coverage and limits. IDs are opaque within this service. No identity lookup, export, edits or dialing.',
  ],
  contacts: [
    'Analyze unique contact numbers',
    'One row per normalized number. Find untouched inventory, repeat targeting, AI-to-manual gaps and warehouse matches. Latest conclusive AI result excludes balance blocks. Manual state selects open then most recently assigned work. Totals ending in _links count associations and can repeat shared work.',
  ],
  listings: [
    'Analyze property listings',
    'One row per listing with all associated phone UIDs. Filter by approved city, region, property type, size or broker flag. Listing count and distinct phone count differ.',
  ],
  executions: [
    'Analyze AI executions',
    'One saved execution including blocks, costs in cents, structured measurements and inference flags. Use provider_batch_uid to include batches without a local batch_uid. Use ai_attempts for provider dials and contacts for latest conclusive results.',
  ],
  ai_attempts: [
    'Analyze AI dials and retries',
    'One retained provider dial per contact and provider call, excluding balance blocks. Genuine retries count separately. Evidence can precede the saved execution.',
  ],
  assignments: [
    'Analyze assignment workload',
    'One assignment episode with stage, open age, first recorded attempt delay, retry_due, outcome and warehouse flags. Use unbatched for legacy work. A call entity means an AI review. Dates select assignment time unless date_field overrides it.',
  ],
  board: [
    'Analyze the caller funnel',
    'One card per caller and normalized contact across non-dropped tasks. Stage follows the most recently updated open task, otherwise the latest finished task. Unanswered days are distinct IST dates.',
  ],
  changes: [
    'Inspect assignment history',
    'One retained structured assignment change. Filter by assignment_uid, current phone_uid link or batch_uid. Missing history cannot establish creation state or the first contact.',
  ],
  manual_attempts: [
    'Analyze logged manual attempts',
    'One effective staff log after corrections. Duration is self-reported. Linked numbers identify the assignment, and do not establish which number was called.',
  ],
  device_calls: [
    'Analyze matched device activity',
    'One imported Callyzer event linked to a staff account and known number. Check coverage. Device events cannot prove assignment attribution, conversation or inactivity.',
  ],
  batches: [
    'Find AI and manual batches',
    'One local batch by creation time, kind, staff, scheduling and lifecycle. Use batch_uid with ai_members or manual_members for conversion and skip metrics. Child language batches share a dispatch_uid.',
  ],
  dispatches: [
    'Analyze dispatch exclusions',
    'One AI dispatch request across languages. Compare candidate, callable, routing, queue, warehouse and prior-result exclusions. Avoid summing the parent again for each child.',
  ],
  ai_members: [
    'Compare AI batch performance',
    'One target per batch and number. Group by batch_uid for costs, confirmed conversations, failures and latest in-batch verdict. Caller, stage and manual outcome describe the latest assignment since batch creation. Warehouse matches are current. Neither proves attribution.',
  ],
  manual_members: [
    'Analyze manual batch selections',
    'One original selected entity per manual batch, including skips and reassignments. Allocation is historical. State and outcome describe the linked episode today.',
  ],
} as const;
export type InsightReport = keyof typeof tools;
export const insightReports = Object.keys(tools) as InsightReport[];
function entry([title, text]: readonly [string, string], discovery: boolean) {
  return {
    title,
    group: 'Private call analytics',
    capability: 'calls',
    platforms: ['claude'],
    loading: 'deferred',
    description:
      text +
      (discovery
        ? ''
        : ' Defaults to summary. Use group_by for comparisons or mode=rows for examples and exact UID lookups. Dates are inclusive IST.'),
    read: { requiredScopes: ['calls.performance:read'], sourceFamily: 'calls' },
  } as const;
}
export const insightCatalog = Object.fromEntries(
  insightReports.map((report) => ['call_insights_' + report, entry(tools[report], report === 'capabilities')]),
) as Record<`call_insights_${InsightReport}`, ReturnType<typeof entry>>;
