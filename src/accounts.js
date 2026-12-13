const fs = require('node:fs');
const path = require('node:path');
const {
  assertNotSymlink,
  ensureDir,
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

// 校验命令行传入的账号标识格式，给出比“账号不存在”更明确的提示。
const validateName = (name) => {
  if (!name) throw new Error('缺少账号参数');
  const email = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;
  if (!email.test(name) && !SHORT_ACCOUNT_ID.test(name) && !SECRET_ID.test(name)) {
    throw new Error('账号只能是邮箱、短 ID、pat-短标识或 key-短标识');
  }
};

const refreshedAt = (auth) => Date.parse(auth.last_refresh) || 0;

// 终端输出一律脱敏：用户名只留首尾各 1 位（1 位时全遮），域名保留。
const maskEmail = (email) => {
  const at = email.lastIndexOf('@');
  if (at < 1) return email;
  const name = email.slice(0, at);
  const masked = name.length < 3
    ? `${name.slice(0, name.length - 1)}*`
    : `${name[0]}${'*'.repeat(name.length - 2)}${name[name.length - 1]}`;
  return masked + email.slice(at);
};

const displayAccount = (account) => {
  return account.email ? maskEmail(account.email) : account.id;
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
  return [account.id, account.email, account.shortId, account.tokenId].includes(selector);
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
  ensureDir(codexHome);
  assertNotSymlink(filePath, '拒绝覆盖符号链接账号库');
  // 同一账号只留最新一份（续期可能让两条撞成同一个 key）。
  const newest = new Map();
  for (const account of accounts) {
    const kept = newest.get(account.key);
    if (!kept || refreshedAt(account.auth) > refreshedAt(kept.auth)) newest.set(account.key, account);
  }
  // 同名时再按 key 排序，避免覆盖写入后编号漂移。
  const sorted = [...newest.values()].sort((a, b) => {
    return a.id.localeCompare(b.id, 'en') || a.key.localeCompare(b.key, 'en');
  });
  const payload = {
    version: STORE_VERSION,
    accounts: sorted.map(({ auth }) => auth),
  };
  writeFileAtomically(filePath, `${JSON.stringify(payload, null, 2)}\n`);
  // 返回落盘顺序，调用方据此显示编号，与 use / remove 一致。
  return sorted;
};

const upsertAccount = (auth, env = process.env, current = readAccounts(env)) => {
  const next = normalizeAccount(auth);
  const others = current.filter((account) => account.key !== next.key);
  const accounts = writeAccounts([...others, next], env);
  return { account: next, accounts, overwritten: others.length < current.length };
};

const resolveAccount = (selector, accounts) => {
  if (!selector) throw new Error('缺少账号参数');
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

// 读取 Codex 当前登录态。符号链接照常抛错；内容损坏或无法识别时放进 error，由调用方决定如何处理。
const readCurrentLogin = (env = process.env) => {
  const codexHome = getCodexHome(env);
  assertNotSymlink(codexHome, '拒绝读取符号链接目录，请改成普通目录后重试');
  assertNotSymlink(path.join(codexHome, 'auth.json'), '拒绝读取符号链接文件，请改成普通文件后重试');
  let auth = null;
  try {
    auth = readAuth(codexHome);
    return { auth, login: auth ? normalizeAccount(auth) : null };
  } catch (error) {
    return { auth, error };
  }
};

module.exports = {
  accountLabel,
  displayAccount,
  findLogin,
  maskEmail,
  normalizeAccount,
  readAccounts,
  readCurrentLogin,
  refreshedAt,
  resolveAccount,
  upsertAccount,
  validateName,
  writeAccounts,
};
