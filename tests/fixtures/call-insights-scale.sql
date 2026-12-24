-- Synthetic scale sample for the disposable test runner. No dashboard export needed.
BEGIN;
SET LOCAL statement_timeout='60s';
INSERT INTO raw_records(id,source,source_record_id,city,state,area_sqft)
SELECT md5('record'||i)::uuid,'test',i::text,'Bengaluru','Karnataka',20000 FROM generate_series(1,58821) i;
-- Build the batch and assignments before contact links, as in a historical import.
-- This keeps per-insert contact checks small while retaining the dashboard triggers.
SET LOCAL jit=off;
INSERT INTO call_batch_items(batch_id,contact_number,record_id)
SELECT 'b0000000-0000-4000-8000-000000000002','+91'||(9000000000+i),md5('record'||i)::uuid::text FROM generate_series(1,18489) i;
INSERT INTO bolna_assignments(entity_type,entity_id,assignee,assigned_by,batch_id)
SELECT 'record',md5('record'||i)::uuid,'staff@wareongo.com','lead@wareongo.com','d0000000-0000-4000-8000-000000000001'
FROM generate_series(1,8734) i;
INSERT INTO raw_phone_numbers(phone_last10,phone)
SELECT (9000000000+i)::text,'+91'||(9000000000+i) FROM generate_series(1,41656) i;
INSERT INTO raw_phones(master_id,phone_id,is_primary)
SELECT md5('record'||i)::uuid,p.phone_id,true FROM generate_series(1,58821) i
JOIN raw_phone_numbers p ON p.phone_last10=(9000000001+(i-1)%41656)::text;
INSERT INTO bolna_call_logs(id,phone_id,call_type,to_number,status,batch_id,call_created_at,total_cost)
SELECT md5('call'||i)::uuid,p.phone_id,'outbound',p.phone,'completed','private-batch',now(),12.75
FROM generate_series(1,23210) i JOIN raw_phone_numbers p ON p.phone_last10=(9000000000+i)::text;
INSERT INTO bolna_ai_attempts(execution_id,provider_call_id,phone_last10,batch_id,direction,status,confirmed_conversation,initiated_at,raw,first_observed_at,last_observed_at)
SELECT md5('call'||i)::uuid,'private-dial-'||i,(9000000000+i)::text,'private-batch','outbound','completed',true,now(),'{}',now(),now()
FROM generate_series(1,14548) i;
INSERT INTO callyzer_calls(account_key,source_id,employee_number,caller_email,client_number,occurred_at,duration_seconds,call_type,call_mode,call_method)
SELECT 'private-account','private-'||i,'8200000001','staff@wareongo.com','91-'||(9000000000+i),now(),5,'Outgoing','Voice','PhoneCall'
FROM generate_series(1,2100) i;
INSERT INTO bolna_assignment_batch_items(batch_id,entity_id,assignment_id,disposition,assignee,phones)
SELECT a.batch_id,a.entity_id,a.id,'assign',a.assignee,ARRAY[p.phone_last10] FROM bolna_assignments a
JOIN raw_phones rp ON rp.master_id=a.entity_id JOIN raw_phone_numbers p USING(phone_id) WHERE p.phone_last10 LIKE '9%';
COMMIT;
ANALYZE;
