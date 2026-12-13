const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { PassThrough, Writable } = require('node:stream');
const { test } = require('node:test');
const commands = require('../src/commands');
const usage = require('../src/usage');
const { maskEmail, normalizeAccount, readAccounts, validateName, writeAccounts } = require('../src/accounts');
const { tokenExpiresSoon } = require('../src/refresh');
const { getUsageRowColor } = commands;
const { ACCOUNT_USAGE_STATES } = usage;

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cid');

// 为每个用例创建隔离 HOME，避免污染真实 Codex 配置。
const makeTempHome = () => {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codex-id-test-'));
};

// 生成测试用的无签名 JWT，只用于让解析逻辑读取 payload。
const makeJwt = (email) => {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const payloadValue = typeof email === 'string' ? { email } : email;
  const payload = Buffer.from(JSON.stringify(payloadValue)).toString('base64url');
  return `${header}.${payload}.signature`;
};

const writeAuth = (homeDir, email, extraTokens = {}) => {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const auth = {
    tokens: {
      id_token: makeJwt(email),
      ...extraTokens,
    },
  };
  fs.writeFileSync(
    path.join(homeDir, 'auth.json'),
    JSON.stringify(auth),
    { mode: 0o600 },
  );
  syncTestStoreFromAccountFixtureDir(homeDir, auth);
};

const syncTestStoreFromAccountFixtureDir = (homeDir, auth) => {
  const parts = homeDir.split(path.sep);
  const index = parts.lastIndexOf('.codex-test-accounts');
  if (index < 1) return;
  if (parts[index + 1] && parts[index + 1].startsWith('.')) return;
  const home = parts.slice(0, index).join(path.sep) || path.sep;
  const env = { HOME: home };
  const existing = readAccounts(env).filter((account) => account.id !== normalizeAccount(auth).id);
  writeAccounts([...existing, normalizeAccount(auth)], env);
};

// 用例按账号显示名声明额度，这里换成账号的内部标识。
const stubUsage = (results) => async (accounts) => results.map((result) => {
  return { ...result, key: accounts.find((account) => account.id === result.key).key };
});

const writeUsageAuth = (homeDir, email) => {
  writeAuth(homeDir, email, {
    access_token: `access-token-${email}`,
    account_id: `account-${email}`,
  });
};

const writePersonalAccessTokenAccount = (home, token) => {
  const auth = {
    OPENAI_API_KEY: null,
    personal_access_token: token,
  };
  writeAccounts([...readAccounts({ HOME: home }), normalizeAccount(auth)], { HOME: home });
  return auth;
};

const makeAccessToken = (expiresInSeconds) => {
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  return makeJwt({ exp });
};

const writeAuthWithIdentity = (homeDir, identityPayload, extraTokens = {}) => {
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const auth = {
    tokens: {
      id_token: makeJwt(identityPayload),
      ...extraTokens,
    },
  };
  fs.writeFileSync(path.join(homeDir, 'auth.json'), JSON.stringify(auth), { mode: 0o600 });
  syncTestStoreFromAccountFixtureDir(homeDir, auth);
};

const readAccountsFile = (home) => {
  return JSON.parse(fs.readFileSync(path.join(home, '.codex', 'codex-id.json'), 'utf8'));
};

const writeFakeCodex = (binDir) => {
  const binPath = path.join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  if (process.platform === 'win32') {
    fs.writeFileSync(binPath, '@echo off\r\nexit /b 0\r\n');
  } else {
    fs.writeFileSync(binPath, '#!/usr/bin/env sh\nexit 0\n', { mode: 0o755 });
  }
  return binPath;
};

// 伪造 `codex login`，让 add 命令可以在测试里写入临时 auth.json。
const writeFakeCodexWithLogin = (binDir, email, extraPayload = {}) => {
  const authJson = JSON.stringify({
    tokens: {
      id_token: makeJwt(email),
      ...extraPayload,
    },
  });
  const binPath = path.join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  if (process.platform === 'win32') {
    // cmd 的 echo 转义不了 JSON 里的引号，交给 node 写文件。
    const script = path.join(binDir, 'fake-codex.js');
    fs.writeFileSync(script, `if (process.argv[2] !== 'login') process.exit(1);
const fs = require('node:fs');
fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
fs.writeFileSync(require('node:path').join(process.env.CODEX_HOME, 'auth.json'), ${JSON.stringify(authJson)});
`);
    fs.writeFileSync(binPath, `@echo off\r\n"${process.execPath}" "%~dp0fake-codex.js" %*\r\n`);
  } else {
    fs.writeFileSync(
      binPath,
      `#!/usr/bin/env sh
if [ "$1" = "login" ]; then
  mkdir -p "$CODEX_HOME"
  cat <<'EOF' > "$CODEX_HOME/auth.json"
${authJson}
EOF
  exit 0
fi
exit 1
`,
      { mode: 0o755 },
    );
  }
  return binPath;
};

// 通过真实 CLI 入口执行命令，覆盖参数解析和 stdout/stderr 行为。
const runCli = (args, options = {}) => {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      CX_PROGRESS: '0',
      NO_COLOR: '1',
      // 指向本地关闭端口，避免用例读取本机系统代理或访问外网。
      HTTPS_PROXY: 'http://127.0.0.1:9',
      https_proxy: 'http://127.0.0.1:9',
      NO_PROXY: '',
      no_proxy: '',
      ...options.env,
      // Windows 上 cid 优先读 USERPROFILE，跟随用例指定的 HOME，免得读到真实用户目录。
      ...(options.env && options.env.HOME ? { USERPROFILE: options.env.HOME } : {}),
    },
    input: options.input,
  });
  return result;
};

test('cid without a command shows help, and help is no longer a command', () => {
  const result = runCli([]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /cid v\S+ - Codex 账号切换助手/);
  assert.match(result.stdout, /cid list\|l/);
  assert.doesNotMatch(result.stdout, /\bcx\b|cid help/);
  for (const flag of ['help', '-h', '--help']) {
    const removed = runCli([flag]);
    assert.equal(removed.status, 1);
    assert.match(removed.stderr, /未知命令/);
  }
});

test('cid without a command shows version and skips the update check outside a terminal', () => {
  const { version } = require('../package.json');
  const result = runCli([]);
  assert.equal(result.status, 0);
  assert.ok(result.stdout.startsWith(`cid v${version} - `));
  // runCli 的 stdout 是管道：不检查更新，也就不读代理、不提示。
  assert.equal(result.stderr, '');
});

test('checkUpdate reports only a strictly newer registry version', async () => {
  const { checkUpdate } = require('../src/update');
  const registry = (version) => async () => ({ ok: true, json: async () => ({ version }) });
  assert.match(await checkUpdate(registry('0.10.0'), '0.9.3'), /发现新版本 v0\.10\.0（当前 v0\.9\.3）/);
  assert.equal(await checkUpdate(registry('0.3.0'), '0.3.0'), '');
  assert.equal(await checkUpdate(registry('0.2.9'), '0.3.0'), '');
  await assert.rejects(checkUpdate(async () => ({ ok: false, status: 503 }), '0.3.0'), /HTTP 503/);
});

test('maskEmail keeps the first and last character of the name and the domain', () => {
  assert.equal(maskEmail('alice.wang@example.com'), 'a********g@example.com');
  assert.equal(maskEmail('ab@x.com'), 'a*@x.com');
  assert.equal(maskEmail('a@x.com'), '*@x.com');
  assert.equal(maskEmail('not-an-email'), 'not-an-email');
});

test('list shows sorted accounts and marks the current account', () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');

  writeAuth(path.join(accountsRoot, 'zoe@example.com'), 'zoe@example.com');
  writeAuth(path.join(accountsRoot, 'alice@example.com'), 'alice@example.com');
  writeAuth(path.join(home, '.codex'), 'alice@example.com');

  const result = runCli(['list'], {
    env: {
      HOME: home,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No\.\s+Account\s+Plan/);
  assert.match(result.stdout, /1\*\s+a\*{3}e@example\.com\s+离线/);
  assert.match(result.stdout, /2\s+z\*e@example\.com\s+离线/);
  // 终端输出只显示脱敏邮箱。
  assert.doesNotMatch(result.stdout, /alice@example\.com|zoe@example\.com/);
});

test('list ignores hidden account directories', () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, '.backup'), 'backup@example.com');
  writeAuth(path.join(accountsRoot, 'a@example.com'), 'a@example.com');

  const result = runCli(['list'], {
    env: {
      HOME: home,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1\s+\*@example\.com\s+离线/);
  assert.doesNotMatch(result.stdout, /b\*{4}p@example\.com|backup@example\.com/);
});

test('list shows progress on stderr when progress is forced', () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'a@example.com'), 'a@example.com');

  const result = runCli(['list'], {
    env: {
      HOME: home,
      CX_PROGRESS: '1',
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /正在查询账号额度/);
});

test('codex-id.json stores only auth objects without derived identity fields', () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'a@example.com'), 'a@example.com');

  const store = readAccountsFile(home);

  assert.equal(store.version, 1);
  assert.equal(store.accounts.length, 1);
  assert.deepEqual(Object.keys(store.accounts[0]), ['tokens']);
  assert.equal(store.accounts[0].tokens.id_token, makeJwt('a@example.com'));
});

test('tokenExpiresSoon refreshes expired and near-expiry access tokens only', () => {
  assert.equal(tokenExpiresSoon({ tokens: { access_token: makeAccessToken(-1) } }), true);
  assert.equal(tokenExpiresSoon({ tokens: { access_token: makeAccessToken(3600) } }), true);
  assert.equal(tokenExpiresSoon({ tokens: { access_token: makeAccessToken(172800) } }), false);
});

test('list refreshes near-expiry account auth before loading usage', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  const oldAccessToken = makeAccessToken(-1);
  const newAccessToken = makeAccessToken(172800);
  writeAuth(path.join(accountsRoot, 'current@example.com'), 'current@example.com', {
    access_token: oldAccessToken,
    refresh_token: 'refresh-current',
    account_id: 'account-current',
  });
  writeAuth(path.join(home, '.codex'), 'current@example.com', {
    access_token: oldAccessToken,
    refresh_token: 'refresh-current',
    account_id: 'account-current',
  });

  const refreshCalls = [];
  const refreshFetch = async (url, options) => {
    refreshCalls.push({ url, body: options.body.toString(), headers: options.headers });
    return {
      ok: true,
      json: async () => ({
        access_token: newAccessToken,
        refresh_token: 'refresh-next',
      }),
    };
  };
  const usageFetch = async (url, options) => {
    assert.equal(options.headers.Authorization, `Bearer ${newAccessToken}`);
    return {
      ok: true,
      json: async () => ({
        plan_type: 'pro',
        rate_limit: {
          primary_window: { used_percent: 10, limit_window_seconds: 18000 },
          secondary_window: { used_percent: 20, limit_window_seconds: 604800 },
        },
      }),
    };
  };

  await commands.listAccounts({
    HOME: home,
    CX_PROGRESS: '0',
  }, new Writable({ write(chunk, encoding, callback) { callback(); } }), { refreshFetch, usageFetch });

  assert.equal(refreshCalls.length, 1);
  assert.match(refreshCalls[0].url, /\/oauth\/token$/);
  assert.match(refreshCalls[0].body, /grant_type=refresh_token/);
  assert.match(refreshCalls[0].body, /refresh_token=refresh-current/);
  assert.equal(refreshCalls[0].headers['Content-Type'], 'application/x-www-form-urlencoded');

  const storedAuth = readAccounts({ HOME: home })[0].auth;
  assert.equal(storedAuth.tokens.access_token, newAccessToken);
  assert.equal(storedAuth.tokens.refresh_token, 'refresh-next');
  const activeAuth = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'));
  assert.equal(activeAuth.tokens.access_token, newAccessToken);
});

test('list skips refresh when access token has more than one day left', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  const accessToken = makeAccessToken(172800);
  writeAuth(path.join(accountsRoot, 'fresh@example.com'), 'fresh@example.com', {
    access_token: accessToken,
    refresh_token: 'refresh-fresh',
    account_id: 'account-fresh',
  });

  let refreshCalls = 0;
  await commands.listAccounts({
    HOME: home,
    CX_PROGRESS: '0',
  }, new Writable({ write(chunk, encoding, callback) { callback(); } }), {
    refreshFetch: async () => { refreshCalls += 1; },
    usageFetch: async () => ({ ok: false, status: 401 }),
  });

  assert.equal(refreshCalls, 0);
  assert.equal(readAccounts({ HOME: home })[0].auth.tokens.access_token, accessToken);
});

test('list reports refresh failure and continues with old auth', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  const accessToken = makeAccessToken(-1);
  writeAuth(path.join(accountsRoot, 'expired@example.com'), 'expired@example.com', {
    access_token: accessToken,
    refresh_token: 'refresh-expired',
    account_id: 'account-expired',
  });

  const stderr = [];
  await commands.listAccounts({
    HOME: home,
    CX_PROGRESS: '0',
  }, new Writable({ write(chunk, encoding, callback) { callback(); } }), {
    errOutput: { write: (value) => stderr.push(value) },
    refreshFetch: async () => ({ ok: false, status: 401 }),
    usageFetch: async () => ({ ok: false, status: 401 }),
  });

  assert.match(stderr.join(''), /续期失败：e\*{5}d@example\.com：刷新接口返回 401/);
  assert.equal(readAccounts({ HOME: home })[0].auth.tokens.access_token, accessToken);
});

test('list renders usage columns and light gray cooling rows', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'free@example.com'), 'free@example.com');

  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = stubUsage([{
    key: 'free@example.com',
    plan: 'free',
    next_used: null,
    next_reset: null,
    total_used: 100,
    total_reset: null,
  }]);

  const originalNoColor = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  output.isTTY = true;

  try {
    await commands.listAccounts({
      HOME: home,
      CX_PROGRESS: '0',
    }, output);
  } finally {
    usage.loadUsage = originalLoadUsage;
    if (originalNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = originalNoColor;
  }

  const stdout = chunks.join('');
  assert.match(stdout, /No\.\s+Account\s+Plan\s+Next\s+Total/);
  assert.match(stdout, /\u001b\[1mNo\.\s+Account\s+Plan\s+Next\s+Total\s+\u001b\[0m/);
  assert.match(stdout, /\u001b\[90m1\s+f\*\*e@example\.com\s+Free\s+-\s+0%/);
});

test('list displays personal access token email from usage response', async () => {
  const home = makeTempHome();
  writePersonalAccessTokenAccount(home, 'at-test-token-CQUreFI');

  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = stubUsage([{
    key: 'pat-CQUreFI',
    email: 'token@example.com',
    plan: 'team',
    next_used: 10,
    next_reset: null,
    total_used: 31,
    total_reset: null,
  }]);
  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  try {
    await commands.listAccounts({
      HOME: home,
      CX_PROGRESS: '0',
    }, output);
  } finally {
    usage.loadUsage = originalLoadUsage;
  }

  assert.match(chunks.join(''), /1\s+t\*{3}n@example\.com\s+Team\s+90%\s+69%/);
  assert.doesNotMatch(chunks.join(''), /pat-CQUreFI/);
});

test('list persists personal access token email discovered from usage response', async () => {
  const home = makeTempHome();
  const auth = writePersonalAccessTokenAccount(home, 'at-test-token-CQUreFI');
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), JSON.stringify(auth), { mode: 0o600 });

  const output = new Writable({ write(chunk, encoding, callback) { callback(); } });
  await commands.listAccounts({ HOME: home, CX_PROGRESS: '0' }, output, {
    usageFetch: async () => ({
      ok: true,
      json: async () => ({
        email: 'token@example.com',
        plan_type: 'team',
        rate_limit: {
          primary_window: { used_percent: 10, limit_window_seconds: 18000 },
        },
      }),
    }),
  });

  const [account] = readAccounts({ HOME: home });
  assert.equal(account.id, 'token@example.com');
  assert.equal(account.auth.email, 'token@example.com');
  assert.equal(account.tokenId, 'pat-CQUreFI');
  assert.doesNotThrow(() => commands.useAccount('token@example.com', { HOME: home }, output));

  const activeAuth = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'));
  assert.equal(activeAuth.email, 'token@example.com');
});

test('list renders monthly total window without window label', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'free@example.com'), 'free@example.com');

  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = stubUsage([{
    key: 'free@example.com',
    plan: 'free',
    next_used: null,
    next_reset: null,
    total_used: 5,
    total_reset: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
  }]);

  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  try {
    await commands.listAccounts({
      HOME: home,
      CX_PROGRESS: '0',
    }, output);
  } finally {
    usage.loadUsage = originalLoadUsage;
  }

  const stdout = chunks.join('');
  assert.match(stdout, /No\.\s+Account\s+Plan\s+Next\s+Total/);
  assert.match(stdout, /f\*\*e@example\.com\s+Free\s+-\s+95% \(\d{2}-\d{2}\)/);
  assert.doesNotMatch(stdout, /30d|2592000|7d|5h/);
});

test('list renders near total reset as time', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'near-total@example.com'), 'near-total@example.com');

  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = stubUsage([{
    key: 'near-total@example.com',
    plan: 'free',
    next_used: null,
    next_reset: null,
    total_used: 5,
    total_reset: Math.floor(Date.now() / 1000) + 2 * 60 * 60,
  }]);

  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  try {
    await commands.listAccounts({
      HOME: home,
      CX_PROGRESS: '0',
    }, output);
  } finally {
    usage.loadUsage = originalLoadUsage;
  }

  const stdout = chunks.join('');
  assert.match(stdout, /n\*{8}l@example\.com\s+Free\s+-\s+95% \(\d{2}:\d{2}\)/);
});

test('current account keeps its status color instead of selected color', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'current@example.com'), 'current@example.com');
  writeAuth(path.join(home, '.codex'), 'current@example.com');

  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = stubUsage([{
    key: 'current@example.com',
    plan: 'pro',
    next_used: 100,
    next_reset: null,
    total_used: 20,
    total_reset: null,
  }]);

  const originalNoColor = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  output.isTTY = true;

  try {
    await commands.listAccounts({
      HOME: home,
      CX_PROGRESS: '0',
    }, output);
  } finally {
    usage.loadUsage = originalLoadUsage;
    if (originalNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = originalNoColor;
  }

  const stdout = chunks.join('');
  assert.match(stdout, /\u001b\[90m1\u001b\[0m\u001b\[32m\*\u001b\[0m\u001b\[90m\s+c\*{5}t@example\.com\s+Pro\s+0%/);
});

test('usage rows use status colors for limited and cooling accounts', () => {
  assert.equal(getUsageRowColor({
    planLabel: 'Free',
    totalUsed: 100,
    nextPercent: '-',
    totalPercent: '0%',
  }), 'gray');
  assert.equal(getUsageRowColor({
    planLabel: 'Free',
    totalUsed: 98,
    nextPercent: '-',
    totalPercent: '2%',
  }), 'lightYellow');
  assert.equal(getUsageRowColor({
    planLabel: 'Pro',
    nextPercent: '0%',
    totalPercent: '40%',
  }), 'gray');
  assert.equal(getUsageRowColor({
    planLabel: 'Pro',
    nextUsed: 0,
    nextPercent: '100%',
    totalPercent: '40%',
  }), '');
  assert.equal(getUsageRowColor({
    planLabel: 'Pro',
    nextPercent: '30%',
    totalPercent: '0%',
  }), 'gray');
  assert.equal(getUsageRowColor({
    planLabel: 'Pro',
    nextPercent: '30%',
    totalPercent: '40%',
  }), '');
  assert.equal(getUsageRowColor({
    planLabel: 'Pro',
    nextUsed: 98,
    nextPercent: '2%',
    totalPercent: '40%',
  }), 'lightYellow');
  assert.equal(getUsageRowColor({
    planLabel: 'Pro',
    nextUsed: 100,
    nextPercent: '0%',
    totalPercent: '40%',
  }), 'gray');
});

test('account usage state classifies paid quota windows', () => {
  assert.equal(usage.getAccountUsageState({
    plan: 'pro',
    next_used: 2,
    total_used: 99,
  }), ACCOUNT_USAGE_STATES.AVAILABLE);
  assert.equal(usage.getAccountUsageState({
    plan: 'pro',
    next_used: 20,
    total_used: 40,
  }), ACCOUNT_USAGE_STATES.AVAILABLE);
  assert.equal(usage.getAccountUsageState({
    plan: 'pro',
    next_used: 97,
    total_used: 40,
  }), ACCOUNT_USAGE_STATES.LIMITED);
  assert.equal(usage.getAccountUsageState({
    plan: 'pro',
    next_used: 2,
    total_used: 100,
  }), ACCOUNT_USAGE_STATES.COOLING);
});

test('account usage state classifies paid total-only quota by total window', () => {
  assert.equal(usage.getAccountUsageState({ plan: 'pro', next_used: null, total_used: 40 }), ACCOUNT_USAGE_STATES.AVAILABLE);
  assert.equal(usage.getAccountUsageState({ plan: 'pro', next_used: null, total_used: 98 }), ACCOUNT_USAGE_STATES.LIMITED);
  assert.equal(usage.getAccountUsageState({ plan: 'pro', next_used: null, total_used: 100 }), ACCOUNT_USAGE_STATES.COOLING);
  assert.equal(usage.getAccountUsageState({ plan: 'pro', next_used: null, total_used: null }), ACCOUNT_USAGE_STATES.UNKNOWN);
  assert.equal(getUsageRowColor({ planLabel: 'Pro', nextUsed: null, totalUsed: 98, nextPercent: '-', totalPercent: '2%' }), 'lightYellow');
});

test('account usage state classifies paid next-only quota by next window', () => {
  assert.equal(usage.getAccountUsageState({ plan: 'team', next_used: 10, total_used: null }), ACCOUNT_USAGE_STATES.AVAILABLE);
  assert.equal(usage.getAccountUsageState({ plan: 'team', next_used: 98, total_used: null }), ACCOUNT_USAGE_STATES.LIMITED);
  assert.equal(usage.getAccountUsageState({ plan: 'team', next_used: 100, total_used: null }), ACCOUNT_USAGE_STATES.COOLING);
});

test('account usage state separates rejected credentials from unknown failures', () => {
  assert.equal(usage.getAccountUsageState(null), ACCOUNT_USAGE_STATES.OFFLINE);
  assert.equal(usage.getAccountUsageState({ error: 401 }), ACCOUNT_USAGE_STATES.OFFLINE);
  assert.equal(usage.getAccountUsageState({ error: 403 }), ACCOUNT_USAGE_STATES.OFFLINE);
  assert.equal(usage.getAccountUsageState({ error: 500 }), ACCOUNT_USAGE_STATES.UNKNOWN);
  assert.equal(usage.getAccountUsageState({ error: 'timeout' }), ACCOUNT_USAGE_STATES.UNKNOWN);
});

test('auto switch triggers for limited cooling or offline current accounts', () => {
  const results = [
    { key: 'available@example.com', plan: 'pro', next_used: 2, total_used: 40 },
    { key: 'mid-available@example.com', plan: 'pro', next_used: 50, total_used: 40 },
    { key: 'limited@example.com', plan: 'pro', next_used: 98, total_used: 40 },
    { key: 'cooling@example.com', plan: 'pro', next_used: 100, total_used: 40 },
    { key: 'offline@example.com', error: 401 },
    { key: 'unknown@example.com', error: 500 },
  ];

  assert.equal(usage.accountShouldAutoSwitch(results, 'available@example.com'), false);
  assert.equal(usage.accountShouldAutoSwitch(results, 'mid-available@example.com'), false);
  assert.equal(usage.accountShouldAutoSwitch(results, 'limited@example.com'), true);
  assert.equal(usage.accountShouldAutoSwitch(results, 'cooling@example.com'), true);
  assert.equal(usage.accountShouldAutoSwitch(results, 'offline@example.com'), true);
  assert.equal(usage.accountShouldAutoSwitch(results, 'unknown@example.com'), false);
});

test('usage requests avoid browser user agent challenge', async () => {
  const home = makeTempHome();
  const accountHome = path.join(home, '.codex-test-accounts', 'online@example.com');
  writeUsageAuth(accountHome, 'online@example.com');
  const [account] = readAccounts({ HOME: home });
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({
        plan_type: 'pro',
        rate_limit: {
          primary_window: { used_percent: 10, limit_window_seconds: 18000 },
          secondary_window: { used_percent: 20, limit_window_seconds: 604800 },
        },
      }),
    };
  };

  await usage.loadUsage([account], fetchImpl);

  assert.equal(calls.length, 1);
  for (const call of calls) {
    assert.equal(call.options.headers.Authorization, 'Bearer access-token-online@example.com');
    assert.equal(call.options.headers['ChatGPT-Account-Id'], 'account-online@example.com');
    assert.equal(Object.hasOwn(call.options.headers, 'User-Agent'), false);
  }
});

test('usage requests with personal access token omit ChatGPT account id', async () => {
  const home = makeTempHome();
  writePersonalAccessTokenAccount(home, 'at-test-token-CQUreFI');
  const [account] = readAccounts({ HOME: home });
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({
        email: 'token@example.com',
        plan_type: 'team',
        rate_limit: {
          primary_window: { used_percent: 10, limit_window_seconds: 18000 },
        },
      }),
    };
  };

  const results = await usage.loadUsage([account], fetchImpl);

  assert.equal(results[0].key, 'at-test-token-CQUreFI');
  assert.equal(results[0].email, 'token@example.com');
  assert.equal(calls.length, 1);
  for (const call of calls) {
    assert.equal(call.options.headers.Authorization, 'Bearer at-test-token-CQUreFI');
    assert.equal(Object.hasOwn(call.options.headers, 'ChatGPT-Account-Id'), false);
  }
});

test('usage load maps monthly quota window to total fields', async () => {
  const home = makeTempHome();
  const accountHome = path.join(home, '.codex-test-accounts', 'monthly@example.com');
  writeUsageAuth(accountHome, 'monthly@example.com');
  const [account] = readAccounts({ HOME: home });

  const results = await usage.loadUsage([account], async () => ({
    ok: true,
    json: async () => ({
      plan_type: 'free',
      rate_limit: {
        primary_window: {
          used_percent: 5,
          reset_at: 1783146464,
          limit_window_seconds: 2592000,
        },
      },
    }),
  }));

  assert.deepEqual(results, [{
    key: 'monthly@example.com|account-monthly@example.com',
    email: '',
    plan: 'free',
    next_used: null,
    next_reset: null,
    total_used: 5,
    total_reset: 1783146464,
  }]);
  assert.equal(usage.getAccountUsageState(results[0]), ACCOUNT_USAGE_STATES.AVAILABLE);
});

test('list rejects symlinked codex-id.json', () => {
  if (process.platform === 'win32') return;

  const home = makeTempHome();
  const codexHome = path.join(home, '.codex');
  const externalStore = path.join(home, 'external-codex-id.json');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(externalStore, '{"version":1,"accounts":[]}');
  fs.symlinkSync(externalStore, path.join(codexHome, 'codex-id.json'));

  const result = runCli(['list'], {
    env: {
      HOME: home,
    },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /拒绝读取符号链接账号库/);
});

test('use without selector shows progress when checking current account quota', async () => {
  const { withProgress } = require('../src/terminal');
  const messages = [];
  const env = { CX_PROGRESS: '1' };
  const stream = {
    write(value) {
      messages.push(value);
    },
  };

  await withProgress('正在检查当前账号额度：current@example.com', () => undefined, env, stream);

  assert.match(messages.join(''), /正在检查当前账号额度：current@example\.com/);
});

test('use without selector keeps current account when no available account exists', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'current@example.com'), 'current@example.com');
  writeAuth(path.join(accountsRoot, 'other@example.com'), 'other@example.com');
  writeAuth(path.join(home, '.codex'), 'current@example.com');

  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = stubUsage([
    { key: 'current@example.com', plan: 'pro', next_used: 98, next_reset: null, total_used: 0, total_reset: null },
    { key: 'other@example.com', plan: 'pro', next_used: 99, next_reset: null, total_used: 0, total_reset: null },
  ]);

  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  try {
    await commands.useDefaultAccount({
      HOME: home,
      CX_PROGRESS: '0',
    }, output);
  } finally {
    usage.loadUsage = originalLoadUsage;
  }

  const activeAuth = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'));
  assert.equal(activeAuth.tokens.id_token, makeJwt('current@example.com'));
  assert.match(chunks.join(''), /当前 Codex 账号没有 available 替代账号：c\*{5}t@example\.com，未切换账号。/);
});

test('use without selector keeps current account while current state is available', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'current@example.com'), 'current@example.com');
  writeAuth(path.join(accountsRoot, 'better@example.com'), 'better@example.com');
  writeAuth(path.join(home, '.codex'), 'current@example.com');

  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = stubUsage([
    { key: 'better@example.com', plan: 'pro', next_used: 20, next_reset: null, total_used: 0, total_reset: null },
    { key: 'current@example.com', plan: 'pro', next_used: 50, next_reset: null, total_used: 40, total_reset: null },
  ]);

  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  try {
    await commands.useDefaultAccount({
      HOME: home,
      CX_PROGRESS: '0',
    }, output);
  } finally {
    usage.loadUsage = originalLoadUsage;
  }

  const activeAuth = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'));
  assert.equal(activeAuth.tokens.id_token, makeJwt('current@example.com'));
  assert.match(chunks.join(''), /当前 Codex 账号状态无需自动切换：c\*{5}t@example\.com，未切换账号。/);
});

test('use without selector switches to an available account when current state is limited', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'current@example.com'), 'current@example.com');
  writeAuth(path.join(accountsRoot, 'better@example.com'), 'better@example.com');
  writeAuth(path.join(home, '.codex'), 'current@example.com');

  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = stubUsage([
    { key: 'better@example.com', plan: 'pro', next_used: 2, next_reset: null, total_used: 0, total_reset: null },
    { key: 'current@example.com', plan: 'pro', next_used: 98, next_reset: null, total_used: 0, total_reset: null },
  ]);

  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  try {
    await commands.useDefaultAccount({
      HOME: home,
      CX_PROGRESS: '0',
    }, output);
  } finally {
    usage.loadUsage = originalLoadUsage;
  }

  const activeAuth = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'));
  assert.equal(activeAuth.tokens.id_token, makeJwt('better@example.com'));
  assert.match(chunks.join(''), /已切换到b\*{4}r@example\.com/);
});

test('use without selector skips paid accounts whose total quota is cooling', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'current@example.com'), 'current@example.com');
  writeAuth(path.join(accountsRoot, 'a-cooldown@example.com'), 'a-cooldown@example.com');
  writeAuth(path.join(accountsRoot, 'z-better@example.com'), 'z-better@example.com');
  writeAuth(path.join(home, '.codex'), 'current@example.com');

  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = stubUsage([
    { key: 'a-cooldown@example.com', plan: 'pro', next_used: 10, next_reset: null, total_used: 100, total_reset: null },
    { key: 'z-better@example.com', plan: 'pro', next_used: 2, next_reset: null, total_used: 40, total_reset: null },
    { key: 'current@example.com', plan: 'pro', next_used: 98, next_reset: null, total_used: 40, total_reset: null },
  ]);

  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  try {
    await commands.useDefaultAccount({
      HOME: home,
      CX_PROGRESS: '0',
    }, output);
  } finally {
    usage.loadUsage = originalLoadUsage;
  }

  const activeAuth = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'));
  assert.equal(activeAuth.tokens.id_token, makeJwt('z-better@example.com'));
  assert.doesNotMatch(chunks.join(''), /已切换到a-cooldown@example\.com/);
  assert.match(chunks.join(''), /已切换到z\*{6}r@example\.com/);
});

test('use without selector switches to the available account with the most remaining quota', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'current@example.com'), 'current@example.com');
  writeAuth(path.join(accountsRoot, 'a-higher@example.com'), 'a-higher@example.com');
  writeAuth(path.join(accountsRoot, 'z-available@example.com'), 'z-available@example.com');
  writeAuth(path.join(home, '.codex'), 'current@example.com');

  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = stubUsage([
    { key: 'a-higher@example.com', plan: 'pro', next_used: 50, next_reset: null, total_used: 0, total_reset: null },
    { key: 'z-available@example.com', plan: 'pro', next_used: 2, next_reset: null, total_used: 0, total_reset: null },
    { key: 'current@example.com', plan: 'pro', next_used: 98, next_reset: null, total_used: 40, total_reset: null },
  ]);

  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  try {
    await commands.useDefaultAccount({
      HOME: home,
      CX_PROGRESS: '0',
    }, output);
  } finally {
    usage.loadUsage = originalLoadUsage;
  }

  const activeAuth = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'));
  // z 的 Next 只用了 2%，比排在前面、用了 50% 的 a 剩得多。
  assert.equal(activeAuth.tokens.id_token, makeJwt('z-available@example.com'));
  assert.match(chunks.join(''), /已切换到z\*{9}e@example\.com/);
});

test('auto switch compares Total for free accounts, breaks Next ties by Total, then list order', async () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  for (const email of ['current@example.com', 'a-free@example.com', 'b-pro@example.com', 'c-tie@example.com', 'd-tie@example.com']) {
    writeAuth(path.join(accountsRoot, email), email);
  }
  writeAuth(path.join(home, '.codex'), 'current@example.com');
  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = stubUsage([
    { key: 'current@example.com', plan: 'pro', next_used: 100, next_reset: null, total_used: 40, total_reset: null },
    // 免费账号按 Total 算（用了 20%），不能因 next_used 为 0 被选中。
    { key: 'a-free@example.com', plan: 'free', next_used: 0, next_reset: null, total_used: 20, total_reset: null },
    { key: 'b-pro@example.com', plan: 'pro', next_used: 10, next_reset: null, total_used: 99, total_reset: null },
    { key: 'c-tie@example.com', plan: 'pro', next_used: 10, next_reset: null, total_used: 0, total_reset: null },
    { key: 'd-tie@example.com', plan: 'pro', next_used: 10, next_reset: null, total_used: 0, total_reset: null },
  ]);
  const chunks = [];
  try {
    await commands.useDefaultAccount({ HOME: home, CX_PROGRESS: '0' }, collect(chunks));
  } finally {
    usage.loadUsage = originalLoadUsage;
  }
  // b、c、d 的 Next 都用了 10%：b 的 Total 快耗尽，再比 Total；c、d 完全相同时取列表靠前的 c。
  assert.match(chunks.join(''), /已切换到c\*{3}e@example\.com，重启 Codex 生效\n/);
});

test('use copies selected account auth into the active Codex slot', () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'b@example.com'), 'b@example.com');

  const result = runCli(['use', '1'], {
    env: {
      HOME: home,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已切换到\*@example\.com/);

  const activeAuth = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'));
  assert.equal(activeAuth.tokens.id_token, makeJwt('b@example.com'));
});

test('validateName rejects non-email account names', () => {
  assert.throws(() => validateName('foo'), /账号只能是邮箱、短 ID、pat-短标识或 key-短标识/);
  assert.throws(() => validateName('demo_1'), /账号只能是邮箱、短 ID、pat-短标识或 key-短标识/);
  assert.doesNotThrow(() => validateName('ok@example.com'));
  assert.doesNotThrow(() => validateName('pat-CQUreFI'));
});

test('use rejects non-email selectors', () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuth(path.join(accountsRoot, 'invalid_name'), 'invalid@example.com');

  const result = runCli(['use', 'invalid_name'], {
    env: {
      HOME: home,
    },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /账号只能是邮箱、短 ID、pat-短标识或 key-短标识/);
});

test('add accepts a personal access token argument', async () => {
  const home = makeTempHome();
  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  await commands.addPersonalAccessToken('at-test-token-CQUreFI', { HOME: home }, output, {
    usageFetch: async () => ({
      ok: true,
      json: async () => ({ email: 'token@example.com', plan_type: 'team' }),
    }),
  });

  assert.match(chunks.join(''), /已添加访问令牌账号：t\*{3}n@example\.com/);
  assert.deepEqual(readAccountsFile(home), {
    version: 1,
    accounts: [{
      OPENAI_API_KEY: null,
      email: 'token@example.com',
      personal_access_token: 'at-test-token-CQUreFI',
    }],
  });
});

test('add strips an optional Bearer prefix from a personal access token', async () => {
  const home = makeTempHome();
  const output = new Writable({ write(chunk, encoding, callback) { callback(); } });

  await commands.addPersonalAccessToken('Bearer at-test-token-CQUreFI', { HOME: home }, output, {
    usageFetch: async () => ({
      ok: true,
      json: async () => ({ email: 'token@example.com', plan_type: 'team' }),
    }),
  });

  assert.equal(readAccounts({ HOME: home })[0].auth.personal_access_token, 'at-test-token-CQUreFI');
  assert.equal(readAccounts({ HOME: home })[0].id, 'token@example.com');
});

test('add rejects an invalid personal access token before storing it', async () => {
  const home = makeTempHome();
  const output = new Writable({ write(chunk, encoding, callback) { callback(); } });

  await assert.rejects(
    () => commands.addPersonalAccessToken('at-bad-token', { HOME: home }, output, {
      usageFetch: async () => ({ ok: false, status: 401 }),
    }),
    /访问令牌验证失败：401/,
  );
  assert.deepEqual(readAccounts({ HOME: home }), []);
});

test('use copies personal access token auth into the active Codex slot', () => {
  const home = makeTempHome();
  writeAccounts([normalizeAccount({
    OPENAI_API_KEY: null,
    email: 'token@example.com',
    personal_access_token: 'at-test-token-CQUreFI',
  })], { HOME: home });

  const result = runCli(['use', 'token@example.com'], {
    env: {
      HOME: home,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已切换到t\*{3}n@example\.com/);

  const activeAuth = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'));
  assert.deepEqual(activeAuth, {
    OPENAI_API_KEY: null,
    email: 'token@example.com',
    personal_access_token: 'at-test-token-CQUreFI',
  });
});

test('use still accepts personal access token fallback selector when email exists', () => {
  const home = makeTempHome();
  writeAccounts([normalizeAccount({
    OPENAI_API_KEY: null,
    email: 'token@example.com',
    personal_access_token: 'at-test-token-CQUreFI',
  })], { HOME: home });

  const result = runCli(['use', 'pat-CQUreFI'], {
    env: {
      HOME: home,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已切换到t\*{3}n@example\.com/);
});

test('list shows short account_id when email is missing', () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuthWithIdentity(
    path.join(accountsRoot, 'stored-dir'),
    {},
    { account_id: '6b17e1c8-12c3-4dea-a754-268a3be6e690' },
  );

  const result = runCli(['list'], {
    env: {
      HOME: home,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1\s+6b17e1c8\s+离线/);
});

test('use accepts short account_id selector when email is missing', () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  writeAuthWithIdentity(
    path.join(accountsRoot, 'stored-dir'),
    {},
    { account_id: '6b17e1c8-12c3-4dea-a754-268a3be6e690' },
  );

  const result = runCli(['use', '6b17e1c8'], {
    env: {
      HOME: home,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已切换到6b17e1c8/);
});

test('add overwrites an existing account with the new login result', () => {
  const home = makeTempHome();
  const accountsRoot = path.join(home, '.codex-test-accounts');
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const codexBin = writeFakeCodexWithLogin(binDir, 'existing@example.com', { refresh_token: 'new-token' });
  writeAuth(path.join(accountsRoot, 'existing@example.com'), 'existing@example.com', { refresh_token: 'old-token' });

  const result = runCli(['add'], {
    env: {
      HOME: home,
      CODEX_BIN: codexBin,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已覆盖已有账号：e\*{6}g@example\.com/);

  const auth = readAccounts({ HOME: home })[0].auth;
  assert.equal(auth.tokens.refresh_token, 'new-token');
  assert.deepEqual(readAccounts({ HOME: home }).map((account) => account.id), ['existing@example.com']);
});

test('add reports codex login failure details', () => {
  const home = makeTempHome();
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const codexBin = path.join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  if (process.platform === 'win32') {
    fs.writeFileSync(codexBin, '@echo off\r\nexit /b 7\r\n');
  } else {
    fs.writeFileSync(codexBin, '#!/usr/bin/env sh\nexit 7\n', { mode: 0o755 });
  }

  const result = runCli(['add'], {
    env: {
      HOME: home,
      CODEX_BIN: codexBin,
    },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /codex login 执行失败/);
  assert.match(result.stderr, /codex 路径：/);
  assert.match(result.stderr, /退出码：7/);
  assert.match(result.stderr, /请先单独运行确认 Codex CLI 可登录：/);
  assert.deepEqual(readAccounts({ HOME: home }), []);
});

test('add falls back to short account_id when email is missing', () => {
  const home = makeTempHome();
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const codexBin = writeFakeCodexWithLogin(
    binDir,
    {},
    { account_id: '6b17e1c8-12c3-4dea-a754-268a3be6e690' },
  );

  const result = runCli(['add'], {
    env: {
      HOME: home,
      CODEX_BIN: codexBin,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已添加账号：6b17e1c8/);
  assert.deepEqual(readAccounts({ HOME: home }).map((account) => account.id), ['6b17e1c8']);
});

test('getHomeDir handles Windows-style envs and msys HOME', () => {
  const { getHomeDir } = require('../src/paths');
  // 非 Windows 平台只能验证 POSIX 路径；Windows 平台验证 USERPROFILE / msys 兼容。
  if (process.platform === 'win32') {
    assert.equal(getHomeDir({ USERPROFILE: 'C:\\Users\\foo' }), 'C:\\Users\\foo');
    assert.equal(getHomeDir({ HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\bar' }), 'C:\\Users\\bar');
    assert.equal(getHomeDir({ HOME: '/c/Users/baz' }), 'C:\\Users\\baz');
  } else {
    assert.equal(getHomeDir({ HOME: '/home/foo' }), '/home/foo');
  }
});

test('use without selector reports empty account store instead of failing on usage', async () => {
  const home = makeTempHome();

  const chunks = [];
  const output = new Writable({
    write(chunk, encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  await commands.useDefaultAccount({
    HOME: home,
    CX_PROGRESS: '0',
  }, output);

  assert.match(chunks.join(''), /还没有账号/);
});

test('writeFileAtomically leaves no temp residue and refuses to overwrite a symlink', () => {
  const { writeFileAtomically } = require('../src/paths');
  const home = makeTempHome();
  const targetDir = path.join(home, 'dst');
  fs.mkdirSync(targetDir, { recursive: true });
  const data = '{"k":1}';

  writeFileAtomically(path.join(targetDir, 'auth.json'), data);
  const remaining = fs.readdirSync(targetDir);
  assert.deepEqual(remaining, ['auth.json']);
  assert.equal(fs.readFileSync(path.join(targetDir, 'auth.json'), 'utf8'), data);

  if (process.platform !== 'win32') {
    const externalTarget = path.join(home, 'external.json');
    fs.writeFileSync(externalTarget, 'old');
    const linkPath = path.join(targetDir, 'auth.json');
    fs.unlinkSync(linkPath);
    fs.symlinkSync(externalTarget, linkPath);
    assert.throws(() => writeFileAtomically(linkPath, data), /符号链接/);
    // 拒绝后不能污染 external 文件。
    assert.equal(fs.readFileSync(externalTarget, 'utf8'), 'old');
    // 拒绝后 targetDir 也不应残留 .tmp.* 文件。
    const after = fs.readdirSync(targetDir);
    assert.deepEqual(after.filter((n) => n.includes('.tmp.')), []);
  }
});

// 假代理只记录 CONNECT 目标并拒绝隧道，请求不会离开本机。
const proxyTargetsOfCli = async () => {
  const targets = [];
  const proxy = http.createServer();
  proxy.on('connect', (request, socket) => {
    targets.push(request.url);
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${proxy.address().port}`;
  const child = spawn(process.execPath, [CLI, 'add', 'at-proxy-test-token'], {
    env: {
      ...process.env,
      HOME: makeTempHome(),
      HTTPS_PROXY: url,
      https_proxy: url,
      NO_PROXY: '',
      no_proxy: '',
    },
    stdio: 'ignore',
  });
  await new Promise((resolve) => child.on('close', resolve));
  proxy.close();
  return targets;
};

const proxySkip = typeof http.setGlobalProxyFromEnv !== 'function' && '当前 Node 不支持环境代理';

test('cli requests go through HTTPS_PROXY', { skip: proxySkip }, async () => {
  assert.deepEqual(await proxyTargetsOfCli(), ['chatgpt.com:443']);
});

test('invalid proxy value warns without blocking local commands', { skip: proxySkip }, () => {
  const env = { HOME: makeTempHome(), HTTPS_PROXY: '127.0.0.1:1', https_proxy: '127.0.0.1:1' };
  const result = runCli(['list'], { env });

  assert.equal(result.status, 0);
  assert.match(result.stderr, /代理地址无效/);
  // 不联网的命令不读取代理。
  assert.equal(runCli([], { env }).stderr, '');
  // 误把令牌当命令时不回显。
  assert.doesNotMatch(runCli(['at-secret-token'], { env }).stderr, /at-secret/);
});

const { resolveProxy } = require('../src/proxy');

const regOutput = (values) => Object.entries(values).map(([name, value]) => `    ${name}    REG_SZ    ${value}\r\n`).join('');
const proxyOf = (platform, text) => resolveProxy({}, platform, () => text);

test('proxy falls back to the system HTTPS proxy', () => {
  const scutil = '<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 1082\n  HTTPSProxy : 127.0.0.1\n}\n';
  const single = regOutput({ ProxyEnable: '0x1', ProxyServer: '127.0.0.1:7890' });
  const perKind = regOutput({ ProxyEnable: '0x1', ProxyServer: 'http=a:1;https=b:2' });

  assert.deepEqual(proxyOf('darwin', scutil), { proxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:1082' } });
  assert.deepEqual(proxyOf('win32', single), { proxyEnv: { HTTPS_PROXY: 'http://127.0.0.1:7890' } });
  assert.deepEqual(proxyOf('win32', perKind), { proxyEnv: { HTTPS_PROXY: 'http://b:2' } });
  assert.deepEqual(proxyOf('darwin', scutil.replace('Enable : 1', 'Enable : 0')), {});
  assert.deepEqual(proxyOf('win32', single.replace('0x1', '0x0')), {});
});

test('proxy env wins and linux never reads system settings', () => {
  const unexpected = () => assert.fail('不应读取系统代理');
  const env = { https_proxy: 'http://env:1' };

  assert.equal(resolveProxy(env, 'darwin', unexpected).proxyEnv, env);
  assert.deepEqual(resolveProxy({}, 'linux', unexpected), {});
});

test('unsupported or unreadable system proxy is reported', () => {
  const broken = () => { throw new Error('boom'); };

  assert.match(proxyOf('darwin', '<dictionary> {\n  ProxyAutoConfigEnable : 1\n}\n').warning, /PAC 或 SOCKS/);
  assert.match(resolveProxy({}, 'win32', broken).warning, /读取系统代理失败/);
});

test('list explains offline and unknown accounts from a single usage query', async () => {
  const home = makeTempHome();
  writeAccounts(['alice@example.com', 'bob@example.com'].map((email) => normalizeAccount({
    tokens: { id_token: makeJwt(email), access_token: makeAccessToken(864000), account_id: `account-${email}` },
  })), { HOME: home });
  const calls = [];
  const usageFetch = async (url, options) => {
    calls.push(url);
    if (options.headers['ChatGPT-Account-Id'] === 'account-alice@example.com') return { ok: false, status: 401 };
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  };
  const chunks = [];
  const output = new Writable({ write(chunk, _, done) { chunks.push(chunk.toString()); done(); } });

  await commands.listAccounts({ HOME: home, CX_PROGRESS: '0' }, output, { usageFetch });

  assert.equal(calls.length, 2);
  assert.match(chunks.join(''), /a\*{3}e@example\.com +离线/);
  assert.match(chunks.join(''), /b\*b@example\.com +未知（ECONNRESET）/);
});

test('vscode codex lookup skips non-Windows binaries on Windows', () => {
  const { findVscodeCodex } = require('../src/codex');
  const home = makeTempHome();
  const binDir = path.join(home, '.vscode', 'extensions', 'openai.chatgpt-1.0.0-win32-x64', 'bin');
  const linux = path.join(binDir, 'linux-x86_64', 'codex');
  const windows = path.join(binDir, 'windows-x86_64', 'codex.exe');
  for (const file of [linux, windows]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '', { mode: 0o755 });
  }

  assert.equal(findVscodeCodex({ HOME: home, USERPROFILE: home }, 'win32', 'x64'), windows);
  assert.equal(findVscodeCodex({ HOME: home, USERPROFILE: home }, 'linux', 'x64'), linux);
});

const tokenAuth = (email, lastRefresh, refreshToken) => ({
  last_refresh: lastRefresh,
  tokens: { id_token: makeJwt(email), access_token: makeAccessToken(864000), account_id: `account-${email}`, refresh_token: refreshToken },
});
const writeActive = (home, auth) => {
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), JSON.stringify(auth));
};
const storedRefreshTokens = (home) => readAccounts({ HOME: home }).map((account) => account.auth.tokens.refresh_token);

test('list adds the current login to an empty store', () => {
  const home = makeTempHome();
  writeAuthWithIdentity(path.join(home, '.codex'), { sub: 'no-email' }, { account_id: '6b17e1c8-0000' });

  const result = runCli(['list'], { env: { HOME: home } });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已同步当前 Codex 账号：6b17e1c8/);
  assert.deepEqual(readAccounts({ HOME: home }).map((account) => account.id), ['6b17e1c8']);
});

test('use keeps tokens renewed by Codex but never overwrites newer stored ones', () => {
  const home = makeTempHome();
  const env = { HOME: home };
  const silent = new Writable({ write(chunk, _, done) { done(); } });
  writeAccounts([
    normalizeAccount(tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a-old')),
    normalizeAccount(tokenAuth('b@example.com', '2026-01-01T00:00:00Z', 'b')),
  ], env);
  writeActive(home, tokenAuth('a@example.com', '2026-02-01T00:00:00Z', 'a-renewed'));

  commands.useAccount('2', env, silent);
  assert.deepEqual(storedRefreshTokens(home), ['a-renewed', 'b']);

  writeActive(home, tokenAuth('a@example.com', '2025-01-01T00:00:00Z', 'a-stale'));
  commands.useAccount('a@example.com', env, silent);
  assert.deepEqual(storedRefreshTokens(home), ['a-renewed', 'b']);
  assert.match(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'), /a-renewed/);
});

test('remove refuses to delete the current account', () => {
  const home = makeTempHome();
  writeAccounts([normalizeAccount(tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a'))], { HOME: home });
  writeActive(home, tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a'));

  const result = runCli(['remove', '1'], { env: { HOME: home } });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /不能删除当前生效账号/);
  assert.equal(readAccounts({ HOME: home }).length, 1);
});

test('list skips an unrecognised login without storing it', () => {
  const home = makeTempHome();
  writeActive(home, { auth_mode: 'chatgpt', tokens: { access_token: 'opaque' } });

  const result = runCli(['list'], { env: { HOME: home } });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /当前登录态未同步/);
  assert.deepEqual(readAccounts({ HOME: home }), []);
});

test('broken credential files are reported without echoing their content', () => {
  for (const name of ['auth.json', 'codex-id.json']) {
    for (const args of [['list'], ['use'], ['remove', '1']]) {
      const home = makeTempHome();
      writePersonalAccessTokenAccount(home, 'at-stored-token-000000');
      fs.writeFileSync(path.join(home, '.codex', name), 'SECRETVALUE');

      const result = runCli(args, { env: { HOME: home } });

      assert.doesNotMatch(result.stdout + result.stderr, /SECRET/, `${name} ${args[0]}`);
      if (result.status !== 0) assert.match(result.stderr, /不是有效的 JSON/);
    }
  }
});

test('a token login without email still counts as the stored account with email', () => {
  const home = makeTempHome();
  const token = 'at-shared-token-000000';
  writeAccounts([normalizeAccount({ personal_access_token: token, email: 'a@example.com' })], { HOME: home });
  writeActive(home, { personal_access_token: token });

  const listed = runCli(['list'], { env: { HOME: home } });
  const removed = runCli(['remove', 'a@example.com'], { env: { HOME: home } });

  assert.match(listed.stdout, /1\*\s+\*@example\.com/);
  assert.match(removed.stderr, /不能删除当前生效账号/);
  assert.equal(readAccounts({ HOME: home }).length, 1);
});

test('vscode codex lookup ignores binaries built for another system', () => {
  const { findVscodeCodex } = require('../src/codex');
  const home = makeTempHome();
  const file = path.join(home, '.vscode', 'extensions', 'openai.chatgpt-1.0.0', 'bin', 'linux-x86_64', 'codex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '', { mode: 0o755 });

  assert.equal(findVscodeCodex({ HOME: home }, 'darwin', 'x64'), '');
  assert.equal(findVscodeCodex({ HOME: home }, 'linux', 'x64'), file);
});

const patAuth = (token, email) => ({ personal_access_token: token, ...(email ? { email } : {}) });
const sink = () => {
  const chunks = [];
  const stream = new Writable({ write(chunk, _, done) { chunks.push(chunk.toString()); done(); } });
  stream.text = () => chunks.join('');
  return stream;
};
const readActive = (home) => JSON.parse(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'));
// 访问令牌的额度接口会带回邮箱；普通登录态不带。
const usageWithEmail = (emails) => async (_, options) => ({
  ok: true,
  json: async () => ({
    email: emails[options.headers.Authorization.slice(7)],
    plan_type: 'team',
    rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } },
  }),
});

test('list numbers rows in the stored order after a token gains its email', async () => {
  const home = makeTempHome();
  const env = { HOME: home, CX_PROGRESS: '0' };
  writeAccounts([
    normalizeAccount(patAuth('at-unnamed-token-zzzzzz')),
    normalizeAccount(patAuth('at-named-token-000000', 'mia@example.com')),
  ], env);
  const output = sink();

  await commands.listAccounts(env, output, { usageFetch: usageWithEmail({ 'at-unnamed-token-zzzzzz': 'alice@example.com' }) });

  const listed = [...output.text().matchAll(/^\d\*?\s+(\S+)/gm)].map((match) => match[1]);
  assert.deepEqual(readAccounts(env).map((account) => account.id), ['alice@example.com', 'mia@example.com']);
  assert.deepEqual(listed, ['a***e@example.com', 'm*a@example.com']);
});

test('adding a stored token again keeps one account', async () => {
  const home = makeTempHome();
  const env = { HOME: home };
  writeAccounts([normalizeAccount(patAuth('at-same-token-000000'))], env);

  await commands.addPersonalAccessToken('at-same-token-000000', env, sink(), { usageFetch: usageWithEmail({ 'at-same-token-000000': 'a@example.com' }) });

  assert.deepEqual(readAccounts(env).map((account) => account.id), ['a@example.com']);
});


const workspaceAuth = (email, workspace, lastRefresh = '2026-01-01T00:00:00Z') => ({
  last_refresh: lastRefresh,
  tokens: { id_token: makeJwt(email), access_token: makeAccessToken(864000), account_id: workspace, refresh_token: `r-${workspace}` },
});
const storedWorkspaces = (home) => readAccounts({ HOME: home }).map((account) => account.auth.tokens.account_id);

test('each workspace of one email is stored and listed separately', () => {
  const home = makeTempHome();
  writeAccounts([normalizeAccount(workspaceAuth('a@example.com', 'aaaaaaaa-personal'))], { HOME: home });
  writeActive(home, workspaceAuth('a@example.com', 'bbbbbbbb-business', '2026-02-01T00:00:00Z'));

  const result = runCli(['list'], { env: { HOME: home } });

  assert.deepEqual(storedWorkspaces(home), ['aaaaaaaa-personal', 'bbbbbbbb-business']);
  assert.match(result.stdout, /1\s+\*@example\.com \(aaaaaaaa\)/);
  assert.match(result.stdout, /2\*\s+\*@example\.com \(bbbbbbbb\)/);
});

test('an ambiguous email is rejected and number or short id picks one workspace', () => {
  const home = makeTempHome();
  writeAccounts(['aaaaaaaa-personal', 'bbbbbbbb-business', 'cccccccc-team'].map((workspace) => {
    return normalizeAccount(workspaceAuth('a@example.com', workspace));
  }), { HOME: home });

  const ambiguous = runCli(['remove', 'a@example.com'], { env: { HOME: home } });
  assert.equal(ambiguous.status, 1);
  assert.match(ambiguous.stderr, /匹配到多个账号.*1 \*@example\.com \(aaaaaaaa\)/);
  assert.equal(storedWorkspaces(home).length, 3);

  assert.equal(runCli(['use', 'bbbbbbbb'], { env: { HOME: home } }).status, 0);
  assert.equal(readActive(home).tokens.account_id, 'bbbbbbbb-business');

  assert.equal(runCli(['remove', '1'], { env: { HOME: home } }).status, 0);
  assert.deepEqual(storedWorkspaces(home), ['bbbbbbbb-business', 'cccccccc-team']);
});

test('auto switch can move to another workspace of the same email', async () => {
  const home = makeTempHome();
  const env = { HOME: home, CX_PROGRESS: '0' };
  writeAccounts(['aaaaaaaa-full', 'bbbbbbbb-free'].map((workspace) => {
    return normalizeAccount(workspaceAuth('a@example.com', workspace));
  }), env);
  writeActive(home, workspaceAuth('a@example.com', 'aaaaaaaa-full'));
  const originalLoadUsage = usage.loadUsage;
  usage.loadUsage = async (accounts) => accounts.map((account, i) => {
    return { key: account.key, plan: 'team', next_used: i === 0 ? 100 : 10, total_used: 10 };
  });

  try {
    await commands.useDefaultAccount(env, sink());
  } finally {
    usage.loadUsage = originalLoadUsage;
  }

  assert.equal(readActive(home).tokens.account_id, 'bbbbbbbb-free');
});

test('an access token and a login sharing an email stay separate', async () => {
  const home = makeTempHome();
  const env = { HOME: home, CX_PROGRESS: '0' };
  writeAccounts([normalizeAccount(workspaceAuth('a@example.com', 'aaaaaaaa-personal'))], env);
  writeActive(home, patAuth('at-current-token-000000'));
  const output = sink();

  await commands.listAccounts(env, output, { usageFetch: usageWithEmail({ 'at-current-token-000000': 'a@example.com' }) });

  assert.equal(readAccounts(env).length, 2);
  // 脱敏邮箱本身含 *，只数行首序号后的当前标记。
  assert.equal(output.text().match(/^\d+\*/gm).length, 1);
  assert.match(output.text(), /^\d+\*\s+\*@example\.com \(pat-n-000000\)/m);
});

const collect = (chunks) => new Writable({ write(chunk, _, done) { chunks.push(chunk.toString()); done(); } });
const apiKeyAuth = { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test-ABCD1234' };
const okUsage = async () => ({
  ok: true,
  json: async () => ({ plan_type: 'plus', rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 18000 } } }),
});

test('an API key login is synced, listed and survives switching away and back', async () => {
  const home = makeTempHome();
  const env = { HOME: home, CX_PROGRESS: '0', NO_COLOR: '1' };
  writeAccounts([normalizeAccount(tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a'))], env);
  writeActive(home, apiKeyAuth);
  const chunks = [];

  await commands.listAccounts(env, collect(chunks), { usageFetch: okUsage });
  assert.match(chunks.join(''), /key-ABCD1234 +API Key/);
  assert.ok(!chunks.join('').includes(apiKeyAuth.OPENAI_API_KEY));

  commands.useAccount('a@example.com', env, collect(chunks));
  assert.ok(readActive(home).tokens);
  commands.useAccount('key-ABCD1234', env, collect(chunks));
  assert.deepEqual(readActive(home), apiKeyAuth);
});

test('auto switch neither leaves nor picks an API key account', async (t) => {
  const home = makeTempHome();
  const env = { HOME: home, CX_PROGRESS: '0' };
  const stored = tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a');
  writeAccounts([normalizeAccount(stored)], env);
  writeActive(home, apiKeyAuth);
  const fetchMock = t.mock.method(globalThis, 'fetch', okUsage);
  const chunks = [];

  await commands.useDefaultAccount(env, collect(chunks));
  assert.deepEqual(readActive(home), apiKeyAuth);
  assert.equal(fetchMock.mock.callCount(), 0);

  writeActive(home, stored);
  fetchMock.mock.mockImplementation(async () => ({
    ok: true,
    json: async () => ({ plan_type: 'plus', rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18000 } } }),
  }));
  await commands.useDefaultAccount(env, collect(chunks));
  assert.equal(readAccounts(env).length, 2);
  assert.match(chunks.join(''), /没有 available 替代账号/);
  assert.deepEqual(readActive(home), stored);
});

test('auto switch keeps the current account when its usage is unknown', async (t) => {
  const home = makeTempHome();
  const env = { HOME: home, CX_PROGRESS: '0' };
  const current = tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a');
  writeAccounts([current, tokenAuth('b@example.com', '2026-01-01T00:00:00Z', 'b')].map(normalizeAccount), env);
  writeActive(home, current);
  t.mock.method(globalThis, 'fetch', async (url, options) => (
    options.headers['ChatGPT-Account-Id'] === 'account-a@example.com' ? { ok: false, status: 500 } : okUsage()
  ));
  const chunks = [];

  await commands.useDefaultAccount(env, collect(chunks));

  assert.match(chunks.join(''), /额度未知（500）.*未切换账号/);
  assert.deepEqual(readActive(home), current);
});

test('a token with illegal characters is rejected without echoing it', async () => {
  const home = makeTempHome();
  await assert.rejects(
    () => commands.addPersonalAccessToken('at-SECRET1\nSECRET2', { HOME: home }, collect([])),
    (error) => /非法字符/.test(error.message) && !error.message.includes('SECRET'),
  );
  assert.deepEqual(readAccounts({ HOME: home }), []);
});

test('only an sk- key without login tokens counts as an API key account', () => {
  const apiKey = apiKeyAuth.OPENAI_API_KEY;

  assert.equal(normalizeAccount({ OPENAI_API_KEY: apiKey, tokens: {} }).isApiKey, true);
  const login = normalizeAccount({ ...tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a'), OPENAI_API_KEY: apiKey });
  assert.equal(login.isApiKey, false);
  assert.throws(() => normalizeAccount({ OPENAI_API_KEY: 'other-ABCD1234' }), /未能从 auth.json/);
});

test('add rejects anything but an at- token without sending it', async () => {
  const home = makeTempHome();
  const usageFetch = async () => assert.fail('不应发出请求');
  const add = (token) => commands.addPersonalAccessToken(token, { HOME: home }, collect([]), { usageFetch });

  await assert.rejects(() => add(apiKeyAuth.OPENAI_API_KEY), /不接受 API Key/);
  await assert.rejects(() => add('Bearer other-ABCD1234'), /应以 at- 开头/);
  assert.deepEqual(readAccounts({ HOME: home }), []);
});

test('use never overwrites a login it could not store', async () => {
  for (const content of ['{"auth_mode":"apikey","OPENAI_API_KEY":"proj-unknown-format"}', '{broken']) {
    const home = makeTempHome();
    const env = { HOME: home, CX_PROGRESS: '0' };
    writeAccounts([normalizeAccount(tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a'))], env);
    const authFile = path.join(home, '.codex', 'auth.json');
    fs.writeFileSync(authFile, content);

    const result = runCli(['use', '1'], { env: { HOME: home } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /未切换账号/);
    await assert.rejects(() => commands.useDefaultAccount(env, collect([])), /未切换账号/);
    assert.equal(fs.readFileSync(authFile, 'utf8'), content);
  }
});

test('usage with a plan but no quota windows is unknown', () => {
  assert.equal(usage.getAccountUsageState({ plan: 'plus', next_used: null, total_used: null }), ACCOUNT_USAGE_STATES.UNKNOWN);
  assert.equal(usage.getAccountUsageState({ plan: 'free' }), ACCOUNT_USAGE_STATES.UNKNOWN);
});

test('a SOCKS proxy variable is reported instead of silently ignored', () => {
  const result = resolveProxy({ HTTPS_PROXY: 'socks5://127.0.0.1:1080' }, 'linux');

  assert.match(result.warning, /SOCKS/);
  assert.equal(result.proxyEnv, undefined);
});

test('Node without built-in proxy support warns and keeps going', () => {
  const { setupProxy } = require('../src/proxy');
  const original = http.setGlobalProxyFromEnv;
  const chunks = [];
  delete http.setGlobalProxyFromEnv;
  try {
    setupProxy({ HTTPS_PROXY: 'http://127.0.0.1:9' }, collect(chunks));
  } finally {
    if (original) http.setGlobalProxyFromEnv = original;
  }
  assert.match(chunks.join(''), /需要 Node 24\.14\+ 或 25\.4\+/);
});

test('system proxy without a port still works and keeps NO_PROXY', () => {
  const scutil = '<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n}\n';

  assert.equal(proxyOf('darwin', scutil).proxyEnv.HTTPS_PROXY, 'http://127.0.0.1');
  assert.equal(resolveProxy({ NO_PROXY: 'auth.openai.com' }, 'darwin', () => scutil).proxyEnv.NO_PROXY, 'auth.openai.com');
  // 无关的无效 http_proxy 不能连累系统 HTTPS 代理。
  assert.deepEqual(resolveProxy({ http_proxy: 'garbage' }, 'darwin', () => scutil).proxyEnv, { HTTPS_PROXY: 'http://127.0.0.1' });
});

const makeVscodeCodex = (home, extension, dir) => {
  const file = path.join(home, '.vscode', 'extensions', extension, 'bin', dir, 'codex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '', { mode: 0o755 });
  return file;
};

test('vscode codex lookup prefers the matching CPU and falls back to any', () => {
  const { findVscodeCodex } = require('../src/codex');
  const home = makeTempHome();
  const arm = makeVscodeCodex(home, 'openai.chatgpt-1.0.0', 'linux-aarch64');
  const intel = makeVscodeCodex(home, 'openai.chatgpt-1.0.0', 'linux-x86_64');

  assert.equal(findVscodeCodex({ HOME: home }, 'linux', 'x64'), intel);
  assert.equal(findVscodeCodex({ HOME: home }, 'linux', 'arm64'), arm);
  fs.rmSync(path.dirname(intel), { recursive: true });
  // Rosetta 下 Node 是 x64，仍应找到 arm64 插件。
  assert.equal(findVscodeCodex({ HOME: home }, 'linux', 'x64'), arm);
});

test('vscode codex lookup picks the newest extension version', () => {
  const { findVscodeCodex } = require('../src/codex');
  const home = makeTempHome();
  makeVscodeCodex(home, 'openai.chatgpt-26.999.1', 'linux-x86_64');
  const newest = makeVscodeCodex(home, 'openai.chatgpt-26.1209.3', 'linux-x86_64');

  assert.equal(findVscodeCodex({ HOME: home }, 'linux', 'x64'), newest);
});

test('remove and current account tolerate an unreadable auth.json', () => {
  const { readCurrentLogin } = require('../src/accounts');
  const home = makeTempHome();
  const env = { HOME: home };
  writeAccounts(['a@example.com', 'b@example.com'].map((email) => normalizeAccount(tokenAuth(email, '2026-01-01T00:00:00Z', email))), env);
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{broken');

  const current = readCurrentLogin(env);
  assert.equal(current.login, undefined);
  assert.match(current.error.message, /不是有效的 JSON/);
  commands.removeAccount('2', env, collect([]));
  assert.deepEqual(readAccounts(env).map((account) => account.id), ['a@example.com']);

  // 符号链接仍要拒绝，不能当作“无当前账号”绕过删除保护。
  const authFile = path.join(home, '.codex', 'auth.json');
  const target = path.join(makeTempHome(), 'auth.json');
  fs.writeFileSync(target, JSON.stringify(tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a@example.com')));
  fs.rmSync(authFile);
  fs.symlinkSync(target, authFile);
  assert.throws(() => commands.removeAccount('1', env, collect([])), /符号链接/);
  assert.equal(readAccounts(env).length, 1);
});

test('use switches away from an auth.json that holds no credentials', () => {
  const home = makeTempHome();
  const env = { HOME: home };
  writeAccounts([normalizeAccount(tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a'))], env);
  writeActive(home, { auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: null });
  commands.useAccount('1', env, collect([]));

  writeActive(home, { auth_mode: 'chatgpt', tokens: { access_token: null, refresh_token: '' } });
  commands.useAccount('1', env, collect([]));
  assert.match(fs.readFileSync(path.join(home, '.codex', 'auth.json'), 'utf8'), /a@example\.com|"a"/);
});

test('list still marks the current account when renewal changes its email', async () => {
  const home = makeTempHome();
  const env = { HOME: home, CX_PROGRESS: '0', NO_COLOR: '1' };
  const expiring = { tokens: { id_token: makeJwt('a@example.com'), access_token: makeAccessToken(60), account_id: 'workspace', refresh_token: 'r' } };
  writeAccounts([normalizeAccount(expiring)], env);
  writeActive(home, expiring);
  // 续期响应只有三个令牌（同 Codex），account_id 不随续期改变，但新 id_token 里的邮箱可能变。
  const refreshFetch = async () => ({ ok: true, json: async () => ({ access_token: makeAccessToken(864000), id_token: makeJwt('renamed@example.com'), account_id: 'ignored' }) });
  const chunks = [];

  await commands.listAccounts(env, collect(chunks), { refreshFetch, usageFetch: async () => ({ ok: false, status: 500 }), errOutput: collect([]) });
  assert.match(chunks.join(''), /1\*\s+r\*{5}d@example\.com/);
  assert.equal(readAccounts({ HOME: home })[0].auth.tokens.account_id, 'workspace');
});

test('list numbering matches the store after renewal changes the sort order', async () => {
  const home = makeTempHome();
  const env = { HOME: home, CX_PROGRESS: '0', NO_COLOR: '1' };
  const auth = (email, ttl) => ({ tokens: { id_token: makeJwt(email), access_token: makeAccessToken(ttl), account_id: `id-${email}`, refresh_token: 'r' } });
  writeAccounts([normalizeAccount(auth('alice@x.com', 60)), normalizeAccount(auth('bob@x.com', 864000))], env);
  const refreshFetch = async () => ({ ok: true, json: async () => ({ access_token: makeAccessToken(864000), id_token: makeJwt('carol@x.com') }) });
  const chunks = [];

  await commands.listAccounts(env, collect(chunks), { refreshFetch, usageFetch: async () => ({ ok: false, status: 500 }), errOutput: collect([]) });
  const shown = [...chunks.join('').matchAll(/^\d+\s+(\S+@\S+)/gm)].map((match) => match[1]);
  assert.deepEqual(readAccounts(env).map((account) => account.id), ['bob@x.com', 'carol@x.com']);
  assert.deepEqual(shown, ['b*b@x.com', 'c***l@x.com']);
});

test('add reports a login it could not store and leaves nothing behind', () => {
  const home = makeTempHome();
  const codexBin = writeFakeCodexWithLogin(makeTempHome(), 'new@example.com');
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex', 'codex-id.json'), 'X');

  const result = runCli(['add'], { env: { HOME: home, CODEX_BIN: codexBin } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^错误：.*不是有效的 JSON/);
  assert.deepEqual(fs.readdirSync(path.join(home, '.codex')), ['codex-id.json']);
});

test('add reports the real outcome when cleanup itself fails', async () => {
  const home = makeTempHome();
  const env = { HOME: home, CODEX_BIN: writeFakeCodexWithLogin(makeTempHome(), 'new@example.com') };
  fs.mkdirSync(path.join(home, '.codex'));
  fs.writeFileSync(path.join(home, '.codex', 'codex-id.json'), 'X');
  const { rmSync } = fs;
  const fail = () => { throw new Error('EPERM'); };
  try {
    // 入库失败时，清理失败的警告不能盖掉真正的报错。
    fs.rmSync = fail;
    const warned = [];
    await assert.rejects(() => commands.addAccount(env, collect([]), collect(warned)), /不是有效的 JSON/);
    assert.match(warned.join(''), /临时目录未能删除/);
    rmSync(path.join(home, '.codex', 'codex-id.json'));
    const chunks = [];
    const warnings = [];
    await commands.addAccount(env, collect(chunks), collect(warnings));
    assert.match(chunks.join(''), /已添加账号：n\*w@example\.com/);
    assert.match(warnings.join(''), /临时目录未能删除/);
  } finally {
    fs.rmSync = rmSync;
  }
  assert.deepEqual(readAccounts({ HOME: home }).map((account) => account.id), ['new@example.com']);
});

test('add works when the codex path contains spaces or percent signs', () => {
  const home = makeTempHome();
  // 空格会被 cmd 拆开，%CD% 会被 cmd 当变量展开，两种都要原样保留。
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex id %CD% bin '));
  const codexBin = writeFakeCodexWithLogin(binDir, 'spaced@example.com');

  const result = runCli(['add'], { env: { HOME: home, CODEX_BIN: codexBin } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readAccounts({ HOME: home }).map((account) => account.id), ['spaced@example.com']);
});

test('writing the store keeps only the newest entry per account', () => {
  const home = makeTempHome();
  const env = { HOME: home };
  const old = normalizeAccount(tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'old'));
  const fresh = normalizeAccount(tokenAuth('a@example.com', '2026-02-01T00:00:00Z', 'fresh'));

  writeAccounts([fresh, old], env);
  assert.deepEqual(storedRefreshTokens(home), ['fresh']);
});

test('use and list read each file as few times as possible', async () => {
  const home = makeTempHome();
  const env = { HOME: home, CX_PROGRESS: '0' };
  writeAccounts(['a@example.com', 'b@example.com'].map((email) => normalizeAccount(tokenAuth(email, '2026-01-01T00:00:00Z', email))), env);
  writeActive(home, tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a@example.com'));
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (...args) => { reads += 1; return original(...args); };
  try {
    commands.useAccount('2', env, collect([]));
    const useReads = reads;
    reads = 0;
    await commands.listAccounts(env, collect([]), { usageFetch: async () => ({ ok: false, status: 500 }), errOutput: collect([]) });
    // 当前登录态和账号库各读一次。
    assert.deepEqual([useReads, reads], [2, 2]);
  } finally {
    fs.readFileSync = original;
  }
});

test('add does not store an API Key login', { skip: process.platform === 'win32' }, () => {
  const home = makeTempHome();
  const codexBin = path.join(makeTempHome(), 'codex');
  fs.writeFileSync(codexBin, '#!/bin/sh\nmkdir -p "$CODEX_HOME"\necho \'{"OPENAI_API_KEY":"sk-test1234567890"}\' > "$CODEX_HOME/auth.json"\n', { mode: 0o755 });

  const result = runCli(['add'], { env: { HOME: home, CODEX_BIN: codexBin } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cid add 不接受 API Key/);
  assert.deepEqual(readAccounts({ HOME: home }), []);
  assert.deepEqual(fs.readdirSync(path.join(home, '.codex')).filter((name) => name.includes('login')), []);
});

test('a token is never accepted when the request throws a non-Error value', async () => {
  for (const thrown of ['x', null]) {
    const fetchImpl = async () => { throw thrown; };
    await assert.rejects(() => usage.fetchPersonalAccessTokenProfile('at-token', fetchImpl), /访问令牌验证失败/);
  }
});

test('a symlinked auth.json is refused once and left untouched', () => {
  const home = makeTempHome();
  writeAccounts([normalizeAccount(tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a'))], { HOME: home });
  const target = path.join(makeTempHome(), 'auth.json');
  fs.writeFileSync(target, JSON.stringify(tokenAuth('b@example.com', '2026-01-01T00:00:00Z', 'b')));
  fs.symlinkSync(target, path.join(home, '.codex', 'auth.json'));

  for (const args of [['list'], ['use'], ['use', '1']]) {
    const result = runCli(args, { env: { HOME: home } });
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stderr.match(/符号链接/g).length, 1, result.stderr);
  }
  assert.ok(fs.lstatSync(path.join(home, '.codex', 'auth.json')).isSymbolicLink());
  assert.equal(readAccounts({ HOME: home }).length, 1);
});

test('use by number syncs the current login first when the store is empty', () => {
  const home = makeTempHome();
  const env = { HOME: home };
  writeActive(home, tokenAuth('a@example.com', '2026-01-01T00:00:00Z', 'a'));

  commands.useAccount('1', env, collect([]));
  assert.deepEqual(readAccounts(env).map((account) => account.id), ['a@example.com']);
});
