const { version: CURRENT_VERSION } = require('../package.json');

const LATEST_URL = 'https://registry.npmjs.org/codex-id/latest';

// 只比较 x.y.z 数字段；预发布后缀忽略。
const isNewer = (latest, current) => {
  const a = String(latest).split(/[.-]/).slice(0, 3).map(Number);
  const b = String(current).split(/[.-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
};

// 返回提示文字；已是最新返回空串。联网失败抛错，由调用方显式提示。
const checkUpdate = async (fetchImpl = fetch, current = CURRENT_VERSION) => {
  const response = await fetchImpl(LATEST_URL, { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { version } = await response.json();
  if (typeof version !== 'string') throw new Error('响应缺少版本号');
  return isNewer(version, current)
    ? `发现新版本 v${version}（当前 v${current}），运行 npm install -g codex-id@latest 更新\n`
    : '';
};

module.exports = { CURRENT_VERSION, checkUpdate, isNewer };
