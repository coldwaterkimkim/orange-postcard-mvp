"""Run from the checkout with python3 -B -m unittest discover -s supabase/tests."""
from contextlib import contextmanager
import json
from pathlib import Path
import re
import sqlite3
import sys
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
import postcard_cleanup as cleanup
from postcard_pg import Session, Stop, digest_file, isolated_cluster, save_json, table_signature

MIGRATIONS = ROOT / 'supabase/migrations'
RELEASE = sorted(p for p in MIGRATIONS.glob('*.sql') if p.name >= '20261212')


# No existing PG cluster, credentials, checkpoint or queue is ever used.
@contextmanager
def fixture():
    # macOS Unix socket paths are limited to 103 bytes.
    work = ROOT / '.d'
    work.mkdir(mode=0o700)
    try:
        with isolated_cluster(work) as env, TemporaryDirectory(dir=work) as private:
            with Session(env) as db:
                db.query('create role anon; create role authenticated; create role service_role')
                for migration in sorted(p for p in MIGRATIONS.glob('*.sql') if p.name < '20261212'):
                    # Standalone PG has no cron. Keep the functions and triggers, never run a job.
                    db.query(migration.read_text().replace('create extension if not exists pg_cron;', ''))
                db.query("""
                    insert into postcard.settings values ('sms_enabled','0');
                    insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,
                      sendername,senderphone,amount,status,createdat,paymentupdatedat)
                    select 'o'||i,'secret'||i,'request'||i,'가상 엽서','받는 분','000','보낸 분','001',
                      3900,'paid',case when i>12 then 1000 end,
                      case when i in (11,12) then 1900 when i>12 then 2000 end
                      from generate_series(1,20) i;
                    insert into postcard.address_links(orderid,sharetoken)
                      select orderid,'share'||orderid from postcard.orders;
                    insert into postcard.addresses(orderid,postcode,baseaddress,detailaddress)
                      select 'o'||i,'00000','가상 주소','' from generate_series(1,10) i;
                    insert into postcard.gift_messages values ('o1','제목','내용');
                    insert into postcard.postcard_numbers select orderid,'2026-12-10',orderordinal from postcard.orders;
                    insert into postcard.inbox_messages(orderid,type) select orderid,'paid' from postcard.orders;
                    insert into postcard.order_approvals(orderid,approvedat)
                      select 'o'||i,2000 from generate_series(11,20) i;
                    insert into postcard.inquiries(id,requestid,senderphone,sendername,body,createdat,orderid,status)
                      values ('q1','r1','001','보낸 분','문의',1,'o1','answered'),
                             ('q2','r2','001','보낸 분','문의',2,'o11','answered'),
                             ('q3','r3','001','보낸 분','보존',3,'o20','answered');
                    insert into postcard.inquiry_replies select id,'답변',1,'sent' from postcard.inquiries;
                    insert into postcard.inquiry_answer_messages select id,'001',null,1 from postcard.inquiries;
                    insert into postcard.sms_outbox(id,kind,ref,phone,body)
                      values ('a','paid','o11','001','결제'),('b','address','o1','001','주소'),
                             ('c','otp','o1','001','인증'),('d','reply','q1','001','답변'),
                             ('e','paid','o20','001','보존');
                    update postcard.sms_outbox set state='delivered',next_attempt=null,body=null where id='b';
                """)
                # Insert historical SMS before the migration that rejects new mock sends.
                # Exercise the full integrated SQL when present. Only cron scheduling is omitted.
                for migration in RELEASE:
                    db.query(re.sub(r"^select cron\.schedule\(.*?\);$", "", migration.read_text(), flags=re.M))
                if not RELEASE:
                    # Standalone pre-integration checkout: model only the private schema
                    # left behind by steps 02 and 05. Do not simulate public API behavior.
                    db.query("""alter table postcard.orders add column paymentprovider text default 'mock';
                        insert into postcard.settings values ('mock_checkout_enabled','0');
                        alter function public.postcard_request(text,text,text,jsonb,text,text,text)
                            rename to request_before_guest_checkout;
                        alter function public.request_before_guest_checkout(text,text,text,jsonb,text,text,text)
                            set schema postcard""")
                db.query("update postcard.orders set paymentprovider='real' where orderid='o20'")
                if any(m.name.endswith('_payapp_checkout.sql') for m in RELEASE):
                    db.query("""update postcard.orders set paymentprovider='payapp' where orderid='o20';
                        with payment as (
                          insert into postcard.payapp_attempts(orderid,amount,status,mul_no)
                          values ('o20',3900,'paid','987654') returning attempt_id
                        )
                        insert into postcard.payapp_notifications(attempt_id,state,applied)
                            select attempt_id,4,true from payment""")
            path = Path(private) / 'frozen.sqlite'
            source = sqlite3.connect(path)
            source.execute('create table orders(' + ','.join(cleanup.COLUMNS[:-1]) + ')')
            source.execute('create table order_approvals(orderid,id,approvedat)')
            for i in range(1, 17):
                source.execute("insert into orders values(?,?,?,'가상 엽서','받는 분','000','보낸 분','001',"
                               "3900,'paid',null,?,?,null)", (f'o{i}', f'secret{i}', f'request{i}',
                               1000 if i>12 else None, 2000 if i>12 else 1900 if i>10 else None))
                if i>10:
                    source.execute("insert into order_approvals values(?,?,2000)", (f'o{i}', i-10))
            source.commit()
            source.close()
            path.chmod(0o600)
            evidence = {'cutoffMs': 3000, 'sqliteSha256': digest_file(path),
                        'approved': [{'orderId': f'o{i}', 'approvalId': i-10, 'approvedAt': 2000}
                                     for i in range(17, 20)],
                        'imported': [f'o{i}' for i in range(1, 17)]}
            yield env, path, evidence, work
    finally:
        work.rmdir()


def run(env, sql):
    with Session(env) as db:
        db.query(sql)


def signatures(env):
    with Session(env) as db:
        return {t: table_signature(db, t) for t in cleanup.check_scope(db)}


class Cleanup(unittest.TestCase):
    def setUp(self):
        cluster = fixture()
        self.env, self.path, self.evidence, _ = cluster.__enter__()
        self.addCleanup(cluster.__exit__, None, None, None)

    def test_manifest_and_rollback(self):
        env = self.env
        original = signatures(env)
        manifest = cleanup.plan(env, self.evidence, self.path)
        self.assertEqual(signatures(env), original)
        self.assertEqual(manifest['review']['linked']['orders']['rows'], 19)
        self.assertEqual(manifest['review']['linked']['inquiries']['rows'], 2)
        self.assertNotIn('secret', json.dumps(manifest))
        path = self.path.with_name('manifest.json')
        save_json(path, manifest)
        with self.assertRaisesRegex(Stop, 'confirmation'):
            cleanup.apply_reviewed(env, path, 'incorrect', None, None, None)
        # Fail at the final DELETE, after all child rows and inquiry links changed.
        run(env, """create function public.stop_delete() returns trigger language plpgsql as $$
                    begin raise exception 'injected failure'; end $$;
                    create trigger fail_last before delete on postcard.orders
                    for each row execute function public.stop_delete()""")
        with self.assertRaisesRegex(Stop, 'PostgreSQL'):
            cleanup.cleanup(env, manifest)
        self.assertEqual(signatures(env), original)
        run(env, 'drop trigger fail_last on postcard.orders')
        # A trigger that silently suppresses writes must also cause rollback.
        run(env, """create or replace function public.stop_delete() returns trigger language plpgsql as $$
                    begin return null; end $$;
                    create trigger skip_sms before delete on postcard.sms_outbox
                    for each row execute function public.stop_delete()""")
        with self.assertRaisesRegex(Stop, 'verification failed'):
            cleanup.cleanup(env, manifest)
        self.assertEqual(signatures(env), original)
        run(env, 'drop trigger skip_sms on postcard.sms_outbox')
        # New unrelated orders after the review are preserved, never added to the scope.
        run(env, """insert into postcard.orders(orderid,ownertoken,requestid,message,receivername,receiverphone,
                  sendername,senderphone,amount,status) values ('later','t','r','새 주문','r','0','s','1',3900,'paid')""")
        outcome = cleanup.cleanup(env, manifest)
        self.assertEqual(outcome['after']['orders'], 2)
        self.assertEqual(outcome['after']['addresses'], 0)
        self.assertEqual(outcome['after']['gift_messages'], 0)
        self.assertEqual(outcome['after']['address_links'], 1)
        self.assertEqual(outcome['after']['sms_outbox'], 3)
        with Session(env) as db:
            self.assertEqual(db.one('select json_agg(orderid order by orderid) from postcard.orders'), ['later', 'o20'])
            self.assertEqual(db.one('select json_agg(orderid order by id) from postcard.inquiries'), [None, None, 'o20'])
            self.assertEqual(db.one('select json_agg(id order by id) from postcard.sms_outbox'), ['c','d','e'])
        for t in ('inquiry_replies', 'inquiry_answer_messages'):
            self.assertEqual(signatures(env)[t], original[t])
        with self.assertRaises(Stop):
            cleanup.cleanup(env, manifest)

    def test_checkout_api_stays_closed(self):
        if not RELEASE:
            self.skipTest('Requires the integrated checkout migrations')
        with Session(self.env) as db:
            db.query("""insert into postcard.settings values
                     ('bridge_sha256',encode(extensions.digest('fixture','sha256'),'hex'))""")
            for route in ('/api/orders','/api/mock-payment'):
                result = db.one(f"""select public.postcard_request(
                    'fixture','POST','{route}','{{}}','secret1',null,'local')""")
                self.assertEqual(result['__error'], 503)
            self.assertEqual(db.one("select count(*) from postcard.orders"), 20)

    def test_integrated_history_is_preserved(self):
        env = self.env
        original = signatures(env)
        if 'analytics_orders' not in original:
            self.skipTest('Requires the integrated fulfillment, SMS and analytics migrations')
        manifest = cleanup.plan(env, self.evidence, self.path)
        self.assertEqual(manifest['review']['linked']['analytics_orders']['rows'], 19)
        self.assertEqual(manifest['review']['linked']['analytics_inquiries']['rows'], 2)
        for table, insert in [
            ('postal_shipments', "(orderid,shipment_no,trackingnumber,shippedat) values ('o1',1,'1000000000001',1)"),
            ('admin_phone_audit', "(orderid,party,viewedat,actor) values ('o1','sender',1,'test')"),
            ('address_events', "(orderid,revision,kind,at) values ('o1',1,'resume',1)"),
            ('fulfillment_incidents', "(orderid,requestid,kind,reason,followup,at) "
                                      "values ('o1','r','lost','test','test',1)"),
            ('sms_attempts', "values ('a',1,'paid','hash',null,now(),10,'delivered',null,null)"),
            ('sms_attempts', "values ('other',1,'paid','hash','o1',now(),10,'failed',null,null)"),
            ('analytics_outbox', "(event,properties,distinct_id,occurred_ms,production) "
                                 "select 'test',jsonb_build_object('order_key',order_key),distinct_id,1,false "
                                 "from postcard.analytics_orders where orderid='o1'"),
            ('analytics_outbox', "(event,properties,distinct_id,occurred_ms,production) "
                                 "select 'test',jsonb_build_object('share_key',share_key),distinct_id,1,false "
                                 "from postcard.analytics_orders where orderid='o1'")]:
            run(env, f"insert into postcard.{table} {insert}")
            snapshot = signatures(env)
            with self.assertRaisesRegex(Stop, 'Preserve linked history'):
                cleanup.cleanup(env, manifest)
            self.assertEqual(signatures(env), snapshot)
            run(env, f"delete from postcard.{table}")
        run(env, "update postcard.analytics_orders set production=true where orderid='o1'")
        with self.assertRaisesRegex(Stop, 'live order analytics'):
            cleanup.plan(env, self.evidence, self.path)
        run(env, "update postcard.analytics_orders set production=false where orderid='o1'")
        self.assertEqual(signatures(env), original)
        run(env, """insert into postcard.admin_phone_audit(orderid,party,viewedat,actor)
                        values ('o20','receiver',2,'other');
                    insert into postcard.address_events(orderid,revision,kind,at) values ('o20',1,'hold',2);
                    insert into postcard.fulfillment_incidents(orderid,requestid,kind,reason,followup,at)
                        values ('o20','r2','returned','test','test',2);
                    insert into postcard.sms_attempts values ('e',1,'paid','hash','o20',now(),10,'delivered',null,null)""")
        prior = signatures(env)
        outcome = cleanup.cleanup(env, manifest)
        after = signatures(env)
        self.assertEqual(outcome['after']['analytics_orders'], 1)
        self.assertEqual(outcome['after']['analytics_inquiries'], 3)
        self.assertGreater(outcome['after']['analytics_outbox'], 0)
        for table in cleanup.HISTORY + ('analytics_inquiries', 'analytics_outbox'):
            self.assertEqual(after[table], prior[table])

    def test_payapp_ledger_and_shutdown(self):
        env = self.env
        original = signatures(env)
        if 'payapp_attempts' not in original:
            self.skipTest('Requires the PayApp migration')
        manifest = cleanup.plan(env, self.evidence, self.path)
        for t in cleanup.PAYAPP:
            self.assertEqual(original[t]['rows'], 1)
            self.assertEqual(manifest['review']['linked'][t]['rows'], 0)
        for change in ("update postcard.settings set value='1'", "delete from postcard.settings"):
            run(env, change + " where key='payapp_checkout_enabled'")
            with self.assertRaisesRegex(Stop, 'PayApp'):
                cleanup.cleanup(env, manifest)
        run(env, "insert into postcard.settings values ('payapp_checkout_enabled','0')")
        run(env, 'create table postcard.unreviewed(ref uuid references postcard.payapp_attempts)')
        with self.assertRaisesRegex(Stop, 'dependency'):
            cleanup.cleanup(env, manifest)
        run(env, 'drop table postcard.unreviewed')
        run(env, 'alter table postcard.payapp_notifications rename to missing_receipts')
        with self.assertRaisesRegex(Stop, 'Incomplete cleanup schema'):
            cleanup.plan(env, self.evidence, self.path)
        run(env, 'alter table postcard.missing_receipts rename to payapp_notifications')
        run(env, "insert into postcard.payapp_attempts(orderid,amount) values ('o1',3900)")
        snapshot = signatures(env)
        with self.assertRaisesRegex(Stop, 'Preserve linked history in payapp_attempts'):
            cleanup.plan(env, self.evidence, self.path)
        with self.assertRaisesRegex(Stop, 'Preserve linked history in payapp_attempts'):
            cleanup.cleanup(env, manifest)
        self.assertEqual(signatures(env), snapshot)

    def test_evidence_and_drift(self):
        env = self.env
        evidence = self.evidence
        manifest = cleanup.plan(env, evidence, self.path)
        for bad in [dict(evidence, imported=['o1', 'o1']), dict(evidence, imported=['o17']),
                    dict(evidence, cutoffMs=cleanup.LAST_MS+1), dict(evidence, sqliteSha256='a'*64),
                    dict(evidence, approved=[{'orderId':'o17','approvalId':2,'approvedAt':2000}]),
                    dict(evidence, imported=['o1'], approved=[{'orderId':'o16','approvalId':6,'approvedAt':2000}]),
                    dict(evidence, approved=[{'orderId':'o20','approvalId':10,'approvedAt':2000}])]:
            with self.assertRaises(Stop):
                cleanup.plan(env, bad, self.path)
        for table, changed, restored, where in [
            ('order_approvals', "approvedat=2001", "approvedat=2000", "orderid='o11'"),
            ('order_approvals', "id=100", "id=1", "orderid='o11'"),
            ('orders', "message='변경'", "message='가상 엽서'", "orderid='o1'"),
            ('addresses', "detailaddress='변경'", "detailaddress=''", "orderid='o1'"),
            ('inquiry_replies', "body='변경'", "body='답변'", "inquiryid='q1'"),
            ('sms_outbox', "body='변경'", "body='답변'", "id='d'"),
            ('sms_outbox', "lease_until=now()", "lease_until=null", "id='a'"),
            ('sms_outbox', "provider_status='4000'", "provider_status=null", "id='a'"),
            ('settings', "value='1'", "value='0'", "key='mock_checkout_enabled'"),
            ('settings', "value='1'", "value='0'", "key='sms_enabled'")]:
            run(env, f'update postcard.{table} set {changed} where {where}')
            with self.assertRaises(Stop):
                cleanup.cleanup(env, manifest)
            run(env, f'update postcard.{table} set {restored} where {where}')
        run(env, 'alter function postcard.request_before_guest_checkout(text,text,text,jsonb,text,text,text) rename to missing_guard')
        with self.assertRaisesRegex(Stop, 'guest checkout guard'):
            cleanup.cleanup(env, manifest)
        run(env, 'alter function postcard.missing_guard(text,text,text,jsonb,text,text,text) rename to request_before_guest_checkout')
        run(env, 'create table postcard.extra(ref text references postcard.orders on delete cascade)')
        with self.assertRaisesRegex(Stop, 'dependency'):
            cleanup.cleanup(env, manifest)
        run(env, 'drop table postcard.extra')
        self.assertEqual(cleanup.plan(env, evidence, self.path)['review'], manifest['review'])
        run(env, "update postcard.sms_outbox set state='unknown' where id='a'")
        with self.assertRaisesRegex(Stop, 'Unresolved'):
            cleanup.cleanup(env, manifest)


if __name__ == '__main__':
    unittest.main()
