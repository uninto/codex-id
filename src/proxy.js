const { execFileSync } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

// cid 只访问 HTTPS 地址，系统代理只需取 HTTPS 一项。
const parseScutil = (text) => {
  const read = (key) => (text.match(new RegExp(`^  ${key} : (.*)$`, 'm')) || [])[1];
  const server = read('HTTPSEnable') === '1' && read('HTTPSProxy')
    ? [read('HTTPSProxy'), read('HTTPSPort')].filter(Boolean).join(':')
    : '';
  return { server, unsupported: read('SOCKSEnable') === '1' || read('ProxyAutoConfigEnable') === '1' };
};

// ProxyServer 可能是 `host:port` 或 `http=..;https=..;socks=..`。
const parseRegistry = (text) => {
  const read = (key) => (text.match(new RegExp(`^\\s+${key}\\s+REG_\\w+\\s+(\\S+)`, 'm')) || [])[1] || '';
  const value = read('ProxyEnable') === '0x1' ? read('ProxyServer') : '';
  const server = value.includes('=') ? (value.match(/(?:^|;)https=([^;]+)/) || [])[1] || '' : value;
  return { server, unsupported: Boolean(read('AutoConfigURL')) || value.includes('socks=') };
};

// 环境变量优先；否则 macOS / Windows 读系统代理，Linux / WSL 只认环境变量。
const resolveProxy = (env = process.env, platform = process.platform, run = execFileSync) => {
  const fromEnv = env.https_proxy || env.HTTPS_PROXY;
  // Node 遇到 SOCKS 地址会静默直连，必须自己提示。
  if (/^socks/i.test(fromEnv || '')) return { warning: '代理环境变量是 SOCKS，暂不支持' };
  if (fromEnv) return { proxyEnv: env };
  const options = { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] };
  let system = { server: '' };
  try {
    if (platform === 'darwin') {
      system = parseScutil(run('/usr/sbin/scutil', ['--proxy'], options));
    } else if (platform === 'win32') {
      // 用绝对路径，避免执行到当前目录里的同名程序。
      const reg = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
      const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
      system = parseRegistry(run(reg, ['query', key], options));
    }
  } catch (_) {
    return { warning: '读取系统代理失败' };
  }
  const { server, unsupported } = system;
  // 只带上 NO_PROXY：环境里无效的 http_proxy 等变量会让 Node 拒绝整份配置。
  const noProxy = Object.fromEntries(Object.entries(env).filter(([name]) => /^no_proxy$/i.test(name)));
  if (server) return { proxyEnv: { ...noProxy, HTTPS_PROXY: server.includes('://') ? server : `http://${server}` } };
  return unsupported ? { warning: '系统代理是 PAC 或 SOCKS，暂不支持' } : {};
};

// Node 的 fetch 默认不读代理配置，需显式启用。
const setupProxy = (env = process.env, errOutput = process.stderr) => {
  const warn = (reason) => errOutput.write(`警告：${reason}，本次未启用代理（见 README「代理」）\n`);
  const { proxyEnv, warning } = resolveProxy(env);
  if (warning) warn(warning);
  if (!proxyEnv) return;
  if (!http.setGlobalProxyFromEnv) {
    errOutput.write('警告：自动启用代理需要 Node 24.14+ 或 25.4+\n');
    return;
  }
  try {
    http.setGlobalProxyFromEnv(proxyEnv);
  } catch (_) {
    // 不回显代理地址，其中可能带账号密码。
    warn('代理地址无效（需以 http:// 或 https:// 开头）');
  }
};

module.exports = {
  resolveProxy,
  setupProxy,
};
