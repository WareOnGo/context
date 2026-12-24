-- Synthetic canaries deliberately appear outside the obvious phone and name fields.
BEGIN;
INSERT INTO bolna_app_users(email,name,role) VALUES
('staff@wareongo.com','Internal caller','employee'),('lead@wareongo.com','Manager','admin');
INSERT INTO raw_phone_numbers(phone_last10,phone)
SELECT '810000000'||i,'+91810000000'||i FROM generate_series(1,4) i;
INSERT INTO raw_records(id,source,source_record_id,owner_name,warehouse_type,address,city,state,area_sqft,listing_status,metadata)
SELECT ('a0000000-0000-4000-8000-00000000000'||i)::uuid,'Godamwale',i::text,'Hidden Owner',
 CASE WHEN i=1 THEN 'Warehouse' ELSE 'Warehouse Now' END,'Plot 17 Private Road',
 CASE WHEN i=1 THEN 'Bangalore' WHEN i=2 THEN 'Plot 17 Private Road' ELSE 'Pune' END,
 CASE WHEN i=1 THEN 'Karnataka' WHEN i=2 THEN 'Hidden Owner' ELSE 'Maharashtra' END,
 10000*i,'Godamwale','{"address":"Plot 17 Private Road"}'
FROM generate_series(1,3) i;
INSERT INTO raw_phones(master_id,phone_id,is_primary)
SELECT ('a0000000-0000-4000-8000-00000000000'||i)::uuid,p.phone_id,true
FROM (VALUES(1,1),(1,2),(2,1),(3,3)) l(i,n) JOIN raw_phone_numbers p ON p.phone_last10='810000000'||n;
INSERT INTO bolna_dispatch_requests(id,created_by,request_hash,routing_mode,scheduled_at,total,callable,excluded_by_cat,held_region,already_queued,skipped_no_number)
VALUES ('b0000000-0000-4000-8000-000000000001','lead@wareongo.com','hidden','auto',now(),3,2,0,0,1,0);
INSERT INTO call_batches(id,created_by,agent_language,scheduled_at,created_at,state,bolna_batch_id,dispatch_request_id,total,callable,filters)
VALUES ('b0000000-0000-4000-8000-000000000002','lead@wareongo.com','english',now(),now()-interval '5 days','completed','private-batch','b0000000-0000-4000-8000-000000000001',2,2,'{"source":"Warehouse Now"}');
INSERT INTO call_batch_items(batch_id,contact_number,record_id,name,area)
SELECT 'b0000000-0000-4000-8000-000000000002','+91810000000'||i,'a0000000-0000-4000-8000-000000000001','Hidden Owner','Plot 17 Private Road' FROM generate_series(1,2) i;
INSERT INTO bolna_call_logs(id,phone_id,call_type,to_number,status,batch_id,call_created_at,llm_availability,
 total_cost,duration_secs,transcript,expected_rent,confidence,recording_url,context_details)
SELECT ('c0000000-0000-4000-8000-00000000000'||i)::uuid,p.phone_id,'outbound',
 CASE WHEN i=4 THEN '+448100000001' ELSE p.phone END,st,CASE WHEN i=4 THEN 'private-batch-orphan' ELSE 'private-batch' END,at_time::timestamptz,result,
 cost,24,'Hidden Owner 8100000001','8100000001','Godamwale','https://hidden.example.test','{"name":"Hidden Owner"}'
FROM (VALUES(1,1,'completed','2026-10-01 18:29:59Z','Available',12.5),(2,1,'no-answer','2026-10-01 18:30:00Z',NULL,1.5),
 (3,2,'balance-low','2026-10-02 12:00:00Z',NULL,NULL),(4,1,'Hidden Owner','2026-10-03 12:00:00Z',NULL,NULL)) l(i,n,st,at_time,result,cost)
 JOIN raw_phone_numbers p ON p.phone_last10='810000000'||n;
-- Valid destination on a legacy execution lacking the optional FK. Toxic numeric fields on the foreign call.
UPDATE bolna_call_logs SET phone_id=NULL WHERE status='no-answer';
UPDATE bolna_call_logs SET total_cost=8100000001,duration_secs=1800000001,inference_version=1800000001 WHERE status='Hidden Owner';
INSERT INTO bolna_ai_attempts(execution_id,provider_call_id,phone_last10,batch_id,direction,status,confirmed_conversation,initiated_at,raw,first_observed_at,last_observed_at)
SELECT c.id,dial,c.phone_last10,c.batch_id,c.call_type,c.status,c.status='completed',c.call_created_at,'{}',now(),now()
FROM bolna_call_logs c CROSS JOIN (VALUES('private-dial'),('private-retry')) v(dial)
WHERE c.status IN ('completed','balance-low') OR c.status='no-answer' AND dial='private-dial';
UPDATE bolna_ai_attempts SET duration_seconds=8100000001,conversation_seconds=8100000001 WHERE provider_call_id='private-retry';
INSERT INTO bolna_assignment_batches(id,intent_key,created_by,entity_type,distribution,assignees,selection,request_hash)
VALUES('d0000000-0000-4000-8000-000000000001',gen_random_uuid(),'lead@wareongo.com','record','single',
 ARRAY['staff@wareongo.com'],'{"source":"Godamwale"}','hidden');
SELECT set_config('bolna.actor','lead@wareongo.com',true);
INSERT INTO bolna_assignments(entity_type,entity_id,assignee,assigned_by,note,batch_id)
VALUES('record','a0000000-0000-4000-8000-000000000001','staff@wareongo.com','lead@wareongo.com',
 'Hidden Owner 8100000001','d0000000-0000-4000-8000-000000000001');
INSERT INTO bolna_assignment_batch_items(batch_id,entity_id,assignment_id,disposition,assignee,phones)
SELECT batch_id,entity_id,id,'assign',assignee,ARRAY['8100000001','8100000002'] FROM bolna_assignments;
INSERT INTO bolna_assignment_batch_items(batch_id,entity_id,disposition,phones)
VALUES('d0000000-0000-4000-8000-000000000001','a0000000-0000-4000-8000-000000000002','excluded_ai',ARRAY['8100000001']);
INSERT INTO bolna_manual_attempts(id,assignment_id,assignee,actor,occurred_at,disposition,notes,request_hash)
SELECT gen_random_uuid(),id,assignee,assignee,now(),'no_answer','Hidden Owner','hidden' FROM bolna_assignments;
INSERT INTO callyzer_calls(account_key,source_id,employee_number,caller_email,client_name,client_number,occurred_at,duration_seconds,call_type,call_mode,call_method)
VALUES('private-account','private-device','8200000001','staff@wareongo.com','Hidden Owner','91-8100000001',now(),1,'Outgoing','Voice','PhoneCall');
INSERT INTO callyzer_sync_state(account_key,last_success_at) VALUES('private-account',now()-interval '2 days');
INSERT INTO bolna_warehouse_imports(name,snapshot_at,source_sha256,summary) VALUES('private',now(),'hidden','{}');
INSERT INTO bolna_warehouse_contacts(phone_last10,warehouse_id,source_fields,import_name) VALUES ('8100000002',7654321,ARRAY['hidden'],'private');
COMMIT;
