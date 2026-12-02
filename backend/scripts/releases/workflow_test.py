import json
from pathlib import Path
import unittest
import tempfile
import hashlib
import os
import subprocess
from unittest.mock import patch
import yaml


class ReleaseGraph(unittest.TestCase):
    def exercise_draft(self, variant):
        from github import main
        # Local gh command double. Only these tag/asset endpoints are supported.
        tag, repo = 'v4.0.0', 'example/jellit'
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            files = []
            for name in ['app-release.apk','app-release.aab']:
                (folder/name).write_bytes(f'signed:{name}'.encode())
                files.append({'name':name,'sha256':hashlib.sha256((folder/name).read_bytes()).hexdigest()})
            (folder/'release.json').write_text(json.dumps({'version':tag,'files':files}))
            apk, aab = files
            good = {'id':91,'name':apk['name'],'size':(folder/apk['name']).stat().st_size,'state':'uploaded','digest':'sha256:'+apk['sha256']}
            stub = {'id':92,'name':aab['name'],'size':0,'state':'starter','digest':None}
            release = {'id':42,'tag_name':tag,'draft':True,'assets':[good]}
            if variant!='retry': release['assets'].append(stub)
            if variant=='public': release['draft']=False
            if variant=='nonzero': stub['size']=1
            if variant=='unknown': stub.pop('state')
            if variant=='no-id': stub.pop('id')
            if variant=='wrong-tag': release['tag_name']='v3.0.0'
            if variant=='uploaded': stub.update(state='uploaded',digest='sha256:'+'1'*64)
            if variant=='other-conflicts': good['digest']='sha256:'+'1'*64
            actions=[]; reads=0
            def gh(command, **kwargs):
                nonlocal reads
                cmd=list(map(str,command[1:]))
                if cmd[:3]==['release','view',tag]:
                    return json.dumps({'tagName':release['tag_name'],'databaseId':42,'isDraft':release['draft'],'assets':release['assets']})
                if cmd==['api',f'repos/{repo}/releases/42']:
                    reads+=1
                    if reads==2 and variant=='published-between': release['draft']=False
                    if reads==2 and variant=='replaced-between': stub['id']=93
                    if reads==2 and variant=='uploaded-between': stub.update(state='uploaded',size=1)
                    if reads==2 and variant=='unknown-between': stub.pop('state')
                    if reads==2 and variant=='different-release': release['id']=43
                    return json.dumps(release)
                if cmd==['api','--method','DELETE',f'repos/{repo}/releases/assets/92']:
                    self.assertTrue(release['draft']); self.assertIn(stub,release['assets'])
                    actions.append('delete:92'); release['assets'].remove(stub); return ''
                if cmd==['release','upload',tag,str(folder/aab['name'])]:
                    self.assertNotIn(stub,release['assets']); actions.append('upload:aab')
                    if variant=='retry' and actions==['upload:aab']:
                        release['assets'].append(stub); raise subprocess.CalledProcessError(1,cmd,stderr='HTTP 502')
                    release['assets'].append({**stub,'id':94,'state':'uploaded','size':(folder/aab['name']).stat().st_size,'digest':'sha256:'+aab['sha256']}); return ''
                if cmd==['release','edit',tag,'--draft=false']:
                    release['draft']=False; actions.append('publish'); return ''
                self.fail(cmd)
            with patch.dict(os.environ,GITHUB_REF_NAME=tag,GITHUB_REPOSITORY=repo), patch('github.subprocess.check_output',side_effect=gh):
                if variant=='retry':
                    with self.assertRaises(subprocess.CalledProcessError): main(folder)
                    main(folder); main(folder)
                    self.assertEqual(actions,['upload:aab','delete:92','upload:aab','publish'])
                    self.assertIn(good,release['assets'])
                else:
                    with self.assertRaises(ValueError): main(folder)
                    self.assertEqual(actions,[])

    def test_github_draft_starter_recovers_after_502(self):
        self.exercise_draft('retry')

    def test_github_refuses_ambiguous_or_non_draft_repairs(self):
        for variant in ('public','nonzero','unknown','no-id','wrong-tag','uploaded','other-conflicts','published-between','replaced-between','uploaded-between','unknown-between','different-release'):
            with self.subTest(variant=variant): self.exercise_draft(variant)

    def test_migration_refuses_signed_but_different_historical_build(self):
        from verify import check_archive
        with self.assertRaises(ValueError):
            check_archive('v0.3.0', [{'name':'app-release.apk','size':58142654,'sha256':'0'*64}])

    def test_tag_gate_checks_sequence_before_both_destinations(self):
        from version import check
        check('v0.1.8', 'version: 0.1.8+8', ['version: 1.0.0+7'])
        with self.assertRaises(ValueError): check('v1.2.0', 'version: 1.2.0+6', ['version: 0.3.0+6'])
        with self.assertRaises(ValueError): check('v1.3.0', 'version: 1.2.0+7', [])

    def test_partial_github_retry_does_not_replace_an_asset(self):
        from github import upload_missing
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            apk, aab = [root / ('app-release.' + ext) for ext in ('apk','aab')]
            for p in (apk,aab): p.write_bytes(p.name.encode())
            uploaded = []
            def upload(p):
                if p == aab: raise ConnectionError('upload failed')
                uploaded.append(p)
            with self.assertRaises(ConnectionError): upload_missing([apk,aab], {}, upload)
            import hashlib
            stored = {apk.name: 'sha256:' + hashlib.sha256(apk.read_bytes()).hexdigest()}
            upload_missing([apk,aab], stored, uploaded.append)
            self.assertEqual(uploaded, [apk,aab])
            apk.write_bytes(b'changed')
            with self.assertRaises(ValueError): upload_missing([apk,aab], stored, uploaded.append)

    def test_two_writers_only_need_one_immutable_verified_artifact(self):
        workflow = yaml.safe_load((Path(__file__).resolve().parents[3] / '.github/workflows/release-frontend.yml').read_text())
        jobs = workflow['jobs']
        for dest in ('release', 'official'):
            self.assertEqual(jobs[dest]['needs'], ['android'])
            downloads = [step for step in jobs[dest]['steps'] if step.get('uses', '').startswith('actions/download-artifact@')]
            self.assertEqual([d['with']['artifact-ids'] for d in downloads], ['${{ needs.android.outputs.artifact_id }}'])
            self.assertNotIn('flutter build', json.dumps(jobs[dest]))
        self.assertNotIn('JELLIT_PUBLISH_TOKEN', json.dumps(jobs['release']))
        self.assertNotIn('ANDROID_KEYSTORE', json.dumps(jobs['official']))
        self.assertFalse(jobs['official']['concurrency']['cancel-in-progress'])
        self.assertEqual(jobs['official']['concurrency']['queue'], 'max')


if __name__ == '__main__':
    unittest.main()
