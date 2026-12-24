import type { Dataset, Definition } from './call-insights-query';

const averages = new Set([
  'area_sqft',
  'carpet_sqft',
  'built_up_sqft',
  'rent_value',
  'open_age_days',
  'first_attempt_delay_seconds',
]);
// A number can share a listing, assignment and its activity with other numbers.
const contactLinks: Record<string, string> = {
  listing_count: 'listing_links',
  assignments: 'assignment_links',
  manual_attempts: 'manual_attempt_links',
  warehouse_count: 'warehouse_links',
  ai_batches: 'ai_batch_links',
};

// Keep aggregate SQL and the allowlist for both overall and grouped metrics together.
// All identifiers come from the static report definitions.
export function summaryMetrics(name: Dataset, d: Definition) {
  const fields: Record<string, { sql: string; nullable: boolean }> = {};
  const count = (key: string, condition: string) => {
    fields[key] = { sql: 'count(*) FILTER(WHERE ' + condition + ')::int', nullable: false };
  };
  fields.rows = { sql: 'count(*)::int', nullable: false };
  if (d.keys.includes('phone_uid')) {
    fields.distinct_phones = { sql: 'count(DISTINCT phone_uid)::int', nullable: false };
    count('unlinked', 'phone_uid IS NULL');
  }
  if (d.keys.includes('phone_uids')) count('unlinked', 'cardinality(phone_uids)=0');
  for (const field of d.booleans) count(field, field);
  for (const field of d.numbers) {
    if (field === 'inference_version') continue;
    if (averages.has(field)) {
      fields['mean_' + field] = { sql: 'round(avg(' + field + ')::numeric,2)', nullable: true };
      count('known_' + field, field + ' IS NOT NULL');
    } else {
      const key = name === 'contacts' ? (contactLinks[field] ?? field) : field;
      const nullable = ['cost_cents', 'duration_seconds', 'conversation_seconds', 'caller_count', 'callable'].includes(
        field,
      );
      fields[key] = { sql: nullable ? 'sum(' + field + ')' : 'coalesce(sum(' + field + '),0)', nullable };
      if ((field === 'duration_seconds' || field === 'conversation_seconds') && name !== 'ai_members')
        count('known_' + field, field + ' IS NOT NULL');
    }
  }
  if (d.numbers.includes('cost_cents') && !d.numbers.includes('priced_executions'))
    count('priced_executions', 'cost_cents IS NOT NULL');
  for (const key of ['ai_result', 'outcome'])
    if (d.labels.includes(key)) {
      for (const result of ['Available', 'Unavailable', 'Unclear'])
        count(key + '_' + result.toLowerCase(), key + "='" + result + "'");
      count(key + '_missing', key + ' IS NULL');
    }
  if (d.labels.includes('state'))
    for (const value of ['open', 'done', 'dropped']) count(value, "state='" + value + "'");
  if (d.labels.includes('allocation')) count('assigned', 'assignment_uid IS NOT NULL');
  return fields;
}
