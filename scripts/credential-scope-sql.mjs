// Credential storage only. Knowledge audiences are independent. An OAuth
// client may request insights, but only a single-purpose employee key grants it.
const standard = [
  'knowledge:read',
  'warehouses:read',
  'crm:read',
  'analytics:read',
  'gis:write',
  'mail:drafts',
  'crm.rfq:write',
  'crm.notes:write',
  'cms:read',
  'cms:write',
  'calls.performance:read',
  'reviews:read',
  'audit:read',
];
function check(scopes) {
  const names = scopes.map((scope) => `'${scope}'`).join(', ');
  const unique = scopes.map((scope) => `CASE WHEN '${scope}' = ANY(scopes) THEN 1 ELSE 0 END`).join('\n    + ');
  return `cardinality(scopes) BETWEEN 1 AND ${scopes.length} AND array_ndims(scopes) = 1 AND array_lower(scopes, 1) = 1
  AND array_position(scopes, NULL) IS NULL AND scopes <@ ARRAY[${names}]::text[]
  AND cardinality(scopes) = (${unique})`;
}
export const CREDENTIAL_SCOPE_CHECK = check([...standard, 'calls.insights:read']);
export const GRANT_SCOPE_CHECK = `${CREDENTIAL_SCOPE_CHECK}
  AND (array_position(scopes, 'calls.insights:read') IS NULL OR cardinality(scopes) = 1)`;
export const CONSOLE_CREDENTIAL_SCOPE_CHECK = `scopes @> ARRAY['knowledge:read']::text[] AND ${check(standard)}`;
