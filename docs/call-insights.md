# Private CallOnGo reports for Claude

## Who can use this connection

An active WAG Analyst or Admin needs a dedicated employee key whose only permission is `calls.insights:read`. Each authenticated read checks the roster and grant before the CallOnGo transaction and again before returning data. Ordinary console keys, earlier grants and the WhatsApp connector keep their existing access. The public REST router does not serve these reports. Claude uses the existing `/mcp` endpoint with the registered Claude callback.

This connection provides pseudonymous operational data. Use it in a Claude conversation where no other connector, attachment or prior context provides identifying information. Other credentials can independently reveal names. UIDs support longitudinal analysis and do not guarantee anonymity.

## Choosing a report

Start with `call_insights_capabilities`. Each entry below is a tool with the prefix `call_insights_`. Use a summary for counts. Use rows for requested examples or exact UID lookups. Results carry a snapshot time, read-only flag, Callyzer and warehouse import coverage, and warnings.

| Report | Unit | Default clock | Useful questions |
| --- | --- | --- | --- |
| `contacts` | Normalized number | First seen | Untouched inventory, repeat targeting, latest conclusive AI verdict, current manual work, warehouse matches |
| `listings` | Listing | Ingested | City, region, type, area, probable broker flag and linked phone UIDs |
| `executions` | Saved AI execution | Call creation | Cost in cents, duration, direction, status, agent, language, verdict, inference, structured measurements and evidence flags |
| `ai_attempts` | Deduplicated provider dial | Initiation | Retries, confirmed conversations and conversation time |
| `assignments` | Assignment episode | Assignment | Caller, stage, disposition, follow-up, age, correction status and recorded outcomes |
| `board` | Caller and contact card | Last update | Funnel stage, open tasks, overdue, distinct unanswered days and junk proposals |
| `changes` | Retained assignment change | Change | Staff actor, before and after state, stage, outcome and Added flag |
| `manual_attempts` | Effective manual log | Occurrence | Connected dispositions, correction flag, self-reported duration and callback evidence |
| `device_calls` | Matched Callyzer event | Occurrence | Staff-linked phone or WhatsApp activity on known numbers |
| `dispatches` | Parent AI dispatch | Creation | Candidates, callable targets, routing and exclusion counts |
| `batches` | AI or manual batch | Creation | Language, schedule, status, creator, distribution, reconciliation and errors |
| `ai_members` | Target in a local AI batch | Batch creation | Attempts, costs, conversations, latest in-batch result and later assignment associations |
| `manual_members` | Original selected entity | Batch creation | Distribution, skips, reassignments, effective attempts and current episode state |

Example tool calls

```json
{"name":"call_insights_contacts","arguments":{"untouched":true,"city":"Bengaluru","min_area_sqft":20000}}
{"name":"call_insights_contacts","arguments":{"ai_result":"Available","warehouse_matched":false,"group_by":"state"}}
{"name":"call_insights_ai_members","arguments":{"language":"hindi","group_by":"batch_uid","limit":5}}
{"name":"call_insights_assignments","arguments":{"retry_due":true,"group_by":"caller"}}
{"name":"call_insights_executions","arguments":{"batch_link":"unmatched","group_by":"provider_batch_uid"}}
{"name":"call_insights_board","arguments":{"group_by":"stage","closed":false}}
{"name":"call_insights_listings","arguments":{"mode":"rows","region":"Karnataka","limit":3}}
```

### Reading results

- Date bounds are paired inclusive IST dates, up to 366 days. Omit both for all retained records. Set `date_field` to select a different clock. The date filter selects rows using that clock. It does not reconstruct past state. Day, Monday-based week and month groups use IST.
- Summary totals cover the full filtered set. Groups are ordered by descending row count. Use `group_offset` with `next_group_offset` for the next groups. Use `mode=rows` with `cursor` set to `nextCursor` for more rows. Keep filters unchanged. Default limit 10, maximum 25. Each page uses its own repeatable-read snapshot. Timestamps include an offset.
- A contact can appear on multiple listings and a listing can have several contacts. `distinct_phones` counts all linked numbers on selected rows. A phone filter selects entire matching entities. Do not add distinct counts across groups. Row arrays show up to 25 UIDs with the full `phone_count`. Use `missing` to count unavailable values.
- In contact summaries, metrics ending in `_links` count associations. For example, one assignment with two linked numbers contributes two `assignment_links` and one assignment episode in the assignments report. `unlinked` counts rows without an eligible number. Use `known_*` to check the denominator for a mean or the coverage of duration data. Missing price and duration totals remain null.
- Local `batch_uid` and `provider_batch_uid` are separate identifiers. Group by the latter to include provider batches missing locally. `batch_link` is `linked` for a unique local match, `unmatched` for an absent or ambiguous match and `unbatched` for no provider batch. AI targets count once per eligible number and local batch. The first item supplies listing and prior category for a repeated target.
- A listing has `listing_uid`. An assignment's `entity_uid` points to that listing for `record`, or to `execution_uid` for `call`. Use `assignment_uid` for changes and manual logs. Keep historical batch selections separate from current links. Use `unbatched=true` for assignments outside manual batches. Change history uses current entity links. `retry_due` includes open retry dispositions without a scheduled date. `overdue` requires a past due date. `first_attempt_delay_seconds` measures elapsed seconds to the first effective manual log by occurrence time. Missing logs or a first log before assignment give no delay. `onboarded` follows the dashboard's staff Added flag with a recorded reference. It does not independently verify onboarding.
- Contact AI status prefers the latest Available or Unavailable result, falling back to the latest non-blocked execution. Batch verdict uses the latest execution within that batch. Balance blocks remain visible in execution and batch diagnostics. Dial counts exclude them and deduplicate provider evidence. A missing attempt is inconclusive.
- Compare costs only after checking `priced_executions`. Divide total priced cents by confirmed conversations or Available contacts only with suitable coverage and a nonzero denominator. Rent is reported only for plain numeric values. No rent period or basis is inferred.
- Contacts prefer the open assignment then the latest episode. Cards use the smallest eligible normalized number or the entity fallback, grouping separately per caller. Cards include finished work in all stages and exclude dropped tasks. Strike days count unanswered dispositions once per IST day.
- `assigned_since_batch` compares the most recent associated assignment time to batch creation. Caller, state, stage, assignment UID and manual outcome describe that episode. An association does not establish a conversion caused by that batch. Warehouse matches use the current imported contact index, include associations pending review, and may reflect other properties.
- `untouched` requires a listing and no linked AI execution, provider dial, AI target, assignment, matched device call or warehouse match. It is a research cohort. It does not establish dial eligibility or the absence of other human activity. Device calls cover only linked employees and known numbers. Check the import timestamp.
- Owner names, phone digits, warehouse identifiers, exact addresses, acquisition sources, source record keys, raw JSON, free text, provider IDs, recording URLs and transcripts are withheld. Location, type and listing status labels come from reviewed mappings. Unrecognized values stay null. Filter with a reviewed label from a grouped listing report. Common city aliases such as Bangalore resolve to their canonical label. Call durations outside 0–86,400 seconds, cost outside 0–100,000,000 cents and inference versions outside 0–999,999 are withheld before aggregation. Staff work emails must match the internal roster and domain. An execution with a missing phone key can link via a validated full Indian destination. Missing and conflicting destinations remain unlinked. UIDs are domain-separated keyed pseudonyms of internal IDs using the private database key. Preserve it across migrations and backups.

## Test locally

Install locked dependencies in Context Engine and a separate CallOnGo checkout at migration 023. With Node 22 and rootless Podman, run the following from Context Engine.

```sh
npm ci
npm run test:call-insights -- /path/to/ai-calling-wareongo --scale
npm run typecheck
npm test
npm run build
```

The focused runner creates a disposable loopback PostgreSQL 17 container, checks OAuth storage twice, runs the older call performance integration tests in a separate database, applies the dashboard migrations, then tests private reports with synthetic records and a real restricted reader. The optional `--scale` flag adds synthetic records for 41,656 numbers, 58,821 listings, 23,210 executions and 8,734 assignments. It checks every grouped report and two filtered contact pages under the normal reader timeout. It stops only its own container. The ordinary test suite skips external and database suites without their explicit test settings.

## Before deployment

Run the two database changes from the release checkout. If merging to main triggers a deploy, complete the OAuth step before merging. New Claude registrations request `calls.insights:read` by default. The previous OAuth constraint rejects those registrations even when the employee plans to use an ordinary key.

### 1. Context Engine OAuth database

Use the existing migration owner's private environment file with `DATABASE_URL` and the verified `PG_SSL_CA`. Check that the target contains the existing `context_mcp_private.oauth_clients` and `oauth_grants` tables. The command can also initialize an empty database. Running without `--apply` only prints a plan.

```sh
npm run mcp:migrate -- --env-file /PRIVATE/operator.env --apply
```

Expect `applied: true`, `verified: true` and four verified tables. The migration updates the scope checks on clients and grants. It preserves registered clients, issued grants and tokens. An issued insights grant must have that single scope. The migration briefly locks OAuth tables. On a lock timeout, wait for active transactions to finish and retry before deploying. No console, prompt or employee key migration is required for this upgrade.

### 2. CallOnGo reporting database

Use the CallOnGo owner connection with verified TLS. Check PostgreSQL 14 or later, dashboard migration 023, pgcrypto and the existing `call_performance.coverage` view. Run the following with the CallOnGo owner connection selected in the PostgreSQL client environment.

```sh
psql --no-psqlrc --set ON_ERROR_STOP=1 --file scripts/sql/call-insights.sql
```

The transaction installs the private `call_insights` schema, reporting views and initially non-login `call_insights_reader` role. It checks reader privileges and preserves the UID key on repeat installation. Dashboard records, existing performance grants and ingestion stay unchanged. No dashboard deployment or data backfill is required.

## Activation

1. Provision the `call_insights_reader` login using the secret manager. Configure `CONTEXT_CALL_INSIGHTS_DATABASE_URL` with the transaction pooler on port 6543 and the existing verified `CONTEXT_CALLS_SSL_CA`. There is no fallback to a general database URL.
2. For each approved Analyst or Admin, run `npm run keys:create -- --email EMPLOYEE_EMAIL --employee-id ROSTER_ID --label UNIQUE_LABEL --scopes calls.insights:read` in a secured operator checkout. This command reads and updates `.env.local`. Start with the deployed registry. Stage the new hashed entry in `CONTEXT_API_KEYS_JSON` for the **new build only**. Older versions reject a registry containing an unknown scope. Preserve all unrelated entries. Deliver the generated credential privately. Plaintext lives in the ignored owner-only key file.
3. Deploy Context Engine. Verify an existing ordinary connection still works. Register a separate Claude connection for the HTTPS `/mcp` URL and use the dedicated key on consent. Existing registrations keep their previous scopes.
4. Confirm discovery shows only the 14 private tools. Run a grouped execution report by provider batch and a filtered contact page. Check timing, coverage and audit operations under `calls/insights/`. Verify that ordinary connections and WhatsApp cannot discover these tools. Test revocation with a pilot grant.

## Rollback

Revoke dedicated grants and remove their registry entries. Disable the reader login and close reader sessions if database access must stop. Keep the reporting schema, its private UID key and the expanded OAuth constraints in place. If reverting the application, restore the previous compatible key registry with it. Clients registered with the new scope may need fresh registration when reconnecting to an older build.
