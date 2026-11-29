const fs = require('node:fs');
const path = require('node:path');
const { assertNotSymlink, readJsonFile } = require('./paths');

const decodeBase64Url = (value) => {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  return Buffer.from(padded, 'base64').toString('utf8');
};

// 读取账号 auth.json 前先校验目录和文件不是符号链接。
const readAuth = (homeDir) => {
  const authPath = path.join(homeDir, 'auth.json');
  if (!fs.existsSync(authPath)) return null;
  assertNotSymlink(homeDir, '拒绝读取符号链接目录');
  assertNotSymlink(authPath, '拒绝读取符号链接文件');
  return readJsonFile(authPath);
};

const readIdTokenPayloadFromAuth = (auth) => {
  const token = auth && auth.tokens && auth.tokens.id_token;
  if (!token) return null;
  const [, payload] = token.split('.');
  if (!payload) return null;
  return JSON.parse(decodeBase64Url(payload));
};

const decodeAccountEmailFromAuth = (auth) => {
  try {
    if (auth && typeof auth.email === 'string') return auth.email;
    const decoded = readIdTokenPayloadFromAuth(auth);
    return decoded && typeof decoded.email === 'string' ? decoded.email : '';
  } catch (_) {
    return '';
  }
};

const decodeShortAccountIdFromAuth = (auth) => {
  const accountId = auth && auth.tokens && auth.tokens.account_id;
  return typeof accountId === 'string' && accountId.length >= 8 ? accountId.slice(0, 8) : '';
};

const secretLabel = (prefix, secret) => {
  if (typeof secret !== 'string' || secret.length < 8) return '';
  return `${prefix}-${secret.slice(-8).replace(/^[-_]+/, '')}`;
};

const decodePersonalAccessTokenLabelFromAuth = (auth) => {
  return secretLabel('pat', auth && auth.personal_access_token);
};

// 普通登录的 auth.json 也可能带 OPENAI_API_KEY，没有登录令牌和访问令牌才算 API Key 账号。
const readApiKey = (auth) => {
  if (!auth || auth.personal_access_token || (auth.tokens && auth.tokens.access_token)) return '';
  const key = auth.OPENAI_API_KEY;
  return typeof key === 'string' && key.startsWith('sk-') ? key : '';
};

// 优先展示邮箱；缺少邮箱时退回 account_id 或 personal_access_token 短标识。
const decodeAccountLabel = (homeDir) => {
  const auth = readAuth(homeDir);
  return decodeAccountEmailFromAuth(auth)
    || decodeShortAccountIdFromAuth(auth)
    || decodePersonalAccessTokenLabelFromAuth(auth);
};

module.exports = {
  decodeAccountEmailFromAuth,
  decodeAccountLabel,
  decodeBase64Url,
  decodePersonalAccessTokenLabelFromAuth,
  decodeShortAccountIdFromAuth,
  readApiKey,
  readAuth,
  secretLabel,
};
