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


def positive_id(value):
    return type(value) is int and value > 0


def starter(draft, asset):
    return (draft is True and asset.get('state') == 'starter' and type(asset.get('size')) is int
            and asset['size'] == 0 and positive_id(asset.get('id')) and asset.get('digest') is None)


def named_assets(release):
    assets = {a['name']:a for a in release['assets']}
    if len(assets) != len(release['assets']): raise ValueError('ambiguous GitHub asset names')
    return assets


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
    release_id = state['databaseId']
    if state['tagName'] != tag or not positive_id(release_id): raise ValueError('unexpected GitHub release identity')
    def current():
        release = json.loads(gh('api',f'repos/{repo}/releases/{release_id}'))
        if release['tag_name'] != tag or release['id'] != release_id: raise ValueError('GitHub release identity changed')
        return release

    release = current()
    assets = named_assets(release)
    stored, repair = {}, {}
    for p in paths:
        asset = assets.get(p.name)
        if asset is None: continue
        if asset.get('state') == 'uploaded' and asset.get('size') == p.stat().st_size:
            stored[p.name] = asset.get('digest')
        elif starter(release['draft'], asset):
            repair[p.name] = asset['id']
        else: raise ValueError('unsafe GitHub asset state: ' + p.name)

    def upload(p):
        if p.name in repair:
            fresh = current()  # Confirm membership, draft, name, size and REST id immediately before DELETE.
            stub = named_assets(fresh).get(p.name)
            if not stub or stub.get('id') != repair[p.name] or not starter(fresh['draft'],stub):
                raise ValueError('GitHub draft placeholder changed: ' + p.name)
            gh('api','--method','DELETE',f'repos/{repo}/releases/assets/{repair[p.name]}')
        gh('release','upload',tag,p)

    upload_missing(paths, stored, upload)
    fresh = current()
    assets = named_assets(fresh)
    if any(assets.get(p.name,{}).get('state') != 'uploaded' or assets[p.name].get('digest') != 'sha256:'+f['sha256'] for p,f in zip(paths,r['files'])):
        raise ValueError('GitHub asset digest not confirmed')
    if fresh['draft']: gh('release','edit',tag,'--draft=false')


if __name__ == '__main__':
    main(Path(sys.argv[1]))
