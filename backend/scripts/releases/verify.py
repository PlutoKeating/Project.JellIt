"""Emit a reader-v1 slot only after inspecting both signed files from the build."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from version import parse

CERT = '9d9018a5c2f5e2e64563ee3681a6b395f2e6ff9e387fda40172a0502a369d6b3'
PACKAGE = 'com.jnify.jnify_app'
BUNDLETOOL = 'a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29'

# First migration: original public tag assets, not a fresh build from that tag.
ARCHIVE = {
    'v0.2.0': {
        'app-release.apk': (56553562, '342c352d758563a5f2db7f605ed4b505cc78ef1996b5b5ca53093dd9d60264e4'),
        'app-release.aab': (54169293, '60c9fce8c413a7fd0c9af1b37adb6c3ea456448f0a96647e18017fdffd9d7eab')},
    'v0.3.0': {
        'app-release.apk': (58142654, '56f85c1aefc555669903878ebbdcca8e382a8a80220da52f10c1da10a9d3279e'),
        'app-release.aab': (55760954, '473f117247766df4dccf645c38e23911a1710108b87778b360eecbefb30eafab')},
}


def check_archive(tag, files):
    measured = {f['name']: (f['size'], f['sha256']) for f in files}
    if tag in ARCHIVE and measured != ARCHIVE[tag]:
        raise ValueError('original migration assets required')


def digest(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def run(*args):
    return subprocess.check_output(args, text=True)


def verify(tag, pubspec, apk, aab):
    name, code = parse(pubspec.read_text())
    require(tag == 'v' + name, 'tag mismatch')
    require(apk.name == 'app-release.apk' and aab.name == 'app-release.aab', 'wrong asset names')
    certs = run('apksigner', 'verify', '--verbose', '--print-certs', apk)
    require(re.findall(r'^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]+)$', certs, re.M) == [CERT], 'unexpected APK signer')
    badging = run('aapt', 'dump', 'badging', apk)
    require(re.findall(r"^package: name='([^']+)' versionCode='([^']+)' versionName='([^']+)'", badging, re.M) == [(PACKAGE, code, name)], 'APK identity mismatch')
    jar = Path(os.environ['BUNDLETOOL_JAR'])
    require(digest(jar) == BUNDLETOOL, 'unexpected bundletool jar')
    # Read every payload entry using JarFile verification; a self-signed release cert
    # is anchored to the same public pin as the APK, not to the JVM's CA store.
    run('java', Path(__file__).with_name('VerifyBundle.java'), aab, CERT)
    manifest = ET.fromstring(run('java', '-jar', jar, 'dump', 'manifest', '--module=base', '--bundle=' + str(aab)))
    ns = '{http://schemas.android.com/apk/res/android}'
    require((manifest.get('package'), manifest.get(ns+'versionCode'), manifest.get(ns+'versionName')) == (PACKAGE, code, name), 'AAB identity mismatch')
    files = [dict(name=p.name, purpose=purpose, size=p.stat().st_size, sha256=digest(p)) for p, purpose in [(apk, 'install'), (aab, 'store')]]
    check_archive(tag, files)
    return dict(version=tag, sequence=int(code), platform='android', arch='universal', signature='embedded', notes='', files=files)


if __name__ == '__main__':
    print(json.dumps(verify(sys.argv[1], *(Path(p) for p in sys.argv[2:]))))
