-- Apply as CallOnGo owner after dashboard migration 023 and call-performance.sql.
-- This schema has no triggers, background jobs or access to write dashboard rows.
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='call_insights_reader') THEN
    CREATE ROLE call_insights_reader NOLOGIN NOINHERIT;
  END IF;
  IF EXISTS (SELECT FROM pg_roles r WHERE rolname='call_insights_reader' AND
    (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
     OR EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid))) THEN
    RAISE EXCEPTION 'Expected an isolated reader';
  END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS call_insights;
REVOKE ALL ON SCHEMA call_insights FROM PUBLIC,call_insights_reader;
ALTER ROLE call_insights_reader SET default_transaction_read_only=on;
ALTER ROLE call_insights_reader SET statement_timeout='4s';

-- Persist one random key, never a phone directory. Reapplying preserves identifiers.
-- No reader may select the key or invoke a function which knows it.
CREATE TABLE IF NOT EXISTS call_insights.secret (
  singleton boolean PRIMARY KEY CHECK(singleton), k text NOT NULL
);
INSERT INTO call_insights.secret VALUES(true,gen_random_uuid()::text||gen_random_uuid()::text)
ON CONFLICT DO NOTHING;
DO $migration$ DECLARE ext name;
BEGIN
  SELECT n.nspname INTO STRICT ext FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pgcrypto';
  -- Bind the extension function at installation. On Supabase the extension schema
  -- can be private. A quoted SQL body would resolve it again under reader privileges.
  EXECUTE format($ddl$
    CREATE OR REPLACE FUNCTION call_insights.uid(kind text, identifier text, k text)
    RETURNS uuid LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
      RETURN left(encode(%I.hmac(kind||':'||identifier,k,'sha256'),'hex'),32)::uuid
    $ddl$,ext);
END $migration$;
-- These labels are curated, never derived from free text. Unknowns remain NULL.
CREATE TABLE IF NOT EXISTS call_insights.labels (
  dimension text NOT NULL, spelling text NOT NULL, label text NOT NULL,
  PRIMARY KEY(dimension,spelling)
);
INSERT INTO call_insights.labels
SELECT dimension,lower(label),label FROM (VALUES
 ('region','Andaman and Nicobar Islands|Andhra Pradesh|Arunachal Pradesh|Assam|Bihar|Chandigarh|Chhattisgarh|Dadra and Nagar Haveli and Daman and Diu|Delhi|Goa|Gujarat|Haryana|Himachal Pradesh|Jammu and Kashmir|Jharkhand|Karnataka|Kerala|Ladakh|Lakshadweep|Madhya Pradesh|Maharashtra|Manipur|Meghalaya|Mizoram|Nagaland|Odisha|Puducherry|Punjab|Rajasthan|Sikkim|Tamil Nadu|Telangana|Tripura|Uttar Pradesh|Uttarakhand|West Bengal'),
 ('city','Agra|Ahmedabad|Ajmer|Aligarh|Ambala|Amritsar|Anand|Ankleshwar|Asansol|Aurangabad|Bahadurgarh|Bareilly|Bengaluru|Bhiwadi|Bhiwandi|Bhopal|Bhubaneswar|Bilaspur|Chandigarh|Chennai|Coimbatore|Cuttack|Dehradun|Delhi|Dewas|Dharuhera|Faridabad|Gandhinagar|Ghaziabad|Gorakhpur|Greater Noida|Guntur|Gurugram|Guwahati|Gwalior|Haridwar|Howrah|Hosur|Hubballi|Hyderabad|Indore|Jaipur|Jalandhar|Jammu|Jamshedpur|Jodhpur|Kanpur|Kochi|Kolkata|Kota|Kozhikode|Lucknow|Ludhiana|Madurai|Manesar|Mangaluru|Meerut|Mumbai|Mysuru|Nagpur|Nashik|Navi Mumbai|Noida|Panipat|Patna|Prayagraj|Pune|Raipur|Rajkot|Ranchi|Rewari|Rohtak|Salem|Sanand|Secunderabad|Siliguri|Sonipat|Surat|Thane|Thiruvananthapuram|Tiruchirappalli|Udaipur|Vadodara|Vapi|Varanasi|Vijayawada|Visakhapatnam|Zirakpur'),
 ('property_type','Warehouse|Godown|Industrial|Factory|Land|Industrial Shed|Shed|Cold Storage|Commercial|Industrial Building|PEB|RCC|Plot|Industrial Land|Industrial Warehouse|Storage|Logistics Park'),
 ('listing_status','Available|Unavailable|Vacant|Occupied|Leased|Active|Inactive|For Rent|For Lease|For Sale|Ready to Move|Under Construction')
) d(dimension,labels) CROSS JOIN LATERAL unnest(string_to_array(labels,'|')) v(label)
ON CONFLICT DO NOTHING;
INSERT INTO call_insights.labels VALUES
 ('city','bangalore','Bengaluru'),('city','gurgaon','Gurugram'),('city','new delhi','Delhi'),
 ('city','calcutta','Kolkata'),('city','bombay','Mumbai'),('city','mysore','Mysuru'),
 ('city','cochin','Kochi'),('city','mangalore','Mangaluru'),('city','madras','Chennai')
ON CONFLICT DO NOTHING;
-- Prevent the planner assuming thousands of key rows on a clean install.
ALTER TABLE call_insights.secret ALTER COLUMN k SET STATISTICS 0;
ANALYZE call_insights.secret;
ANALYZE call_insights.labels;
CREATE OR REPLACE FUNCTION call_insights.status(s text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE WHEN s IN ('completed','failed','busy','no-answer','canceled','cancelled','stopped','error',
   'balance-low','call-disconnected','initiated','ringing','in-progress','queued','scheduled','pending',
   'created','creating','sending','sent','scheduling','unknown','reconciling','stubbed','running',
   'paused','scheduled_pending','partially-completed','disconnected','processing','retrying','in_progress',
   'create_failed','schedule_failed','create_unknown','schedule_unknown','rejected','timeout','uncertain','executed') THEN s
   WHEN s IS NOT NULL THEN 'other' END
$$;
-- Resolve a missing execution FK only from a validated full destination. A conflicting FK never matches.
-- Match the AI grid's India destination rule. A shared suffix is insufficient.
CREATE OR REPLACE FUNCTION call_insights.india(number_text text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE WHEN v ~ '^([+]?91|0091|0)?[0-9]{10}$' THEN right(v,10) END
 FROM (SELECT translate(number_text,' ().-','') v) d
$$;
CREATE OR REPLACE VIEW call_insights.phones AS
 SELECT p.phone_id,p.phone_last10,p.first_seen,call_insights.uid('phone',p.phone_id::text,s.k) phone_uid
 FROM public.raw_phone_numbers p CROSS JOIN call_insights.secret s
 WHERE p.phone_last10 ~ '^[0-9]{10}$' AND (CASE WHEN p.phone IS NULL THEN true WHEN p.phone='+91'||p.phone_last10 THEN true ELSE call_insights.india(p.phone)=p.phone_last10 END);
CREATE OR REPLACE VIEW call_insights.matches AS
 SELECT w.phone_last10,count(DISTINCT w.warehouse_id)::int warehouse_count,
   bool_or(r.phone_last10 IS NOT NULL) warehouse_match_needs_review
 FROM public.bolna_warehouse_contacts w LEFT JOIN public.bolna_warehouse_sync_reviews r
 ON r.phone_last10=w.phone_last10 AND r.warehouse_id=w.warehouse_id AND r.resolved_at IS NULL
 GROUP BY w.phone_last10;
CREATE OR REPLACE VIEW call_insights.links AS
 SELECT 'record'::text entity_type,r.master_id entity_id,p.phone_uid,p.phone_last10,r.is_primary,p.phone_id
 FROM public.raw_phones r JOIN call_insights.phones p USING(phone_id)
 UNION ALL
 SELECT 'call',c.id,p.phone_uid,p.phone_last10,true,p.phone_id
 FROM public.bolna_call_logs c JOIN call_insights.phones p ON (c.phone_id IS NULL OR p.phone_id=c.phone_id)
 AND p.phone_last10=call_insights.india(CASE WHEN c.call_type='inbound' THEN c.from_number ELSE c.to_number END);
CREATE OR REPLACE VIEW call_insights.entity_links AS
 SELECT entity_type,entity_id,array_agg(phone_uid ORDER BY is_primary DESC,phone_uid) phone_uids,
  bool_or(m.warehouse_count>0) IS TRUE warehouse_matched,
  bool_or(m.warehouse_match_needs_review) IS TRUE warehouse_match_needs_review
 FROM call_insights.links l LEFT JOIN call_insights.matches m USING(phone_last10)
 GROUP BY entity_type,entity_id;

-- Keep contact filtering and listing output on the same reviewed fields.
CREATE OR REPLACE VIEW call_insights.listing_facts AS
 SELECT r.id,r.ingested_at,city.label city,region.label region,wh.label property_type,ls.label listing_status,
   CASE WHEN r.area_sqft BETWEEN 0 AND 100000000 THEN r.area_sqft END area_sqft,
   r.contact_type IS NOT DISTINCT FROM 'probable broker' probable_broker
 FROM public.raw_records r
 LEFT JOIN call_insights.labels city ON city.dimension='city' AND city.spelling=lower(trim(r.city))
 LEFT JOIN call_insights.labels region ON region.dimension='region' AND region.spelling=lower(trim(r.state))
 LEFT JOIN call_insights.labels wh ON wh.dimension='property_type' AND wh.spelling=lower(trim(r.warehouse_type))
 LEFT JOIN call_insights.labels ls ON ls.dimension='listing_status' AND ls.spelling=lower(trim(r.listing_status));

CREATE OR REPLACE VIEW call_insights.listings WITH (security_barrier=true) AS
 SELECT call_insights.uid('record',r.id::text,s.k) listing_uid,coalesce(l.phone_uids,'{}') phone_uids,
   r.ingested_at,r.city,r.region,r.property_type,r.listing_status,r.area_sqft,r.probable_broker,
   coalesce(l.warehouse_matched,false) warehouse_matched,coalesce(l.warehouse_match_needs_review,false) warehouse_match_needs_review
 FROM call_insights.listing_facts r CROSS JOIN call_insights.secret s
 LEFT JOIN call_insights.entity_links l ON l.entity_type='record' AND l.entity_id=r.id;

CREATE OR REPLACE VIEW call_insights.provider_batches AS
 SELECT bolna_batch_id,(array_agg(id))[1] id,(array_agg(agent_language))[1] lang
 FROM public.call_batches WHERE nullif(trim(bolna_batch_id),'') IS NOT NULL GROUP BY 1 HAVING count(*)=1;

CREATE OR REPLACE VIEW call_insights.call_facts AS
 SELECT c.id,c.batch_id,p.phone_id,c.call_created_at,c.needs_review,CASE WHEN c.total_cost BETWEEN 0 AND 100000000 THEN c.total_cost END cost_cents,
   CASE WHEN c.duration_secs BETWEEN 0 AND 86400 THEN c.duration_secs END duration_seconds,
   call_insights.status(c.status) status,
   CASE WHEN c.status='balance-low' THEN NULL WHEN public.bolna_availability(c.status,c.llm_availability) IN ('Available','Unavailable')
     THEN public.bolna_availability(c.status,c.llm_availability) ELSE 'Unclear' END ai_result,
   p.phone_uid,p.phone_last10,c.agent_id,c.processed_at,c.call_type,c.answered_by_vm,c.enriched,
   CASE WHEN c.inference_version BETWEEN 0 AND 999999 THEN c.inference_version END inference_version,
   c.confidence,c.built_up_area_sqft,c.carpet_area_sqft,c.expected_rent,c.possession,
   coalesce(octet_length(c.transcript)>0,false) has_transcript,nullif(trim(c.recording_url),'') IS NOT NULL has_recording
 FROM public.bolna_call_logs c LEFT JOIN call_insights.phones p ON (c.phone_id IS NULL OR p.phone_id=c.phone_id) AND
   p.phone_last10=call_insights.india(CASE WHEN c.call_type='inbound' THEN c.from_number ELSE c.to_number END);

CREATE OR REPLACE VIEW call_insights.executions WITH (security_barrier=true) AS
 SELECT call_insights.uid('call',c.id::text,s.k) execution_uid,c.phone_uid,
   call_insights.uid('ai_batch',b.id::text,s.k) batch_uid,call_insights.uid('agent',c.agent_id::text,s.k) agent_uid,
   CASE WHEN b.lang IN ('english','hindi') THEN b.lang END AS language,
   c.call_created_at, c.processed_at, CASE WHEN c.call_type IN ('inbound','outbound') THEN c.call_type END direction,
   c.status,c.duration_seconds,c.cost_cents,c.answered_by_vm voicemail,c.ai_result,
   c.enriched, c.needs_review, c.inference_version,
   CASE WHEN lower(c.confidence) IN ('high','medium','low') THEN lower(c.confidence) END confidence,
   CASE WHEN trim(c.built_up_area_sqft) ~ '^[0-9]{1,8}([.][0-9]{1,2})?$' THEN trim(c.built_up_area_sqft)::numeric END built_up_sqft,
   CASE WHEN trim(c.carpet_area_sqft) ~ '^[0-9]{1,8}([.][0-9]{1,2})?$' THEN trim(c.carpet_area_sqft)::numeric END carpet_sqft,
   CASE WHEN trim(c.expected_rent) ~ '^[0-9]{1,8}([.][0-9]{1,2})?$' THEN trim(c.expected_rent)::numeric END rent_value,
   public.bolna_rent_mentioned(c.expected_rent) rent_mentioned,
   nullif(trim(c.possession),'') IS NOT NULL possession_mentioned,
   c.has_transcript,c.has_recording,
   coalesce(m.warehouse_count>0,false) warehouse_matched,coalesce(m.warehouse_match_needs_review,false) warehouse_match_needs_review,
   call_insights.uid('provider_batch',nullif(trim(c.batch_id),''),s.k) provider_batch_uid,
   CASE WHEN nullif(trim(c.batch_id),'') IS NULL THEN 'unbatched' WHEN b.id IS NULL THEN 'unmatched' ELSE 'linked' END batch_link
 FROM call_insights.call_facts c CROSS JOIN call_insights.secret s
 LEFT JOIN call_insights.provider_batches b ON b.bolna_batch_id=c.batch_id
 LEFT JOIN call_insights.matches m ON m.phone_last10=c.phone_last10;

-- One row per observed provider dial, including genuine retries. Missing or
-- conflicting destinations stay execution-scoped. Balance blocks are not dials.
CREATE OR REPLACE VIEW call_insights.dial_facts AS
 WITH candidates AS (
   SELECT a.execution_id,a.provider_call_id,a.agent_id,a.batch_id,a.direction,a.status,a.initiated_at,
     a.duration_seconds,a.conversation_seconds,a.confirmed_conversation,a.provider_updated_at,a.last_observed_at,
     -- The saved execution supplies the full destination when its contact
     -- agrees with the retained dial. Avoid decompressing the complete provider
     -- payload for those rows. The same full-country validation applies below.
     CASE WHEN c.phone_last10=a.phone_last10 AND c.call_type=a.direction
       THEN CASE WHEN c.call_type='inbound' THEN c.from_number ELSE c.to_number END
       ELSE coalesce(nullif(CASE WHEN a.direction='inbound' THEN a.raw#>>'{telephony_data,from_number}'
                  ELSE a.raw#>>'{telephony_data,to_number}' END,''),nullif(a.raw->>'user_number',''),
        CASE WHEN c.call_type='inbound' THEN c.from_number ELSE c.to_number END) END dest,a.phone_last10
   FROM public.bolna_ai_attempts a LEFT JOIN public.bolna_call_logs c ON c.id=a.execution_id
   WHERE a.status IS DISTINCT FROM 'balance-low' AND NOT (c.status IS NOT DISTINCT FROM 'balance-low'
     AND public.bolna_status_rank(a.status)<public.bolna_status_rank('call-disconnected'))
 ), ranked AS (
   SELECT a.*,p.phone_id,coalesce(p.phone_id::text,a.execution_id::text) contact_key
   FROM candidates a LEFT JOIN call_insights.phones p ON p.phone_last10=call_insights.india(a.dest)
     AND (a.phone_last10 IS NULL OR a.phone_last10='' OR a.phone_last10=p.phone_last10)
 ), chosen AS (
   SELECT DISTINCT ON (contact_key,provider_call_id) * FROM ranked
   ORDER BY contact_key,provider_call_id,public.bolna_status_rank(status) DESC,provider_updated_at DESC NULLS LAST,last_observed_at DESC,execution_id
 )
 SELECT execution_id,contact_key,provider_call_id,phone_id,agent_id,batch_id,direction,status,initiated_at,
   CASE WHEN duration_seconds BETWEEN 0 AND 86400 THEN duration_seconds END duration_seconds,
   CASE WHEN conversation_seconds BETWEEN 0 AND 86400 THEN conversation_seconds END conversation_seconds,
   confirmed_conversation FROM chosen;
CREATE OR REPLACE VIEW call_insights.ai_attempts WITH (security_barrier=true) AS
 SELECT call_insights.uid('dial',a.contact_key||':'||a.provider_call_id,s.k) attempt_uid,call_insights.uid('phone',a.phone_id::text,s.k) phone_uid,
   call_insights.uid('call',a.execution_id::text,s.k) execution_uid,
   call_insights.uid('ai_batch',b.id::text,s.k) batch_uid,call_insights.uid('agent',a.agent_id,s.k) agent_uid,
   CASE WHEN a.direction IN ('inbound','outbound') THEN a.direction END direction,
   call_insights.status(a.status) status,a.initiated_at,a.duration_seconds,a.conversation_seconds,
   a.confirmed_conversation connected,
   call_insights.uid('provider_batch',nullif(trim(a.batch_id),''),s.k) provider_batch_uid,
   CASE WHEN nullif(trim(a.batch_id),'') IS NULL THEN 'unbatched' WHEN b.id IS NULL THEN 'unmatched' ELSE 'linked' END batch_link
 FROM call_insights.dial_facts a CROSS JOIN call_insights.secret s LEFT JOIN call_insights.provider_batches b ON b.bolna_batch_id=a.batch_id;

-- Only employee accounts can supply a staff label.
CREATE OR REPLACE VIEW call_insights.staff AS
 SELECT email,active FROM public.bolna_app_users
 WHERE email ~* '^[a-z][a-z0-9._+-]{0,62}@wareongo[.]com$' AND email !~ '[0-9]{7}';
CREATE OR REPLACE VIEW call_insights.assignments WITH (security_barrier=true) AS
 SELECT call_insights.uid('assignment',a.id::text,s.k) assignment_uid,
   call_insights.uid('manual_batch',a.batch_id::text,s.k) batch_uid,
   a.entity_type,call_insights.uid(a.entity_type,a.entity_id::text,s.k) entity_uid,
   coalesce(l.phone_uids,'{}') phone_uids,u.email caller,u.active caller_active,admin.email assigned_by,
   a.assigned_at,a.updated_at,a.completed_at,a.state,a.stage,a.outcome,a.disposition,a.closure_reason,
   a.next_due_at,a.last_attempt_at,(a.state='open' AND a.next_due_at<now()) IS TRUE overdue,
   CASE WHEN a.state='open' THEN greatest(0,floor(extract(epoch FROM now()-a.assigned_at)/86400))::int END open_age_days,
   a.added_to_db staff_marked_added,coalesce(public.bolna_recorded_warehouse(a.wh_id),false) has_reference,
   coalesce(l.warehouse_matched,false) warehouse_matched,coalesce(l.warehouse_match_needs_review,false) warehouse_match_needs_review,
   coalesce(m.attempts,0) manual_attempts,coalesce(m.connected,0) connected_attempts,
   coalesce(m.unanswered_days,0) unanswered_days,coalesce(h.changes,0) changes,
   a.state='done' AND public.bolna_assignment_quality(a.state,a.outcome,a.wh_id,a.remarks,a.disposition,a.closure_reason) IS NOT NULL needs_correction,
   (a.state='open' AND a.disposition=ANY(public.bolna_retry_dispositions()) AND (a.next_due_at IS NULL OR a.next_due_at<=now())) IS TRUE retry_due,
   (a.added_to_db AND public.bolna_recorded_warehouse(a.wh_id)) IS TRUE onboarded,
   a.batch_id IS NULL unbatched,m.first_attempt_at,
   CASE WHEN m.first_attempt_at>=a.assigned_at THEN floor(extract(epoch FROM m.first_attempt_at-a.assigned_at))::bigint END first_attempt_delay_seconds
 FROM public.bolna_assignments a CROSS JOIN call_insights.secret s
 LEFT JOIN call_insights.entity_links l USING(entity_type,entity_id)
 LEFT JOIN call_insights.staff u ON u.email=a.assignee LEFT JOIN call_insights.staff admin ON admin.email=a.assigned_by
 LEFT JOIN (SELECT assignment_id,count(*)::int attempts,min(occurred_at) first_attempt_at,
    count(*) FILTER(WHERE disposition IN ('connected','callback','awaiting_confirmation','leased_out','no_property_for_rent'))::int connected,
    count(DISTINCT (occurred_at AT TIME ZONE 'Asia/Kolkata')::date)
      FILTER(WHERE disposition IN ('no_answer','busy','switched_off','owner_unresponsive'))::int unanswered_days
    FROM public.bolna_effective_manual_attempts GROUP BY 1) m ON m.assignment_id=a.id
 LEFT JOIN (SELECT assignment_id,count(*)::int changes FROM public.bolna_assignment_changes GROUP BY 1) h ON h.assignment_id=a.id;

CREATE OR REPLACE VIEW call_insights.manual_attempts WITH (security_barrier=true) AS
 SELECT call_insights.uid('manual',e.id::text,s.k) attempt_uid,call_insights.uid('assignment',e.assignment_id::text,s.k) assignment_uid,
   call_insights.uid('manual_batch',a.batch_id::text,s.k) batch_uid,
   coalesce(l.phone_uids,'{}') phone_uids,u.email caller,t.email actor,e.occurred_at,e.created_at,
   e.disposition,e.outcome,e.duration_seconds,e.next_due_at,e.corrects_id IS NOT NULL correction,
   e.disposition IN ('connected','callback','awaiting_confirmation','leased_out','no_property_for_rent') connected
 FROM public.bolna_effective_manual_attempts e JOIN public.bolna_assignments a ON a.id=e.assignment_id
 CROSS JOIN call_insights.secret s LEFT JOIN call_insights.entity_links l USING(entity_type,entity_id)
 LEFT JOIN call_insights.staff u ON u.email=e.assignee LEFT JOIN call_insights.staff t ON t.email=e.actor;

CREATE OR REPLACE VIEW call_insights.changes WITH (security_barrier=true) AS
 SELECT call_insights.uid('change',h.id::text,s.k) change_uid,call_insights.uid('assignment',h.assignment_id::text,s.k) assignment_uid,
   h.changed_at,u.email actor,h.before_values='{}'::jsonb creation,
   CASE WHEN h.before_values->>'state' IN ('open','done','dropped') THEN h.before_values->>'state' END previous_state,
   CASE WHEN h.after_values->>'state' IN ('open','done','dropped') THEN h.after_values->>'state' END state,
   CASE WHEN h.before_values->>'stage' IN ('inbound','rnr','awaiting_details','details_collected','rejected','junk','warehouse_created') THEN h.before_values->>'stage' END previous_stage,
   CASE WHEN h.after_values->>'stage' IN ('inbound','rnr','awaiting_details','details_collected','rejected','junk','warehouse_created') THEN h.after_values->>'stage' END stage,
   CASE WHEN h.before_values->>'outcome' IN ('Available','Unavailable','Unclear') THEN h.before_values->>'outcome' END previous_outcome,
   CASE WHEN h.after_values->>'outcome' IN ('Available','Unavailable','Unclear') THEN h.after_values->>'outcome' END outcome,
   CASE WHEN h.before_values->>'added_to_db' IN ('true','false') THEN (h.before_values->>'added_to_db')::boolean END previously_added,
   CASE WHEN h.after_values->>'added_to_db' IN ('true','false') THEN (h.after_values->>'added_to_db')::boolean END staff_marked_added,
   CASE WHEN h.before_values->>'disposition' IN ('connected','no_answer','busy','switched_off','owner_unresponsive','callback',
     'awaiting_confirmation','invalid_number','leased_out','no_property_for_rent') THEN h.before_values->>'disposition' END previous_disposition,
   CASE WHEN h.after_values->>'disposition' IN ('connected','no_answer','busy','switched_off','owner_unresponsive','callback',
     'awaiting_confirmation','invalid_number','leased_out','no_property_for_rent') THEN h.after_values->>'disposition' END disposition,
   coalesce(l.phone_uids,'{}') phone_uids,call_insights.uid('manual_batch',a.batch_id::text,s.k) batch_uid
 FROM public.bolna_assignment_changes h CROSS JOIN call_insights.secret s LEFT JOIN call_insights.staff u ON u.email=h.actor
 LEFT JOIN public.bolna_assignments a ON a.id=h.assignment_id
 LEFT JOIN call_insights.entity_links l ON l.entity_type=a.entity_type AND l.entity_id=a.entity_id;

-- Do not expose personal or unrelated device contacts, even as opaque IDs.
CREATE OR REPLACE VIEW call_insights.device_calls WITH (security_barrier=true) AS
 SELECT call_insights.uid('device',json_build_array(c.account_key,c.source_id)::text,s.k) event_uid,
   p.phone_uid,u.email caller,c.occurred_at,
   CASE WHEN c.duration_seconds BETWEEN 0 AND 86400 THEN c.duration_seconds END duration_seconds,c.call_type,c.call_method,c.call_mode,c.imported_at
 FROM public.callyzer_calls c CROSS JOIN call_insights.secret s
 JOIN call_insights.phones p ON p.phone_last10=call_insights.india(c.client_number)
 JOIN call_insights.staff u ON u.email=c.caller_email;

CREATE OR REPLACE VIEW call_insights.dispatches WITH (security_barrier=true) AS
 SELECT call_insights.uid('dispatch',d.id::text,s.k) dispatch_uid,u.email created_by,d.created_at,d.scheduled_at,
   d.routing_mode,d.total candidates,d.callable,d.excluded_by_cat excluded_by_result,d.held_region,d.skipped_no_number,
   d.already_queued,d.warehouse_exists
 FROM public.bolna_dispatch_requests d CROSS JOIN call_insights.secret s LEFT JOIN call_insights.staff u ON u.email=d.created_by;


CREATE OR REPLACE VIEW call_insights.targets AS
 SELECT i.batch_id, p.phone_uid, call_insights.uid('ai_batch',i.batch_id::text,s.k) batch_uid,
   call_insights.uid('record',CASE WHEN i.record_id ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN lower(i.record_id) END,s.k) listing_uid,
   call_insights.uid('target',i.id::text,s.k) member_uid,
   CASE WHEN i.cat IN ('available','unavailable','unclear','dead') THEN i.cat END prior_category,p.phone_id,i.id item_id
 FROM public.call_batch_items i CROSS JOIN call_insights.secret s
 LEFT JOIN call_insights.phones p ON p.phone_last10=call_insights.india(i.contact_number);

CREATE OR REPLACE VIEW call_insights.ai_members WITH (security_barrier=true) AS
 WITH targets AS (
   SELECT DISTINCT ON (batch_id,coalesce(phone_id,-item_id)) * FROM call_insights.targets
   ORDER BY batch_id,coalesce(phone_id,-item_id),item_id
 ), evidence AS (
   SELECT batch_id,phone_id,count(*)::int attempts,count(*) FILTER(WHERE confirmed_conversation)::int conversations,
     sum(conversation_seconds) conversation_seconds FROM call_insights.dial_facts GROUP BY 1,2
 ), results AS (
   SELECT batch_id,phone_id,(array_agg(id ORDER BY call_created_at DESC NULLS LAST,id DESC))[1] latest_id,
     (array_agg(status ORDER BY call_created_at DESC NULLS LAST,id DESC))[1] status,
     (array_agg(ai_result ORDER BY call_created_at DESC NULLS LAST,id DESC))[1] ai_result,
     count(*)::int executions,sum(cost_cents) cost_cents,sum(duration_seconds) duration_seconds,
     count(cost_cents)::int priced_executions
   FROM call_insights.call_facts GROUP BY 1,2
 ), work AS (
   SELECT l.phone_id,max(a.assigned_at) last_assigned_at,
     (array_agg(a.id ORDER BY a.assigned_at DESC,a.id DESC))[1] assignment_id,
     (array_agg(a.assignee ORDER BY a.assigned_at DESC,a.id DESC))[1] assignee,
     (array_agg(a.outcome ORDER BY a.assigned_at DESC,a.id DESC))[1] last_outcome,
     (array_agg(a.state ORDER BY a.assigned_at DESC,a.id DESC))[1] last_state,
     (array_agg(a.stage ORDER BY a.assigned_at DESC,a.id DESC))[1] last_stage,
     bool_or(a.state='open') has_open_assignment FROM call_insights.links l
   JOIN public.bolna_assignments a USING(entity_type,entity_id) GROUP BY 1
 )
 SELECT t.member_uid,t.batch_uid,t.phone_uid,t.listing_uid,t.prior_category,b.created_at,
   CASE WHEN b.agent_language IN ('english','hindi') THEN b.agent_language END AS language,
   call_insights.uid('call',r.latest_id::text,s.k) execution_uid,r.status,r.ai_result,coalesce(r.executions,0) executions,r.cost_cents,
   coalesce(r.priced_executions,0) priced_executions,r.duration_seconds,
   coalesce(e.attempts,0) attempts,coalesce(e.conversations,0) conversations,e.conversation_seconds,
   coalesce(e.conversations>0,false) connected,coalesce(e.attempts>0,false) attempted,
   coalesce(r.status IN ('failed','error','canceled','stopped','balance-low'),false) failure,
   coalesce(r.status='balance-low',false) blocked,
   coalesce(r.status NOT IN ('completed','failed','busy','no-answer','canceled','stopped','error','balance-low','call-disconnected'),true) pending,
   (w.last_assigned_at>=b.created_at) IS TRUE assigned_since_batch,coalesce(w.has_open_assignment,false) has_open_assignment,
   m.phone_last10 IS NOT NULL warehouse_matched,coalesce(m.warehouse_match_needs_review,false) warehouse_match_needs_review,
   CASE WHEN w.last_assigned_at>=b.created_at THEN w.last_outcome END outcome,
   CASE WHEN w.last_assigned_at>=b.created_at THEN w.last_state END state,
   CASE WHEN w.last_assigned_at>=b.created_at THEN w.last_stage END stage,
   call_insights.uid('provider_batch',nullif(trim(b.bolna_batch_id),''),s.k) provider_batch_uid,
   CASE WHEN w.last_assigned_at>=b.created_at THEN call_insights.uid('assignment',w.assignment_id::text,s.k) END assignment_uid,
   CASE WHEN w.last_assigned_at>=b.created_at THEN w.last_assigned_at END assigned_at,
   CASE WHEN w.last_assigned_at>=b.created_at THEN u.email END caller
 FROM targets t JOIN public.call_batches b ON b.id=t.batch_id
 CROSS JOIN call_insights.secret s
 LEFT JOIN call_insights.provider_batches pb ON pb.id=b.id
 LEFT JOIN results r ON r.batch_id=pb.bolna_batch_id AND r.phone_id=t.phone_id
 LEFT JOIN evidence e ON e.batch_id=pb.bolna_batch_id AND e.phone_id=t.phone_id
 LEFT JOIN work w ON w.phone_id=t.phone_id LEFT JOIN call_insights.staff u ON u.email=w.assignee
 LEFT JOIN call_insights.phones p ON p.phone_id=t.phone_id LEFT JOIN call_insights.matches m ON m.phone_last10=p.phone_last10;

CREATE OR REPLACE VIEW call_insights.manual_members WITH (security_barrier=true) AS
 SELECT call_insights.uid('selection',i.batch_id::text||':'||i.entity_id::text,s.k) member_uid,
   call_insights.uid('manual_batch',i.batch_id::text,s.k) batch_uid,b.created_at,b.entity_type,
   call_insights.uid(b.entity_type,i.entity_id::text,s.k) entity_uid,
   call_insights.uid('assignment',i.assignment_id::text,s.k) assignment_uid,
   ARRAY(SELECT DISTINCT p.phone_uid FROM unnest(i.phones) v JOIN call_insights.phones p ON p.phone_last10=v ORDER BY 1) phone_uids,
   u.email caller,i.disposition allocation,a.state,a.outcome,a.stage,a.next_due_at,
   a.added_to_db staff_marked_added,coalesce(m.manual_attempts,0) manual_attempts,coalesce(m.connected,false) connected,
   (a.state='open' AND a.next_due_at<now()) IS TRUE overdue,
   (a.state='open' AND a.disposition=ANY(public.bolna_retry_dispositions()) AND (a.next_due_at IS NULL OR a.next_due_at<=now())) IS TRUE retry_due,
   a.state='done' AND public.bolna_assignment_quality(a.state,a.outcome,a.wh_id,a.remarks,a.disposition,a.closure_reason) IS NOT NULL needs_correction,
   (a.added_to_db AND public.bolna_recorded_warehouse(a.wh_id)) IS TRUE onboarded,
   coalesce(m.manual_attempts>0,false) attempted,a.disposition,a.closure_reason,a.assigned_at,a.completed_at
 FROM public.bolna_assignment_batch_items i JOIN public.bolna_assignment_batches b ON b.id=i.batch_id
 CROSS JOIN call_insights.secret s LEFT JOIN public.bolna_assignments a ON a.id=i.assignment_id
 LEFT JOIN call_insights.staff u ON u.email=i.assignee
 LEFT JOIN (SELECT assignment_id,count(*)::int manual_attempts,
   bool_or(disposition IN ('connected','callback','awaiting_confirmation','leased_out','no_property_for_rent')) connected
   FROM public.bolna_effective_manual_attempts GROUP BY 1) m ON m.assignment_id=i.assignment_id;

CREATE OR REPLACE VIEW call_insights.batches WITH (security_barrier=true) AS
 SELECT call_insights.uid('ai_batch',b.id::text,s.k) batch_uid,'ai'::text kind,b.created_at,u.email created_by,
   b.scheduled_at,b.completed_at,call_insights.status(b.state) status,
   call_insights.uid('agent',b.agent_id::text,s.k) agent_uid,
   CASE WHEN b.agent_language IN ('english','hindi') THEN b.agent_language END AS language,
   call_insights.uid('dispatch',b.dispatch_request_id::text,s.k) dispatch_uid,
   b.reconciliation_checked_at,call_insights.status(b.reconciliation_provider_state) provider_status,
   b.last_error IS NOT NULL has_error,b.total selected,b.callable,
   NULL::text entity_type,NULL::text distribution,NULL::int caller_count,
   call_insights.uid('provider_batch',nullif(trim(b.bolna_batch_id),''),s.k) provider_batch_uid
 FROM public.call_batches b CROSS JOIN call_insights.secret s LEFT JOIN call_insights.staff u ON u.email=b.created_by
 UNION ALL
 SELECT call_insights.uid('manual_batch',b.id::text,s.k),'manual',b.created_at,u.email,
   NULL,NULL,CASE WHEN x.open THEN 'open' ELSE 'closed' END,NULL,NULL,NULL,NULL,NULL,NULL,
   coalesce(i.n,0),NULL,b.entity_type,b.distribution,cardinality(b.assignees),NULL
 FROM public.bolna_assignment_batches b CROSS JOIN call_insights.secret s LEFT JOIN call_insights.staff u ON u.email=b.created_by
 LEFT JOIN (SELECT batch_id,count(*)::int n FROM public.bolna_assignment_batch_items GROUP BY 1) i ON i.batch_id=b.id
 LEFT JOIN (SELECT batch_id,bool_or(state='open') open FROM public.bolna_assignments GROUP BY 1) x ON x.batch_id=b.id;

-- Aggregate each many-to-many relation independently before linking by contact.
CREATE OR REPLACE VIEW call_insights.contacts WITH (security_barrier=true) AS
 WITH records AS (
   -- The filter projection is only referenced for listing predicates. Preserve
   -- tuples so two different properties cannot jointly satisfy a filter.
   SELECT rp.phone_id,count(*)::int listing_count,bool_or(r.probable_broker) probable_broker,
     jsonb_agg(jsonb_build_object('city',r.city,'region',r.region,'property_type',r.property_type,
       'listing_status',r.listing_status,'area_sqft',r.area_sqft)) listing_filters
   FROM public.raw_phones rp JOIN call_insights.listing_facts r ON r.id=rp.master_id GROUP BY 1
 ), executions AS MATERIALIZED (
   SELECT id,phone_id,cost_cents,call_created_at,needs_review,ai_result,status FROM call_insights.call_facts
 ), calls AS (
   SELECT phone_id,count(*)::int executions,sum(cost_cents) cost_cents,count(cost_cents)::int priced_executions,
     max(call_created_at) last_ai_at,bool_or(needs_review) needs_review,
     (array_agg(ai_result ORDER BY (ai_result IN ('Available','Unavailable')) DESC NULLS LAST,call_created_at DESC NULLS LAST,id)
       FILTER(WHERE status IS DISTINCT FROM 'balance-low'))[1] ai_result
   FROM executions GROUP BY 1
 ), dials AS (
   SELECT phone_id,count(*)::int attempts,count(*) FILTER(WHERE confirmed_conversation)::int conversations
   FROM call_insights.dial_facts GROUP BY 1
 ), devices AS (
   SELECT call_insights.india(c.client_number) phone_last10,count(*)::int device_calls,max(c.occurred_at) last_device_at
   FROM public.callyzer_calls c JOIN call_insights.staff u ON u.email=c.caller_email GROUP BY 1
 ), targets AS (
   SELECT call_insights.india(contact_number) phone_last10,count(DISTINCT batch_id)::int ai_batches
   FROM public.call_batch_items GROUP BY 1
 ), links AS (
   -- The outer phone join already validates the listing links. Reuse the
   -- validated execution destination instead of scanning every call twice.
   SELECT 'record'::text entity_type,master_id entity_id,phone_id FROM public.raw_phones
   UNION ALL
   SELECT 'call',id,phone_id FROM executions WHERE phone_id IS NOT NULL
 ), work AS (
   SELECT l.phone_id,count(*)::int assignments,bool_or(a.state='open') has_open_assignment,
     coalesce(sum(m.n),0)::int manual_attempts,max(a.assigned_at) last_assigned_at,
     (array_agg(a.state ORDER BY a.state='open' DESC,a.assigned_at DESC,a.id DESC))[1] state,
     (array_agg(a.stage ORDER BY a.state='open' DESC,a.assigned_at DESC,a.id DESC))[1] stage,
     (array_agg(u.email ORDER BY a.state='open' DESC,a.assigned_at DESC,a.id DESC))[1] caller,
     (array_agg(a.outcome ORDER BY a.state='open' DESC,a.assigned_at DESC,a.id DESC))[1] outcome,
     min(a.next_due_at) FILTER(WHERE a.state='open') next_due_at
   FROM links l JOIN public.bolna_assignments a USING(entity_type,entity_id)
   LEFT JOIN call_insights.staff u ON u.email=a.assignee
   LEFT JOIN (SELECT assignment_id,count(*) n FROM public.bolna_effective_manual_attempts GROUP BY 1) m ON m.assignment_id=a.id
   GROUP BY 1
 )
 SELECT p.phone_uid,p.first_seen,coalesce(r.listing_count,0) listing_count,coalesce(r.probable_broker,false) probable_broker,
   coalesce(c.executions,0) executions,c.last_ai_at,c.ai_result,coalesce(c.needs_review,false) needs_review,
   c.cost_cents,coalesce(c.priced_executions,0) priced_executions,
   coalesce(d.attempts,0) attempts,coalesce(d.conversations,0) conversations,coalesce(t.ai_batches,0) ai_batches,
   coalesce(w.assignments,0) assignments,w.last_assigned_at,coalesce(w.has_open_assignment,false) has_open_assignment,
   w.state,w.stage,w.caller,w.outcome,coalesce(w.manual_attempts,0) manual_attempts,w.next_due_at,
   (w.next_due_at<now()) IS TRUE overdue,coalesce(m.warehouse_count,0) warehouse_count,
   m.phone_last10 IS NOT NULL warehouse_matched,coalesce(m.warehouse_match_needs_review,false) warehouse_match_needs_review,
   r.phone_id IS NOT NULL AND c.phone_id IS NULL AND d.phone_id IS NULL AND t.phone_last10 IS NULL AND w.phone_id IS NULL
     AND m.phone_last10 IS NULL AND v.phone_last10 IS NULL untouched,
   coalesce(v.device_calls,0) device_calls,v.last_device_at,r.listing_filters
 FROM call_insights.phones p LEFT JOIN records r ON r.phone_id=p.phone_id
 LEFT JOIN devices v ON v.phone_last10=p.phone_last10
 LEFT JOIN calls c ON c.phone_id=p.phone_id LEFT JOIN dials d ON d.phone_id=p.phone_id
 LEFT JOIN targets t ON t.phone_last10=p.phone_last10 LEFT JOIN work w ON w.phone_id=p.phone_id
 LEFT JOIN call_insights.matches m ON m.phone_last10=p.phone_last10;

-- The dashboard funnel uses caller + smallest normalized contact, falling
-- back to the entity if its destination is unknown. Count distinct strike days
-- across tasks without multiplying open work by the number of recorded dials.
CREATE OR REPLACE VIEW call_insights.board WITH (security_barrier=true) AS
 WITH primary_link AS (
   SELECT DISTINCT ON(entity_type,entity_id) entity_type,entity_id,phone_id
   FROM call_insights.links ORDER BY entity_type,entity_id,phone_last10
 ), tasks AS MATERIALIZED (
   SELECT a.id,a.assignee,a.state,a.stage,a.assigned_at,a.updated_at,a.next_due_at,p.phone_id,
     coalesce(p.phone_id::text,a.entity_type||':'||a.entity_id::text) card_key
   FROM public.bolna_assignments a LEFT JOIN primary_link p USING(entity_type,entity_id)
   WHERE a.state <> 'dropped'
 ), cards AS (
   SELECT assignee,card_key,min(phone_id) phone_id,min(assigned_at) first_assigned_at,
     max(updated_at) updated_at,min(next_due_at) FILTER(WHERE state='open') next_due_at,
     count(*)::int tasks,count(*) FILTER(WHERE state='open')::int open_tasks,
     (array_agg(stage ORDER BY state='open' DESC,updated_at DESC,id DESC))[1] stage
   FROM tasks GROUP BY 1,2
 ), activity AS (
   SELECT t.assignee,t.card_key,count(*)::int manual_attempts,
     count(DISTINCT (m.occurred_at AT TIME ZONE 'Asia/Kolkata')::date)
       FILTER(WHERE m.disposition IN ('no_answer','busy','switched_off','owner_unresponsive'))::int unanswered_days
   FROM tasks t JOIN public.bolna_effective_manual_attempts m ON m.assignment_id=t.id GROUP BY 1,2
 )
 SELECT call_insights.uid('card',c.assignee||':'||c.card_key,s.k) card_uid,
   call_insights.uid('phone',c.phone_id::text,s.k) phone_uid,u.email caller,c.stage,c.first_assigned_at,c.updated_at,c.next_due_at,
   c.tasks,c.open_tasks,c.open_tasks=0 closed,coalesce(c.next_due_at<now(),false) overdue,
   coalesce(a.manual_attempts,0) manual_attempts,coalesce(a.unanswered_days,0) unanswered_days,
   coalesce(a.unanswered_days>=5,false) AND c.stage<>'junk' AND c.open_tasks>0 AND coalesce(c.next_due_at<=now(),true) proposed_junk
 FROM cards c CROSS JOIN call_insights.secret s LEFT JOIN call_insights.staff u ON u.email=c.assignee
 LEFT JOIN activity a USING(assignee,card_key);

CREATE OR REPLACE VIEW call_insights.coverage WITH (security_barrier=true) AS
 SELECT manual_attempts,first_audit_at,assignments_without_audit,employee_callers,linked_employee_callers,
   callyzer_accounts,callyzer_last_success_at,callyzer_has_error,warehouse_sync_enabled,warehouse_sync_initialized,
   warehouse_sync_interval_seconds,warehouse_last_success_at,warehouse_last_snapshot_at,warehouse_sync_has_error,
   warehouse_sync_has_more,warehouse_audit_replay_limited,warehouse_pending_reviews
 FROM call_performance.coverage;
REVOKE ALL ON ALL TABLES IN SCHEMA call_insights FROM PUBLIC,call_insights_reader;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA call_insights FROM PUBLIC,call_insights_reader;
DO $$ DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS(SELECT FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA call_insights FROM %I',r);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA call_insights FROM %I',r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA call_insights FROM %I',r);
    END IF;
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA call_insights TO call_insights_reader;
GRANT EXECUTE ON FUNCTION call_insights.uid(text,text,text),call_insights.india(text),call_insights.status(text) TO call_insights_reader;
GRANT SELECT ON call_insights.coverage,call_insights.board,call_insights.listings,call_insights.contacts,call_insights.executions,
  call_insights.ai_attempts,call_insights.assignments,call_insights.manual_attempts,call_insights.changes,
  call_insights.device_calls,call_insights.dispatches,call_insights.batches,call_insights.ai_members,call_insights.manual_members
  TO call_insights_reader;
-- Catch accidental PUBLIC or default table grants, including a reused role.
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname IN ('public','call_performance','call_insights')
    AND (has_any_column_privilege('call_insights_reader',c.oid,'INSERT,UPDATE')
      OR has_table_privilege('call_insights_reader',c.oid,'DELETE,TRUNCATE')
      OR (has_any_column_privilege('call_insights_reader',c.oid,'SELECT') AND
        (n.nspname<>'call_insights' OR c.relname NOT IN ('coverage','listings','contacts','executions','ai_attempts',
          'assignments','board','manual_attempts','changes','device_calls','dispatches','batches','ai_members','manual_members'))))) THEN
    RAISE EXCEPTION 'Unexpected reader privileges. Inspect existing grants before enabling insights.';
  END IF;
END $$;
COMMIT;
