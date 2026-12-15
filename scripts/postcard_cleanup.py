"""One-off, manifest-bound cleanup of the December 2026 mock cohort. See docs/backup.md."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
from datetime import datetime

from postcard_pg import (Session, Stop, connection, digest_file, private, require, save_json,
                         table_signature, target)

# The reviewed snapshot ends here. Never sweep newer mock orders by status or count.
LAST_MS = int(datetime.fromisoformat('2026-12-12T14:59:59.999+09:00').timestamp() * 1000)
ORDER_TABLES = ('addresses', 'gift_messages', 'address_links', 'postcard_numbers',
                'inbox_messages', 'order_approvals', 'orders')
PRESERVE = ('inquiries', 'inquiry_replies', 'inquiry_answer_messages')
TABLES = ORDER_TABLES + PRESERVE + ('sms_outbox',)
HISTORY = ('admin_phone_audit', 'address_events', 'fulfillment_incidents', 'postal_shipments', 'sms_attempts')
PAYAPP = ('payapp_attempts', 'payapp_notifications')
ANALYTICS = ('analytics_orders', 'analytics_inquiries', 'analytics_outbox')
SMS = "kind in ('paid','address','shipped','reminder24','reminder72')"
# Exactly the old import's orders columns, including SQLite rowid -> orderordinal.
COLUMNS = ('orderid', 'ownertoken', 'requestid', 'message', 'receivername', 'receiverphone',
           'sendername', 'senderphone', 'amount', 'status', 'dueat', 'createdat',
           'paymentupdatedat', 'recordedpaidat', 'orderordinal')


def validate(evidence):
    require(set(evidence) == {'cutoffMs', 'approved', 'imported', 'sqliteSha256'} and
            type(evidence['cutoffMs']) is int and 0 < evidence['cutoffMs'] <= LAST_MS and
            type(evidence['approved']) is list and type(evidence['imported']) is list,
            "Invalid evidence or snapshot cutoff.")
    ids = list(evidence['imported'])
    for item in evidence['approved']:
        require(set(item) == {'orderId', 'approvalId', 'approvedAt'} and
                type(item['approvalId']) is int and item['approvalId'] > 0 and
                type(item['approvedAt']) is int and 0 < item['approvedAt'] <= evidence['cutoffMs'],
                "Invalid approval evidence.")
        ids.append(item['orderId'])
    require(ids and len(ids) == len(set(ids)) and
            all(re.fullmatch(r'[A-Za-z0-9_-]{1,128}', i) for i in ids),
            "Missing, duplicate or invalid order IDs.")
    # Also prove that approval-only candidates are absent from the cutover.
    require(isinstance(evidence['sqliteSha256'], str) and
            re.fullmatch('[0-9a-f]{64}', evidence['sqliteSha256']), "Missing source checksum.")
    return sorted(ids)


def source_proof(evidence, path):
    """Compare with a separately retained, checkpointed SQLite cutover, never a live DB."""
    validate(evidence)
    require(path and not any(Path(str(path) + suffix).exists() for suffix in ('-wal', '-journal')) and
            digest_file(path) == evidence['sqliteSha256'], "Need the reviewed, frozen SQLite snapshot.")
    source = sqlite3.connect(path.resolve().as_uri() + '?mode=ro&immutable=1', uri=True)
    result = {}
    try:
        source.execute('pragma trusted_schema=off')
        source.execute('pragma query_only=on')
        for item in evidence['approved']:
            require(not source.execute('select 1 from orders where orderid=?', (item['orderId'],)).fetchone(),
                    "Use the cutover proof for every imported order, including approved ones.")
        for oid in evidence['imported']:
            rows = source.execute(f"""select {','.join(COLUMNS[:-1])},rowid from orders
                where orderid=? and status='paid'""", (oid,)).fetchall()
            approvals = source.execute('select id,approvedat from order_approvals where orderid=?',
                                       (oid,)).fetchall()
            require(len(rows) == 1 and len(approvals) <= 1, "Missing or conflicting cutover evidence.")
            if approvals:
                aid, stamp = approvals[0]
                require(type(aid) is int and aid > 0 and type(stamp) is int and
                        0 < stamp <= evidence['cutoffMs'], "Invalid cutover approval.")
            data = json.dumps(rows[0], ensure_ascii=False).encode()
            result[oid] = {'orderHash': hashlib.sha256(data).hexdigest(),
                           'approval': list(approvals[0]) if approvals else None}
    finally:
        source.close()
    require(digest_file(path) == evidence['sqliteSha256'], "Cutover snapshot changed.")
    return result


def inventory(db, ids='true'):
    cols = ','.join('o.' + c for c in COLUMNS)
    return db.one(f"""
        select coalesce(json_agg(json_build_object(
          'orderId',o.orderid,'approvalId',a.id,'approvedAt',a.approvedat,
          'status',o.status,'createdAt',o.createdat,'paymentUpdatedAt',o.paymentupdatedat,
          'recordedPaidAt',o.recordedpaidat,
          'provider',to_jsonb(o)->>'paymentprovider','linked',l.orderid is not null,
          'paidNotice',exists(select from postcard.inbox_messages m where m.orderid=o.orderid and type='paid'),
          'importHash',encode(sha256(convert_to(json_build_array({cols})::text,'UTF8')),'hex')
        ) order by o.orderid),'[]') from postcard.orders o
        left join postcard.order_approvals a using(orderid)
        left join postcard.address_links l using(orderid) where {ids}""")


def check_scope(db):
    # Discover only reviewed relations. No schema-dependent list from the
    # manifest can decide which tables are locked or deleted.
    available = set(db.one("select json_agg(tablename) from pg_tables where schemaname='postcard'"))
    require(set(TABLES) <= available and all(not available.intersection(group) or
            set(group) <= available for group in (ANALYTICS, PAYAPP)), "Incomplete cleanup schema.")
    tables = TABLES + tuple(t for t in HISTORY + ANALYTICS + PAYAPP if t in available)
    allowed = ','.join(f"'postcard.{t}'::regclass" for t in tables)
    require(db.one(f"""select to_json(not exists (
        select from pg_constraint f where contype='f' and confrelid in ({allowed})
        and (conrelid not in ({allowed}) or (confdeltype not in ('a','r') and not (
          confdeltype='c' and (
            (conrelid is not distinct from to_regclass('postcard.analytics_orders')
                and confrelid='postcard.orders'::regclass)
            or (conrelid is not distinct from to_regclass('postcard.analytics_inquiries')
                and confrelid='postcard.inquiries'::regclass)
          )))))
        and not exists (select from pg_attribute a join pg_class c on c.oid=a.attrelid
        where c.relnamespace='postcard'::regnamespace and c.relkind in ('r','p')
        and a.attname in ('orderid','order_ref','order_id') and not a.attisdropped
        and c.oid not in ({allowed})))"""),
        "Unreviewed order dependency. Update the cleanup contract first.")
    return tables


def predicates(ids):
    # validate() restricts order IDs before they enter any SQL.
    values = '(' + ','.join("'" + i + "'" for i in ids) + ')'
    where = dict.fromkeys(ORDER_TABLES + ('inquiries','analytics_orders') + HISTORY, 'orderid in ' + values)
    where['payapp_attempts'] = where['orders']
    where['payapp_notifications'] = (
        f"attempt_id in (select attempt_id from postcard.payapp_attempts where {where['payapp_attempts']})")
    where['sms_outbox'] = f"ref in {values} and {SMS}"
    where['sms_attempts'] = (f"order_ref in {values} or event_id in "
                             f"(select id from postcard.sms_outbox where {where['sms_outbox']})")
    for table in PRESERVE[1:] + ('analytics_inquiries',):
        where[table] = f'inquiryid in (select id from postcard.inquiries where orderid in {values})'
    # Existing historical orders are backfilled with non-production keys only.
    # A real event against such a key is unexpected. Stop rather than orphaning it.
    where['analytics_outbox'] = f"""properties->>'order_key' in
            (select order_key::text from postcard.analytics_orders where orderid in {values})
        or properties->>'share_key' in
            (select share_key::text from postcard.analytics_orders where orderid in {values})"""
    return where


def inspect(db, evidence, proof):
    ids = validate(evidence)
    where = predicates(ids)
    tables = check_scope(db)
    rows = inventory(db, 'o.' + where['orders'])
    require(len(rows) == len(ids) and set(proof) == set(evidence['imported']), "Missing evidence or order.")
    approvals = {r['orderId']: r for r in evidence['approved']}
    for r in rows:
        oid = r['orderId']
        require(r['status'] == 'paid' and r['linked'] and r['provider'] == 'mock' and
                all(t is None or 0 < t <= evidence['cutoffMs'] for t in
                    (r['createdAt'], r['paymentUpdatedAt'], r['recordedPaidAt'])), "Unverified payment or order date.")
        if oid in approvals:
            require(all(r[k] == v for k, v in approvals[oid].items()) and r['paidNotice'] and
                    r['createdAt'] and r['createdAt'] <= r['approvedAt'] == r['paymentUpdatedAt'],
                    "Approval does not match the reviewed mock payment.")
        else:
            # Older SQLite rows can lack createdAt or have a different paymentUpdatedAt.
            # Accept those only with an exact order AND approval history match.
            approval = [r['approvalId'], r['approvedAt']] if r['approvalId'] is not None else None
            require(proof[oid] == {'orderHash': r['importHash'], 'approval': approval} and
                    (approval is None or r['paidNotice']),
                    "Imported order does not match the frozen cutover.")
    messages = db.one(f"""select coalesce(json_agg(json_build_object(
        'kind',kind,'state',state,'safe',({SMS} and lease_until is null and
           ((state='queued' and lease is null and message_id is null) or
            (state in ('delivered','expired','failed') and next_attempt is null))))
        order by id),'[]') from postcard.sms_outbox where {where['orders'].replace('orderid', 'ref')}
        and kind not in ('otp','reply')""")
    require(all(m['safe'] for m in messages), "Unresolved or unfamiliar SMS. Stop and reconcile.")
    linked = {t: table_signature(db, t, where[t]) for t in tables}
    for t in HISTORY + PAYAPP + ('analytics_outbox',):
        if t in linked:
            require(linked[t]['rows'] == 0, f"Preserve linked history in {t}. Reconcile before cleanup.")
    if 'analytics_orders' in linked:
        require(linked['analytics_orders']['rows'] == len(ids) and db.one(f"""
            select to_json(not exists(select from postcard.analytics_orders
                where {where['analytics_orders']} and production))"""),
            "Missing analytics mapping or live order analytics.")
    replies = where['inquiry_replies']
    preserved = {'replySms': table_signature(db, 'sms_outbox',
                 "kind='reply' and " + replies.replace('inquiryid', 'ref'))}
    if 'analytics_inquiries' in linked:
        preserved['inquiryEvents'] = table_signature(db, 'analytics_outbox',
            f"properties->>'inquiry_key' in (select inquiry_key::text from postcard.analytics_inquiries where {replies})")
    return {'linked': linked, 'sms': messages, 'preserved': preserved}


def plan(env, evidence, sqlite):
    proof = source_proof(evidence, sqlite)
    with Session(env) as db:
        db.query('begin isolation level repeatable read read only')
        review = inspect(db, evidence, proof)
        totals = counts(db, review['linked'])
    return dict(version=1, target=target(env), createdAt=int(time.time()), evidence=evidence,
                importedProof=proof, review=review, before=totals)


def counts(db, tables):
    return db.one("select json_build_object(" + ','.join(
        f"'{t}',(select count(*) from postcard.{t})" for t in tables) + ")")


def cleanup(env, manifest):
    """Used unchanged in the disposable rehearsal and the gated apply command."""
    evidence = manifest['evidence']
    where = predicates(validate(evidence))
    with Session(env) as db:
        db.query("begin; select pg_advisory_xact_lock(480116,1)")
        tables = check_scope(db)
        db.query("lock table postcard.settings, " +
                 ','.join('postcard.' + t for t in tables) + " in share row exclusive mode")
        require(db.one(f"""select to_json(
            to_regprocedure('postcard.request_before_guest_checkout(text,text,text,jsonb,text,text,text)') is not null
            and (select count(*)=2 from postcard.settings where key in ('mock_checkout_enabled','sms_enabled')
             and value='0')
            and coalesce((select value='0' from postcard.settings where key='payapp_checkout_enabled'),
                         to_regclass('postcard.payapp_attempts') is null)
            and not exists (select from postcard.orders o where {where['orders']}
             and to_jsonb(o)->>'paymentprovider' is distinct from 'mock'))"""),
            "Require guest checkout guard, disabled mock and PayApp checkout, paused SMS and explicit mock providers.")
        review = inspect(db, evidence, manifest['importedProof'])
        require(set(review['linked']) == set(tables) and review == manifest['review'],
                "Target data changed. Repeat review and rehearsal.")
        remove = ('sms_outbox',) + (('analytics_orders',) if 'analytics_orders' in tables else ()) + ORDER_TABLES
        before = counts(db, tables)
        # Compare every surviving row, including the body and metadata of detached inquiries.
        survivors = {}
        for t in tables:
            if t == 'inquiries':
                row = f"""case when {where[t]} then to_jsonb(t)||'{{"orderid":null}}'::jsonb
                          else to_jsonb(t) end"""
                survivors[t] = table_signature(db, t, row=row)
            else:
                keep = 'not (' + where[t] + ')' if t in remove else 'true'
                survivors[t] = table_signature(db, t, keep)
        db.query('update postcard.inquiries set orderid=null where ' + where['inquiries'])
        for t in remove:
            db.query(f'delete from postcard.{t} where {where[t]}')
        db.query('set constraints all immediate')
        for t in tables:
            require(table_signature(db, t) == survivors[t], "Row verification failed. Rolling back.")
        after = counts(db, tables)
        db.query('commit')
    return {'completedAt': int(time.time()), 'before': before, 'after': after,
            'detached': review['linked']['inquiries']['rows'], 'verified': True}


def apply_reviewed(env, manifest_path, confirm, archive, receipt, sqlite):
    raw = private(manifest_path).read_bytes()
    require(hashlib.sha256(raw).hexdigest() == confirm, "Manifest confirmation mismatch.")
    manifest = json.loads(raw)
    report = json.loads(private(receipt).read_text())
    require(manifest['version'] == 1 and manifest['target'] == target(env) == report['target'] and
            report['verified'] is True and report['manifestSha256'] == confirm and
            report['archiveSha256'] == digest_file(archive) and
            0 <= time.time() - report['backupAt'] <= 86400 and
            manifest['createdAt'] <= report['backupAt'] <= report['completedAt'] <= time.time(),
            "Need a current verified backup and rehearsal for this manifest and database.")
    require(source_proof(manifest['evidence'], sqlite) == manifest['importedProof'],
            "Source evidence changed.")
    return cleanup(env, manifest)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='mode', required=True)
    scan = commands.add_parser('inventory')
    scan.add_argument('--out', type=Path, required=True)
    dry = commands.add_parser('plan')
    dry.add_argument('--evidence', type=Path, required=True)
    apply = commands.add_parser('apply')
    for command in (dry, apply):
        command.add_argument('--sqlite', type=Path, required=True)
        command.add_argument('--manifest', type=Path, required=True)
    apply.add_argument('--confirm', required=True)
    apply.add_argument('--archive', type=Path, required=True)
    apply.add_argument('--receipt', type=Path, required=True)
    args = parser.parse_args()
    env = connection('CLEANUP')
    if args.mode == 'inventory':
        with Session(env) as db:
            db.query('begin isolation level repeatable read read only')
            rows = inventory(db)
        save_json(args.out, rows)
        print(json.dumps({'orders': len(rows)}))
    elif args.mode == 'plan':
        manifest = plan(env, json.loads(private(args.evidence).read_text()), args.sqlite)
        digest = save_json(args.manifest, manifest)
        print(json.dumps({'dryRun': True, 'manifestSha256': digest, 'before': manifest['before'],
                          'linked': {k: v['rows'] for k, v in manifest['review']['linked'].items()}}))
    else:
        print(json.dumps(apply_reviewed(env, args.manifest, args.confirm, args.archive, args.receipt, args.sqlite)))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        sys.exit(str(exc) if isinstance(exc, Stop) else "Cleanup stopped. Check inputs and PostgreSQL.")
