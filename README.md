# mcp-everything

基于 Windows 本机 [Everything](https://www.voidtools.com/) 本地 HTTP 服务（默认仅绑定 `127.0.0.1:18000`）的零依赖 MCP（stdio）工具服务，为 **Antigravity（含 T3 Code）**、**Codex** 等 AI Agent 提供秒级的 `find_files` 文件/目录检索能力。

## 为什么做这个服务

在大型仓库（如包含 `Library/`、`Output/`、`node_modules/` 的 Unity / 前端工程）中，常规递归遍历不仅慢，还会在抵达源码前耗尽条目配额；同时，在 Antigravity 隔离的 Windows Desktop 环境下直接运行 `es.exe` 会因为跨桌面找不到托盘 IPC 窗口而报 `Error 8: Everything IPC window not found`。

`mcp-everything` 直接请求 Everything 本机环回 HTTP JSON 接口，具有以下特点：

- **零第三方依赖**：仅使用 Node.js 内置 `node:http` 与 `node:readline`，单文件 `server.mjs` 即可运行。
- **绕过系统代理**：不走 `fetch` 和系统代理，直接建立 `127.0.0.1` TCP 连接，不会受到本机 `HTTP_PROXY` / fake-ip 代理影响。
- **跨隔离桌面可用 + 原生 UTF-8**：不依赖 Win32 IPC 窗口，中文及多语言路径无代码页乱码。
- **支持目录/文件 query 内剪枝**：通过 `excludeDirs` / `excludeFiles` 在查询期直接排除大目录，且不会误伤同前缀目录或文件。
- **安全只读索引**：推荐关闭 Everything HTTP 下载开关（`http_server_allow_file_download=0`）并严格绑定 `127.0.0.1`，仅暴露路径查询，文件读取仍由 Agent 自身工具完成。

> **关于 `@file` 边界的说明**：
> - 在聊天输入框里敲 `@` 时**弹出的实时下拉补全框**属于宿主 UI 行为，不经过 Agent 或 MCP。
> - 本项目解决的是**消息发出之后**，Agent 自动识别你手写的 `@文件名` / `@路径片段`（例如 `@PlayerController.cs`、`@Assets/Scripts/Deep`）或自行定位文件时，直接通过 `find_files` 秒查 Everything 索引。在超大或被忽略的目录里，无需等待下拉菜单，直接输入 `@文件名` 发送即可。

---

## 前置条件

1. **Windows** 系统，且已安装并运行 **Everything 1.4**（服务常驻，所需磁盘已建立索引）。
2. **Node.js >= 18**（Windows 常见路径为 `C:\Program Files\nodejs\node.exe`）。

---

## 部署方式一：让 AI 自动部署（推荐）

最省事的方式是在新电脑上直接把本仓库交给 **Antigravity / T3 Code / Codex** 自动部署。相比纯手动步骤，AI 会自动完成：
- 检查本机 Node.js 版本、Everything 进程与 `18000` 端口占用冲突；
- 核对 `%APPDATA%\Everything\Everything.ini` 并按安全只读规范引导重启生效；
- 自动发现本机存在的 Antigravity、T3 Code（含哈希目录）与 Codex 配置路径，先跑 `-DryRun` 预演再幂等写入；
- 自动校验所有 JSON/TOML 语法与 UTF-8 无 BOM 格式，并运行全套端到端测试。

### 直接复制给 AI 的提示词

- **场景 A：还没克隆仓库（直接给 AI 仓库地址）**
  > 请帮我在当前 Windows 电脑上部署 `https://leafserver.work:10000/leaf/mcp-everything.git`：  
  > 1. 克隆仓库并阅读其中的 `README.md`，严格按照里面的「AI 自动部署执行规范」执行；  
  > 2. 检查 Everything HTTP 服务是否已安全配置（仅绑定 `127.0.0.1`、开启安全端口如 `18000`、关闭文件下载 `http_server_allow_file_download=0`），若需要先退出 Everything 再改配置，请先明确提示我退出；  
  > 3. 先执行 `scripts/install.ps1 -DryRun` 确认将修改的路径，再执行正式安装（配置 Antigravity 和 Codex 的 MCP 与全局 `AGENTS.md`）；  
  > 4. 校验 JSON/TOML 合法性并跑通 `node test/verify.mjs`。

- **场景 B：已经在本地克隆好仓库（在仓库目录下打开 AI 对话）**
  > 请阅读当前仓库的 [README.md](README.md)，按照其中的「AI 自动部署执行规范」帮我把 `mcp-everything` 部署到本机（同时配置 Antigravity 和 Codex 的 MCP 与全局 `AGENTS.md`），并在部署后完成端到端测试验证。

### AI 自动部署执行规范（给 AI Agent）

AI 在接手部署任务时，按以下 4 个阶段依次执行：

1. **环境预检**
   - 检查 Node.js（`>= 18`）、Everything 运行状态及 `%APPDATA%\Everything\Everything.ini` 中的 `http_server_enabled`、`http_server_bindings`、`http_server_port`、`http_server_allow_file_download`。
   - 检查目标端口（默认 `18000`）是否被其他进程占用；若已占用，先换一个空闲端口（如 `18080`）。
2. **安全配置 Everything HTTP 服务（若尚未就绪）**
   - **严禁在 Everything 未退出时直接修改 `Everything.ini`**（点窗口右上角 `×` 只是最小化到托盘，Everything 退出时会用内存中的旧配置覆写文件）。
   - 若需要修改 `Everything.ini`：先明确请用户**右键系统托盘 Everything 图标 → 退出**；确认 `Everything.exe` 托盘进程退出后，将配置设为：
     ```ini
     http_server_enabled=1
     http_server_bindings=127.0.0.1
     http_server_port=18000
     http_server_allow_file_download=0
     ```
     再请用户重新启动 Everything。
   - 重启后立即验证：用 `Get-NetTCPConnection -LocalPort <port> -State Listen` 确认 `LocalAddress` **严格只有 `127.0.0.1`**（非 `0.0.0.0` 或 `::`），并用 `curl.exe -sS --noproxy '*' "http://127.0.0.1:<port>/?search=notepad&json=1&path_column=1&count=3"` 确认返回正常 UTF-8 JSON。
3. **克隆与幂等安装**
   - 若尚未克隆，克隆仓库到用户目录或常用代码目录（例如 `C:\Users\<User>\mcp-everything` 或工作目录）。
   - 先运行 `powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -DryRun`（自定义端口时加 `-Port <port>`）预览将修改的文件路径，再执行正式安装。
   - 若个别沙箱/系统保护目录返回权限拒绝，**不要尝试绕过安全边界**，保留其余已写入的标准配置路径，并在总结中如实告知用户。
4. **校验与交付**
   - 确认 `node .\test\verify.mjs`（若改端口则先设置 `$env:EVERYTHING_HTTP_URL`）**10 组测试全部通过**。
   - 确认写入的所有 `mcp_config.json` 为合法 JSON（无 UTF-8 BOM）、`config.toml` 为合法 TOML、且目标端口仅监听在 `127.0.0.1`。
   - 最后明确提醒用户：**重启 Antigravity / Codex 或新建对话**以加载新注册的 MCP 工具与全局 `AGENTS.md` 长期记忆。

---

## 部署方式二：手动配置 Everything + 一键脚本部署

如果你习惯自己执行命令，可按下面两步完成部署。

### 1. 安全开启 Everything 本地 HTTP 服务

Everything 1.4 的 GUI 设置页没有绑定 IP 输入框，需通过 `Everything.ini` 配置：

1. **右键右下角系统托盘的 Everything 图标 → 退出**（确认托盘图标消失）。
2. 打开配置文件 `%APPDATA%\Everything\Everything.ini`，修改以下 4 项（若不存在则新增）：
   ```ini
   http_server_enabled=1
   http_server_bindings=127.0.0.1
   http_server_port=18000
   http_server_allow_file_download=0
   ```
   - `http_server_bindings=127.0.0.1`：严格限制仅监听本地环回地址，局域网其他设备无法访问。
   - `http_server_port=18000`：固定端口（避开常用的 `80` / `8080`，可根据需要改为空闲端口）。
   - `http_server_allow_file_download=0`：禁止通过 HTTP 下载文件内容，只允许检索路径列表。
3. 保存文件后重新启动 Everything。
4. 在 PowerShell 中验证监听地址与接口响应：
   ```powershell
   # 确认 LocalAddress 只有 127.0.0.1（不是 0.0.0.0 或 ::）
   Get-NetTCPConnection -LocalPort 18000 -State Listen | Select-Object LocalAddress, LocalPort, State

   # 测试 JSON 查询（--noproxy '*' 避免走本地代理）
   curl.exe -sS --noproxy '*' "http://127.0.0.1:18000/?search=notepad&json=1&path_column=1&count=3"
   ```

### 2. 克隆仓库并运行一键脚本

安装脚本支持幂等重复执行，不会覆盖已有其他 MCP 服务或规则：

```powershell
git clone https://leafserver.work:10000/leaf/mcp-everything.git
cd mcp-everything
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

脚本会自动完成以下工作：
1. 将 [`server.mjs`](server.mjs) 复制到 `%USERPROFILE%\.agents\mcp\everything-search\server.mjs`。
2. 在 Antigravity 配置（`~/.gemini/config/mcp_config.json`、存在的 `~/.gemini/antigravity/mcp_config.json` 与 `~/.t3/userdata/providers/antigravity/*/config/mcp_config.json`）中合并注册 `everything-search`。
3. 在 Codex 配置（`~/.codex/config.toml`）中幂等写入/更新 `[mcp_servers.everything_search]` 及 Windows 子进程必要环境变量。
4. 在对应客户端的全局 `AGENTS.md` 写入带 `<!-- mcp-everything:start --> ... <!-- mcp-everything:end -->` 标记的长期记忆规则。
5. 检查 `127.0.0.1:18000` 连通性并自动运行全套端到端测试。

#### `install.ps1` 常用参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| `-Port` | `18000` | Everything HTTP 服务端口 |
| `-HostAddress` | `127.0.0.1` | Everything HTTP 服务地址 |
| `-InstallDir` | `%USERPROFILE%\.agents\mcp\everything-search` | `server.mjs` 安装目录 |
| `-NodePath` | 自动探测 | 手动指定 `node.exe` 路径（>= 18） |
| `-Targets` | `antigravity, codex` | 仅安装指定客户端，如 `-Targets codex` |
| `-SkipRules` | 关 | 跳过写入 `AGENTS.md` 长期记忆 |
| `-SkipVerify` | 关 | 跳过安装后自动运行 `test\verify.mjs` |
| `-DryRun` | 关 | 仅预览将修改的文件，不落盘 |

---

## 部署方式三：完全手动部署

如果不想运行脚本，或需要接入其他支持 stdio MCP 的客户端，可先按「部署方式二」第 1 步开启 Everything HTTP 服务，再参考 [`templates/`](templates/) 下的模板手动配置：

### 1. 复制服务文件

将 [`server.mjs`](server.mjs) 复制到固定路径，例如：
`C:\Users\<YourUser>\.agents\mcp\everything-search\server.mjs`

### 2. 注册 MCP 服务

- **Antigravity / T3 Code**（写入 `mcpServers`，参考 [`templates/antigravity.mcp_config.json`](templates/antigravity.mcp_config.json)）：
  - `~/.gemini/config/mcp_config.json`
  - `~/.gemini/antigravity/mcp_config.json`（若使用 Antigravity 2.0 / IDE）
  - `~/.t3/userdata/providers/antigravity/<hash>/config/mcp_config.json`（若使用 T3 Code）

  ```json
  {
    "mcpServers": {
      "everything-search": {
        "command": "C:\\Program Files\\nodejs\\node.exe",
        "args": [
          "C:\\Users\\<YourUser>\\.agents\\mcp\\everything-search\\server.mjs"
        ],
        "env": {
          "EVERYTHING_HTTP_URL": "http://127.0.0.1:18000"
        }
      }
    }
  }
  ```

- **Codex**（追加到 `~/.codex/config.toml`，参考 [`templates/codex.config.toml`](templates/codex.config.toml)）：

  ```toml
  [mcp_servers.everything_search]
  command = "C:/Program Files/nodejs/node.exe"
  args = ["C:/Users/<YourUser>/.agents/mcp/everything-search/server.mjs"]
  startup_timeout_sec = 30
  tool_timeout_sec = 30

  [mcp_servers.everything_search.env]
  EVERYTHING_HTTP_URL = "http://127.0.0.1:18000"
  SystemDrive = "C:"
  SystemRoot = "C:\\Windows"
  windir = "C:\\Windows"
  ProgramData = "C:\\ProgramData"
  ALLUSERSPROFILE = "C:\\ProgramData"
  TEMP = "C:\\Users\\<YourUser>\\AppData\\Local\\Temp"
  TMP = "C:\\Users\\<YourUser>\\AppData\\Local\\Temp"
  ```

### 3. 添加全局长期记忆（`AGENTS.md`）

将 [`templates/AGENTS.md`](templates/AGENTS.md) 的内容添加到对应客户端的全局规则文件中：

- **Antigravity**：`~/.gemini/AGENTS.md`（及 T3 Code 下的 `~/.t3/userdata/providers/antigravity/<hash>/AGENTS.md`）
- **Codex**：`~/.codex/AGENTS.md`

---

## 验证与生效

在仓库根目录执行端到端测试（脚本会在系统临时目录生成隔离测试夹具并验证全部 10 组 MCP / 搜索功能，结束后自动清理）：

```powershell
# 默认请求 http://127.0.0.1:18000
npm test

# 若使用了自定义端口
$env:EVERYTHING_HTTP_URL = 'http://127.0.0.1:18080'
node .\test\verify.mjs
```

> **生效提示**：已打开的旧对话不会热加载新增的 MCP 工具与全局规则，部署完成后请**重启 Antigravity / Codex 或新建对话**。之后在对话中直接输入例如 `@PlayerController.cs` 或 `@Assets/Scripts/Deep` 并发送，Agent 就会优先调用 `find_files` 定位精确路径。

### 如何确认 MCP 已起作用

1. **查看工具调用卡片（最直观）**  
   在任意工程新建对话，发一句例如「帮我找一下 `@PlayerController.cs` 的位置」。查看回复上方的工具调用记录：如果看到调用了 **`everything-search` / `everything_search` → `find_files`**（而不是 `glob` 或终端目录遍历），即说明长期记忆和 MCP 均已生效。
2. **用被忽略的目录做对比测试**  
   让 Agent 查找一个只存在于 `Library/`、`Output/` 或 `node_modules/` 里的文件（不要排除该目录）。常规搜索通常会跳过 `.gitignore` 目录或耗时很久，`find_files` 会在几十毫秒内直接返回绝对路径。
3. **单独确认 Codex 是否加载成功**  
   新建一个 **Codex** 会话，直接让它「检查是否有 `everything_search` 的 `find_files` 工具，并用它在当前目录找一个文件」，确认出现工具调用记录即可。

---

## `find_files` 工具参数

| 参数 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `query` | `string` | — | 文件/目录名、连续片段、通配符（如 `*.cs`）或含 `/`、`\` 的路径片段；省略或 `*` 表示列出 `path` 下条目 |
| `path` | `string` | — | 限定的绝对目录（含子目录）。多副本机器强烈建议必传当前工作区根目录；省略则搜全盘索引 |
| `excludeDirs` | `string[]` | `[]` | 查询内剪枝的目录名或通配符（如 `["Library", "Output", "node_modules", ".git"]`），精确匹配目录名并剪除其子树 |
| `excludeFiles` | `string[]` | `[]` | 查询内排除的文件名或通配符（如 `["*.meta", "Thumbs.db"]`） |
| `filesOnly` | `boolean` | `false` | 仅返回文件 |
| `foldersOnly` | `boolean` | `false` | 仅返回目录（结果以 `\` 结尾） |
| `caseSensitive` | `boolean` | `false` | 区分大小写 |
| `regex` | `boolean` | `false` | 将 `query` 作为正则表达式匹配 |
| `fuzzyFallback` | `boolean` | `true` | 精确子串无结果时，对 2–32 字符的普通名称自动回退一次子序列模糊匹配（`*c1*c2*...*`） |
| `offset` | `integer` | `0` | 分页偏移量 |
| `limit` | `integer` | `50` | 每页最多返回条数（上限 `500`） |

### 典型调用示例

- **Unity 工程按文件名查找（排除生成目录与 `.meta`）**：
  ```json
  {
    "query": "PlayerController",
    "path": "D:\\work\\my-unity-project",
    "excludeDirs": ["Library", "Output", "Temp", "Logs"],
    "excludeFiles": ["*.meta"]
  }
  ```
- **前端 / Node 工程按路径片段查找**：
  ```json
  {
    "query": "src/components/Button",
    "path": "D:\\work\\web-app",
    "excludeDirs": ["node_modules", ".git", "dist"]
  }
  ```

---

## 常见问题排查

1. **修改 `Everything.ini` 重启后配置还原了**  
   没有真正退出 Everything。必须右键系统托盘图标点 **退出**（确认托盘图标消失）后再编辑保存 `Everything.ini`。
2. **端口冲突（`18000` 已被占用）**  
   在 `Everything.ini` 改用其他空闲端口（如 `18080`），然后用 `-Port 18080` 重跑 `.\scripts\install.ps1`。
3. **Antigravity 终端直接跑 `es.exe` 报 `Error 8`**  
   这是 Antigravity 的 Windows 隔离桌面机制导致跨桌面找不到 Everything IPC 窗口，属预期现象。不要在终端调 `es.exe`，走 `find_files` MCP 工具或直接用 `curl.exe --noproxy '*' "http://127.0.0.1:18000/..."`。
4. **开了系统代理后请求 `127.0.0.1` 失败或超时**  
   命令行调试 `curl.exe` 时需加上 `--noproxy '*'`；`server.mjs` 内部直接调用 `node:http`，天然不经过任何系统代理。
5. **Codex 子进程环境变量与 `%SystemDrive%` 目录**  
   部分 Windows 原生组件在子进程缺失 `SystemDrive` / `ProgramData` / `TEMP` 等变量时会在当前目录产生异常目录。[`templates/codex.config.toml`](templates/codex.config.toml) 与 `install.ps1` 已默认将这些基础环境变量补齐给 MCP 子进程。
6. **`npm test` 提示等待临时目录索引超时**  
   测试脚本会在系统临时目录（`%TEMP%`）创建夹具文件。若你的 Everything 排除了 `%TEMP%` 或整个 `AppData`，请确认 `%TEMP%` 在索引范围内，或仅对已有索引路径用 `curl.exe` / Agent 工具实测。

---

## 许可

[MIT](LICENSE)
