"""Synthetic PostgreSQL QA; only the disposable GitHub Actions service container.
No DSN, external DB, Neon token, or production data is accepted.
"""
import copy
import json
import os
from pathlib import Path
import re
import subprocess
from contextlib import contextmanager

ROOT = Path(__file__).resolve().parents[2]
CONTAINER = os.environ.get('QA_POSTGRES_CONTAINER', '')
assert re.fullmatch(r'[0-9a-f]{64}', CONTAINER), 'Expected GitHub Actions PostgreSQL service container ID'
assert os.environ.get('GITHUB_ACTIONS') == 'true', 'CI-only synthetic database harness'
info = json.loads(subprocess.check_output(['docker', 'inspect', CONTAINER], text=True))[0]
assert info['Config']['Image'] == 'postgres:16' and 'POSTGRES_DB=sabapro_atomic_qa' in info['Config']['Env']
assert not info['HostConfig'].get('PortBindings'), 'Database must not publish ports'
assert not any(m['Type'] == 'bind' for m in info['Mounts']), 'No host-mounted data'
CMD = ['docker', 'exec', '-i', CONTAINER, 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-U', 'postgres', '-d', 'sabapro_atomic_qa']

def sql(code, error=None):
    result = subprocess.run(CMD, input=code+'\n', text=True, capture_output=True, timeout=45)
    if error:
        assert result.returncode != 0 and re.search(r'ERROR:\s+'+error+r':', result.stderr), (error, result.stdout, result.stderr)
    else:
        assert result.returncode == 0, (result.stdout, result.stderr)
    return result.stdout.strip()

def quote(v):
    return "'" + v.replace("'", "''") + "'"

def j(v):
    return quote(json.dumps(v, ensure_ascii=False, separators=(',', ':'))) + '::jsonb'

def user(code, sid='qa-a', role='authenticated', rollback=False, error=None):
    assert role in ('authenticated','anonymous')
    return sql(f'BEGIN; SET LOCAL ROLE {role}; SET LOCAL qa.student_id = {quote(sid)};\n{code}\n' + ('ROLLBACK;' if rollback else 'COMMIT;'), error)

def state():
    return sql("SELECT jsonb_build_array((SELECT jsonb_agg(to_jsonb(t) ORDER BY test_id) FROM test t),(SELECT jsonb_agg(to_jsonb(q) ORDER BY question_id) FROM question q),(SELECT jsonb_agg(to_jsonb(a) ORDER BY attempt_id) FROM attempt a),(SELECT jsonb_agg(to_jsonb(a) ORDER BY answer_id) FROM answer a),(SELECT jsonb_agg(to_jsonb(r) ORDER BY student_id, operation_id) FROM sync_proposal.test_operation_receipt r));")

def check(name, condition=True):
    assert condition, name
    print('PASS: '+name, flush=True)

def rejects(name, code, error, sid='qa-a', role='authenticated'):
    before = state()
    user(code, sid, role, error=error)
    check(name, before == state())

AT = '2026-11-30T00:00:00.123456Z'
LATER = '2026-11-30T00:00:01.123456Z'

def graph(t, item='qa-item-a', kind='ESSAY', attempt=True):
    return {'version':1,'tables':{
        'test':[{'test_id':t,'item_id':item,'test_type':kind,'question_count':1,'created_at':AT,'last_taken_at':AT if attempt else None}],
        'question':[{'question_id':t+'-q','test_id':t,'number':1,'question_text':'synthetic Q','model_answer':'synthetic A','explanation':None}],
        'attempt':[{'attempt_id':t+'-a','test_id':t,'attempt_no':1,'taken_at':AT}] if attempt else [],
        'answer':[{'answer_id':t+'-r','attempt_id':t+'-a','question_id':t+'-q','student_answer':'synthetic answer','correct':False if kind=='MEANING_TO_TERM' else None,'answered_at':AT}] if attempt else [],
    }}

def request(op, body, kind='create'):
    return {'version':1,'operationId':f'{op:032x}','kind':kind,'body':body}

def call(req):
    return 'SELECT public.sync_test_operation_v1('+j(req)+');'

def read(sid='qa-a'):
    return json.loads(user('SELECT public.sync_read_snapshot_v1();', sid))['tables']

def base(t, sid='qa-a'):
    d = read(sid)
    ats = [r for r in d['attempt'] if r['test_id']==t]
    qs = [r for r in d['question'] if r['test_id']==t]
    tabs = {'test':[r for r in d['test'] if r['test_id']==t], 'question':qs,'attempt':ats,'answer':[r for r in d['answer'] if r['attempt_id'] in {a['attempt_id'] for a in ats}]}
    return {'version':1,'tables':{k:[{a:b for a,b in r.items() if a!='student_id'} for r in v] for k,v in tabs.items()}}

def desired(b):
    return {'version':1,'tables':{k:[{a:v for a,v in r.items() if a!='updated_at'} for r in rows] for k,rows in b['tables'].items()}}

@contextmanager
def held(code):
    # Separate connection, transaction held until the other session has completed.
    p = subprocess.Popen(CMD, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
    try:
        p.stdin.write('BEGIN; SET LOCAL ROLE authenticated; SET LOCAL qa.student_id = \'qa-a\';\n'+code+"\nSELECT 'READY';\n")
        p.stdin.flush()
        while True:
            line = p.stdout.readline()
            if not line:
                raise RuntimeError('holding session failed: '+p.stderr.read())
            if line.strip()=='READY': break
        yield
    finally:
        if p.poll() is None:
            p.stdin.write('ROLLBACK;\n\\q\n'); p.stdin.flush()
        out, err = p.communicate(timeout=20)
        assert p.returncode==0, (out,err)

# Clean service only, simulated auth.user_id (NOT JWT verification).
assert sql("SELECT current_database() = 'sabapro_atomic_qa' AND to_regclass('public.subject') IS NULL AND to_regnamespace('auth') IS NULL;") == 't'
sql('''CREATE ROLE authenticated NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE anonymous NOLOGIN NOSUPERUSER NOBYPASSRLS;
CREATE SCHEMA auth;
CREATE FUNCTION auth.user_id() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('qa.student_id', true), '') $$;
REVOKE ALL ON FUNCTION auth.user_id() FROM PUBLIC;
GRANT USAGE ON SCHEMA auth TO authenticated, anonymous;
GRANT EXECUTE ON FUNCTION auth.user_id() TO authenticated, anonymous;''')
for file in ['db/schema.sql','db/rls.sql','db/proposals/sync_read_snapshot_v1.sql','db/proposals/sync_create_test_v1.sql','db/proposals/sync_update_test_v1.sql','db/proposals/sync_test_operation_v1.sql']:
    sql((ROOT/file).read_text(encoding='utf-8'))
    check('apply '+file)
sql("INSERT INTO subject(subject_id,student_id,subject_name) VALUES ('qa-sub-a','qa-a','Synthetic A'),('qa-sub-b','qa-b','Synthetic B'); INSERT INTO learning_item(item_id,student_id,subject_id,item_name) VALUES ('qa-item-a','qa-a','qa-sub-a','Synthetic A'),('qa-item-b','qa-b','qa-sub-b','Synthetic B');")
check('all 22 validated foreign keys', sql("SELECT count(*) FROM pg_constraint WHERE contype='f' AND convalidated AND connamespace='public'::regnamespace;")=='22')
check('all 10 snapshot tables; empty account', len(read('qa-empty'))==10 and all(not rows for rows in read('qa-empty').values()))
check('snapshot RLS owner separation', [r['subject_id'] for r in read()['subject']]==['qa-sub-a'] and [r['subject_id'] for r in read('qa-b')['subject']]==['qa-sub-b'])
rejects('anonymous snapshot denied','SELECT public.sync_read_snapshot_v1();','42501',role='anonymous')
rejects('anonymous operation denied',call(request(1,graph('qa-t1'))),'42501',role='anonymous')
rejects('authenticated operation denied before QA grants',call(request(1,graph('qa-t1'))),'42501')
rejects('authenticated receipt direct insert denied before grants',"INSERT INTO sync_proposal.test_operation_receipt(student_id,operation_id,request_hash,operation_kind,test_id) VALUES ('qa-a',repeat('f',32),repeat('f',64),'create','fake');",'42501')
# Test grants are deliberately unsafe. Never deploy them. They enable testing the
# invoker prototype only; test the known privilege gaps before the job ends.
sql('''GRANT USAGE ON SCHEMA sync_proposal TO authenticated;
GRANT SELECT, INSERT ON sync_proposal.test_operation_receipt TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_create_test_v1(jsonb), public.sync_update_test_v1(jsonb,jsonb), public.sync_test_operation_v1(jsonb) TO authenticated;''')
req=request(1,graph('qa-t1'))
receipt=json.loads(user(call(req)))
check('new graph committed', receipt['status']=='created' and len(base('qa-t1')['tables']['answer'])==1)
prev=state()
check('identical retry does not write', json.loads(user(call(req)))==receipt and state()==prev)
changed=copy.deepcopy(req); changed['body']['tables']['question'][0]['question_text']='changed'
rejects('same operation ID different body rejected',call(changed),'22023')
rejects('existing test ID cannot be overwritten',call(request(2,graph('qa-t1'))),'23505')
rejects('other owner parent denied',call(request(3,graph('qa-other','qa-item-b'))),'42501')
check('same operation ID independent for other owner',json.loads(user(call(request(1,graph('qa-b-t','qa-item-b',attempt=False))), 'qa-b'))['testId']=='qa-b-t')
check('cross-owner snapshot excludes other tests',all(r['test_id']!='qa-b-t' for r in read()['test']))
# Force last INSERT failure after root/question/attempt DML by existing answer ID.
bad=graph('qa-late'); bad['tables']['answer'][0]['answer_id']='qa-t1-r'
rejects('last answer insert collision rolls back entire graph',call(request(4,bad)),'23505')
# Inject a receipt constraint failure after all graph INSERTs.
sql("ALTER TABLE sync_proposal.test_operation_receipt ADD CONSTRAINT qa_receipt_failure CHECK (test_id <> 'qa-receipt-fail');")
rejects('receipt failure rolls back graph and receipt',call(request(5,graph('qa-receipt-fail'))),'23514')
sql('ALTER TABLE sync_proposal.test_operation_receipt DROP CONSTRAINT qa_receipt_failure;')
old=base('qa-t1'); new=desired(old); new['tables']['question'][0]['question_text']='edited'; new['tables']['answer'][0]['student_answer']='edited answer'; upd=request(6,{'expected':old,'desired':new},'update')
check('existing update committed',json.loads(user(call(upd)))['status']=='updated' and desired(base('qa-t1'))==new)
rejects('stale complete base denied',call(request(7,{'expected':old,'desired':new},'update')),'40001')
prev=state()
check('old create receipt is historical, no overwrite',json.loads(user(call(req)))==receipt and state()==prev)
old=base('qa-t1'); new=desired(old); new['tables']['attempt'].append({'attempt_id':'qa-t1-a2','test_id':'qa-t1','attempt_no':2,'taken_at':LATER}); new['tables']['answer'].append({'answer_id':'qa-t1-r2','attempt_id':'qa-t1-a2','question_id':'qa-t1-q','student_answer':'new','correct':None,'answered_at':LATER}); new['tables']['test'][0]['last_taken_at']=LATER
check('append full attempt preserves history',json.loads(user(call(request(8,{'expected':old,'desired':new},'update'))))['status']=='updated' and len(base('qa-t1')['tables']['attempt'])==2)
old=base('qa-t1'); new=desired(old); new['tables']['attempt']=[]; new['tables']['answer']=[]; new['tables']['test'][0]['last_taken_at']=None
rejects('history removal denied',call(request(9,{'expected':old,'desired':new},'update')),'22023')
user(call(request(10,graph('qa-scored',kind='MEANING_TO_TERM'))))
old=base('qa-scored'); new=desired(old); new['tables']['answer'][0]['correct']=True
rejects('scored answer mutation denied',call(request(11,{'expected':old,'desired':new},'update')),'22023')
# Real independent sessions: hold an in-flight operation including its receipt.
concurrent=request(12,graph('qa-race'))
with held(call(concurrent)):
    rejects('concurrent identical operation busy',call(concurrent),'55P03')
check('retry succeeds after earlier transaction rollback',json.loads(user(call(concurrent)))['status']=='created')
old=base('qa-t1'); new=desired(old); new['tables']['question'][0]['explanation']='new explanation'
with held("UPDATE public.question SET explanation='uncommitted' WHERE question_id='qa-t1-q';"):
    rejects('concurrent direct DML blocks update',call(request(13,{'expected':old,'desired':new},'update')),'55P03')
# Snapshot across uncommitted writes: all four tables remain invisible until commit.
with held(call(request(14,graph('qa-invisible')))):
    d=read(); check('uncommitted graph invisible to snapshot',all(not any(str(r.get(k,'' )).startswith('qa-invisible') for r in d[t]) for t,k in [('test','test_id'),('question','question_id'),('attempt','attempt_id'),('answer','answer_id')]))
# Expose known release blockers (rollback the demonstrations).
prev=state()
user("INSERT INTO sync_proposal.test_operation_receipt(student_id,operation_id,request_hash,operation_kind,test_id) VALUES ('qa-a',repeat('f',32),repeat('f',64),'create','fake');",rollback=True)
check('KNOWN BLOCKER reproduced: test grant permits forged own receipt',state()==prev)
user('SELECT public.sync_create_test_v1('+j(graph('qa-bypass'))+');',rollback=True)
check('KNOWN BLOCKER reproduced: test grant permits bypass of receipt',state()==prev)
sql('REVOKE SELECT, INSERT ON sync_proposal.test_operation_receipt FROM authenticated; REVOKE USAGE ON SCHEMA sync_proposal FROM authenticated; REVOKE EXECUTE ON FUNCTION public.sync_create_test_v1(jsonb), public.sync_update_test_v1(jsonb,jsonb), public.sync_test_operation_v1(jsonb) FROM authenticated;')
rejects('operation closed after test grants revoked',call(req),'42501')
print('PASS: synthetic PostgreSQL checks; known privilege blockers reproduced. NOT a production release approval.',flush=True)

# 第33弾：従来の危険な試験権限を取り消した後に隔離DB専用の権限境界を適用。
sql((ROOT/'db/proposals/sync_test_permissions_v1.sql').read_text(encoding='utf-8'))
check('secure proposal applied')
check('executor is not a member of client roles or vice versa',sql("SELECT NOT pg_has_role('authenticated','sync_test_executor','MEMBER') AND NOT pg_has_role('anonymous','sync_test_executor','MEMBER') AND NOT pg_has_role('sync_test_executor','authenticated','MEMBER') AND NOT pg_has_role('sync_test_executor','anonymous','MEMBER');")=='t')
check('executor has no login, superuser or bypass RLS',sql("SELECT NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb FROM pg_roles WHERE rolname='sync_test_executor';")=='t')
check('wrapper definer is limited executor, not data owner',sql("SELECT p.prosecdef AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='sync_test_executor') AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.relname IN ('subject','learning_item','test','question','attempt','answer','test_operation_receipt') AND c.relowner=p.proowner) FROM pg_proc p WHERE p.oid='public.sync_test_operation_v1(jsonb)'::regprocedure;")=='t')
check('no schema create for clients or executor',sql("SELECT NOT has_schema_privilege('authenticated','public','CREATE') AND NOT has_schema_privilege('anonymous','public','CREATE') AND NOT has_schema_privilege('sync_test_executor','public','CREATE');")=='t')
rejects('secure anonymous call denied',call(request(101,graph('qa-secure'))),'42501',role='anonymous')
rejects('secure missing identity denied',call(request(101,graph('qa-secure'))),'42501',sid='')
rejects('secure direct receipt insert denied',"INSERT INTO sync_proposal.test_operation_receipt(student_id,operation_id,request_hash,operation_kind,test_id) VALUES ('qa-a',repeat('f',32),repeat('f',64),'create','fake');",'42501')
rejects('secure direct receipt select denied','SELECT * FROM sync_proposal.test_operation_receipt;','42501')
rejects('secure direct create helper denied','SELECT public.sync_create_test_v1('+j(graph('qa-bypass-secure'))+');','42501')
old=base('qa-t1'); new=desired(old)
rejects('secure direct update helper denied','SELECT public.sync_update_test_v1('+j(old)+','+j(new)+');','42501')
for table in ('test','question','attempt','answer'):
    check('secure no direct graph write privileges: '+table,sql("SELECT NOT has_table_privilege('authenticated',"+quote('public.'+table)+",'INSERT,UPDATE,DELETE,TRUNCATE') AND NOT has_any_column_privilege('authenticated',"+quote('public.'+table)+",'INSERT,UPDATE');")=='t')
rejects('secure direct graph update denied',"UPDATE public.question SET explanation='bypass' WHERE question_id='qa-t1-q';",'42501')
rejects('secure direct graph delete denied',"DELETE FROM public.test WHERE test_id='qa-t1';",'42501')
rejects('secure cascade via item delete denied',"DELETE FROM public.learning_item WHERE item_id='qa-item-a';",'42501')
rejects('secure cascade via subject delete denied',"DELETE FROM public.subject WHERE subject_id='qa-sub-a';",'42501')
secured=request(101,graph('qa-secure'))
created=json.loads(user(call(secured)))
check('secure public wrapper commits full graph',created['status']=='created' and len(base('qa-secure')['tables']['answer'])==1)
prev=state()
check('secure replay returns historical receipt without write',json.loads(user(call(secured)))==created and state()==prev)
changed=copy.deepcopy(secured); changed['body']['tables']['question'][0]['question_text']='different'
rejects('secure changed replay denied',call(changed),'22023')
rejects('secure other owner parent denied',call(request(102,graph('qa-secure-other','qa-item-b'))),'42501')
check('secure other owner independent operation ID',json.loads(user(call(request(101,graph('qa-secure-b','qa-item-b'))),'qa-b'))['status']=='created')
check('secure other owner cannot read graph',all(r['test_id']!='qa-secure-b' for r in read()['test']))
old=base('qa-secure'); new=desired(old); new['tables']['question'][0]['explanation']='secure edit'
check('secure update through wrapper',json.loads(user(call(request(103,{'expected':old,'desired':new},'update'))))['status']=='updated' and desired(base('qa-secure'))==new)
rejects('secure stale base denied',call(request(104,{'expected':old,'desired':new},'update')),'40001')
bad=graph('qa-secure-late'); bad['tables']['answer'][0]['answer_id']='qa-secure-r'
rejects('secure final answer collision rolls back graph',call(request(105,bad)),'23505')
sql("ALTER TABLE sync_proposal.test_operation_receipt ADD CONSTRAINT qa_secure_fail CHECK(test_id <> 'qa-secure-fail');")
rejects('secure receipt failure rolls back graph',call(request(106,graph('qa-secure-fail'))),'23514')
sql('ALTER TABLE sync_proposal.test_operation_receipt DROP CONSTRAINT qa_secure_fail;')
concurrent=request(107,graph('qa-secure-race'))
with held(call(concurrent)):
    rejects('secure concurrent identical operation busy',call(concurrent),'55P03')
check('secure retry after rollback succeeds',json.loads(user(call(concurrent)))['status']=='created')
print('PASS: synthetic restricted wrapper checks. Neon auth and production privileges NOT verified.',flush=True)

# 第35g2a弾：追記専用receiptと照会専用RPC。既存の合成DB内だけで検証する。
sql((ROOT/'db/proposals/sync_test_operation_receipt_v1.sql').read_text(encoding='utf-8'))
def lookup(req):
    return 'SELECT public.sync_test_operation_receipt_v1('+j(req)+');'

check('receipt lookup definer has restricted owner',sql("SELECT p.prosecdef AND p.proowner=(SELECT oid FROM pg_roles WHERE rolname='sync_test_executor') FROM pg_proc p WHERE p.oid='public.sync_test_operation_receipt_v1(jsonb)'::regprocedure;")=='t')
check('receipt roles cannot mutate',sql("SELECT NOT has_table_privilege('authenticated','sync_proposal.test_operation_receipt','UPDATE,DELETE,TRUNCATE') AND NOT has_table_privilege('sync_test_executor','sync_proposal.test_operation_receipt','UPDATE,DELETE,TRUNCATE');")=='t')
check('receipt guard enabled always',sql("SELECT tgenabled='A' FROM pg_trigger WHERE tgrelid='sync_proposal.test_operation_receipt'::regclass AND tgname='receipt_append_only_v1';")=='t')
for stmt in ("UPDATE sync_proposal.test_operation_receipt SET committed_at=clock_timestamp();", "DELETE FROM sync_proposal.test_operation_receipt;", "TRUNCATE sync_proposal.test_operation_receipt;"):
    prev=state()
    sql(stmt,error='55000')
    check('receipt mutation rejected: '+stmt.split()[0],state()==prev)
rejects('receipt lookup anonymous denied',lookup(secured),'42501',role='anonymous')
rejects('receipt lookup missing identity denied',lookup(secured),'42501',sid='')
prev=state()
check('receipt lookup original create after later update',json.loads(user(lookup(secured)))==created and state()==prev)
upd=request(103,{'expected':old,'desired':new},'update')
check('receipt lookup update matches historical result',json.loads(user(lookup(upd)))=={'version':1,'operationId':upd['operationId'],'kind':'update','testId':'qa-secure','status':'updated'} and state()==prev)
rejects('receipt lookup rejects changed request',lookup(changed),'22023')
rejects('receipt lookup rejects extra envelope field',lookup({**secured,'studentId':'qa-b'}),'22023')
rejects('receipt lookup rejects invalid operation ID',lookup({**secured,'operationId':'invalid'}),'22023')
# 所有者Bに同一IDが存在しても、Aの要求でBのreceiptを取得できない。
rejects('receipt lookup same ID different owner body denied',lookup(secured),'22023',sid='qa-b')
unique=request(108,graph('qa-receipt-lookup-only'))
prev=state()
check('receipt lookup missing returns JSON null without writes',json.loads(user(lookup(unique))) is None and state()==prev)
with held(call(unique)):
    rejects('receipt lookup in-flight operation busy',lookup(unique),'55P03')
check('receipt lookup after rollback remains absent',json.loads(user(lookup(unique))) is None and state()==prev)
result=json.loads(user(call(unique)))
prev=state()
check('receipt lookup after commit returns matching receipt',json.loads(user(lookup(unique)))==result and state()==prev)
check('receipt lookup other owner without ID returns null',json.loads(user(lookup(unique),'qa-b')) is None and state()==prev)
rejects('receipt lookup isolation must be read committed','SET TRANSACTION ISOLATION LEVEL REPEATABLE READ; '+lookup(unique),'25000')
print('PASS: synthetic append-only receipt and lookup checks. NOT a production release approval.',flush=True)
