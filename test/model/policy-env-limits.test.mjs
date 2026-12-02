import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { UNDECLARABLE_ENV } from '../../src/base/process.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { TODAY, cleanup, createRepo } from '../support/model-fixture.mjs';

after(cleanup);

/** @param {unknown} env @param {boolean} [present] */
async function loaded(env, present = true) {
  const repo = createRepo((m) => { if (present) m.policy.env = env; });
  return loadModel(repo.root, { today: TODAY });
}

const UNDECLARABLE_INSTEAD = 'remove the name from env: a variable that changes how a program loads code, which shell runs its scripts, which certificates it trusts or which credentials it uses (LD_*, DYLD_*, GIT_*, PNPM_CONFIG_*, NPM_CONFIG_*, YARN_*, NODE_PATH, the options of Java, Perl and Ruby, NODE_EXTRA_CA_CERTS, SSH_AUTH_SOCK, NETRC, KUBECONFIG, or the word API_KEY, ACCESS_KEY, PRIVATE, AUTH, COOKIE or BEARER) is no setting of a test run; set it in the command itself if a program needs it';

test('policy.env: names that change how a program loads code, what git does or which credentials it uses are S2-MODEL, in every family', async () => {
  const families = {
    'LD_': ['LD_PRELOAD', 'ld_library_path'],
    'DYLD_': ['DYLD_INSERT_LIBRARIES'],
    'shell and interpreters': ['BASH_ENV', 'ENV', 'PYTHONSTARTUP', 'PYTHONINSPECT', 'NODE_PATH'],
    'GIT_': ['GIT_DIR', 'GIT_SSH_COMMAND'],
    'SSH agent': ['SSH_AUTH_SOCK'],
    'credential words': ['API_KEY_FILE', 'AWS_ACCESS_KEY_ID', 'PRIVATE_REGISTRY', 'SERVICE_AUTH', 'AUTH_MODE', 'SESSION_COOKIE', 'BEARER'],
  };
  for (const [family, names] of Object.entries(families)) {
    for (const name of names) {
      const model = await loaded(['VITEST_MAX_WORKERS', name]);
      assert.deepEqual(model.diagnostics, [`[S2-MODEL] .square2/policy.json env names ${name}, which changes how a program loads code, what git does or which credentials it uses, so a model may not declare it — Instead: ${UNDECLARABLE_INSTEAD}`], `${family}: ${name}`);
    }
  }
});

test('policy.env: names that only look alike stay allowed', async () => {
  const allowed = ['DATABASE_URL', 'ENVIRONMENT', 'GITLAB_PORT', 'AUTHOR_NAME', 'OAUTH_CALLBACK_PORT', 'PRIVATELY_X', 'NODE_PATHS', 'VITEST_MAX_WORKERS'];
  assert.deepEqual((await loaded(allowed)).diagnostics, []);
  for (const name of allowed) assert.equal(UNDECLARABLE_ENV.test(name), false, name);
});

test('policy.env: a denied name in lower case is refused at load', async () => {
  const model = await loaded(['github_token']);
  assert.equal(model.diagnostics.length, 1);
  assert.match(model.diagnostics[0] ?? '', /^\[S2-MODEL\] \.square2\/policy\.json env names github_token, which the denied pattern of started programs matches/);
});

test('policy.env: a model without env gets no default, so its digest stays the one it had', async () => {
  const without = await loaded(undefined, false);
  const empty = await loaded([]);
  assert.deepEqual([without.diagnostics, empty.diagnostics], [[], []]);
  assert.equal(Object.hasOwn(without.policy, 'env'), false);
  assert.notEqual(without.digest, empty.digest, 'an empty list is a value of its own, not a default');
});
