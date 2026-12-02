"""Publish one verified Android artifact to GitHub without replacing existing assets."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys


def sha(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def upload_missing(files, stored, upload):
    for path in files:
        if path.name in stored and stored[path.name] != 'sha256:' + sha(path):
            raise ValueError('existing GitHub digest different or unknown: ' + path.name)
    for path in files:
        if path.name not in stored:
            upload(path)  # Never --clobber.


def main(folder):
    tag = os.environ['GITHUB_REF_NAME']
    r = json.loads((folder / 'release.json').read_text())
    if r['version'] != tag or [f['name'] for f in r['files']] != ['app-release.apk', 'app-release.aab']:
        raise ValueError('artifact/tag mismatch')
    paths = [folder / f['name'] for f in r['files']]
    if any(sha(p) != f['sha256'] for p,f in zip(paths,r['files'])):
        raise ValueError('artifact digest mismatch')
    def gh(*args): return subprocess.check_output(['gh', *args], text=True, stderr=subprocess.PIPE)
    def view(): return json.loads(gh('release','view',tag,'--json','assets,isDraft'))
    try:
        state = view()
    except subprocess.CalledProcessError as exc:
        if exc.stderr.strip() != 'release not found': raise
        gh('release','create',tag,'--verify-tag','--draft','--title','JellIt '+tag,'--notes','Signed Android APK (direct install) and AAB (store).')
        state = view()
    stored = {a['name']:a.get('digest') for a in state['assets']}
    upload_missing(paths, stored, lambda p: gh('release','upload',tag,p))
    stored = {a['name']:a.get('digest') for a in view()['assets']}
    if any(stored.get(p.name) != 'sha256:'+f['sha256'] for p,f in zip(paths,r['files'])):
        raise ValueError('GitHub asset digest not confirmed')
    if state['isDraft']: gh('release','edit',tag,'--draft=false')


if __name__ == '__main__':
    main(Path(sys.argv[1]))
