#!/usr/bin/env python3
import json
import os
import zipfile
from pathlib import Path
import runpy
import signal
import subprocess as sp
import tempfile
import time
import unittest
from unittest import mock

CLI = Path(__file__).resolve().with_name('m1-backend-test')
TASK = ':demo:test'


class GroupCleanup(unittest.TestCase):
    def test_permission_race_requires_no_live_members(self):
        stop = runpy.run_path(str(CLI))['stop_group']
        for remaining in (b'42 Z\n43 S\n', b'42 Z\n42 S\n'):
            proc = mock.Mock(pid=42)
            with mock.patch.object(sp, 'check_output', side_effect=[b'42 S\n', remaining]), \
                    mock.patch.object(os, 'killpg', side_effect=PermissionError) as kill:
                if b'42 S' in remaining:
                    with self.assertRaises(PermissionError):
                        stop(proc)
                    proc.wait.assert_not_called()
                else:
                    stop(proc)
                    proc.wait.assert_called_once()
                kill.assert_called_once_with(42, signal.SIGTERM)

    def test_leader_stays_reserved_until_descendant_stops(self):
        runner = runpy.run_path(str(CLI))
        with sp.Popen(['sh', '-c', 'sleep 5 & exit 7'], start_new_session=True) as proc:
            deadline = time.monotonic() + 2
            while not runner['exited'](proc):
                self.assertLess(time.monotonic(), deadline)
                time.sleep(.02)
            state = sp.check_output(['/bin/ps', '-p', str(proc.pid), '-o', 'stat='])
            self.assertTrue(state.strip().startswith(b'Z'), state)
            self.assertTrue(runner['live_group'](proc.pid))
            self.assertEqual(runner['stop_group'](proc), 7)
            self.assertFalse(runner['live_group'](proc.pid))


class Runner(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.repo = self.home / 'worktree'
        self.repo.mkdir()
        self.state = self.home / '.local/state/m1-backend-test'
        self.env = dict(os.environ, HOME=str(self.home), PATH=f'{self.home}:{os.environ["PATH"]}', GIT_CONFIG_NOSYSTEM='1')
        self.put(self.home / 'ssh', '''#!/bin/sh
while [ "$#" -gt 2 ]; do shift; done
[ "$1" = m1-away ] || exit 99
[ ! -e "$HOME/offline" ] || exit 255
case "$2" in
  *"' start "*) cat > "$HOME/upload"; exec /bin/sh -c "$2" < "$HOME/upload";;
esac
exec /bin/sh -c "$2"
''').chmod(0o700)
        self.put(self.home / '.docker/bin/docker', '''#!/bin/sh
[ "$1" = info ] && [ ! -e "$HOME/no-docker" ]
''').chmod(0o700)
        self.put(self.home / '.local/bin/m1-gitlab-sync', '''#!/bin/sh
set -eu
[ "$#" = 1 ]
echo "$1" >> "$HOME/synced"
echo "sync progress"
[ ! -e "$HOME/fail-sync" ] || exit 17
repo="$HOME/projects/$1"
if [ -e "$HOME/refresh" ]; then
  git clone -q --no-local "$HOME/worktree" "$repo"
elif [ ! -d "$repo" ]; then
  git init -q "$repo"
fi
''').chmod(0o700)
        self.put(self.home / '.sdkman/candidates/java/25.0.3-tem/bin/java')
        self.git('init', '-q')
        self.git('remote', 'add', 'origin', 'git@gitlab.com:ecfx/ecfx-backend.git')
        for path in ('settings.gradle', 'build.gradle', 'projects/demo/build.gradle', 'deleted', '.env', 'private.pem'):
            self.put(path)
        self.put('service-account.json')
        self.put('projects/credentials/Example.java')
        self.put('.gitignore', 'Ignored.java\n')
        self.put('gradlew', '''#!/bin/sh
set -eu
[ "$JAVA_HOME" = "$HOME/.sdkman/candidates/java/25.0.3-tem" ]
if [ "$4" = :demo:stopTestResourcesService ]; then
  echo stopped-demo
  exit 0
fi
[ "$2" = --max-workers=1 ] && [ "$4" = :demo:test ] || exit 19
mkdir -p projects/demo/.micronaut/test-resources
touch projects/demo/.micronaut/test-resources/test-resources-port.txt
[ -f projects/credentials/Example.java ]
for f in .git .env private.pem service-account.json deleted projects/demo/Ignored.java projects/demo/junk.txt; do
  [ ! -e "$f" ] || exit 20
done
[ "$(cat settings.gradle)" = edited ]
cat projects/demo/New.java
echo "filter=$6"
case "$6" in
  Delta) cmp large.bin "$HOME/expected"; [ ! -e staged-deletion ];;
  Slow) exec sleep 60;;
  Fail) exit 7;;
  Empty) exit 0;;
esac
mkdir -p projects/demo/build/test-results/test
echo 'Results: SUCCESS (1 tests, 1 passed, 0 failed, 0 skipped)' > projects/demo/build/test-results/test/RESULTS.txt
''')
        self.git('add', '.')
        self.git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base')
        (self.repo / 'deleted').unlink()
        self.put('settings.gradle', 'edited')
        self.put('projects/demo/New.java', 'first\n')
        self.put('projects/demo/Ignored.java')
        self.put('projects/demo/junk.txt')

    def put(self, path, text=''):
        file = self.repo / path
        file.parent.mkdir(exist_ok=True, parents=True)
        file.write_text(text)
        return file

    def git(self, *args):
        sp.run(['git', *args], cwd=self.repo, env=self.env, check=True)

    def cli(self, *args, code=0):
        result = sp.run([CLI, '--host', 'm1-away', *args], cwd=self.repo, env=self.env,
                        timeout=20, text=True, capture_output=True)
        self.stderr = result.stderr
        self.assertEqual(result.returncode, code, result.stdout + result.stderr)
        return result.stdout.strip()

    def start(self, pattern, *args):
        return self.cli('start', TASK, '--tests', pattern, *args)

    def check_done(self, rid, code):
        log = self.cli('wait', rid, code=code)
        self.assertEqual(log, self.cli('log', rid))
        self.assertFalse(any(p.is_dir() for p in (self.state / rid).iterdir()))
        return log

    def test_delta_uses_only_git_objects_and_current_bytes(self):
        data = os.urandom(2 * 1024 * 1024)
        (self.repo / 'large.bin').write_bytes(data)
        self.git('add', 'large.bin')
        self.git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'large')
        remote = self.home / 'projects/ecfx-backend'
        self.git('clone', '-q', '--no-local', '.', str(remote))
        self.put(remote / 'gradlew', 'exit 33')
        self.put(remote / 'large.bin', 'dirty')
        self.put('build.gradle', 'local commit')
        (self.home / 'expected').write_bytes(data)
        self.put('staged-deletion')
        self.git('add', 'staged-deletion', 'build.gradle')
        self.git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'local')
        self.git('rm', '-q', 'staged-deletion')
        self.put('settings.gradle', 'staged')
        self.git('add', 'settings.gradle')
        self.put('settings.gradle', 'edited')
        rid = self.start('Delta')
        upload = self.home / 'upload'
        self.assertEqual((self.home / 'synced').read_text(), 'ecfx-backend\n')
        self.assertLess(upload.stat().st_size, 4096)
        with zipfile.ZipFile(upload) as archive:
            self.assertEqual(set(archive.namelist()), {'manifest', 'files/build.gradle', 'files/settings.gradle',
                                                       'files/projects/demo/New.java'})
            manifest = json.loads(archive.read('manifest'))
            self.assertTrue(manifest['large.bin'])
            self.assertFalse(set(manifest) & {'deleted', 'staged-deletion', '.env', 'private.pem', 'service-account.json'})
        self.assertIn('first', self.check_done(rid, 0))
        self.assertEqual((remote / 'large.bin').read_text(), 'dirty')

    def test_single_root_refresh_snapshot_xml_and_cleanup(self):
        self.put('gradlew', '''#!/bin/sh
set -eu
[ "$JAVA_HOME" = "$HOME/.sdkman/candidates/java/25.0.3-tem" ]
if [ "$4" = :stopTestResourcesService ]; then echo stopped-root; exit 0; fi
[ "$4" = :test ] && [ "$5" = --tests ] || exit 19
[ "$(cat src/test/New.groovy)" = added ]
[ ! -e src/test/Ignored.java ] && [ ! -e src/test/junk.txt ] || exit 20
out=build/test-results/test
mkdir -p "$out"
echo 'Results: SUCCESS (1 tests, 1 passed, 0 failed, 0 skipped)' > "$out/RESULTS.txt"
if [ "$6" = Data ]; then
  mkdir -p .micronaut/test-resources
  touch .micronaut/test-resources/test-resources-port.txt
fi
[ "$6" != Empty ] || exit 0
echo '<testsuite tests="1" failures="0" errors="0" skipped="0"/>' > "$out/TEST-pass.xml"
if [ "$6" = Bad ]; then
  echo '<testsuite tests="1" failures="1" errors="0"/>' > "$out/TEST-fail.xml"
fi
''')
        self.put('src/test/New.groovy', 'added')
        self.put('src/test/Ignored.java')
        self.put('src/test/junk.txt')
        refresh = self.put(self.home / 'refresh')
        for repo, pattern in [('data-grpc-service', 'Data'), ('ecfx-wall-rules', 'Wall')]:
            self.git('remote', 'set-url', 'origin', f'https://gitlab.com/ecfx/{repo}.git')
            rid = self.cli('start', ':test', '--tests', pattern)
            self.assertRegex(rid, '^[0-9a-f]{32}$')
            self.assertIn('sync progress', self.stderr)
            self.assertEqual((self.home / 'synced').read_text().splitlines()[-1], repo)
            with zipfile.ZipFile(self.home / 'upload') as archive:
                self.assertTrue(json.loads(archive.read('manifest'))['build.gradle'])
            log = self.check_done(rid, 0)
            self.assertIn('TEST-pass.xml', log)
            self.assertEqual('stopped-root' in log, pattern == 'Data')
        refresh.unlink()
        for pattern in ('Empty', 'Bad'):
            self.check_done(self.cli('start', ':test', '--tests', pattern), 125)

    def test_sync_failure_before_upload(self):
        self.put(self.home / 'fail-sync')
        self.assertEqual(self.cli('start', TASK, code=1), '')
        self.assertIn('m1-gitlab-sync failed for ecfx-backend before upload', self.stderr)
        self.assertFalse((self.home / 'upload').exists())
        self.assertFalse(self.state.exists())

    def test_origin_task_pairs_before_sync(self):
        self.cli('start', ':test', code=1)
        for repo in ('data-grpc-service', 'ecfx-wall-rules'):
            self.git('remote', 'set-url', 'origin', f'git@gitlab.com:ecfx/{repo}.git')
            self.cli('start', TASK, code=1)
            for origin in (f'git@gitlab.com:other/{repo}', f'https://gitlab.com/ecfx/{repo}-fork',
                           f'https://gitlab.com.invalid/ecfx/{repo}'):
                self.git('remote', 'set-url', 'origin', origin)
                self.cli('start', ':test', code=1)
        self.assertFalse((self.home / 'synced').exists())

    def test_docker_failure_before_upload(self):
        self.put(self.home / 'no-docker')
        self.cli('start', TASK, '--tests', 'Demo', code=1)
        self.assertIn('M1 Docker preflight failed before upload', self.stderr)
        self.assertFalse((self.home / 'upload').exists())
        self.assertFalse(self.state.exists())

    def test_snapshot_reconnect_and_fresh_run(self):
        rid = self.start('*Demo$Nested')
        self.assertIn('full filtered snapshot', self.stderr)
        self.put('projects/demo/New.java', 'second\n')
        self.put(self.home / 'offline')
        self.cli('wait', rid, code=255)
        (self.home / 'offline').unlink()
        self.assertIn('first\nfilter=*Demo$Nested\nCleanup: :demo:stopTestResourcesService\nstopped-demo\nResults:', self.check_done(rid, 0))
        self.assertIn('second', self.check_done(self.start('Next'), 0))
        self.assertEqual(self.cli('status', rid), 'finished 0')

    def test_busy_cancel_and_timeout(self):
        rid = self.start('Slow')
        self.assertEqual(self.cli('status', rid), 'running')
        self.cli('start', TASK, code=1)
        self.cli('cancel', rid)
        self.assertIn('stopped-demo', self.check_done(rid, 130))
        self.assertIn('stopped-demo', self.check_done(self.start('Slow', '--timeout', '1'), 124))

    def test_failure_and_missing_results(self):
        self.assertIn('stopped-demo', self.check_done(self.start('Fail'), 7))
        self.check_done(self.start('Empty'), 125)

    def test_lost_supervisor_does_not_wait_forever(self):
        rid = 'a' * 32
        self.put(self.state / 'lock', rid)
        self.put(self.state / rid / 'status', 'running')
        self.put(self.state / rid / 'log', 'interrupted')
        self.assertEqual(self.cli('status', rid), 'supervisor-lost 125')
        self.assertEqual(self.cli('wait', rid, code=125), 'interrupted')

    def test_rejections_before_upload(self):
        for task in ('test', ':trv2_e2e:test', ':demo:test;date', ':demo:run'):
            self.cli('start', task, code=2)
        self.cli('log', '../../other', code=2)
        (self.repo / 'projects/demo/Link.java').symlink_to(self.home / 'ssh')
        self.cli('start', TASK, code=1)
        (self.repo / 'projects/demo/Link.java').unlink()
        self.git('remote', 'set-url', 'origin', 'https://other.invalid/ecfx/ecfx-backend')
        self.cli('start', TASK, code=1)
        self.assertFalse(self.state.exists())


if __name__ == '__main__':
    unittest.main()
