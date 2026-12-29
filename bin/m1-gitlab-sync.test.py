#!/usr/bin/env python3
import os
import pathlib
import runpy
import subprocess
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).with_name('m1-gitlab-sync')


class SyncTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)
        self.projects = self.root / 'projects'
        self.projects.mkdir()
        self.env = dict(os.environ, HOME=str(self.root), M1_SYNC_PROJECTS=str(self.projects), GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=str(self.root / 'config'))
        self.git('config', '--global', 'user.name', 'Test')
        self.git('config', '--global', 'user.email', 'test@example.com')
        self.git('config', '--global', 'init.defaultBranch', 'main')
        self.git('config', '--global', f'url.{self.root}/remotes/.insteadOf', 'git@gitlab.com:')
        bare = self.root / 'remotes/ecfx/repo.git'
        bare.parent.mkdir(parents=True)
        self.git('init', '--bare', str(bare))
        self.src = self.root / 'src'
        self.git('init', str(self.src))
        (self.src / 'file').write_text('one\n')
        self.git('-C', str(self.src), 'add', 'file')
        self.git('-C', str(self.src), 'commit', '-m', 'one')
        self.git('-C', str(self.src), 'push', str(bare), 'main')
        self.git('clone', 'git@gitlab.com:ecfx/repo.git', str(self.projects / 'repo'))
        self.repo = self.projects / 'repo'
        self.git('-C', str(self.repo), 'checkout', '-b', 'feature')
        self.wt = self.root / 'wt'
        self.git('-C', str(self.repo), 'worktree', 'add', str(self.wt), 'main')
        (self.repo / 'file').write_text('dirty\n')
        (self.src / 'file').write_text('upstream\n')
        self.git('-C', str(self.src), 'commit', '-am', 'two')
        self.git('-C', str(self.src), 'push', str(bare), 'main')

    def git(self, *args):
        return subprocess.run(['git', *args], env=self.env, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True).stdout.strip()

    def run_sync(self, *args, env=None):
        return subprocess.run(['python3', str(SCRIPT), *args], env=env or self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def test_fetch_preserves_dirty_branch_worktree_and_stale_ref(self):
        before = self.git('-C', str(self.repo), 'rev-parse', 'main')
        self.git('-C', str(self.repo), 'update-ref', 'refs/remotes/origin/stale', before)
        self.git('-C', str(self.repo), 'config', 'fetch.prune', 'true')
        r = self.run_sync()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('repo: fetched', r.stdout)
        self.assertNotEqual(before, self.git('-C', str(self.repo), 'rev-parse', 'origin/main'))
        self.assertEqual(before, self.git('-C', str(self.repo), 'rev-parse', 'main'))
        self.assertEqual(before, self.git('-C', str(self.wt), 'rev-parse', 'HEAD'))
        self.assertEqual(before, self.git('-C', str(self.repo), 'rev-parse', 'origin/stale'))
        self.assertEqual('feature', self.git('-C', str(self.repo), 'branch', '--show-current'))
        self.assertEqual('dirty\n', (self.repo / 'file').read_text())

    def test_filter_and_errors(self):
        self.git('-C', str(self.repo), 'remote', 'set-url', 'origin', 'git@gitlab.com:other/repo.git')
        self.assertEqual(self.run_sync().returncode, 0)
        self.assertNotEqual(self.run_sync('repo').returncode, 0)
        self.assertNotEqual(self.run_sync('../repo').returncode, 0)
        self.assertNotEqual(self.run_sync('missing').returncode, 0)
        self.git('-C', str(self.repo), 'remote', 'set-url', 'origin', 'git@gitlab.com:ecfx/missing.git')
        r = self.run_sync('repo')
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('fetch failed', r.stderr)

    def test_origin_paths(self):
        pattern = runpy.run_path(str(SCRIPT))['PATTERN']
        prefixes = ('git@gitlab.com:', 'ssh://git@gitlab.com/', 'https://gitlab.com/')
        good = ('ecfx/repo.git', 'ecfx/infrastructure/ecfx-k8s.git',
                'ecfx/general-utilities/mrglass.git', 'ecfx/a/b/c', 'ecfx/_a/a.b-c')
        bad = ('ecfx/../repo.git', 'ecfx/./repo.git', 'ecfx/a/../repo.git',
               'ecfx/a//repo.git', 'ecfx/a/', 'ecfx/.hidden/repo',
               'ecfx/a?query', 'ecfx/a#fragment', 'ecfx/a%2f..%2frepo',
               'ecfx/a b', 'ecfx/a\\b', 'ecfx', 'ecfx-other/repo')
        for prefix in prefixes:
            for path in good:
                with self.subTest(url=prefix + path):
                    self.assertIsNotNone(pattern.fullmatch(prefix + path))
            for path in bad:
                with self.subTest(url=prefix + path):
                    self.assertIsNone(pattern.fullmatch(prefix + path))
        self.assertIsNone(pattern.fullmatch('git@gitlab.com.evil:ecfx/repo'))

    def test_subgroup_fetch(self):
        bare = self.root / 'remotes/ecfx/infrastructure/ecfx-k8s.git'
        bare.parent.mkdir(parents=True)
        self.git('clone', '--bare', str(self.root / 'remotes/ecfx/repo.git'), str(bare))
        self.git('clone', 'git@gitlab.com:ecfx/infrastructure/ecfx-k8s.git', str(self.projects / 'ecfx-k8s'))
        (self.src / 'file').write_text('subgroup upstream\n')
        self.git('-C', str(self.src), 'commit', '-am', 'subgroup update')
        self.git('-C', str(self.src), 'push', str(bare), 'main')
        r = self.run_sync()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn('ecfx-k8s: fetched', r.stdout)
        self.assertEqual(self.git('-C', str(self.src), 'rev-parse', 'main'),
                         self.git('-C', str(self.projects / 'ecfx-k8s'), 'rev-parse', 'origin/main'))

    def test_timeout(self):
        bindir = self.root / 'bin'
        bindir.mkdir()
        realgit = subprocess.check_output(['which', 'git'], text=True).strip()
        wrapper = bindir / 'git'
        wrapper.write_text(f'#!/bin/bash\ncase " $* " in *" fetch "*) sleep 30;; *) exec "{realgit}" "$@";; esac\n')
        wrapper.chmod(0o755)
        env = dict(self.env, PATH=str(bindir) + ':' + self.env['PATH'], M1_SYNC_TIMEOUT='1')
        r = self.run_sync('repo', env=env)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('timed out', r.stderr)


if __name__ == '__main__':
    unittest.main()
