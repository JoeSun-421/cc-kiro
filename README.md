# cc-kiro

> 非官方工具，与 Anthropic、AWS / Kiro 无关。使用前请自行确认符合 Kiro 服务条款。每人只用自己的 Kiro 账号，不要共享凭证。

本机网关：让 Claude Code 通过官方 `kiro-cli` 使用**你自己的** Kiro 订阅，支持多账号自动接力（failover）。

Claude Code 按 Anthropic Messages API 发请求，网关把每个请求交给官方 `kiro-cli acp` 新开的会话回答，再转回 Anthropic 格式。

- 只监听 `127.0.0.1`，只通过官方 `kiro-cli` 通信，不读取、不转用 Kiro 的内部 OAuth token。
- 无状态：对话由 Claude Code 管理，每个请求都是新的 Kiro 会话。
- 模型跟随 Claude Code：`claude-opus-5-5` → `claude-opus-5.5`；也可直接选 Kiro 的模型 ID（如 `/model deepseek-3.2`）。
- Kiro 自带工具一律拒绝，工具都由 Claude Code 在本机执行。

## 一键安装

前置：Node.js 18+、[kiro-cli](https://kiro.dev)（已 `kiro-cli login`）、Claude Code（`npm i -g @anthropic-ai/claude-code`）。

```bash
curl -fsSL https://raw.githubusercontent.com/JoeSun-421/cc-kiro/main/install.sh | bash
cc-kiro
```

安装器把代码放到 `~/.local/share/cc-kiro`，在 `~/.local/bin/cc-kiro` 建链接，并在 `~/cc_adapt/accounts.json` 生成只用 `kiro-cli login` 登录态的默认配置。再跑一次就是更新。

## 用法

```bash
cc-kiro                      # 启动 Claude Code（自动拉起网关），参数原样传给 claude
cc-kiro --accounts           # 账号池状态与冷却情况
cc-kiro --use apikey-1       # 手动切换账号
cc-kiro --reset-accounts     # 清除冷却并切回主账号
cc-kiro --stop               # 停止后台网关
```

## 多账号（可选）

编辑 `~/cc_adapt/accounts.json`（权限 `600`，格式见 [`accounts.example.json`](accounts.example.json)），按顺序列出账号：`type: "login"` 使用 `kiro-cli login` 登录态，`type: "api_key"` 使用 `KIRO_API_KEY`。

当前账号遇到额度耗尽、限流、认证失效或模型不可用时，网关在同一请求内切到下一个账号重试，并记录冷却时间（`~/cc_adapt/state.json`）。API Key 账号在隔离的 `HOME`（`~/cc_adapt/profiles/<id>/`）里运行 `kiro-cli`，不与主登录态冲突。

改完后重载：

```bash
curl -s -X POST http://127.0.0.1:8787/admin/reload-accounts -H 'content-type: application/json' -d '{}'
```

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `CC_ADAPT_HOME` | 数据目录（配置、日志、状态），默认 `~/cc_adapt` |
| `CC_ADAPT_PORT` | 端口，默认 `8787` |
| `CC_ADAPT_TOKEN` | 设了以后，Claude Code 的 `ANTHROPIC_AUTH_TOKEN` 要和它相同 |
| `CC_ADAPT_ACCOUNTS` | 账号配置文件路径，默认 `$CC_ADAPT_HOME/accounts.json` |
| `CC_ADAPT_API_KEYS` | 逗号分隔的额外 `KIRO_API_KEY`，追加到账号池末尾 |
| `CC_ADAPT_DEBUG=1` | 把每个请求的原文和回复写进 `logs/`（含完整对话，注意隐私） |
| `KIRO_BIN` / `CLAUDE_BIN` / `NODE` | 对应可执行文件路径 |

日志：`$CC_ADAPT_HOME/logs/gateway.log`，每个请求一行（账号、模型、消息数、估算 token、耗时、停止原因、工具调用、`[failover]` 记录）。

## 已知局限

- 工具调用靠文本协议转接，模型偶尔写错格式时该轮会退化为纯文本。
- 依赖 `kiro-cli` 的 ACP 接口，Kiro 升级后可能需要适配。
- 实际模型以 Kiro 后端为准，可能与 Claude Code 显示的不同。
- API Key 账号的运行时共享逻辑目前按 macOS 路径（`~/Library/Application Support/kiro-cli`）实现。

## License

MIT
