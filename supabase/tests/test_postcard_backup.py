"""Exercise real age, pg_dump, pg_restore and a second socket-only cluster."""
from datetime import datetime, timezone
import json
import os
import re
from pathlib import Path
import shutil
import subprocess as sp
import time
import unittest

from test_postcard_cleanup import fixture, cleanup, run, signatures
from postcard_pg import Stop, child_env, save_json
from postcard_backup import daily, drill, DAY, STATUS


def generate_key(folder, name):
    key = folder / (name + '.key')
    pub = folder / (name + '.pub')
    sp.run(['age-keygen', '-o', key], check=True, env=child_env(), stderr=sp.DEVNULL)
    pub.write_bytes(sp.check_output(['age-keygen', '-y', key], env=child_env()))
    pub.chmod(0o600)
    return key, pub


class Backup(unittest.TestCase):
    def setUp(self):
        cluster = fixture()
        self.env, self.sqlite, self.evidence, self.work = cluster.__enter__()
        self.addCleanup(cluster.__exit__, None, None, None)
        self.folder = self.sqlite.parent
        self.key, self.pub = generate_key(self.folder, 'backup')
        run(self.env, """create role backup_reader login bypassrls;
            grant usage on schema postcard to backup_reader;
            grant select on all tables in schema postcard to backup_reader;
            grant select on all sequences in schema postcard to backup_reader;
            insert into postcard.settings values ('posthog_enabled','1'),('analytics_enabled','1'),
                ('worker_sha256','worker'),('bridge_sha256','bridge'),
                ('analytics_worker_sha256','analytics'),('analytics_environment','production');
            update postcard.settings set value='1' where key='sms_enabled'""")
        self.reader = dict(self.env, PGUSER='backup_reader')

    def daily(self):
        return daily(self.folder, self.pub, lambda: self.reader)

    def test_latest_schema_round_trip(self):
        # The historical cleanup fixture deliberately stops at its original release.
        run(self.env, 'alter role backup_reader rename to postcard_backup_reader')
        self.reader['PGUSER'] = 'postcard_backup_reader'
        for migration in sorted((Path(__file__).resolve().parents[1] / 'migrations').glob('*.sql')):
            if migration.name[:8] > '20261212':
                # The backup fixture has no pg_cron. Its schedule is exercised by test-postgres.
                run(self.env, re.sub(r"^select cron\.schedule\(.*?\);$", "", migration.read_text(), flags=re.M))
        status = self.daily()
        result = drill(self.work, self.folder / status['archive'], self.key, self.folder / 'latest.json')
        self.assertEqual(result['restored']['orders'], 20)

    def test_restore_and_apply(self):
        manifest = self.folder / 'manifest.json'
        confirm = save_json(manifest, cleanup.plan(self.env, self.evidence, self.sqlite))
        snapshot = signatures(self.env)
        status = self.daily()
        archive = self.folder / status['archive']
        self.assertEqual(archive.stat().st_mode & 0o777, 0o600)
        self.assertEqual(status['backup_completed_ms'], status['lastSuccessAt'] * 1000)
        self.assertTrue(archive.read_bytes().startswith(b'age-encryption.org/v1\n'))
        self.assertNotIn(b'PGDMP', archive.read_bytes())
        self.assertNotIn('가상 엽서'.encode(), archive.read_bytes())
        receipt = self.folder / 'drill.json'
        report = drill(self.work, archive, self.key, receipt, manifest)
        self.assertEqual(report['archiveSha256'], status['archiveSha256'])
        self.assertEqual(report['manifestSha256'], confirm)
        self.assertEqual(report['restored']['orders'], 20)
        self.assertEqual(report['restored']['addresses'], 10)
        self.assertEqual(report['after']['orders'], 1)
        self.assertEqual(report['after']['inquiry_replies'], 3)
        self.assertEqual(report['detached'], 2)
        self.assertEqual(signatures(self.env), snapshot)
        with self.assertRaisesRegex(Stop, 'paused SMS'):
            cleanup.apply_reviewed(self.env, manifest, confirm, archive, receipt, self.sqlite)
        run(self.env, "update postcard.settings set value='0' where key='sms_enabled'")
        invalid = self.folder / 'invalid.json'
        save_json(invalid, dict(report, backupAt=int(time.time())-2*DAY))
        with self.assertRaisesRegex(Stop, 'current verified'):
            cleanup.apply_reviewed(self.env, manifest, confirm, archive, invalid, self.sqlite)
        result = cleanup.apply_reviewed(self.env, manifest, confirm, archive, receipt, self.sqlite)
        self.assertEqual(result['after'], report['after'])
        after = signatures(self.env)
        for table in cleanup.PAYAPP:
            if table in snapshot:
                self.assertEqual(report['restored'][table], 1)
                self.assertEqual(result['after'][table], 1)
                self.assertEqual(after[table], snapshot[table])
        self.assertEqual(set(self.work.iterdir()), {self.folder, Path(self.env['PGHOST'])})

    def test_bad_archive_and_bad_key(self):
        archive = self.folder / self.daily()['archive']
        receipt = self.folder / 'receipt.json'
        wrong, _ = generate_key(self.folder, 'wrong')
        snapshot = signatures(self.env)
        with self.assertRaises((Stop, ValueError, sp.CalledProcessError)):
            drill(self.work, archive, wrong, receipt)
        self.assertFalse(receipt.exists())
        archive.write_bytes(archive.read_bytes()[:-20])
        with self.assertRaises((Stop, ValueError, sp.CalledProcessError)):
            drill(self.work, archive, self.key, receipt)
        self.assertFalse(receipt.exists())
        self.assertEqual(signatures(self.env), snapshot)
        self.assertEqual(set(self.work.iterdir()), {self.folder, Path(self.env['PGHOST'])})

    def test_rotation_and_failure(self):
        status = self.daily()
        archive = self.folder / status['archive']
        now = int(time.time())

        def copy(days, suffix, mtime=None):
            stamp = datetime.fromtimestamp(now - days*DAY, timezone.utc).strftime('%Y%m%dT%H%M%SZ')
            name = archive.name.rsplit('-', 2)[0] + '-' + stamp + '-' + suffix + '.pg.age'
            path = self.folder / name
            shutil.copy(archive, path)
            os.utime(path, (now, now - (mtime if mtime is not None else days)*DAY))
            return path

        expired = copy(15, 'a'*12)
        retained = [archive, copy(13, 'b'*12), copy(30, 'c'*12, 1), copy(90, 'unrelated')]
        link = expired.with_name(expired.name.replace('a'*12, 'd'*12))
        link.symlink_to(archive)
        with self.assertRaisesRegex(Stop, 'read-only'):
            daily(self.folder, self.pub, lambda: self.env)
        failure = json.loads((self.folder / STATUS).read_text())
        self.assertEqual(failure['state'], 'failed')
        self.assertEqual(failure['lastSuccessAt'], status['lastSuccessAt'])
        self.assertTrue(expired.exists())
        self.assertFalse(list(self.folder.glob('*.partial')))
        self.assertEqual(self.daily()['pruned'], 1)
        self.assertFalse(expired.exists())
        self.assertTrue(all(p.exists() for p in retained))
        self.assertTrue(link.is_symlink())
        self.assertTrue(json.loads((self.folder / STATUS).read_text())['ok'])


if __name__ == '__main__':
    unittest.main()
