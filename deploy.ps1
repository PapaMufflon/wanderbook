<#
Deploys Wanderbook to the Mac mini from Windows.

Runs deploy/deploy.sh under Git Bash. The bash.exe on the Windows PATH is the WSL launcher, whose
home has no .ssh, so the script's ssh preflight would fail with "Host key verification failed".

Usage:  .\deploy.ps1 [--copy-db] [--host <ssh-alias>]
#>
$ErrorActionPreference = 'Stop'

$candidates = @(
    "$env:ProgramFiles\Git\bin\bash.exe",
    "${env:ProgramFiles(x86)}\Git\bin\bash.exe"
)
$git = Get-Command git -ErrorAction SilentlyContinue
if ($git) {
    # git.exe lives in <Git>\cmd or <Git>\bin; bash.exe is in <Git>\bin.
    $candidates += Join-Path (Split-Path (Split-Path $git.Source)) 'bin\bash.exe'
}
$bash = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $bash) { throw 'Git Bash not found. Install Git for Windows.' }

& $bash (Join-Path $PSScriptRoot 'deploy/deploy.sh') @args
exit $LASTEXITCODE
