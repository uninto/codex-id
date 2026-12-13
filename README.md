# codex-id

`codex-id` 是一个轻量的 Codex 账号切换 CLI，命令名为 `cid`。

它把账号统一存放在 `~/.codex/codex-id.json`，切换时再把选中账号的
`auth` 写入当前生效槽位 `~/.codex/auth.json`：

```text
~/.codex/
├── auth.json       # 当前生效账号
└── codex-id.json  # codex-id 账号库
```

`codex-id.json` 只保存最小结构。默认账号来自 Codex 登录态：

```json
{
  "version": 1,
  "accounts": [
    {
      "tokens": {
        "id_token": "...",
        "access_token": "...",
        "account_id": "..."
      }
    }
  ]
}
```

也可以保存手动输入的访问令牌账号：

```json
{
  "version": 1,
  "accounts": [
    {
      "OPENAI_API_KEY": null,
      "email": "user@example.com",
      "personal_access_token": "at-..."
    }
  ]
}
```

CLI 不会打印 token。它优先从 `auth.json` 的 `id_token` payload 中解析
`email`，手动访问令牌账号会优先使用 Usage 接口返回并保存的 `email`；
如果没有邮箱，再回退到 `tokens.account_id` 的前 8 位，
或 `personal_access_token` 后 8 位组成的
`pat-短标识`，用于列表显示和账号选择。终端输出里的邮箱一律脱敏，
用户名只留首尾各 1 位；选择账号时仍输入完整邮箱、短 ID 或序号。

## 运行方式

临时运行：

```bash
npx codex-id
npx codex-id list
```

全局安装后运行：

```bash
npm install -g codex-id
cid
```

不带命令运行 `cid` 会显示版本号和帮助；在终端里手动运行时还会查询 npm 上的最新版本，有新版本时提示更新命令，查询失败时不提示。输出被管道或脚本接走时不联网检查。

本地 clone 后运行：

```bash
node ./bin/cid
./bin/cid
```

## 多端范围

Node CLI 支持以下终端环境：

- macOS
- Linux
- WSL
- Windows Git Bash
- Windows cmd
- Windows PowerShell

运行要求：

- Node.js 18+
- `cid add` 登录时需要已安装或可定位 `codex`

### 代理

`cid` 优先使用环境变量 `HTTPS_PROXY`；未设置时，macOS 和 Windows
读取系统 HTTPS 代理（不读系统例外列表，环境变量 `NO_PROXY` 仍生效），Linux 和 WSL
只认环境变量。只有会联网的 `cid list`、`cid add <令牌>`、不带参数的 `cid use` 读取代理。

不支持 PAC 和 SOCKS（环境变量里写 SOCKS 地址会打印警告）。自动启用代理需要 Node 24.14+ 或 25.4+，更早的版本会打印警告。

## 用法

`cid list` 和 `cid use` 会先把当前 `~/.codex/auth.json` 的登录态同步进账号库：

- 账号库里没有时自动添加；邮箱缺失时用 `account_id` 前 8 位标识
- 已有时，只有当前登录态的 `last_refresh` 更新才覆盖
- 普通登录按“邮箱 + 工作空间 ID（`account_id`）”区分账号，访问令牌账号按令牌区分；
  同一邮箱的多个工作空间各存一份
- 同名账号在列表里附带短 ID（工作空间 ID 前 8 位、`pat-短标识` 或 `key-短标识`）；
  `use` / `remove` 用序号或短 ID 指定，只给邮箱且匹配多个时报错
- API Key 登录态（`OPENAI_API_KEY` 以 `sk-` 开头且没有登录令牌）同样会同步进账号库
  （明文保存，权限与其他账号相同），用
  `key-` 加末 8 位标识。只能这样同步入库，`cid add` 不接受 API Key
- 无法识别账号的登录态（含损坏的 `auth.json`）不会写入，并打印提示；此时 `use`
  不会覆盖它，需要先备份或删除 `auth.json`。除 `auth_mode`、`last_refresh` 外全为空（含 `tokens: {}`
  这类空对象）的登录态视为没有凭据，直接跳过同步，`use` 照常切换

登录账号：

```bash
cid add
# 或直接添加手动访问令牌账号
cid add at-...
```

`add` 不带参数时会调用 `codex login` 完成登录，并按登录态里的邮箱，
或邮箱缺失时的 `account_id` 前 8 位写入：

```bash
~/.codex/codex-id.json
```

访问令牌以 `at-` 开头，其他开头（含 `sk-` API Key）直接拒绝。
`add` 带访问令牌时不会调用 `codex login`，会先用 Usage 额度接口验证令牌，
并读取接口返回的邮箱、套餐等用户信息；验证通过后直接写入：

```json
{
  "OPENAI_API_KEY": null,
  "email": "user@example.com",
  "personal_access_token": "用户输入的访问密钥"
}
```

如果账号库里已有同一账号（区分方式见上文），`add` 会直接覆盖它的 `auth`，
不会额外保留一份新登录结果。`.login.*` 临时目录用完即删；删除失败时会打印警告，残留的目录由 `cid remove` 清理。
登录成功但没能入库时（识别不了、是 API Key 或账号库损坏），只报出原因，
并删掉这次的临时登录（删不掉时会打印警告和路径）；排除原因后重新 `cid add` 即可。

查看账号列表：

```bash
cid list
# 或
cid l
```

`list` 默认会先联网查询额度信息，但不走模型生成：

- 查询额度前会检查账号库里的 `access_token`，已过期或 1 天内到期时，
  自动用 `refresh_token` 续期并回写 `~/.codex/codex-id.json`
- 如果续期的是当前生效账号，会同步更新 `~/.codex/auth.json`
- 续期失败不会伪装成功；该账号仍按本次额度查询结果显示
- 优先显示套餐、Next 短周期额度、Total 总周期额度
- 账号列显示脱敏邮箱（用户名只留首尾各 1 位，如 `a********g@example.com`）；邮箱缺失时显示短 ID，不做截断
- 账号显示顺序与 `cid use N`、`cid remove N` 的编号解析顺序一致
- 当前账号会在编号后显示绿色 `*`，行颜色仍按账号状态显示
- limited 账号显示为浅黄色，cooling 账号显示为浅灰色
- API Key 账号不查询额度，显示 `API Key`
- 没拿到额度的账号直接按这次查询结果显示：
  - `离线`：接口返回 401 / 403，或账号没有可用凭据（浅红色）
  - `未知（原因）`：网络或服务异常，括号里是状态码或错误码

切换账号：

```bash
cid use
# 或
cid u

cid use 2
# 或
cid u 2

cid use 6b17e1c8
```

`use` 不带账号时会先查询额度：

- 当前生效账号处于 available 时，不自动切换
- 当前生效账号处于 limited、cooling 或 offline 时，才会尝试自动切换
- 当前账号额度为“未知”（网络或服务异常、接口没给额度数据）时不切换
- API Key 账号按量计费：当前是它时不自动切走，也不会自动切到它；
  需要时用 `cid use <账号>` 手动切换
- 触发自动切换后，会切到剩余额度最多的 available 账号（先按下文的判定窗口比较，相同再比 Total 剩余，仍相同取列表靠前的）
- 如果列表里没有 available 账号，也不会强制切换
- 如果额度接口不可用，或当前没有 available 账号，则报错或保持不切换

额度判定规则：

- 付费账号比较 Next 剩余额度；只要 Total 剩余额度为 0，就视为冷却账号，不参与自动切换
- 免费账号和只有总周期限额的账号没有 Next 额度，只比较 Total 剩余额度
- 只有 Next 额度、没有 Total 的付费账号，只比较 Next 剩余额度
- 是否切走只看当前账号的状态，不拿当前账号和候选账号比百分比；候选账号之间才按剩余额度挑选

`use` 带账号时会把目标账号的 `auth.json` 覆盖到：

```bash
~/.codex/auth.json
```

如果目标账号是手动访问令牌账号，写入的 `auth.json` 格式为：

```json
{
  "OPENAI_API_KEY": null,
  "email": "user@example.com",
  "personal_access_token": "用户输入的访问密钥"
}
```

删除账号：

```bash
cid remove 2
# 或
cid r 2
```

`remove` 会删除账号库里的目标账号，并同步清理所有 `.login.*`
临时登录目录。当前生效账号不能删除（否则下次 `list` / `use` 又会同步回来），
需要先切换到其他账号。

## 环境变量

```bash
CODEX_BIN=/path/to/codex
```

用于指定 `codex` 可执行文件路径。

如果没有设置 `CODEX_BIN`，CLI 会按顺序查找：

1. 当前 `PATH` 里的 `codex`
2. VS Code 扩展目录里的 `~/.vscode/extensions/openai.chatgpt-*/bin/*/codex`

```bash
NO_COLOR=1
```

用于关闭终端颜色输出。
