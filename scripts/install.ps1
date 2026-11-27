<#
.SYNOPSIS
    Idempotent installer for mcp-everything (local Everything HTTP MCP server)
    on Windows for Antigravity (T3 Code / CLI / IDE) and Codex.

.PARAMETER Port
    Local Everything HTTP server port. Default: 18000.

.PARAMETER HostAddress
    Local Everything HTTP server bind address. Default: 127.0.0.1.

.PARAMETER InstallDir
    Destination folder for server.mjs. Default: "$env:USERPROFILE\.agents\mcp\everything-search".

.PARAMETER NodePath
    Explicit path to node.exe (>= 18). Auto-detected from PATH or standard install path if omitted.

.PARAMETER Targets
    Client targets to configure: antigravity, codex. Default: @('antigravity', 'codex').

.PARAMETER SkipRules
    Do not write or update AGENTS.md global memory rules.

.PARAMETER SkipVerify
    Do not run test\verify.mjs after installing.

.PARAMETER DryRun
    Show what would be changed without modifying any files.
#>
[CmdletBinding()]
param(
    [ValidateRange(1, 65535)]
    [int]$Port = 18000,

    [ValidateNotNullOrEmpty()]
    [string]$HostAddress = '127.0.0.1',

    [string]$InstallDir = '',

    [string]$NodePath = '',

    [ValidateSet('antigravity', 'codex')]
    [string[]]$Targets = @('antigravity', 'codex'),

    [switch]$SkipRules,

    [switch]$SkipVerify,

    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$RepoRoot = Split-Path -Parent $PSScriptRoot
$SourceServer = Join-Path $RepoRoot 'server.mjs'
$VerifyScript = Join-Path $RepoRoot 'test\verify.mjs'

if (-not (Test-Path -LiteralPath $SourceServer)) {
    throw "Cannot find server.mjs at: $SourceServer"
}

$UserHome = $env:USERPROFILE
if ([string]::IsNullOrWhiteSpace($UserHome)) {
    throw 'USERPROFILE environment variable is not set.'
}
if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    $InstallDir = Join-Path $UserHome '.agents\mcp\everything-search'
}

$NormalizedTargets = @($Targets | ForEach-Object { $_.ToLowerInvariant() } | Select-Object -Unique)
$HttpUrl = "http://${HostAddress}:${Port}"

function Resolve-NodeExecutable([string]$ExplicitPath) {
    $candidates = New-Object System.Collections.Generic.List[string]
    if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
        $candidates.Add($ExplicitPath)
    } else {
        $cmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cmd -and $cmd.Source) {
            $candidates.Add($cmd.Source)
        }
        $candidates.Add('C:\Program Files\nodejs\node.exe')
    }

    foreach ($candidate in $candidates) {
        if ([string]::IsNullOrWhiteSpace($candidate) -or -not (Test-Path -LiteralPath $candidate)) {
            continue
        }
        $verRaw = (& $candidate -v 2>$null | Out-String).Trim()
        if ($verRaw -match '^v(\d+)\.') {
            $major = [int]$Matches[1]
            if ($major -ge 18) {
                return @{ Path = (Resolve-Path -LiteralPath $candidate).Path; Version = $verRaw }
            }
            Write-Warning "Skipping $candidate ($verRaw): Node.js >= 18 is required."
        }
    }
    throw 'Could not find Node.js >= 18. Install Node.js or pass -NodePath <path-to-node.exe>.'
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
    if ($DryRun) {
        Write-Host "[DRY-RUN] Would write: $Path"
        return
    }
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    [System.IO.File]::WriteAllText($Path, $Content, $Utf8NoBom)
}

function Escape-TomlBasicString([string]$Value) {
    return $Value.Replace('\', '\\').Replace('"', '\"')
}

function Update-AntigravityMcpJson([string]$Path, [string]$NodeExe, [string]$ServerPath, [string]$EndpointUrl) {
    $root = $null
    if (Test-Path -LiteralPath $Path) {
        $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
        if (-not [string]::IsNullOrWhiteSpace($raw)) {
            $root = $raw | ConvertFrom-Json
        }
    }
    if ($null -eq $root) {
        $root = [PSCustomObject]@{}
    }
    $mcpProp = $root.PSObject.Properties['mcpServers']
    if ($null -eq $mcpProp -or $null -eq $mcpProp.Value) {
        $root | Add-Member -MemberType NoteProperty -Name 'mcpServers' -Value ([PSCustomObject]@{}) -Force
    }

    $serverEntry = [PSCustomObject]@{
        command = $NodeExe
        args    = @($ServerPath)
        env     = [PSCustomObject]@{
            EVERYTHING_HTTP_URL = $EndpointUrl
        }
    }
    $root.mcpServers | Add-Member -MemberType NoteProperty -Name 'everything-search' -Value $serverEntry -Force

    $jsonText = ($root | ConvertTo-Json -Depth 10) + "`n"
    Write-Utf8NoBom -Path $Path -Content $jsonText
    if (-not $DryRun) {
        Write-Host "[OK] Updated Antigravity MCP config: $Path"
    }
}

function Update-CodexConfigToml([string]$Path, [string]$NodeExe, [string]$ServerPath, [string]$EndpointUrl) {
    $sysDrive = if ($env:SystemDrive) { $env:SystemDrive } else { 'C:' }
    $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
    $windir = if ($env:windir) { $env:windir } else { $sysRoot }
    $progData = if ($env:ProgramData) { $env:ProgramData } else { 'C:\ProgramData' }
    $allUsers = if ($env:ALLUSERSPROFILE) { $env:ALLUSERSPROFILE } else { $progData }
    $tempDir = if ($env:TEMP) { $env:TEMP } else { Join-Path $UserHome 'AppData\Local\Temp' }
    $tmpDir = if ($env:TMP) { $env:TMP } else { $tempDir }

    $blockLines = @(
        '[mcp_servers.everything_search]',
        ('command = "{0}"' -f (Escape-TomlBasicString ($NodeExe.Replace('\', '/')))),
        ('args = ["{0}"]' -f (Escape-TomlBasicString ($ServerPath.Replace('\', '/')))),
        'startup_timeout_sec = 30',
        'tool_timeout_sec = 30',
        '',
        '[mcp_servers.everything_search.env]',
        ('EVERYTHING_HTTP_URL = "{0}"' -f (Escape-TomlBasicString $EndpointUrl)),
        ('SystemDrive = "{0}"' -f (Escape-TomlBasicString $sysDrive)),
        ('SystemRoot = "{0}"' -f (Escape-TomlBasicString $sysRoot)),
        ('windir = "{0}"' -f (Escape-TomlBasicString $windir)),
        ('ProgramData = "{0}"' -f (Escape-TomlBasicString $progData)),
        ('ALLUSERSPROFILE = "{0}"' -f (Escape-TomlBasicString $allUsers)),
        ('TEMP = "{0}"' -f (Escape-TomlBasicString $tempDir)),
        ('TMP = "{0}"' -f (Escape-TomlBasicString $tmpDir))
    )

    $existingLines = @()
    if (Test-Path -LiteralPath $Path) {
        $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
        if (-not [string]::IsNullOrWhiteSpace($raw)) {
            $existingLines = $raw -split "\r?\n"
        }
    }

    $trimEnd = $existingLines.Count
    while ($trimEnd -gt 0 -and $existingLines[$trimEnd - 1] -eq '') {
        $trimEnd--
    }

    $outLines = New-Object System.Collections.Generic.List[string]
    $inTarget = $false
    $inserted = $false

    for ($i = 0; $i -lt $trimEnd; $i++) {
        $line = $existingLines[$i]
        if ($line -match '^\s*\[([^\]]+)\]\s*(?:#.*)?$') {
            $sec = $Matches[1].Trim()
            if ($sec -eq 'mcp_servers.everything_search' -or $sec.StartsWith('mcp_servers.everything_search.')) {
                $inTarget = $true
                if (-not $inserted) {
                    foreach ($b in $blockLines) { $outLines.Add($b) }
                    $inserted = $true
                }
                continue
            } elseif ($inTarget) {
                $inTarget = $false
                if ($outLines.Count -gt 0 -and $outLines[$outLines.Count - 1].Trim() -ne '') {
                    $outLines.Add('')
                }
            }
        }
        if (-not $inTarget) {
            $outLines.Add($line)
        }
    }

    if (-not $inserted) {
        if ($outLines.Count -gt 0 -and $outLines[$outLines.Count - 1].Trim() -ne '') {
            $outLines.Add('')
        }
        foreach ($b in $blockLines) { $outLines.Add($b) }
    }

    $finalText = ($outLines -join "`n") + "`n"
    Write-Utf8NoBom -Path $Path -Content $finalText
    if (-not $DryRun) {
        Write-Host "[OK] Updated Codex MCP config: $Path"
    }
}

function Build-ManagedAgentsBlock([string]$ServerName, [string]$EndpointUrl) {
    return @"
<!-- mcp-everything:start -->
# 本机文件查找与 @file 解析（Everything MCP）

- 本机已配置全局 MCP ``$ServerName``（工具名 ``find_files``），连接仅绑定 ``$EndpointUrl``、已关闭文件下载（``http_server_allow_file_download=0``）的本地 Everything 1.4 HTTP 服务。
- **何时优先调用 ``find_files``**：
  - 用户在消息中手写 ``@文件名`` 或 ``@路径片段``（例如 ``@PlayerController.cs``、``@Assets/Scripts/Deep``，未带完整路径或未经过 UI 补全）时，剥离前导 ``@`` 后优先调用 ``find_files`` 定位精确路径，再用文件读取工具打开。
  - 需要按文件名、路径片段或正则快速定位文件或目录，尤其是 ``Library/``、``Output/``、``node_modules/``、``.git/`` 等超大或被 ``.gitignore`` 忽略的目录，或工作区外文件。
- **强制范围约束**：本机可能存在同一工程的多个副本（如 ``D:\work\my-project`` 与 ``D:\ci\my-project``）。除非用户明确要求跨工程或全盘查找，**每次调用 ``find_files`` 必须传入 ``path`` 限定为当前工作区根目录**；修改文件前必须核对绝对路径落在预期工程内。
- **按需传排除参数**：``find_files`` 默认不硬编码排除列表；遇到噪声大的工程时按需传 ``excludeDirs``（如 Unity 传 ``["Library", "Output"]``，前端/Node 传 ``["node_modules", ".git"]``）和 ``excludeFiles``（如 ``["*.meta"]``）。
- **与其他工具的分工**：搜文件内容用 ``grep`` / 内容检索工具（Everything 不索引文件内容）；需要严格遵循忽略规则的工作区路径模式或 ``find_files`` 不可用时，回退内置文件搜索/glob 工具。
- **重要环境备忘**：在 Antigravity 隔离桌面环境下不要直接在终端调用 ``es.exe``（跨 Windows Desktop IPC 会报 Error 8），统一走 ``find_files`` MCP 工具；若当前会话工具尚未加载，可临时用 ``curl.exe -sS --noproxy '*' "$EndpointUrl/?search=...&json=1&path_column=1&count=50"`` 替代。
<!-- mcp-everything:end -->
"@.Trim()
}

function Update-AgentsMemoryFile([string]$Path, [string]$ServerName, [string]$EndpointUrl) {
    $managed = Build-ManagedAgentsBlock -ServerName $ServerName -EndpointUrl $EndpointUrl
    $existing = ''
    if (Test-Path -LiteralPath $Path) {
        $existing = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
    }

    $pattern = '(?s)<!--\s*mcp-everything:start\s*-->.*?<!--\s*mcp-everything:end\s*-->'
    if ([regex]::IsMatch($existing, $pattern)) {
        $updated = [regex]::Replace($existing, $pattern, { param($m) $managed })
        $updated = $updated.TrimEnd("`r", "`n") + "`n"
    } elseif (-not [string]::IsNullOrWhiteSpace($existing)) {
        $updated = $existing.TrimEnd("`r", "`n") + "`n`n" + $managed + "`n"
    } else {
        $updated = $managed + "`n"
    }

    Write-Utf8NoBom -Path $Path -Content $updated
    if (-not $DryRun) {
        Write-Host "[OK] Updated AGENTS.md rule: $Path"
    }
}

function Test-EverythingHttpPreflight([string]$BindHost, [int]$ListenPort, [string]$EndpointUrl) {
    try {
        $conns = @(Get-NetTCPConnection -LocalPort $ListenPort -State Listen -ErrorAction SilentlyContinue)
        if ($conns.Count -gt 0) {
            $nonLoopback = @($conns | Where-Object { $_.LocalAddress -ne '127.0.0.1' -and $_.LocalAddress -ne '::1' })
            if ($nonLoopback.Count -gt 0) {
                $addrs = ($conns | ForEach-Object { $_.LocalAddress }) -join ', '
                Write-Warning "Port $ListenPort is currently listening on non-loopback address(es): $addrs. Set http_server_bindings=127.0.0.1 in Everything.ini."
            } else {
                Write-Host "[OK] Listener check: 127.0.0.1:$ListenPort is active."
            }
        }
    } catch {
        # NetTCPIP module may be unavailable on some Windows setups; continue with HTTP probe.
    }

    $probeUrl = "${EndpointUrl}/?search=*&json=1&count=1"
    try {
        $req = [System.Net.HttpWebRequest]::Create($probeUrl)
        $req.Method = 'GET'
        $req.Timeout = 3000
        $req.Proxy = $null
        $resp = $req.GetResponse()
        $resp.Close()
        Write-Host "[OK] Everything HTTP endpoint reachable: $EndpointUrl"
        return $true
    } catch {
        Write-Warning @"
Everything HTTP endpoint $EndpointUrl is not reachable ($($_.Exception.Message)).
Please exit Everything completely from the system tray, update %APPDATA%\Everything\Everything.ini:
  http_server_enabled=1
  http_server_bindings=$BindHost
  http_server_port=$ListenPort
  http_server_allow_file_download=0
Then restart Everything and run: `"$($NodeInfo.Path)`" `"$VerifyScript`"
"@
        return $false
    }
}

# 1. Resolve Node.js
$NodeInfo = Resolve-NodeExecutable -ExplicitPath $NodePath
Write-Host "[OK] Node.js: $($NodeInfo.Path) ($($NodeInfo.Version))"

# 2. Copy server.mjs into $InstallDir
$ServerDest = Join-Path $InstallDir 'server.mjs'
$serverContent = [System.IO.File]::ReadAllText($SourceServer, [System.Text.Encoding]::UTF8)
Write-Utf8NoBom -Path $ServerDest -Content $serverContent
if (-not $DryRun) {
    Write-Host "[OK] Installed server.mjs -> $ServerDest"
}

# 3. Configure Antigravity
if ($NormalizedTargets -contains 'antigravity') {
    $geminiDir = Join-Path $UserHome '.gemini'
    $agyMcpPaths = New-Object System.Collections.Generic.List[string]
    $agyMcpPaths.Add((Join-Path $geminiDir 'config\mcp_config.json'))

    $agySubDir = Join-Path $geminiDir 'antigravity'
    if (Test-Path -LiteralPath $agySubDir) {
        $agyMcpPaths.Add((Join-Path $agySubDir 'mcp_config.json'))
    }

    $agyRulePaths = New-Object System.Collections.Generic.List[string]
    $agyRulePaths.Add((Join-Path $geminiDir 'AGENTS.md'))

    $t3AgyRoot = Join-Path $UserHome '.t3\userdata\providers\antigravity'
    if (Test-Path -LiteralPath $t3AgyRoot) {
        Get-ChildItem -LiteralPath $t3AgyRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
            $pDir = $_.FullName
            $cfgDir = Join-Path $pDir 'config'
            $acpDir = Join-Path $pDir 'antigravity-acp'
            if ((Test-Path -LiteralPath $cfgDir) -or (Test-Path -LiteralPath $acpDir)) {
                $agyMcpPaths.Add((Join-Path $cfgDir 'mcp_config.json'))
                $agyRulePaths.Add((Join-Path $pDir 'AGENTS.md'))
            }
        }
    }

    foreach ($p in ($agyMcpPaths | Select-Object -Unique)) {
        Update-AntigravityMcpJson -Path $p -NodeExe $NodeInfo.Path -ServerPath $ServerDest -EndpointUrl $HttpUrl
    }
    if (-not $SkipRules) {
        foreach ($r in ($agyRulePaths | Select-Object -Unique)) {
            Update-AgentsMemoryFile -Path $r -ServerName 'everything-search' -EndpointUrl $HttpUrl
        }
    }
}

# 4. Configure Codex
if ($NormalizedTargets -contains 'codex') {
    $codexDir = Join-Path $UserHome '.codex'
    $codexToml = Join-Path $codexDir 'config.toml'
    Update-CodexConfigToml -Path $codexToml -NodeExe $NodeInfo.Path -ServerPath $ServerDest -EndpointUrl $HttpUrl

    if (-not $SkipRules) {
        $codexRules = Join-Path $codexDir 'AGENTS.md'
        Update-AgentsMemoryFile -Path $codexRules -ServerName 'everything_search' -EndpointUrl $HttpUrl
    }
}

# 5. Preflight + verification
$reachable = Test-EverythingHttpPreflight -BindHost $HostAddress -ListenPort $Port -EndpointUrl $HttpUrl
if ($reachable -and -not $SkipVerify -and -not $DryRun) {
    $prevUrl = $env:EVERYTHING_HTTP_URL
    try {
        $env:EVERYTHING_HTTP_URL = $HttpUrl
        Write-Host '[RUN] Executing end-to-end verification...'
        & $NodeInfo.Path $VerifyScript
        if ($LASTEXITCODE -ne 0) {
            throw "Verification script exited with code $LASTEXITCODE"
        }
    } finally {
        if ($null -eq $prevUrl) {
            Remove-Item Env:EVERYTHING_HTTP_URL -ErrorAction SilentlyContinue
        } else {
            $env:EVERYTHING_HTTP_URL = $prevUrl
        }
    }
}

Write-Host ''
if ($DryRun) {
    Write-Host 'Dry run finished. No files were modified.'
} else {
    Write-Host 'Installation complete. Please restart Antigravity / Codex or start a new conversation for MCP tools and AGENTS.md rules to take effect.'
}
