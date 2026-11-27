# 本机文件查找与 @file 解析（Everything MCP）

- 本机已配置全局 MCP `everything-search`（Codex 中为 `everything_search`，工具名 `find_files`），连接仅绑定 `127.0.0.1:18000`、已关闭文件下载（`http_server_allow_file_download=0`）的本地 Everything 1.4 HTTP 服务。
- **何时优先调用 `find_files`**：
  - 用户在消息中手写 `@文件名` 或 `@路径片段`（例如 `@PlayerController.cs`、`@Assets/Scripts/Deep`，未带完整路径或未经过 UI 补全）时，剥离前导 `@` 后优先调用 `find_files` 定位精确路径，再用文件读取工具读取。
  - 需要按文件名、路径片段或正则快速定位文件或目录，尤其是 `Library/`、`Output/`、`node_modules/`、`.git/` 等超大或被 `.gitignore` 忽略的目录，或工作区外文件。
- **强制范围约束**：本机可能存在同一工程的多个副本（如 `D:\work\my-project` 与 `D:\ci\my-project`）。除非用户明确要求跨工程或全盘查找，**每次调用 `find_files` 必须传入 `path` 限定为当前工作区根目录**；修改文件前必须核对绝对路径落在预期工程内。
- **按需传排除参数**：`find_files` 默认不硬编码排除列表；遇到噪声大的工程时按需传 `excludeDirs`（如 Unity 传 `["Library", "Output"]`，前端/Node 传 `["node_modules", ".git"]`）和 `excludeFiles`（如 `["*.meta"]`）。
- **与其他工具的分工**：搜文件内容用 `grep` / 内容检索工具（Everything 不索引文件内容）；需要严格遵循忽略规则的工作区路径模式或 `find_files` 不可用时，回退内置文件搜索/glob 工具。
- **重要环境备忘**：在 Antigravity 隔离桌面环境下不要直接在终端调用 `es.exe`（跨 Windows Desktop IPC 会报 Error 8），统一走 `find_files` MCP 工具；若当前会话工具尚未加载，可临时用 `curl.exe -sS --noproxy '*' "http://127.0.0.1:18000/?search=...&json=1&path_column=1&count=50"` 替代。
