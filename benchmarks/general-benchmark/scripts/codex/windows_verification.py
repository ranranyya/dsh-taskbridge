"""Windows fixture ACL preparation for newly created benchmark checkouts."""

from pathlib import Path
import re
import subprocess


FIXTURES = {
    'G3': 'dirty-repo',
    'S1': 'croner-s1',
    'M1': 'tsumiki-kanban',
    'M2': 'sphinx-m2',
    'L1': 'sphinx-l1',
}


def prepare_fixture(task, fixture, target):
    expected = FIXTURES.get(task)
    if not expected or Path(target).resolve() != (Path(fixture).resolve() / expected):
        raise ValueError('Windows fixture preparation requires a newly created benchmark checkout')
    identity = subprocess.check_output(['whoami.exe', '/user', '/fo', 'csv', '/nh'])
    sid = re.search(rb'S-1-5-(?:[0-9]+-)*[0-9]+', identity)
    if not sid:
        raise ValueError('The current Windows account SID could not be resolved')
    # The DSH backend needs WRITE_OWNER to apply its mandatory label. Only the
    # operator's account receives this right on the new fixture root.
    subprocess.run(['icacls.exe', str(target), '/grant', f'*{sid[0].decode("ascii")}:(WO)'],
                   check=True, stdout=subprocess.DEVNULL)
