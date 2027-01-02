# Codex Bridge for Antigravity

[![M8ven评分](https://m8ven.ai/badge/mcp/suzhimao683-lang-codex-bridge-3466wg?v=927e15e4e9de12ad372533a8cbdcc689)](https://m8ven.ai/mcp/suzhimao683-lang-codex-bridge-3466wg?s=readme)

> 一个零依赖的 **Node.js MCP Bridge + Antigravity 插件**，把本机 **OpenAI Codex CLI** 丝滑接入 **Google Antigravity**，实现双模型协同规划、委派编码、多轮排错与独立对抗式 Code Review。

## 为什么做这个插件？

- **打破单一模型盲区**：让 Antigravity 与 Codex 互相挑刺、交叉做 Code Review，比“自己审自己”更容易发现边界条件、竞态和架构隐患。
- **告别人工复制粘贴**：通过 MCP 工具自动整理上下文、保存 `thread_id` 多轮续聊，把测试报错直接喂回闭环修复。
- **直接复用本机 Codex 登录态**：底层调用你已登录的本地 Codex CLI，无需额外管理 OpenAI API Key。
- **Windows 深度适配**：零第三方依赖（仅需 Node.js），自动通过 Windows 注册表直接定位 OpenAI Codex 桌面版内置 `codex.exe` 并以 `shell: false` 拉起，Prompt 全部走 UTF-8 `stdin` 传参，彻底绕开 `.cmd` 转义、中文路径乱码和管道挂起问题。

---

## 架构一览

```text
Antigravity Agent
   │  (MCP JSON-RPC 2.0 over stdio)
   ▼
server/codex-mcp-bridge.mjs
   │  (UTF-8 stdin prompt + JSONL stream parser + timeout guard)
   ▼
Local OpenAI Codex CLI (`codex exec --json` / `codex exec resume --json`)
```

## 暴露的 4 个 MCP 工具

| 工具 | 作用 | 默认安全策略 |
| :--- | :--- | :--- |
| `codex_health` | 检查 `codex` 可执行文件定位、版本与脱敏 `codex doctor` 连通状态 | 只读 |
| `codex_ask` | 启动新非交互 Codex 会话（`codex exec --json`），返回正文与 `thread_id` | `read-only`（显式委托改代码时切 `workspace-write`） |
| `codex_reply` | 携带 `thread_id` 续聊（`codex exec resume --json`），完整保留上下文 | 沿用原会话 |
| `codex_review` | 独立只读代码评审（Git 仓库支持 diff 评审，非 Git 目录支持指定文件与自定义评审） | `read-only` |

内置协作组件：
- **`skills/codex-collab/SKILL.md`**：内置 4 套协作打法（架构二审、独立 Code Review、委派开发验收、卡壳联调）。
- **`rules/AGENTS.md`**：默认只读、禁止并发写同一文件、互审最多 2–3 轮熔断等安全护栏。

---

## 快速安装

### 前置条件
1. 已安装 [Node.js](https://nodejs.org/)（建议 v20+ / v22+）
2. 已安装并登录 [OpenAI Codex CLI](https://developers.openai.com/codex/cli/)（Windows 桌面版或 npm 全局版均可）
3. 已安装 Google Antigravity

### 安装步骤

将本仓库克隆到 Antigravity 的全局插件目录：

**Windows (PowerShell)：**
```powershell
git clone https://github.com/suzhimao683-lang/codex-bridge.git "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
```

**macOS / Linux：**
```bash
git clone https://github.com/suzhimao683-lang/codex-bridge.git ~/.gemini/config/plugins/codex-bridge
```

Antigravity 会自动发现并启用 `codex-bridge` 插件，无需安装任何 npm 依赖。

### 可选配置
- 如果自动定位不到 `codex.exe`，可在 `mcp_config.json` 中通过 `CODEX_BIN` 指定**真实可执行文件路径**（出于安全考虑，Windows 下拒绝经由 `cmd.exe` 执行 `.cmd`/`.bat` 包装脚本）。
- 可通过 `CODEX_BRIDGE_MAX_CONCURRENCY`（范围 `1..8`，默认 `4`）控制最大并发 Codex 进程数。

```json
{
  "mcpServers": {
    "codex": {
      "command": "node",
      "args": ["server/codex-mcp-bridge.mjs"],
      "env": {
        "CODEX_BIN": "/path/to/codex.exe",
        "CODEX_BRIDGE_MAX_CONCURRENCY": "4"
      }
    }
  }
}
```

### 运行测试

```bash
node --test tests/codex-bridge.test.mjs
```

### 安全与稳定性特性（v1.1.0，经 Codex 交叉审查加固）
- 严格禁用 Windows `cmd.exe` 动态参数调用，仅以 `shell: false` 直跑真实二进制，并校验 `thread_id`（UUID / `--last`）与 CLI 参数防选项注入。
- Windows 超时/取消时优先同步执行 `taskkill /T /F` 清理完整进程树，并附带管道排空兜底，杜绝孤儿子进程泄漏。
- 原生 Git Review 同时在 CLI（`exec -s read-only review`）与配置层（`-c sandbox_mode="read-only"`）双锁只读沙箱。
- 完整支持 MCP `notifications/cancelled` 取消在途/排队请求、4 MiB 单帧上限、并发信号量与有界队列、JSONL 输出内存封顶及 `stdout` 自然排空退出。

---

## 使用示例

安装后，直接在 Antigravity 对话中说：
- “检查一下 Codex 桥梁的健康状态，确认能正常连上本地 Codex。”
- “你先出这个模块的改造方案，再叫 Codex 只读模式做一次反方评审。”
- “刚改完的代码请 Codex 独立做一轮 Code Review，只报告 P0/P1 真问题。”

---

## 目录结构

```text
codex-bridge/
├── plugin.json                    # Antigravity 插件清单
├── mcp_config.json                # MCP stdio 服务注册配置
├── assets/logo.svg                # 插件图标
├── rules/AGENTS.md                # 双 Agent 协作安全护栏
├── skills/codex-collab/SKILL.md   # 协作工作流 Skill
├── server/
│   ├── codex-mcp-bridge.mjs       # 零依赖 MCP JSON-RPC 2.0 服务
│   └── codex-runner.mjs           # 二进制解析、JSONL 流解析与超时管控
├── LICENSE                        # MIT License
└── README.md
```

## License

[MIT](./LICENSE)
