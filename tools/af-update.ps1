<#
.SYNOPSIS
  AgentFarm2 增量更新器：本地有旧版时，只更新新提交里变化的文件（更新包），
  不拉整库。全程走加速器代理。首次使用请先整库 clone。

.EXAMPLE
  pwsh -NoProfile -ExecutionPolicy Bypass -File tools\af-update.ps1
#>
param(
    [string]$RepoPath  = (Split-Path $PSScriptRoot -Parent),
    [string]$RepoUrl   = 'https://github.com/renquanpake/AgentFarm2-village-rhapsody.git',
    [string]$Branch    = 'master',
    [string]$Proxy     = 'http://127.0.0.1:7897'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
$OutputEncoding = [System.Text.UTF8Encoding]::new()
$env:GIT_CONFIG_PARAMETERS = "'core.quotepath=false'"
$env:http_proxy  = $Proxy
$env:https_proxy = $Proxy
$env:no_proxy    = 'localhost,127.0.0.1,::1'

function Invoke-Git([string[]]$a) { & git -C $RepoPath @a }

# ---- 0. 前置检查 ----
if (-not (Test-Path (Join-Path $RepoPath '.git'))) { throw "不是 git 仓库：$RepoPath（首次请整库 clone）" }
$dirty = @(Invoke-Git @('status', '--porcelain') | Where-Object { $_ -notmatch 'af-update\.ps1' })
$realDirty = @($dirty | Where-Object { $_ -notmatch '^(##|\?\?)' })
if ($realDirty.Count) { throw "工作区有未提交改动，先处理再更新，避免覆盖：`n$($realDirty -join "`n")" }

# ---- 1. 本地旧版 vs 远端新版 ----
$old = (Invoke-Git @('rev-parse', 'HEAD')).Trim()
$new = (Invoke-Git @('ls-remote', $RepoUrl, "refs/heads/$Branch") | ForEach-Object { ($_ -split '\s+')[0] } | Select-Object -First 1).Trim()
Write-Host "[1/4] 本地旧版: $old"
Write-Host "[1/4] 远端新版: $new"
if ($old -eq $new) { Write-Host '已是最新版，无需更新。'; return }

# ---- 2. 只拉新提交的 commit+tree，算出变化文件（几 MB，不拉 blob）----
Invoke-Git @('fetch', '--filter=blob:none', '--depth=1', 'origin', $Branch) | Out-Null
$newTree = (Invoke-Git @('rev-parse', "origin/$Branch^{tree}")).Trim()
$changed = @(Invoke-Git @('diff', '--name-only', $old, "origin/$Branch") | Where-Object { $_ })
$removed = @(Invoke-Git @('diff', '--name-only', '--diff-filter=D', $old, "origin/$Branch") | Where-Object { $_ })
$toUpdate = @($changed | Where-Object { $_ -notin $removed })
Write-Host "[2/4] 变化文件: $($changed.Count) 个（更新 $($toUpdate.Count) 个，删除 $($removed.Count) 个）"
if ($toUpdate.Count -eq 0 -and $removed.Count -eq 0) {
    Invoke-Git @('reset', '--soft', "origin/$Branch") | Out-Null
    Write-Host '[4/4] 无文件变化，HEAD 已对齐远端。'
    return
}

# ---- 3. 更新包：git 按需批量拉取变化 blob 并写入工作区（一次打包往返，字节安全）----
$sw = [Diagnostics.Stopwatch]::StartNew()
if ($toUpdate.Count) {
    Invoke-Git (@('checkout', "origin/$Branch", '--') + $toUpdate) | Out-Null
}
if ($removed.Count) {
    Invoke-Git (@('rm', '--') + $removed) | Out-Null
}
$sw.Stop()
Write-Host ("[3/4] 更新包已应用: {0} 个文件, 用时 {1:N0}s（仅拉取变化 blob，整库 617 MB 不动）" -f $changed.Count, $sw.Elapsed.TotalSeconds)

# ---- 4. 内容校验 + 对齐 HEAD（不触发全量 checkout）----
$diffLeft = @(Invoke-Git (@('diff', '--cached', '--name-only', "origin/$Branch", '--') + $toUpdate + $removed))
if ($diffLeft.Count) {
    throw "内容校验失败，以下文件与远端不一致：`n$($diffLeft -join "`n")"
}
Invoke-Git @('reset', '--soft', "origin/$Branch") | Out-Null
$finalTree = (Invoke-Git @('rev-parse', 'HEAD^{tree}')).Trim()
if ($finalTree -ne $newTree) { throw "校验失败：tree 不一致（$finalTree != $newTree）" }
Invoke-Git @('fsck', '--no-dangling') 2>&1 | Out-Null
Write-Host "[4/4] 更新完成: $old -> $new"
Write-Host ("    变化 {0} 个文件, HEAD 树哈希与远端一致: {1}" -f $changed.Count, ($finalTree -eq $newTree))
