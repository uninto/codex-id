const fs = require('node:fs');
const path = require('node:path');
const { getHomeDir } = require('./paths');

const executableNames = (command) => {
  return process.platform === 'win32'
    ? [`${command}.cmd`, `${command}.exe`, command]
    : [command];
};

// 统一判断候选文件是否可作为命令执行，兼容 Windows 的可执行判断。
const isExecutable = (filePath) => {
  if (!filePath || !fs.existsSync(filePath)) return false;
  if (process.platform === 'win32') return fs.statSync(filePath).isFile();
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
};

// 按 PATH 顺序查找命令，找到第一个可执行文件即返回。
const findOnPath = (command, env = process.env) => {
  const pathValue = env.PATH || '';
  for (const dir of pathValue.split(path.delimiter)) {
    for (const name of executableNames(command)) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return '';
};

// VS Code 插件内也带 codex，作为 PATH 之外的兜底来源。
const findVscodeCodex = (env = process.env, platform = process.platform, arch = process.arch) => {
  const extensionsDir = path.join(getHomeDir(env), '.vscode', 'extensions');
  if (!fs.existsSync(extensionsDir)) return '';
  // 插件里可能带其他系统的程序（如 Windows 版带 WSL 用的 Linux 版），按目录名前缀过滤。
  const ownDir = { darwin: /^(darwin|macos)-/, win32: /^(win32|windows)-/ }[platform] || new RegExp(`^${platform}-`);
  const ownArch = { arm64: /-(aarch64|arm64)$/, x64: /-(x86_64|x64|amd64)$/ }[arch];
  const names = platform === 'win32' ? ['codex.cmd', 'codex.exe'] : ['codex'];
  // 版本号按数字比较，新版在前。
  const extensions = fs.readdirSync(extensionsDir)
    .filter((name) => name.startsWith('openai.chatgpt-'))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  const binaries = extensions.flatMap((extension) => {
    const binDir = path.join(extensionsDir, extension, 'bin');
    if (!fs.existsSync(binDir)) return [];
    return fs.readdirSync(binDir)
      .filter((dir) => ownDir.test(dir))
      .flatMap((dir) => names.map((name) => ({ dir, file: path.join(binDir, dir, name) })));
  });
  // 先找架构一致的；Rosetta 下 x64 的 Node 也能跑 arm64 插件，所以找不到再放宽。
  const pick = (list) => (list.find(({ file }) => isExecutable(file)) || {}).file;
  return pick(binaries.filter(({ dir }) => ownArch && ownArch.test(dir))) || pick(binaries) || '';
};

const tryFindCodexBin = (env = process.env) => {
  if (env.CODEX_BIN) return isExecutable(env.CODEX_BIN) ? env.CODEX_BIN : '';
  return findOnPath('codex', env) || findVscodeCodex(env);
};

const findCodexBin = (env = process.env) => {
  const codexBin = tryFindCodexBin(env);
  if (!codexBin) {
    throw new Error('找不到 codex。请设置 CODEX_BIN=/path/to/codex，或把 codex 加到 PATH');
  }
  return codexBin;
};

module.exports = {
  findCodexBin,
  findVscodeCodex,
};
