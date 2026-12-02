"""Check the release tag and Android sequence against protected release history."""
import re
import subprocess
import sys
from pathlib import Path


def parse(text):
    versions = re.findall(r'^version:[ \t]*(\d+\.\d+\.\d+)\+([1-9]\d*)[ \t]*$', text, re.M)
    if len(versions) != 1: raise ValueError('expected one versionName+versionCode')
    return versions[0]


def check(tag, current, previous):
    name, code = parse(current)
    if tag != 'v' + name: raise ValueError('tag does not match pubspec')
    if any(int(code) <= int(parse(p)[1]) for p in previous):
        raise ValueError('versionCode must exceed previously tagged releases')


if __name__ == '__main__':
    tag = sys.argv[1]
    tags = subprocess.check_output(['git','tag','--list','v*'], text=True).splitlines()
    previous = (subprocess.check_output(['git','show',f'refs/tags/{t}:frontend/pubspec.yaml'],text=True)
                for t in tags if re.fullmatch(r'v\d+\.\d+\.\d+',t) and t != tag)
    check(tag, Path('frontend/pubspec.yaml').read_text(), previous)
