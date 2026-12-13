#!/bin/bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
box=$(mktemp -d)
trap 'rm -rf "${box:?}"' EXIT
env -i HOME="$box" PATH="$PATH" TZ=UTC python3 - "$here/friction-live" <<'PY'
import datetime, fcntl, json, os, pathlib, subprocess, sys
from pathlib import Path
root = Path.home()
os.chdir(root)
bin = root / 'bin'
bin.mkdir()
log = root / '.local/state/friction'
state = log / 'live'
wiki = root / 'wiki/work/friction'
wiki.mkdir(parents=True)
(wiki/'F-999.md').write_text('unrelated')
(wiki/'notes.md').touch()
log.mkdir(parents=True)
(log/'2025-01-01.jsonl').touch()
day = '2026-03-01'
clock = Path('clock')
clock.write_text(day)
# Advance local midnight without a production clock override.
Path('run.py').write_text('''import datetime, os, runpy, sys
replace = os.replace
def interrupt(src,dst):
    replace(src,dst)
    if os.path.exists('publishcrash') and dst.name=='F-001.md': os._exit(9)
    if os.path.exists('editpublish') and dst.name=='publish.json' and 'F-001.md' in __import__('json').loads(dst.read_text())['changes']:
        with open('wiki/work/friction/F-001.md','w') as f: f.write('manual')
os.replace = interrupt
class Clock(datetime.datetime):
    @classmethod
    def now(cls, tz=None):
        return cls.fromisoformat(open('clock').read()+'T12:00:00+00:00').astimezone(tz)
datetime.datetime = Clock
sys.argv.pop(0)
runpy.run_path(sys.argv[0],run_name='__main__')
''')
def synced():
    Path('clean').write_text(json.dumps({p.name:p.read_text() for p in wiki.iterdir() if p.is_file()}))
synced()
stub = bin/'stub'
stub.write_text(r'''#!/usr/bin/env python3
import hashlib, json, os, re, signal, subprocess, sys
from pathlib import Path
assert os.environ.get('FRICTION_LIVE_WORKER')=='1'
cmd = Path(sys.argv[0]).name
args = sys.argv[1:]
def opt(key): return args[args.index(key)+1]
def flag(key): return Path.home().joinpath(key).exists()
with (Path.home()/'calls').open('a') as f: print(cmd,*args,file=f)
real = Path.home()/'wiki/work/friction'
wiki = Path(os.environ.get('FRICTION_WIKI',real))
clean = json.loads((Path.home()/'clean').read_text())
if cmd == 'friction-mine':
    d = opt('--date')
    assert '--live' in args and opt('--since').startswith('2026-03-01T12:00:00')
    if flag('failmine') or ('--coach' in args and flag('failcoach')): sys.exit(1)
    print(json.dumps(dict(date=d, groups=[], user_signals=[], pending_pointers=['p'] if flag('pointer') else [])))
elif cmd == 'friction-classify':
    a = json.loads(Path(args[0]).read_text())
    b = a.pop('batch_id')
    assert b == hashlib.sha256(json.dumps(a,sort_keys=True,separators=(',',':')).encode()).hexdigest()
    assert a['date'] and a['user_signals']
    if flag('crash'):
        os.kill(os.getppid(),signal.SIGKILL); sys.exit(1)
    if flag('bad'): print('{'); sys.exit()
    if flag('review'): (real/'F-001.md').write_text('review')
    print('{"items":{},"directions":[],"frustrations":[]}')
elif cmd == 'friction-ledger':
    if args[0] == 'ingest':
        assert json.loads(Path(opt('--batch')).read_text())['date'] == opt('--date')
        assert json.loads(Path(args[1]).read_text())['items'] == {}
        if flag('stale'): sys.exit(75)
        if flag('proposal'): (wiki/'F-001.md').write_text('proposal')
        (wiki/'directions.md').write_text('new')
        receipts = Path(os.environ.get('FRICTION_DIR',Path.home()/'.local/state/friction'))/'live/ledger/receipts.json'
        receipts.parent.mkdir(parents=True,exist_ok=True)
        receipts.write_text('{}')
    else:
        assert json.loads(Path(opt('--mine-json')).read_text())['date'] == opt('--date')
        if args[0] == 'apply':
            assert '--live' in args
            if flag('work'): (wiki/'F-001.md').write_text('new')
            if flag('seen'): (wiki/'.seen-sigs.tsv').write_text('signature')
            if flag('race'): (real/'F-999.md').write_text('review')
            if flag('killapply'):
                os.kill(os.getppid(),signal.SIGKILL); sys.exit(1)
            print(json.dumps(dict(new=[], needs_proposal=[], versions={}, more_signals=flag('more'), user_signals=[dict(origin='abc')] if flag('work') else [])))
        else:
            assert args[0] == 'diary-section'
            print('## Friction '+opt('--date'))
elif cmd == 'git':
    if args[0] in ('status','add','commit'):
        names = args[args.index('--')+1:]
        assert names and all(Path(n).parent == Path('work/friction') for n in names)
        if args[0]=='status': print(' M '+names[0])
        if args[0]=='commit':
            if flag('late'): (real/'F-001.md').write_text('late review')
            for n in names: clean[Path(n).name] = (Path(os.environ['GIT_WORK_TREE'])/n).read_text()
            (Path.home()/'clean').write_text(json.dumps(clean))
        sys.exit()
    assert args[:3] == ['-C',str(real),'status'] and '-z' in args
    current = {p.name:p.read_text() for p in real.iterdir() if p.is_file()}
    for name in sorted(current.keys() | clean.keys()):
        if current.get(name)!=clean.get(name):
            print((' M ' if name in clean else '?? ')+'work/friction/'+name,end='\0')
elif cmd == 'wiki-commit':
    assert args[:3] == ['--by','pi','--session'] and re.fullmatch('friction-live-[0-9a-f]{64}',args[3])
    assert args[4]=='-m' and args[6]=='--' and args[7:]
    assert all(Path(p).name in ['F-001.md','directions.md','.seen-sigs.tsv'] for p in args[7:])
    if flag('failcommit'): sys.exit(1)
    subprocess.run([os.environ['REAL_WIKI_COMMIT'],*args],check=True)
else: sys.exit(2)
''')
stub.chmod(0o700)
for name in ['friction-mine','friction-classify','friction-ledger','wiki-commit','git']:
    (bin/name).symlink_to(stub)
    os.environ[name.upper().replace('-','_')] = str(bin/name)
os.environ['PATH'] = str(bin)+':'+os.environ['PATH']
os.environ['REAL_WIKI_COMMIT'] = str(Path(sys.argv[1]).with_name('wiki-commit'))
def run(*args, fail=False):
    p = subprocess.run([sys.executable,'run.py',sys.argv[1],*args],capture_output=True,text=True,timeout=10)
    assert bool(p.returncode)==fail,(args,p.returncode,p.stdout,p.stderr, calls())
    return p.stdout
def calls(): return Path('calls').read_text() if Path('calls').exists() else ''
def tick(fail=False):
    Path('calls').write_text('')
    run('tick',fail=fail)
    return calls()
assert not run('summary',day) and not state.exists()
run('init'); run('init')
assert not tick() and not state.stat().st_mode & 0o077
(log/'2025-01-01.jsonl').write_text('{}\n')
assert not tick()
(log/(day+'.jsonl')).touch()
with (state/'.lock').open('a') as f:
    fcntl.flock(f,fcntl.LOCK_EX)
    assert not tick()
Path('failmine').touch(); tick(True)
assert json.loads(run('status'))['failures'][day] == 'friction-mine exit 1'
Path('failmine').unlink(); Path('pointer').touch()
assert 'friction-classify' not in tick() and run('summary',day)=='## Friction '+day+'\n'
assert not tick() and day in json.loads(run('status'))['unresolved']
clock.write_text('2026-03-03'); run('init')
Path('failcoach').touch()
c = tick(True)
assert c.count('--coach')==2 and day in c and '2026-03-02' in c
Path('failcoach').unlink(); Path('pointer').unlink()
assert tick().count('--coach')==2 and not tick()
p = root/'.pi/agent/sessions/project/test.jsonl'
p.parent.mkdir(parents=True)
p.write_text('{"timestamp":"2026-03-01T19:00:00Z"}\n')
Path('work').touch(); Path('crash').touch()
assert day in tick(True)
Path('crash').unlink(); Path('bad').touch()
assert ' ingest ' not in tick(True)
Path('bad').unlink(); Path('stale').touch()
assert ' ingest ' in tick(True)
Path('stale').unlink(); Path('failcommit').touch()
c = tick(True)
assert ' apply ' in c and ' ingest ' in c and 'wiki-commit' in c
Path('failcommit').unlink()
(wiki/'directions.md').write_text('external change')
c = tick(True)
assert 'friction-classify' not in c and 'wiki-commit' not in c and 'git -C' in c
assert 'conflict' in run('status').lower()
(wiki/'directions.md').write_text('new')
c = tick()
assert 'wiki-commit' in c and 'friction-classify' not in c.split('wiki-commit')[0] and ' ingest ' not in c.split('wiki-commit')[0]
commit = next(line for line in c.splitlines() if line.startswith('wiki-commit '))
assert 'F-001.md' in commit and 'directions.md' in commit and 'F-999.md' not in commit
assert not tick()
Path('work').unlink()
for name in ['wiki/diary/.agent/2026-03-02.md','.local/state/run-day/done/2026-03-02.md','.claude/projects/p/t.jsonl']:
    p = root/name; p.parent.mkdir(parents=True,exist_ok=True)
    p.write_text('{"timestamp":"2026-03-02T18:00:00Z"}\n')
    assert '2026-03-02' in tick()
child = root/'.local/state/pi-sub/c'
child.mkdir(parents=True)
(child/'meta.json').write_text('{')
(log/'2026-03-03.jsonl').touch()
assert '2026-03-03' in tick(True)
(child/'meta.json').write_text('{"started_at":"2026-03-02T17:00:00Z"}')
tick(); (child/'exit.json').write_text('{}')
Path('more').touch(); Path('work').touch()
assert '2026-03-02' in tick()
Path('more').unlink(); Path('work').unlink()
assert '2026-03-02' in tick() and not tick()
source = log/'2026-03-03.jsonl'
Path('work').touch(); source.touch()
(wiki/'F-001.md').write_text('human')
c = tick(True)
assert ' apply ' not in c and 'wiki-commit' not in c and (wiki/'F-001.md').read_text()=='human'
assert 'F-001.md' in run('status') and 'commit' in run('status')
synced(); Path('race').touch()
c = tick(True)
assert 'wiki-commit' not in c and (wiki/'F-001.md').read_text()=='human'
Path('race').unlink(); synced(); Path('killapply').touch()
tick(True); Path('killapply').unlink()
(wiki/'F-001.md').write_text('during outage')
assert ' apply ' not in tick(True) and (wiki/'F-001.md').read_text()=='during outage'
synced(); Path('review').touch()
c = tick(True)
assert ' ingest ' not in c and 'wiki-commit' not in c and (wiki/'F-001.md').read_text()=='review'
Path('review').unlink(); synced(); tick()
source.touch(); Path('seen').touch(); Path('stale').touch()
(log/(day+'.jsonl')).touch()
c = tick(True)
assert c.count(' apply ')==1 and ' ingest ' in c and 'wiki-commit' not in c
Path('stale').unlink(); c = tick()
assert 'wiki-commit' in c and '.seen-sigs.tsv' in c and not tick()
assert (state/'ledger/receipts.json').is_file()
Path('proposal').touch(); source.touch(); (wiki/'F-001.md').write_text('baseline'); synced()
assert 'wiki-commit' in tick() and (wiki/'F-001.md').read_text()=='proposal'
Path('proposal').unlink(); source.touch(); Path('publishcrash').touch(); tick(True); Path('publishcrash').unlink()
assert (state/'publish.json').exists()
(wiki/'F-999.md').write_text('outside')
assert 'wiki-commit' not in tick(True) and 'F-999.md' in run('status')
(wiki/'F-999.md').write_text('review')
assert 'wiki-commit' in tick() and not (state/'publish.json').exists()
source.touch(); (wiki/'.lock').mkdir(); (wiki/'.lock/pid').write_text('99999999')
assert ' apply ' in tick() and not (wiki/'.lock').exists()
Path('editpublish').touch(); source.touch(); Path('proposal').touch()
# Apply is unchanged; the ingest publication must not replace the hand edit.
assert 'wiki-commit' not in tick(True) and (wiki/'F-001.md').read_text()=='manual'
Path('editpublish').unlink(); (wiki/'F-001.md').write_text('new'); tick()
Path('late').touch(); Path('proposal').unlink(); source.touch()
assert 'wiki-commit' in tick() and (wiki/'F-001.md').read_text()=='late review'
assert json.loads(Path('clean').read_text())['F-001.md']=='new'
assert all(not p.stat().st_mode & 0o077 for p in state.rglob('*'))
print('friction-live: ok')
PY
