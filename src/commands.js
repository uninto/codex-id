const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { findCodexBin } = require('./codex');
const {
  ensureDir,
  getAccountsFile,
  getCodexHome,
  writeFileAtomically,
} = require('./paths');
const {
  accountLabel,
  displayAccount,
  findLogin,
  normalizeAccount,
  readAccounts,
  readCurrentLogin,
  refreshedAt,
  resolveAccount,
  upsertAccount,
  writeAccounts,
} = require('./accounts');
const { readAuth } = require('./auth');
const { refreshAuth, tokenExpiresSoon } = require('./refresh');
const usage = require('./usage');
const term = require('./terminal');

const TOTAL_RESET_TIME_THRESHOLD_SECONDS = 24 * 60 * 60;
const PERSONAL_TOKEN_PREFIX = /^Bearer\s+/i;
const API_KEY_REJECTED = 'cid add 不接受 API Key；请用 Codex 以 Key 登录后运行 cid list 同步';

const writeCurrentAuth = (auth, env = process.env) => {
  const authPath = path.join(getCodexHome(env), 'auth.json');
  writeFileAtomically(authPath, `${JSON.stringify(auth, null, 2)}\n`);
  return authPath;
};

// 除登录模式和时间戳外全为空（含空对象，如 `tokens: {}`），覆盖也不会丢凭据。
const filled = (value) => value !== null && value !== '' && (typeof value !== 'object' || Object.values(value).some(filled));
const hasCredentials = (auth) => Object.entries(auth).some(([name, value]) => {
  return name !== 'auth_mode' && name !== 'last_refresh' && filled(value);
});

// list / use 前把 Codex 当前登录态收进账号库，避免切走时丢掉它续期得到的新令牌。
// 返回同步后的账号库和当前账号（没有或无凭据时为 null），省得调用方再读文件；
// 登录态含凭据但读不懂时返回 null。
const syncCurrentAccount = (env = process.env, output = process.stdout, errOutput = process.stderr, stored = null) => {
  const { auth, login, error } = readCurrentLogin(env);
  const empty = Boolean(auth) && !hasCredentials(auth);
  if (error && !empty) {
    errOutput.write(`当前登录态未同步：${error.message}\n`);
    return null;
  }
  const accounts = stored || readAccounts(env);
  if (!login || empty) return { accounts, current: null };
  const match = findLogin(accounts, login);
  // 只用更新的登录态覆盖，避免冲掉刚用 add 写入账号库的新令牌。
  if (match && refreshedAt(login.auth) <= refreshedAt(match.auth)) return { accounts, current: match };
  const synced = upsertAccount(login.auth, env, accounts);
  if (!match) output.write(`已同步当前 Codex 账号：${accountLabel(synced.account, synced.accounts)}\n`);
  return { accounts: synced.accounts, current: synced.account };
};

// 切换会覆盖 auth.json，没能入库的登录态一旦覆盖就找不回来。
const syncBeforeSwitch = (env, output, errOutput, stored = null) => {
  const synced = syncCurrentAccount(env, output, errOutput, stored);
  if (synced) return synced;
  const authPath = path.join(getCodexHome(env), 'auth.json');
  throw new Error(`为避免丢失当前登录态，未切换账号；请先备份或删除 ${authPath}`);
};

// 清理登录中断遗留的临时目录，只处理 `.login.*` 且跳过符号链接。
const removeLoginTempDirs = (env = process.env) => {
  const root = getCodexHome(env);
  if (!fs.existsSync(root)) return;
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith('.login.')) continue;
    const dir = path.join(root, name);
    if (!fs.lstatSync(dir).isSymbolicLink()) fs.rmSync(dir, { recursive: true, force: true });
  }
};

const activateAccount = (account, accounts, env = process.env, output = process.stdout) => {
  ensureDir(getCodexHome(env));
  const authPath = writeCurrentAuth(account.auth, env);
  output.write(`已切换 Codex 账号：${accountLabel(account, accounts)}，已更新：${authPath}；VS Code Codex 可能需要 Reload Window 或重启 VS Code 后生效。\n`);
};

const useAccount = (selector, env = process.env, output = process.stdout, errOutput = process.stderr) => {
  // 先按同步前的列表解析序号，与用户上次看到的编号一致；账号库为空时同步后再解析。
  const before = readAccounts(env);
  const selected = before.length ? resolveAccount(selector, before) : null;
  const { accounts } = syncBeforeSwitch(env, output, errOutput, before);
  const account = selected
    ? findLogin(accounts, selected)
    : resolveAccount(selector, accounts);
  if (!account) throw new Error(`账号不存在：${selector}`);
  activateAccount(account, accounts, env, output);
};

const removeAccount = (selector, env = process.env, output = process.stdout) => {
  const accounts = readAccounts(env);
  const account = resolveAccount(selector, accounts);
  if (!account) throw new Error(`账号不存在：${selector}`);
  const { login } = readCurrentLogin(env);
  const label = accountLabel(account, accounts);
  if (login && login.key === account.key) {
    throw new Error(`不能删除当前生效账号：${label}，请先用 cid use 切换到其他账号`);
  }
  writeAccounts(accounts.filter((item) => item.key !== account.key), env);
  removeLoginTempDirs(env);
  output.write(`已删除账号：${label}\n`);
};

const writeEmptyAccountsMessage = (env = process.env, output = process.stdout) => {
  output.write(`（${getAccountsFile(env)} 里还没有账号）\n`);
};

const formatCodexLoginFailure = (codexBin, result) => {
  const details = [
    'codex login 执行失败',
    `codex 路径：${codexBin}`,
    `退出码：${result.status ?? '未知'}`,
  ];
  if (result.signal) details.push(`终止信号：${result.signal}`);
  if (result.error) details.push(`错误信息：${result.error.message}`);
  details.push(`请先单独运行确认 Codex CLI 可登录："${codexBin}" login`);
  return details.join('\n');
};

// Windows 下 `.cmd/.bat` 不能直接 spawn，需要走 cmd.exe 包装。
const runCodexLogin = (codexBin, env) => {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(codexBin)) {
    const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
    return spawnSync(
      comspec,
      // 路径经环境变量传入：cmd 只展开一次，路径里的 % 不会再被当成变量；
      // /s 会去掉首尾一对引号，外面再包一层，含空格时才不会被拆开。
      ['/d', '/s', '/c', '""%CID_CODEX_BIN%" login"'],
      { stdio: 'inherit', env: { ...env, CID_CODEX_BIN: codexBin }, windowsVerbatimArguments: true },
    );
  }
  return spawnSync(codexBin, ['login'], { stdio: 'inherit', env });
};

// 使用临时 CODEX_HOME 完成登录，成功后再移动到账号仓库。
const addAccount = async (env = process.env, output = process.stdout, errOutput = process.stderr) => {
  const codexBin = findCodexBin(env);
  const root = getCodexHome(env);
  ensureDir(root);
  const tempHome = fs.mkdtempSync(path.join(root, '.login.'));
  let keepTempHome = false;
  try {
    const result = runCodexLogin(codexBin, { ...env, CODEX_HOME: tempHome });
    if (result.status !== 0) throw new Error(formatCodexLoginFailure(codexBin, result));
    // 登录成功后出错都保留临时目录，免得用户白登录一次。
    keepTempHome = true;
    const auth = readAuth(tempHome);
    let login = null;
    try {
      login = auth && normalizeAccount(auth);
    } catch (_) {}
    if (!login) throw new Error('登录完成，但未能从 auth.json 解析出邮箱或短 ID');
    if (login.isApiKey) throw new Error(API_KEY_REJECTED);
    const { account, overwritten } = upsertAccount(auth, env);
    output.write(`${overwritten ? '已覆盖已有账号' : '已添加账号'}：${displayAccount(account)}\n`);
  } catch (error) {
    if (!keepTempHome) {
      fs.rmSync(tempHome, { recursive: true, force: true });
      throw error;
    }
    // 改名移出 `.login.*`，免得被 cid remove 的临时目录清理一并删掉；改名失败就留在原处。
    let keptHome = path.join(root, path.basename(tempHome).replace(/^\.login\./, 'login-kept.'));
    try {
      fs.renameSync(tempHome, keptHome);
    } catch (_) {
      keptHome = `${tempHome}（改名失败，下次 cid remove 会清理它，请尽快取回）`;
    }
    throw new Error(`${error.message}\n新登录保留在：${keptHome}`);
  }
  // 已入库，临时目录删不掉只提示，不当作添加失败。
  try {
    fs.rmSync(tempHome, { recursive: true, force: true });
  } catch (error) {
    errOutput.write(`警告：临时目录未能删除：${tempHome}（${error.message}）\n`);
  }
};

const normalizePersonalAccessToken = (token) => {
  const value = String(token || '').trim().replace(PERSONAL_TOKEN_PREFIX, '').trim();
  if (!value) throw new Error('缺少访问令牌');
  // 必须在发请求前拦下：非法请求头的报错会带出完整令牌。
  if (!/^[\x21-\x7e]+$/.test(value)) throw new Error('访问令牌含空白或非法字符');
  if (value.startsWith('sk-')) throw new Error(API_KEY_REJECTED);
  if (!value.startsWith('at-')) throw new Error('访问令牌应以 at- 开头');
  return value;
};

const addPersonalAccessToken = async (token, env = process.env, output = process.stdout, services = {}) => {
  const personalAccessToken = normalizePersonalAccessToken(token);
  const profile = await usage.fetchPersonalAccessTokenProfile(personalAccessToken, services.usageFetch);
  const auth = {
    OPENAI_API_KEY: null,
    ...(profile.email ? { email: profile.email } : {}),
    personal_access_token: personalAccessToken,
  };
  const { account, overwritten } = upsertAccount(auth, env);
  const action = overwritten ? '已覆盖已有访问令牌账号' : '已添加访问令牌账号';
  output.write(`${action}：${displayAccount(account)}\n`);
};

// 当前账号进入 limited/cooling/offline 后，才尝试切到第一个 available 账号。
// API Key 账号按量计费且没有额度数据：既不自动切走，也不会被自动选中。
const useDefaultAccount = async (env = process.env, output = process.stdout, errOutput = process.stderr) => {
  const { accounts, current: activeAccount } = syncBeforeSwitch(env, output, errOutput);
  if (accounts.length === 0) {
    writeEmptyAccountsMessage(env, output);
    return;
  }
  if (activeAccount && activeAccount.isApiKey) {
    output.write(`当前是 API Key 账号，不自动切换：${displayAccount(activeAccount)}，未切换账号。\n`);
    return;
  }
  const usageResults = await term.withProgress('正在查询账号额度...', () => usage.loadUsage(accounts), env);
  if (!usage.hasUsageData(usageResults)) throw new Error('无法查询账号额度，未切换账号');
  const currentKey = activeAccount ? activeAccount.key : '';
  if (activeAccount && !usage.accountShouldAutoSwitch(usageResults, currentKey)) {
    const item = usage.usageFor(usageResults, currentKey);
    const reason = usage.getAccountUsageState(item) === usage.ACCOUNT_USAGE_STATES.UNKNOWN
      ? `额度${describeFailure(item).text}`
      : '状态无需自动切换';
    output.write(`当前 Codex 账号${reason}：${displayAccount(activeAccount)}，未切换账号。\n`);
    return;
  }
  const next = await term.withProgress(
    activeAccount ? `正在检查当前账号额度：${displayAccount(activeAccount)}` : '正在选择 available 账号...',
    () => findFirstAvailableAccount(accounts, usageResults, currentKey),
    env,
  );
  if (!next) {
    if (activeAccount) {
      output.write(`当前 Codex 账号没有 available 替代账号：${displayAccount(activeAccount)}，未切换账号。\n`);
      return;
    }
    throw new Error('没有找到 available 账号，未切换账号');
  }
  activateAccount(next, accounts, env, output);
};

const getUsageRowColor = ({ planLabel, nextUsed, totalUsed, nextPercent, totalPercent }) => {
  if (planLabel === 'Free' || nextPercent === '-') {
    if (totalUsed >= 100 || totalPercent === '0%') return 'gray';
    if (totalUsed >= 97) return 'lightYellow';
    return '';
  }
  if (nextUsed >= 100 || nextPercent === '0%' || totalPercent === '0%') return 'gray';
  if (nextUsed >= 97) return 'lightYellow';
  return '';
};

const findFirstAvailableAccount = (accounts, usageResults, currentKey = '') => {
  return accounts.find((account) => {
    if (account.key === currentKey) return false;
    return usage.accountIsAvailableForAutoSwitch(usageResults, account.key);
  });
};

const getTotalResetMode = (resetAt) => {
  const now = Math.floor(Date.now() / 1000);
  return resetAt - now <= TOTAL_RESET_TIME_THRESHOLD_SECONDS ? 'time' : 'date';
};

const buildUsageColumns = (item) => {
  const planLabel = term.formatPlanType(item.plan);
  const nextPercent = term.formatUsagePercent(item.next_used);
  const totalPercent = term.formatUsagePercent(item.total_used);
  const nextColumn = nextPercent !== '-' && item.next_reset
    ? `${nextPercent} (${term.formatResetTime(item.next_reset, 'time')})`
    : nextPercent;
  const totalColumn = totalPercent !== '-' && item.total_reset
    ? `${totalPercent} (${term.formatResetTime(item.total_reset, getTotalResetMode(item.total_reset))})`
    : totalPercent;

  return { nextColumn, nextPercent, planLabel, totalColumn, totalPercent };
};

// 没拿到额度时直接根据这次查询结果说明状态，不再重复请求。
const describeFailure = (item) => {
  if (usage.getAccountUsageState(item) === usage.ACCOUNT_USAGE_STATES.OFFLINE) return { text: '离线', isOffline: true };
  return { text: item.error ? `未知（${item.error}）` : '未知（无额度数据）', isOffline: false };
};

const renderRow = (name, index, isCurrent, item, accountWidth, output = process.stdout) => {
  const prefix = `${term.pad(term.formatListIndex(index, isCurrent), term.INDEX_WIDTH)} ${term.pad(name, accountWidth)}`;
  if (item && item.isApiKey) {
    term.printRow(`${prefix} API Key`, { isCurrent, color: '' }, output);
    return;
  }
  if (!usage.hasUsageFields(item)) {
    const { text, isOffline } = describeFailure(item);
    term.printRow(`${prefix} ${text}`, { isCurrent, color: isOffline ? 'lightRed' : '' }, output);
    return;
  }
  const { nextColumn, nextPercent, planLabel, totalColumn, totalPercent } = buildUsageColumns(item);
  const color = getUsageRowColor({
    nextPercent,
    nextUsed: item.next_used,
    planLabel,
    totalPercent,
    totalUsed: item.total_used,
  });
  const line = `${prefix} ${term.pad(planLabel, term.PLAN_WIDTH)} ${term.pad(nextColumn, term.USAGE_WIDTH)} ${term.pad(totalColumn, term.USAGE_WIDTH)}`;
  term.printRow(line, { isCurrent, color }, output);
};

// 返回续期后的账号；无需续期或失败时原样返回。
const refreshAccountForList = async (account, services, errOutput) => {
  if (!tokenExpiresSoon(account.auth)) return account;
  try {
    const nextAuth = await refreshAuth(account.auth, services.refreshFetch);
    // 新 id_token 里的邮箱可能变了（key 含邮箱），重新计算 key。
    return nextAuth ? normalizeAccount(nextAuth) : account;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    errOutput.write(`续期失败：${displayAccount(account)}：${message}\n`);
    return account;
  }
};

const refreshAccountsForList = async (accounts, activeKey, env = process.env, services = {}) => {
  const errOutput = services.errOutput || process.stderr;
  const refreshed = await Promise.all(accounts.map((account) => refreshAccountForList(account, services, errOutput)));
  if (refreshed.every((account, i) => account === accounts[i])) return { accounts, activeKey };

  // 续期可能改变排序和当前账号的 key，返回落盘顺序和新 key。
  const i = accounts.findIndex((account) => account.key === activeKey);
  const current = i >= 0 && refreshed[i] !== accounts[i] ? refreshed[i] : null;
  const sorted = writeAccounts(refreshed, env);
  if (current) writeCurrentAuth(current.auth, env);
  return { accounts: sorted, activeKey: current ? current.key : activeKey };
};

const syncPersonalAccessTokenEmails = (accounts, usageResults, activeKey, env = process.env) => {
  let activeAuth = null;
  let changed = false;
  const synced = accounts.map((account) => {
    const item = usage.usageFor(usageResults, account.key);
    if (!item || !item.email || account.email || !account.auth.personal_access_token) return account;
    const next = normalizeAccount({ ...account.auth, email: item.email });
    changed = true;
    if (account.key === activeKey) activeAuth = next.auth;
    return next;
  });
  if (!changed) return accounts;

  const sorted = writeAccounts(synced, env);
  if (activeAuth) writeCurrentAuth(activeAuth, env);
  return sorted;
};

const listAccounts = async (env = process.env, output = process.stdout, services = {}) => {
  ensureDir(getCodexHome(env));
  // 必须先同步再续期：Codex 可能已经轮换过 refresh_token。
  const synced = syncCurrentAccount(env, output, services.errOutput || process.stderr);
  const stored = synced ? synced.accounts : readAccounts(env);
  const { accounts, activeKey } = await term.withProgress('正在刷新登录态...', () => {
    return refreshAccountsForList(stored, synced?.current?.key, env, services);
  }, env);
  const usageResults = await term.withProgress('正在查询账号额度...', () => {
    return usage.loadUsage(accounts, services.usageFetch);
  }, env);
  const syncedAccounts = syncPersonalAccessTokenEmails(accounts, usageResults, activeKey, env);
  const names = syncedAccounts.map((account) => accountLabel(account, syncedAccounts));
  const accountWidth = Math.max('Account'.length, ...names.map((name) => name.length));

  const header = `${term.pad('No.', term.INDEX_WIDTH)} ${term.pad('Account', accountWidth)} ${term.pad('Plan', term.PLAN_WIDTH)} ${term.pad('Next', term.USAGE_WIDTH)} ${term.pad('Total', term.USAGE_WIDTH)}`;
  output.write(`${term.bold(header, env, output)}\n`);

  syncedAccounts.forEach((account, i) => {
    const item = account.isApiKey ? account : usage.usageFor(usageResults, account.key);
    renderRow(names[i], i + 1, account.key === activeKey, item, accountWidth, output);
  });
  if (syncedAccounts.length === 0) writeEmptyAccountsMessage(env, output);
};

module.exports = {
  addAccount,
  addPersonalAccessToken,
  getUsageRowColor,
  listAccounts,
  removeAccount,
  useAccount,
  useDefaultAccount,
};
