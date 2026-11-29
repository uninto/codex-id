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

// 从账号 auth 中提取调用 Usage 接口所需的最小凭据。
const extractAuthFields = (account) => {
  const auth = account && account.auth;
  if (auth && typeof auth.personal_access_token === 'string') {
    return {
      accessToken: auth.personal_access_token,
      accountId: '',
    };
  }
  const tokens = auth && auth.tokens;
  if (!tokens || typeof tokens.access_token !== 'string' || typeof tokens.account_id !== 'string') {
    return null;
  }
  return {
    accessToken: tokens.access_token,
    accountId: tokens.account_id,
  };
};

const normalizePercent = (value) => {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? value
    : null;
};

const isValidPercent = (value) => {
  return typeof value === 'number' && value >= 0 && value <= 100;
};

const hasUsageFields = (item) => {
  return Boolean(item && (
    item.plan
    || isValidPercent(item.next_used)
    || isValidPercent(item.total_used)
  ));
};

const buildUsageHeaders = (token, accountId = '') => {
  const headers = { Authorization: `Bearer ${token}` };
  if (accountId) headers['ChatGPT-Account-Id'] = accountId;
  return headers;
};

// 将账号条目转换成可并发查询 Usage 的请求条目。
const buildUsageEntries = (accounts) => {
  return accounts.flatMap((account) => {
    const fields = extractAuthFields(account);
    if (!fields) return [];
    return [{
      key: account.key,
      token: fields.accessToken,
      accountId: fields.accountId,
    }];
  });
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
    const response = await fetchImpl(USAGE_ENDPOINT, {
      headers: buildUsageHeaders(entry.token, entry.accountId),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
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
      next_used: normalizePercent(next.used_percent),
      next_reset: next.reset_at ?? null,
      total_used: normalizePercent(total.used_percent),
      total_reset: total.reset_at ?? null,
    };
  } catch (error) {
    return { key: entry.key, error: (error.cause && error.cause.code) || error.name };
  }
};

const fetchPersonalAccessTokenProfile = async (token, fetchImpl = fetch) => {
  const response = await fetchImpl(USAGE_ENDPOINT, {
    headers: buildUsageHeaders(token),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`访问令牌验证失败：${response.status}`);
  const data = await response.json();
  return {
    email: data.email || '',
    plan: data.plan_type || '',
  };
};

const loadUsage = async (accounts, fetchImpl = fetch) => {
  const entries = buildUsageEntries(accounts);
  if (entries.length === 0) return [];
  return Promise.all(entries.map((entry) => fetchUsageOne(entry, fetchImpl)));
};

const hasUsageData = (results) => {
  return results.some((item) => hasUsageFields(item));
};

const usageFor = (results, key) => {
  return results.find((item) => item.key === key) || null;
};

const classifyPrimaryWindow = (usedPercent) => {
  if (!isValidPercent(usedPercent)) return ACCOUNT_USAGE_STATES.COOLING;
  if (usedPercent >= QUOTA_COOLING_PERCENT) return ACCOUNT_USAGE_STATES.COOLING;
  if (usedPercent >= QUOTA_COOLING_PERCENT - AUTO_SWITCH_MIN_REMAINING_PERCENT) {
    return ACCOUNT_USAGE_STATES.LIMITED;
  }
  return ACCOUNT_USAGE_STATES.AVAILABLE;
};

// 统一账号额度状态，供自动切换和后续展示逻辑复用。
const getAccountUsageState = (item) => {
  if (!item || (!isValidPercent(item.next_used) && !isValidPercent(item.total_used))) {
    // 只有凭据缺失或被拒才算离线；网络、服务异常和缺额度数据不能当作账号不可用。
    const rejected = !item || item.error === 401 || item.error === 403;
    return rejected ? ACCOUNT_USAGE_STATES.OFFLINE : ACCOUNT_USAGE_STATES.UNKNOWN;
  }
  // 免费账号和只有总周期限额的账号没有 Next 窗口，只按 Total 判断。
  if (item.plan === 'free' || !isValidPercent(item.next_used)) return classifyPrimaryWindow(item.total_used);
  // 只有 Next 窗口的账号（如部分 team 访问令牌账号）只按 Next 判断。
  if (isValidPercent(item.total_used) && item.total_used >= QUOTA_COOLING_PERCENT) {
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

const accountIsAvailableForAutoSwitch = (results, key) => {
  return getAccountUsageState(usageFor(results, key)) === ACCOUNT_USAGE_STATES.AVAILABLE;
};

module.exports = {
  ACCOUNT_USAGE_STATES,
  accountIsAvailableForAutoSwitch,
  accountShouldAutoSwitch,
  fetchPersonalAccessTokenProfile,
  getAccountUsageState,
  hasUsageData,
  hasUsageFields,
  loadUsage,
  usageFor,
};
