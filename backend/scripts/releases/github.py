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


def main(folder):
    tag = os.environ['GITHUB_REF_NAME']
    repo = os.environ['GITHUB_REPOSITORY']
    r = json.loads((folder / 'release.json').read_text())
    if r['version'] != tag or [f['name'] for f in r['files']] != ['app-release.apk', 'app-release.aab']:
        raise ValueError('artifact/tag mismatch')
    paths = [folder / f['name'] for f in r['files']]
    if any(sha(p) != f['sha256'] for p,f in zip(paths,r['files'])):
        raise ValueError('artifact digest mismatch')
    def gh(*args): return subprocess.check_output(['gh', *args], text=True, stderr=subprocess.PIPE,env={**os.environ,'GH_REPO':repo})
    def view(): return json.loads(gh('release','view',tag,'--json','databaseId,tagName'))
    try:
        state = view()
    except subprocess.CalledProcessError as exc:
        if exc.stderr.strip() != 'release not found': raise
        gh('release','create',tag,'--verify-tag','--draft','--title','JellIt '+tag,'--notes','Signed Android APK (direct install) and AAB (store).')
        state = view()
    release_id = state.get('databaseId')
    endpoint = f'repos/{repo}/releases/{release_id}'
    def stop(reason, assets=()):
        ids = ', '.join(f"{a.get('name','?')} asset_id={a.get('id','unknown')} state={a.get('state','unknown')}" for a in assets)
        raise ValueError(f'{repo} tag={tag} release/draft_id={release_id}: {reason}; {ids or "asset_id=unknown"}. '
                         f'Maintainer: inspect `gh api {endpoint}` and compare both sizes and SHA-256 with the original '
                         'android artifact release.json. After reconciliation, rerun only the original GitHub job '
                         '(Create GitHub Release); do not rebuild or rerun R2.')

    if state.get('tagName') != tag or type(release_id) is not int or release_id < 1:
        stop('unexpected GitHub release identity')
    def reconcile():
        # Re-read the entire release once on ambiguous state. Never act on the first
        # snapshot after seeing a starter, even if the other file was then absent.
        uncertain = []
        for read in range(2):
            try:
                release = json.loads(gh('api',endpoint))
            except (subprocess.CalledProcessError,json.JSONDecodeError):
                stop('cannot read release inventory',uncertain)
            if not isinstance(release,dict) or release.get('tag_name') != tag or release.get('id') != release_id or type(release.get('draft')) is not bool:
                stop('GitHub release identity or draft status changed',uncertain)
            assets = release.get('assets')
            if not isinstance(assets,list) or any(not isinstance(a,dict) or not a.get('name') for a in assets):
                stop('incomplete asset inventory',uncertain)
            missing, uncertain = [], []
            for path, file in zip(paths,r['files']):
                matches = [a for a in assets if a['name'] == path.name]
                if not matches:
                    missing.append(path)
                elif len(matches) != 1 or matches[0].get('state') != 'uploaded' or not matches[0].get('digest'):
                    uncertain.extend(matches)
                elif matches[0]['digest'] != 'sha256:'+file['sha256'] or matches[0].get('size') != path.stat().st_size:
                    stop('existing asset conflicts with original batch',matches)
            if not uncertain: return release['draft'], missing
            if read == 1: stop('unresolved same-name assets',uncertain)

    # Check both files before every add and before publishing. A competing add can
    # fail our non-clobbering upload; its result must be reconciled just like a 502.
    attempts = {p:0 for p in paths}
    while True:
        draft, missing = reconcile()
        if not missing:
            if draft: gh('release','edit',tag,'--draft=false')
            return
        if not draft:
            stop('published release is missing an immutable asset')
        p = missing[0]
        if attempts[p] == 2: stop('upload not confirmed: '+p.name)
        attempts[p] += 1
        try:
            gh('release','upload',tag,p)
        except subprocess.CalledProcessError:
            continue  # No delete, replacement or unconditional retry: read again first.


if __name__ == '__main__':
    main(Path(sys.argv[1]))
