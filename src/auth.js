const fs = require('node:fs');
const path = require('node:path');
const { assertNotSymlink, readJsonFile } = require('./paths');

// 解出 JWT 中间的载荷；不是合法 JWT 时返回 null。
const decodeJwtPayload = (token) => {
  if (typeof token !== 'string') return null;
  try {
    return JSON.parse(Buffer.from(token.split('.')[1] || '', 'base64url').toString('utf8'));
  } catch (_) {
    return null;
  }
};

// 读取账号 auth.json 前先校验目录和文件不是符号链接。
const readAuth = (homeDir) => {
  const authPath = path.join(homeDir, 'auth.json');
  if (!fs.existsSync(authPath)) return null;
  assertNotSymlink(homeDir, '拒绝读取符号链接目录');
  assertNotSymlink(authPath, '拒绝读取符号链接文件');
  return readJsonFile(authPath);
};

const decodeAccountEmailFromAuth = (auth) => {
  if (auth && typeof auth.email === 'string') return auth.email;
  const decoded = decodeJwtPayload(auth && auth.tokens && auth.tokens.id_token);
  return decoded && typeof decoded.email === 'string' ? decoded.email : '';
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

module.exports = {
  decodeAccountEmailFromAuth,
  decodeJwtPayload,
  decodePersonalAccessTokenLabelFromAuth,
  decodeShortAccountIdFromAuth,
  readApiKey,
  readAuth,
  secretLabel,
};
