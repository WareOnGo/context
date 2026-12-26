# Dashboard audit history in the WareOnGo connector

Two read-only tools for Claude and Ramesh answer “how often?” and “who did what to this warehouse?” from the same filtered events. The scope is the WAG dashboard's `public.audit_logs`. Connector security logs, CRM histories and field-review events have separate sources.

Both tools require a current **Admin or Analyst** account and an explicit `audit:read` grant. See [installation](#installation-and-access) for the database views, credential migrations and client setup.

The connector defaults to audit access off. Set `CONTEXT_AUDIT_ENABLED=true` only after installing the reporting views and updating credential storage. Existing keys and OAuth grants retain their original permissions. A missing audit event cannot establish inactivity. Dashboard logging can fail or trail the underlying action.

## Tool contract

| MCP tool | REST route | Behavior |
| --- | --- | --- |
| `audit_log_summary` | `GET /api/v1/audit/summary` | Compute totals over the full filtered set. Group by activity by default. For further groups pass `next_group_offset` back as `group_offset` with unchanged filters. Each page has up to 100 groups and repeats the same full-set totals for its snapshot. |
| `search_audit_events` | `GET /api/v1/audit/events` | Return the matching timeline, newest first. Default 10, maximum 25. Use `event_id` for an exact lookup. Each event returns up to 128 distinct warehouse IDs. When `next_warehouse_offset` is present, pass it as `warehouse_offset` with that `event_id` until null. Warehouse filters and totals use all links. |

The [shared schema](../src/lib/audit-query.ts) combines filters with AND and rejects duplicate and unknown parameters. For example, a reveal filter selects contact reads and conflicts with an export filter. System actions and supporting requests are included by default.

| Filter | Meaning |
| --- | --- |
| `period` or `date_from` + `date_to` | Default to the last 7 IST calendar dates. Support today, yesterday, this/last week, this/last month and last 30 days. Use up to 31 calendar days per request, ending today or earlier. Resolve inclusive IST dates to a half-open UTC interval against the stored UTC timestamp. Read resolved dates in `query_context` and request time in `meta.generatedAt`. Exact event lookup bypasses the default period. |
| `activity`, `entity`, `action` | Prefer business activities such as `warehouse_detail`, `warehouse_list`, `contact_reveal`, `warehouse_update`, `submission_create`, `submission_approve`, `ppt_creation` and `export`. Preserve the underlying entity and action. Use a fixed mapping and an `other` bucket for unknown combinations. |
| `include_supporting_requests` | Default true. Set false to omit warehouse, submission and note lists, coordinates, filter options and upload URL requests. Echo the exclusion in results. |
| `actor_email`, `actor_kind`, `is_backfill` | Exact case-insensitive work email. Classify work email, system, webhook, anonymous, other and unknown separately. Treat a recorded backfill run ID as positive evidence. Absence of that marker cannot prove manual work. |
| `warehouse_id`, `staged_id`, `event_id` | Positive warehouse integer or exact submission UUID. Search accepts a returned event UUID or opaque legacy ID. Match only typed references, with the link rules below. Keep deleted warehouse history accessible. |
| `target_employee_id` | Restrict to the affected roster record on `verified_number` events. Combine with the acting admin or a permission field such as `analystAccess`. |
| `changed_field`, `change_evidence` | Match exact allowed field paths in `changes[].field`, including nested names such as `warehouseData.powerKva`. Use `diff`, `no_change`, `field_list_only` or `unknown`. Default a changed-field query to nonempty diffs. Unsupported field names return `UNKNOWN_AUDIT_FIELD`. Use `group_by=field` with `change_evidence=diff` to find exact field paths. Legacy mentions stay in their own `field_list_only` bucket unless you explicitly select that evidence. Malformed changes without a usable field remain `unknown`. |
| `reveal_kind` | `edit_prefill` for the exact marker `Opened warehouse record for editing` from `Frontend_Repository/src/utils/revealReason.js`, `other_reason` for other nonblank reasons, `unknown` otherwise. |
| `submission_source`, `auto_approved` | Normalize `SCOUT_FORM` to `SCOUT`. Include `DASHBOARD`, `PARTNER_API` and unknown. Each creation keeps its own source. Later events inherit a source only when recorded creation sources agree. List requests have no submission source. `STAGING_REVIEW` describes approval. The `auto_approved` filter defaults to `APPROVE` decisions. Specify `activity=submission_create` to inspect the original receipt. Group keys distinguish `CREATE true` from `APPROVE true` because the same submission can generate both. Only decisions contribute to `totals.auto_approvals`. |
| `variant`, `outcome`, `reported_by` | Supported variants are `standard`, `detailed`, `v2`, `v3`, `godamwale`, `tci` and `last-mile`. Outcomes were `success`, `failed` and `abandoned`. Reporter was `client` or `server`. Preserve unknowns. |
| `has_search`, `zero_results` | For list requests, use nonblank search presence and recorded result count. Unknown result count cannot match zero. |

Choose `group_by` from `activity`, `day`, `actor`, `actor_kind`, `entity`, `action`, `field`, `change_evidence`, `reveal_kind`, `submission_source`, `auto_approved`, `is_backfill`, `variant`, `outcome` and `reported_by`. An absent group value appears under `unspecified`. A single edit may belong to several field groups.

Set `include_source_coverage=true` on a summary to request unfiltered `source_coverage` with `recorded_events`, `first_date` and `last_date` on the same snapshot. To cover a longer history, split those dates into adjacent windows of at most 31 days. Sum `totals.events` once per window. Distinct counts and percentiles cannot be added across windows. A live log can change between requests.

The filtered totals report `events`, `distinct_warehouses`, `distinct_work_emails` and events without a warehouse link separately. Groups can overlap across fields and warehouses. Groups with `ppt_attempts=0` omit the remaining PPT metrics. The overall totals always include the full breakdown. Compute totals before grouping or pagination. Search rows carry event ID, recorded time, activity, entity/action, permitted actor identity and kind, typed references, link basis and applicable structured facets. Bind the cursor to resolved dates and filters, ordered by `createdAt DESC, id ASC`. Each page reads a fresh snapshot.

**Defer general location and free-text filters.** A city on a list request describes the query. A city on a submission describes a property at submission time. Joining today's inventory introduces a third meaning and can lose deleted records. Search strings and free-text reasons can contain private information. Use a dedicated deal reference if the dashboard adds one.

## PPT creation

Use `activity=ppt_creation` in both tools. The dashboard's Generate PPT button calls the generation endpoint. The backend records the result as `action=EXPORT`, `entity=presentation` after attempting to send the file. Earlier clients posted their own results. There is no separate `CREATE` row for a deck.

- **Classify once.** Match only the PPT variants `standard`, `detailed`, `v2`, `v3`, `godamwale` and `tci`. Classify `last-mile` as an Excel workbook and keep unknown formats separate. The broader `activity=export` filter includes all formats. When grouping by activity, assign each event to one specific category so PPTs contribute once to totals.
- **Assess output.** Report `ppt_attempts`, `ppt_created` (recorded successes excluding previews), `ppt_failed`, `ppt_abandoned`, `ppt_previews` (successful previews) and `ppt_unknown_outcome` per employee, day or template. Count distinct event IDs. Retries and regenerations count separately. Flag empty-ID TCI previews separately from warehouse proposals. Keep `reported_by` visible so client and server reports can be distinguished.
- **Assess timing and coverage.** For successful server reports, show median and 95th-percentile `durationMs` with the number timed. Count distinct requested warehouse IDs across successes and once per event–warehouse pair. An ID in the request alone cannot establish what was rendered on the slides. Search results can include template, outcome, reporter, duration, requested warehouse count and selected image count.
- **Interpret cautiously.** A client can disconnect after the server generates bytes. Exclude them from `ppt_created`. A recorded success cannot establish a saved download, a unique proposal, slide quality or delivery to a customer. Identifying distinct proposals across revisions would require a stable proposal ID.

For employee assessment, use `audit_log_summary(activity="ppt_creation", period="last_30_days", group_by="actor")`. Keep all outcomes for the breakdown. To inspect successful events for one employee, use `search_audit_events` with the same activity and dates, exact `actor_email` and `outcome=success`. Add `warehouse_id` to find requests involving a specific listing.

## Warehouse and actor resolution

**What is an entity ID?** An audit event has its own unique `id`. Its optional `entityId` identifies the object the action concerned. For example, the same number could identify a warehouse on one event and an employee on another. The `entity` column determines how to interpret it. Events can lack `entityId` or refer to objects unrelated to a warehouse. Keep one row per audit event. Use an existence check against distinct warehouse references for filtering.

| Source | Warehouse reference |
| --- | --- |
| Warehouse and contact | Positive numeric `entityId` or `metadata.warehouseId`. If they differ the event matches either ID with `link_basis=conflict`. |
| Visit note | `metadata.warehouseId`. A note's own ID identifies the note. |
| Staged warehouse | Prefer the event's explicit `warehouseId`. Preserve removal and previous IDs as such on reopen. For an unlinked creation, look up approvals by staged UUID across history, even outside the event date filter. Only infer a unique target and label the link as inferred. |
| Presentation | Membership in numeric `metadata.warehouseIds[]`. Count each distinct event–warehouse pair once and retain unlinked exports in overall totals. |
| Auth, employee, settings, files, micro-markets | No warehouse reference by default. Avoid matching numeric employee IDs, arbitrary filenames or words in context. |

**Submission history** can include an approval logged before its creation receipt, repeated approvals or several warehouse targets. Use the recorded event type and the unambiguous link rules above to identify the submitter and warehouse.

**Actor identity** comes from normalized `userEmail`. For anonymous or blank logins only, use the recorded organizational email in login metadata and label that fallback. Never infer an actor from IP, display name, nearby login or the affected employee. Keep system and webhook labels separate. A work email identifies a recorded account, without proving manual action.

## Example requests

| Question | Tool arguments |
| --- | --- |
| How many contact reveals had a reason other than editing? | `audit_log_summary(period="last_30_days", reveal_kind="other_reason")` |
| How often did staff accounts change availability? | `audit_log_summary(activity="warehouse_update", actor_kind="work_email", is_backfill=false, changed_field="availability")` |
| How many approval decisions were automatic? | `audit_log_summary(activity="submission_approve", auto_approved=true)` |
| Who changed rent for a specific warehouse? | `search_audit_events(warehouse_id=1234, changed_field="ratePerSqft")` |
| Which PPT requests included it? | `search_audit_events(warehouse_id=1234, activity="ppt_creation")` |

Use the [review tools](review-pipeline.md) for field flags and verification history. For the last recorded field editor, prefer `WarehouseFieldEdit` revisions when available.

## Installation and access

1. After provisioning `context_engine_runtime`, run `node scripts/migrateAuditReporting.js` in `Backend_Repository` for a dry run. To install, supply `AUDIT_REPORTING_DATABASE_URL` for the source owner through the existing secret workflow and run `node scripts/migrateAuditReporting.js --apply`. This creates the restricted `context_audit_reporting.events` and `context_audit_reporting.coverage` views. The migration checks ownership, reader privileges and isolation from the raw audit table. It makes no business record changes.
2. In Context Engine, run `npm run console:migrate -- --apply` and `npm run mcp:migrate -- --apply` with the migration-owner configuration. These update scope constraints. They leave existing keys and consents unchanged.
3. Set `CONTEXT_AUDIT_ENABLED=true` in Context Engine's server environment and redeploy. The [catalog](../src/lib/tools/catalog.ts) includes both tools on Claude and WhatsApp. Check the console’s **Prompts** tab for any platform overrides. Users must be active and have `adminAccess` or `analystAccess` on the current roster. The connector checks the current role and credential before the query and again on a fresh snapshot before releasing results. A dashboard, reviewer or CRM role alone grants no access.
4. **Claude** connects to `/mcp`. If the employee’s console key lacks `audit:read`, rotate that key before consenting. Reauthorize with `audit:read` and refresh discovery. Register a new client if the previous registration only allows older scopes. For REST users with narrower console keys, rotate the eligible employee’s own key.
5. **Ramesh** uses signed employee requests to `/mcp/ramesh` in direct messages. Include `audit:read` in the matching key’s scopes in both Context Engine’s `CONTEXT_RAMESH_PUBLIC_KEYS_JSON` and the worker’s `CONTEXT_RAMESH_SIGNING_KEY_JSON`. Keep the private key on the worker. Deploy the updated worker and reload both configurations. Ramesh discovers the read tools through MCP and tracks timeline continuations by event ID.
6. After deployment, verify discovery and delivery on both clients for an Admin and an Analyst. Use `audit_log_summary(activity="ppt_creation", period="yesterday")` and compare with the matching timeline. Confirm that a regular employee, a revoked grant and a disabled account cannot read either tool. Use the [reconciliation check](#source-reconciliation) to verify installed view coverage. To suspend both MCP and REST audit access, unset `CONTEXT_AUDIT_ENABLED` and redeploy Context Engine.

The database allowlists columns and field names. Raw metadata, free text, IP addresses, contact details, filenames, client details, search terms, reveal reasons and before/after values stay outside the connector. New categories remain visible as `other` or `unknown` until mapped. The [query implementation](../src/lib/audit-report.ts) reads weekly intervals within a single read-only transaction and merges distinct identities and timing samples before calculating metrics. It fails the request if any interval fails. Each timeline page has its own snapshot. Follow `nextCursor` until null, keeping filters fixed.

## Verification

Run `npm test -- tests/audit-api.test.ts tests/ramesh-auth.test.ts` in Context Engine for the API, Claude MCP and signed authorization checks. Run the PostgreSQL tests only in an isolated local cluster with an empty `context_audit_test` database and a test owner who can create roles. The suite creates and drops a synthetic runtime role, source tables and reporting views. With sibling backend and Ramesh checkouts and local test credentials configured, run

```sh
PGHOST=127.0.0.1 CONTEXT_AUDIT_TEST_DB=context_audit_test AUDIT_RAMESH_ROOT=../baileys-ramesh \
  npm test -- tests/audit-postgres.test.ts
```

The Ramesh test uses signed direct-message calls and the worker’s evidence verifier. It checks that unrelated activity leaves a filtered result stable on replay, while a changed outcome invalidates it. Only request `include_source_coverage` when the full-log count matters. New events legitimately change that count.

The suite compares every synthetic source ID with the paginated timeline. It exercises tied timestamps, legacy edits, missing IDs, unknown categories, repeated warehouse IDs, ambiguous stage links, week and IST boundaries, group pagination, PPT outcomes, redaction, grant checks and revocation through the signed Ramesh client.

### Source reconciliation

After installation, an operator with source read access can repeat the identity check in bounded windows. This example uses November 2026 IST. Replace both date bounds together and repeat for the remaining history. The two counts should agree and both differences should be zero. The comparison uses multiset subtraction to catch repeated IDs. Never grant the runtime account raw table access for this check.

```sql
WITH bounds AS (
  SELECT timestamp '2026-11-01' - interval '330 minutes' AS lo,
         timestamp '2026-12-01' - interval '330 minutes' AS hi
), source_events AS MATERIALIZED (
  SELECT CASE WHEN id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN id ELSE 'legacy_' || md5(id) END AS id, "createdAt" AS recorded_utc
  FROM public.audit_logs, bounds WHERE "createdAt" >= lo AND "createdAt" < hi
), reported AS MATERIALIZED (
  SELECT id, recorded_utc FROM context_audit_reporting.events, bounds
  WHERE recorded_utc >= lo AND recorded_utc < hi
)
SELECT (SELECT count(*) FROM source_events) AS recorded,
       (SELECT count(*) FROM reported) AS projected,
       (SELECT count(*) FROM (TABLE source_events EXCEPT ALL TABLE reported) d) AS missing,
       (SELECT count(*) FROM (TABLE reported EXCEPT ALL TABLE source_events) d) AS extra;
```
