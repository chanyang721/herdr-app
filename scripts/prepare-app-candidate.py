"""Prepare a source tag from upstream master and the owner's current ready pull requests."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess


FORK = 'chanyang721/herdr-app'
UPSTREAM = 'herdrdev/herdr-app'
REVIEWED_BASE = 'a020822f51e4c0d9834df0f1e37bf89bda53d435'
REVIEWED_PRS = [(1467, '88509c91da5d9b2f9b7fb275b4b11081034d3deb'),
                (1470, '131fb96c8c1abca6b5b455d9c7f59560381842c8')]
REVIEWED_MERGE = '38a4e19f6a5221994d3aac0a4f4cf017b97fac36'
FIRST_BUILD = '835f17bf36b4076887f3b64ccb576d9e65c7e78f'
REVIEWED_TREE = 'acd33dc59bb8fe9568ea50c9adb79462bfa6a17a'


def run(*cmd):
    return subprocess.check_output(cmd, text=True).strip()


def api(path, *opts):
    return json.loads(run('gh', 'api', *opts, path))


def main():
    if os.environ.get('GITHUB_REPOSITORY') != FORK or os.environ.get('GITHUB_REF') != 'refs/heads/master':
        raise SystemExit('run on the fork default branch')
    control = run('git', 'rev-parse', 'HEAD')
    upstream = f'https://github.com/{UPSTREAM}.git'
    base = api(f'repos/{UPSTREAM}/commits/master')['sha']
    pages = api(f'repos/{UPSTREAM}/pulls?state=open&base=master&per_page=100', '--paginate', '--slurp')
    prs = sorted((int(p['number']), p['head']['sha']) for page in pages for p in page
                 if p['user']['login'] == FORK.split('/')[0] and not p['draft']
                 and (p['head'].get('repo') or {}).get('full_name') == FORK)
    version = json.loads(run('curl', '-qfsS', '--proto', '=https', '--max-time', '30',
                             'https://releases.herdr.dev/app/latest.json'))['version']
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version):
        raise ValueError('unrecognized distribution version')
    if not all(re.fullmatch('[a-f0-9]{40}', sha) for sha in [control, base, *(s for _, s in prs)]):
        raise ValueError('malformed commit')
    if (base, prs, version) == (REVIEWED_BASE, REVIEWED_PRS, '0.1.18'):
        # The two native jobs for the reviewed seed were dispatched before enabling the schedule.
        runs = api(f'repos/{FORK}/actions/workflows/release.yml/runs?head_sha={FIRST_BUILD}&event=workflow_dispatch')
        for item in runs['workflow_runs']:
            if item['head_sha'] == FIRST_BUILD and item['head_branch'] == 'build/upstream-prs':
                if item['status'] != 'completed' or item['conclusion'] == 'success':
                    return
                raise SystemExit('HOLD: the reviewed seed build failed')
    inputs = json.dumps([control, base, version, prs], separators=(',', ':'))
    tag = 'app-sync-' + hashlib.sha256(inputs.encode()).hexdigest()
    run('git', 'fetch', '--no-tags', upstream, base)
    run('git', 'checkout', '--detach', base)
    for number, sha in prs:
        run('git', 'fetch', '--no-tags', upstream, f'refs/pull/{number}/head')
        if run('git', 'rev-parse', 'FETCH_HEAD') != sha:
            raise ValueError(f'PR {number} changed; retry')
    if (base, prs) == (REVIEWED_BASE, REVIEWED_PRS):
        # These exact three inputs required a reviewed three-file conflict resolution.
        run('git', 'fetch', '--no-tags', 'origin', REVIEWED_MERGE)
        if run('git', 'rev-parse', REVIEWED_MERGE + '^{tree}') != REVIEWED_TREE:
            raise ValueError('reviewed tree differs')
        for sha in [base, *(s for _, s in prs)]:
            run('git', 'merge-base', '--is-ancestor', sha, REVIEWED_MERGE)
        run('git', 'read-tree', '--reset', '-u', REVIEWED_MERGE)
    else:
        for number, sha in prs:
            try:
                run('git', 'merge', '--no-edit', '--no-ff', sha)
            except subprocess.CalledProcessError:
                raise SystemExit(f'HOLD: PR {number} requires a new conflict resolution') from None
    # Candidate sources cannot introduce workflows on a fork on which the preparer may push tags.
    run('git', 'rm', '-rqf', '--ignore-unmatch', '--', '.github/workflows')
    run('git', 'restore', '--source', control, '--staged', '--worktree', '--', '.github/workflows/native-app.yml')
    tree = run('git', 'write-tree')
    parents = list(dict.fromkeys([control, base, *(s for _, s in prs)]))
    commit = run('git', 'commit-tree', tree, *(x for p in parents for x in ('-p', p)),
                 '-m', 'build(app): integrate upstream and ready patches')
    run('git', 'diff', '--exit-code', control, commit, '--', '.github/workflows/native-app.yml')
    if run('git', 'ls-tree', '--name-only', commit + ':.github/workflows') != 'native-app.yml':
        raise ValueError('unexpected workflow in candidate')
    existing = run('git', 'ls-remote', '--refs', 'origin', 'refs/tags/' + tag)
    if existing:
        run('git', 'fetch', '--no-tags', 'origin', 'refs/tags/' + tag)
        commit = run('git', 'rev-parse', 'FETCH_HEAD')
        if run('git', 'rev-parse', commit + '^{tree}') != tree or run('git', 'show', '-s', '--format=%P', commit).split() != parents:
            raise ValueError('existing candidate tag differs; refusing to overwrite')
    else:
        run('git', 'push', 'origin', f'{commit}:refs/tags/{tag}')
    with Path(os.environ['GITHUB_OUTPUT']).open('a', encoding='utf-8') as out:
        print(f'tag={tag}', file=out)


if __name__ == '__main__':
    main()
