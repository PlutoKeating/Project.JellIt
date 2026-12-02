import json
from pathlib import Path
import unittest
import tempfile
import yaml


class ReleaseGraph(unittest.TestCase):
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
