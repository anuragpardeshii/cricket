"""Exercise the workflow's actual shell with deterministic curl responses.

Run with: python3 -m unittest discover -s scripts -p 'test_keep_render_awake.py'
Requires bash, jq and GNU timeout, matching the Ubuntu Actions runner.
"""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest


WORKFLOW = Path(__file__).resolve().parents[1] / '.github/workflows/keep-render-awake.yml'
# This workflow deliberately has a single, final run block. Test its shell
# directly without adding a YAML package to the project's runtime dependencies.
SCRIPT = textwrap.dedent(WORKFLOW.read_text().split('        run: |\n', 1)[1])
CHALLENGE = 'HTTP/2 429\r\nCf-Mitigated: challenge\r\nContent-Type: text/html\r\n\r\n'
HTML = '<html>Just a moment...</html>'


class KeepAwakeTest(unittest.TestCase):
    def run_check(self, *, headers='', body='', status='000', code=0, event='schedule'):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            curl = root / 'curl'
            curl.write_text(textwrap.dedent('''\
                #!/usr/bin/env python3
                import json, os, pathlib, sys
                fixture = json.loads(os.environ['CURL_FIXTURE'])
                args = sys.argv[1:]
                for flag, key in [('--dump-header', 'headers'), ('--output', 'body')]:
                    pathlib.Path(args[args.index(flag) + 1]).write_text(fixture[key])
                print(fixture['status'], end='')
                sys.exit(fixture['code'])
            '''))
            curl.chmod(0o755)
            summary = root / 'summary'
            # Stale data must never be mistaken for a new successful response.
            (root / 'cricket-health.json').write_text('{"status":"ok"}')
            env = dict(os.environ, PATH=f'{root}:{os.environ["PATH"]}',
                       RUNNER_TEMP=tmp, GITHUB_STEP_SUMMARY=str(summary),
                       GITHUB_EVENT_NAME=event,
                       CURL_FIXTURE=json.dumps(dict(headers=headers, body=body,
                                                    status=status, code=code)))
            result = subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', SCRIPT],
                                    env=env, capture_output=True, text=True, timeout=5)
            return result, summary.read_text()

    def test_verified_readiness(self):
        for headers in ['HTTP/2 200\r\n\r\n', CHALLENGE + 'HTTP/2 200\r\n\r\n']:
            with self.subTest(headers=headers):
                result, summary = self.run_check(headers=headers, body='{"status":"ok"}', status='200')
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('readiness confirmed', summary)
                self.assertNotIn('::warning::', result.stdout)

    def test_scheduled_challenges_are_explicitly_unknown(self):
        cases = [
            (CHALLENGE, '429', 22),
            (CHALLENGE.replace('429', '403'), '403', 22),
            (CHALLENGE * 8, '000', 28),  # Observed failed run: challenges then timeout.
            (CHALLENGE, '', 124),  # Hard time limit during retry sleep.
        ]
        for headers, status, code in cases:
            with self.subTest(status=status, code=code):
                result, summary = self.run_check(headers=headers, body=HTML, status=status, code=code)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('::warning::', result.stdout)
                self.assertIn('UNKNOWN', summary)
                self.assertNotIn('readiness confirmed', summary)

    def test_manual_checks_stay_strict(self):
        for code, status in [(22, '429'), (28, '000'), (124, '')]:
            with self.subTest(code=code):
                result, summary = self.run_check(headers=CHALLENGE, body=HTML,
                                                 status=status, code=code, event='workflow_dispatch')
                self.assertEqual(result.returncode, 1)
                self.assertIn('::error::', result.stdout)
                self.assertIn('UNKNOWN', summary)

    def test_other_failures_are_never_silenced(self):
        cases = [
            ('', '', '000', 28),
            ('', '', '', 124),
            ('', '', '000', 6),
            ('HTTP/2 429\r\n\r\n', HTML, '429', 22),
            ('HTTP/2 503\r\n\r\n', '{"detail":"Database unavailable"}', '503', 22),
            (CHALLENGE + 'HTTP/2 503\r\n\r\n', '', '503', 22),
            ('HTTP/2 503\r\n\r\n' + CHALLENGE, HTML, '429', 22),
            (CHALLENGE + 'HTTP/2 429\r\n\r\n', HTML, '429', 22),
            (CHALLENGE + 'HTTP/2 200\r\n\r\n', '', '200', 28),
            (CHALLENGE, HTML, '000', 60),  # Certificate failures stay fatal.
        ]
        for headers, body, status, code in cases:
            with self.subTest(headers=headers, status=status, code=code):
                result, summary = self.run_check(headers=headers, body=body, status=status, code=code)
                self.assertEqual(result.returncode, 1)
                self.assertIn('::error::', result.stdout)
                self.assertNotIn('::warning::', result.stdout)
                self.assertIn('check failed', summary)

    def test_invalid_200_response_is_not_healthy(self):
        for body in ['', HTML, '{}', '[]', 'null', '{"status":"error"}',
                     '{"status":"ok"}\n{"status":"ok"}']:
            with self.subTest(body=body):
                result, summary = self.run_check(headers='HTTP/2 200\r\n\r\n',
                                                 body=body, status='200')
                self.assertEqual(result.returncode, 1)
                self.assertIn('check failed', summary)


if __name__ == '__main__':
    unittest.main()
