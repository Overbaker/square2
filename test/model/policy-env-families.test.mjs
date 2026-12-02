import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { UNDECLARABLE_ENV, declaredEnvProblem } from '../../src/base/process.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { TODAY, cleanup, createRepo } from '../support/model-fixture.mjs';

after(cleanup);

/** Names that hold a refused family inside or at the end, but are no member of it. */
const LOOK_ALIKES = ['NODE_ENV', 'BUILD_DIR', 'DIGIT_COUNT', 'HOLD_DIR', 'MY_GIT_HASH', 'PNPM_HOME_X', 'MY_YARN_CACHE', 'APP_NPM_CONFIG', 'DATABASE_URL', 'REDIS_URL', 'NETRC_HINT', 'MY_KUBECONFIG'];

/** One or more names of every refused family, in upper and in lower case where it matters. */
const REFUSED = {
  'LD_ and DYLD_': ['LD_PRELOAD', 'ld_preload', 'DYLD_INSERT_LIBRARIES'],
  'GIT_': ['GIT_CONFIG_GLOBAL', 'git_dir'],
  'package manager settings': ['pnpm_config_node_options', 'PNPM_CONFIG_SCRIPT_SHELL', 'NPM_CONFIG_SCRIPT_SHELL', 'npm_config_node_options', 'YARN_RC_FILENAME', 'yarn_node_options'],
  'shells and interpreters': ['BASH_ENV', 'ENV', 'PYTHONSTARTUP', 'PYTHONINSPECT', 'NODE_PATH', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS', 'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'GCONV_PATH', 'PNPM_SCRIPT_SHELL'],
  'certificates': ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS'],
  'credential files': ['SSH_AUTH_SOCK', 'ssh_auth_sock', 'NETRC', 'PGPASSFILE', 'KUBECONFIG', 'DOCKER_CONFIG'],
  'credential words': ['API_KEY_FILE', 'AWS_ACCESS_KEY_ID', 'PRIVATE_REGISTRY', 'SERVICE_AUTH', 'SESSION_COOKIE', 'BEARER'],
};

test('UNDECLARABLE_ENV: every family is refused, in upper and lower case, and only where the family is anchored', () => {
  for (const [family, names] of Object.entries(REFUSED)) {
    for (const name of names) {
      assert.equal(UNDECLARABLE_ENV.test(name), true, `${family}: ${name}`);
      assert.deepEqual(declaredEnvProblem(name)?.denied, false, `${family}: ${name} is refused by this rule, not by the denied pattern`);
    }
  }
  for (const name of LOOK_ALIKES) {
    assert.equal(UNDECLARABLE_ENV.test(name), false, name);
    assert.equal(declaredEnvProblem(name), null, name);
  }
});

test('the model refuses the names that make pnpm, npm or yarn change what a program loads, and keeps the look-alikes', async () => {
  for (const name of ['pnpm_config_node_options', 'NPM_CONFIG_SCRIPT_SHELL', 'YARN_RC_FILENAME', 'JAVA_TOOL_OPTIONS', 'NETRC', 'KUBECONFIG']) {
    const repo = createRepo((m) => { m.policy.env = [name]; });
    const { diagnostics } = await loadModel(repo.root, { today: TODAY });
    assert.equal(diagnostics.length, 1, name);
    assert.match(diagnostics[0] ?? '', new RegExp(`^\\[S2-MODEL\\] \\.square2/policy\\.json env names ${name}, which changes how a program loads code`), name);
  }
  const repo = createRepo((m) => { m.policy.env = LOOK_ALIKES; });
  assert.deepEqual((await loadModel(repo.root, { today: TODAY })).diagnostics, []);
});

test('UNDECLARABLE_ENV: the names of round three are refused in upper and lower case, their look-alikes are not', () => {
  const refused = ['OPENSSL_CONF', 'OPENSSL_MODULES', 'COREPACK_HOME', 'COREPACK_NPM_REGISTRY', 'PYTHONUSERBASE', 'PYTHONPLATLIBDIR', 'PYTHONBREAKPOINT', 'PYTHONWARNINGS', 'PERLLIB', 'RUBYLIB', 'CLASSPATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'SSL_CLIENT_CERT', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'PREFIX', 'DESTDIR', 'MYSQL_PWD', 'GOOGLE_GHA_CREDS_PATH'];
  for (const name of [...refused, ...refused.map((n) => n.toLowerCase())]) {
    assert.equal(UNDECLARABLE_ENV.test(name), true, name);
    assert.deepEqual(declaredEnvProblem(name)?.denied, false, name);
  }
  for (const name of ['APP_NPM_CONFIG_X', 'APP_PNPM_CONFIG_X', 'MY_DYLD_X', 'MY_OPENSSL_X', 'MY_COREPACK_X', 'PREFIXED_NAME', 'MY_PREFIX', 'CLASSPATHS', 'MY_DESTDIR']) {
    assert.equal(UNDECLARABLE_ENV.test(name), false, name);
    assert.equal(declaredEnvProblem(name), null, name);
  }
});
