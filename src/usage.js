const USAGE_ENDPOINT = 'https://chatgpt.com/backend-api/wham/usage';
const REQUEST_TIMEOUT_MS = 8000;
const USAGE_5H_WINDOW_SECONDS = 18000;
const AUTO_SWITCH_MIN_REMAINING_PERCENT = 3;
const QUOTA_COOLING_PERCENT = 100;
const ACCOUNT_USAGE_STATES = Object.freeze({
  AVAILABLE: 'available',
  LIMITED: 'limited',
  COOLING: 'cooling',
  OFFLINE: 'offline',
  UNKNOWN: 'unknown',
});

// 取出查询额度所需的凭据；缺凭据的账号返回 null，不查询。
const usageEntry = ({ auth, key }) => {
  if (typeof auth.personal_access_token === 'string') return { key, token: auth.personal_access_token, accountId: '' };
  const tokens = auth.tokens;
  if (!tokens || typeof tokens.access_token !== 'string' || typeof tokens.account_id !== 'string') return null;
  return { key, token: tokens.access_token, accountId: tokens.account_id };
};

const isPercent = (value) => typeof value === 'number' && value >= 0 && value <= 100;

const hasUsageFields = (item) => {
  return Boolean(item && (item.plan || isPercent(item.next_used) || isPercent(item.total_used)));
};

const findWindow = (windows, seconds) => {
  return windows.find((window) => window.limit_window_seconds === seconds) || {};
};

const findTotalWindow = (windows) => {
  return windows
    .filter((window) => window.limit_window_seconds !== USAGE_5H_WINDOW_SECONDS)
    .sort((a, b) => b.limit_window_seconds - a.limit_window_seconds)[0] || {};
};

// 查询单个账号额度；失败时返回结构化 error，避免单账号影响整批结果。
const fetchUsageOne = async (entry, fetchImpl = fetch) => {
  try {
    const headers = { Authorization: `Bearer ${entry.token}` };
    if (entry.accountId) headers['ChatGPT-Account-Id'] = entry.accountId;
    const response = await fetchImpl(USAGE_ENDPOINT, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) return { key: entry.key, error: response.status };
    const data = await response.json();
    const rateLimit = data.rate_limit || {};
    const windows = [rateLimit.primary_window, rateLimit.secondary_window].filter(Boolean);
    const next = findWindow(windows, USAGE_5H_WINDOW_SECONDS);
    const total = findTotalWindow(windows);
    return {
      key: entry.key,
      email: data.email || '',
      plan: data.plan_type || '',
      next_used: isPercent(next.used_percent) ? next.used_percent : null,
      next_reset: next.reset_at ?? null,
      total_used: isPercent(total.used_percent) ? total.used_percent : null,
      total_reset: total.reset_at ?? null,
    };
  } catch (error) {
    // 抛出的未必是 Error，兜底成 'error'，否则令牌校验会被当成通过。
    return { key: entry.key, error: error?.cause?.code || error?.name || 'error' };
  }
};

// 用额度接口验证访问令牌，顺带取回邮箱。
const fetchPersonalAccessTokenProfile = async (token, fetchImpl = fetch) => {
  const result = await fetchUsageOne({ key: '', token, accountId: '' }, fetchImpl);
  if (result.error) throw new Error(`访问令牌验证失败：${result.error}`);
  return result;
};

const loadUsage = (accounts, fetchImpl = fetch) => {
  return Promise.all(accounts.map(usageEntry).filter(Boolean).map((entry) => fetchUsageOne(entry, fetchImpl)));
};

const hasUsageData = (results) => {
  return results.some((item) => hasUsageFields(item));
};

const usageFor = (results, key) => {
  return results.find((item) => item.key === key) || null;
};

const classifyPrimaryWindow = (usedPercent) => {
  if (!isPercent(usedPercent)) return ACCOUNT_USAGE_STATES.COOLING;
  if (usedPercent >= QUOTA_COOLING_PERCENT) return ACCOUNT_USAGE_STATES.COOLING;
  if (usedPercent >= QUOTA_COOLING_PERCENT - AUTO_SWITCH_MIN_REMAINING_PERCENT) {
    return ACCOUNT_USAGE_STATES.LIMITED;
  }
  return ACCOUNT_USAGE_STATES.AVAILABLE;
};

// 免费账号和只有总周期限额的账号没有 Next 窗口，只看 Total。
const totalOnly = (item) => item.plan === 'free' || !isPercent(item.next_used);

// 统一账号额度状态，供自动切换和后续展示逻辑复用。
const getAccountUsageState = (item) => {
  if (!item || (!isPercent(item.next_used) && !isPercent(item.total_used))) {
    // 只有凭据缺失或被拒才算离线；网络、服务异常和缺额度数据不能当作账号不可用。
    const rejected = !item || item.error === 401 || item.error === 403;
    return rejected ? ACCOUNT_USAGE_STATES.OFFLINE : ACCOUNT_USAGE_STATES.UNKNOWN;
  }
  if (totalOnly(item)) return classifyPrimaryWindow(item.total_used);
  // 只有 Next 窗口的账号（如部分 team 访问令牌账号）只按 Next 判断。
  if (isPercent(item.total_used) && item.total_used >= QUOTA_COOLING_PERCENT) {
    return ACCOUNT_USAGE_STATES.COOLING;
  }
  return classifyPrimaryWindow(item.next_used);
};

const accountShouldAutoSwitch = (results, key) => {
  return [
    ACCOUNT_USAGE_STATES.LIMITED,
    ACCOUNT_USAGE_STATES.COOLING,
    ACCOUNT_USAGE_STATES.OFFLINE,
  ].includes(getAccountUsageState(usageFor(results, key)));
};

// 挑剩余额度最多的 available 账号：先比判定状态的那个窗口，再比 Total（免得切到总额度快耗尽的号），都相同取列表靠前的。
const findBestAvailableAccount = (accounts, results, currentKey = '') => {
  let best = null;
  let bestRank = [Infinity, Infinity];
  for (const account of accounts) {
    const item = usageFor(results, account.key);
    if (account.key === currentKey || getAccountUsageState(item) !== ACCOUNT_USAGE_STATES.AVAILABLE) continue;
    const total = isPercent(item.total_used) ? item.total_used : 0;
    const rank = [totalOnly(item) ? item.total_used : item.next_used, total];
    if (rank[0] < bestRank[0] || (rank[0] === bestRank[0] && rank[1] < bestRank[1])) [best, bestRank] = [account, rank];
  }
  return best;
};

module.exports = {
  ACCOUNT_USAGE_STATES,
  accountShouldAutoSwitch,
  fetchPersonalAccessTokenProfile,
  getAccountUsageState,
  hasUsageData,
  hasUsageFields,
  findBestAvailableAccount,
  loadUsage,
  usageFor,
};
