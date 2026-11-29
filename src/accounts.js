const fs = require('node:fs');
const {
  assertNotSymlink,
  getAccountsFile,
  getCodexHome,
  readJsonFile,
  writeFileAtomically,
} = require('./paths');
const {
  decodeAccountEmailFromAuth,
  decodePersonalAccessTokenLabelFromAuth,
  decodeShortAccountIdFromAuth,
  readApiKey,
  readAuth,
  secretLabel,
} = require('./auth');

const STORE_VERSION = 1;
const SHORT_ACCOUNT_ID = /^[a-f0-9]{8}$/i;
const SECRET_ID = /^(pat|key)-[A-Za-z0-9_-]{4,}$/;

// 校验外部传入的账号标识，避免路径穿越和隐藏目录误用。
const validateName = (name) => {
  if (!name) throw new Error('缺少账号参数');
  if (name === '.' || name === '..' || name.startsWith('.') || name.includes('/')) {
    throw new Error('账号名不能是 .、..、以 . 开头，且不能包含 /');
  }
  const email = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;
  if (!email.test(name) && !SHORT_ACCOUNT_ID.test(name) && !SECRET_ID.test(name)) {
    throw new Error('账号只能是邮箱、短 ID、pat-短标识或 key-短标识');
  }
};

const displayAccount = (account) => {
  return account.email || account.shortId || account.tokenId || account.id;
};

// 同名账号（同一邮箱的多个工作空间或多个令牌）附带短 ID 区分。
const accountLabel = (account, accounts) => {
  const name = displayAccount(account);
  const shared = accounts.filter((item) => displayAccount(item) === name).length > 1;
  const suffix = account.tokenId || account.shortId;
  return shared && suffix ? `${name} (${suffix})` : name;
};

const normalizeAccount = (auth) => {
  const email = decodeAccountEmailFromAuth(auth);
  const shortId = decodeShortAccountIdFromAuth(auth);
  const apiKey = readApiKey(auth);
  const tokenId = decodePersonalAccessTokenLabelFromAuth(auth) || secretLabel('key', apiKey);
  const id = email || shortId || tokenId;
  if (!id) throw new Error('未能从 auth.json 解析出邮箱、短 ID、访问令牌或 API Key');
  // key 是账号唯一标识：一份登录只对应一个工作空间，访问令牌和 API Key 按自身区分。含密钥，不可打印。
  const key = auth.personal_access_token || apiKey || `${email}|${(auth.tokens && auth.tokens.account_id) || ''}`;
  return { auth, email, id, isApiKey: Boolean(apiKey), key, shortId, tokenId };
};

const accountMatches = (account, selector) => {
  return [account.id, account.email, account.shortId, account.tokenId, displayAccount(account)].includes(selector);
};

const readAccounts = (env = process.env) => {
  const filePath = getAccountsFile(env);
  const codexHome = getCodexHome(env);
  if (!fs.existsSync(filePath)) return [];
  assertNotSymlink(codexHome, '拒绝读取符号链接目录');
  assertNotSymlink(filePath, '拒绝读取符号链接账号库');
  const data = readJsonFile(filePath);
  if (!data || data.version !== STORE_VERSION || !Array.isArray(data.accounts)) {
    throw new Error(`账号库格式无效：${filePath}`);
  }
  return data.accounts.map((auth) => normalizeAccount(auth));
};

const writeAccounts = (accounts, env = process.env) => {
  const filePath = getAccountsFile(env);
  const codexHome = getCodexHome(env);
  if (!fs.existsSync(codexHome)) fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  assertNotSymlink(codexHome, '拒绝写入符号链接目录');
  assertNotSymlink(filePath, '拒绝覆盖符号链接账号库');
  // 同名时再按 key 排序，避免覆盖写入后编号漂移。
  const sorted = [...accounts].sort((a, b) => {
    return displayAccount(a).localeCompare(displayAccount(b), 'en') || a.key.localeCompare(b.key, 'en');
  });
  const payload = {
    version: STORE_VERSION,
    accounts: sorted.map(({ auth }) => auth),
  };
  writeFileAtomically(filePath, `${JSON.stringify(payload, null, 2)}\n`);
};

const upsertAccount = (auth, env = process.env) => {
  const next = normalizeAccount(auth);
  const current = readAccounts(env);
  const accounts = current.filter((account) => account.key !== next.key);
  writeAccounts([...accounts, next], env);
  return { account: next, overwritten: accounts.length < current.length };
};

const removeAccountEntry = (account, env = process.env) => {
  writeAccounts(readAccounts(env).filter((item) => item.key !== account.key), env);
};

const resolveAccount = (selector, env = process.env) => {
  if (!selector) throw new Error('缺少账号参数');
  const accounts = readAccounts(env);
  if (/^[0-9]+$/.test(selector)) {
    const index = Number(selector);
    if (index < 1 || index > accounts.length) throw new Error(`账号序号不存在：${selector}`);
    return accounts[index - 1];
  }
  validateName(selector);
  const matches = accounts.filter((account) => accountMatches(account, selector));
  if (matches.length > 1) {
    const choices = matches.map((account) => `${accounts.indexOf(account) + 1} ${accountLabel(account, accounts)}`);
    throw new Error(`"${selector}" 匹配到多个账号，请用序号指定：${choices.join('、')}`);
  }
  return matches[0] || null;
};

const findLogin = (accounts, login) => {
  return accounts.find((account) => account.key === login.key) || null;
};

// 当前生效账号；没有登录态或无法识别时返回 null。
const currentAccount = (env = process.env) => {
  const auth = readAuth(getCodexHome(env));
  if (!auth) return null;
  let login;
  try {
    login = normalizeAccount(auth);
  } catch (_) {
    return null;
  }
  return findLogin(readAccounts(env), login);
};

module.exports = {
  accountLabel,
  currentAccount,
  displayAccount,
  findLogin,
  normalizeAccount,
  readAccounts,
  removeAccountEntry,
  resolveAccount,
  upsertAccount,
  validateName,
  writeAccounts,
};
