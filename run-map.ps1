# Starts map-backend (http://localhost:3001) and the map frontend (http://localhost:4200).
# Ctrl+C stops both.
#
#   .\run-map.ps1           # run
#   .\run-map.ps1 -Import   # load map/data/*.geojson into the backend database first
#
# The backend also serves the hut-tour MCP server for Claude Code at http://localhost:3001/mcp
# (registered in .mcp.json; see map/README.md).
param(
    [switch]$Import
)

$ErrorActionPreference = 'Stop'

$backendDir = Join-Path $PSScriptRoot 'map-backend'
$frontendDir = Join-Path $PSScriptRoot 'map'

foreach ($dir in $backendDir, $frontendDir) {
    if (-not (Test-Path (Join-Path $dir 'node_modules'))) {
        Write-Host "Installing dependencies in $dir"
        npm --prefix $dir install
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
}

if ($Import) {
    npm --prefix $backendDir run import-geo
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
    Write-Warning 'Claude Code (claude) is not on PATH: the research assistant chat will not work.'
}

# Without this, `ng serve` asks an interactive analytics question on first run, which hangs
# unseen because the backend's `tsx watch` shares (and reads) the same console.
$env:NG_CLI_ANALYTICS = 'false'

$backend = Start-Process -FilePath 'npm.cmd' -ArgumentList 'run', 'dev' `
    -WorkingDirectory $backendDir -NoNewWindow -PassThru

try {
    Set-Location $frontendDir
    npm start
}
finally {
    Set-Location $PSScriptRoot
    if (-not $backend.HasExited) {
        # npm.cmd spawns node as a child, so kill the whole tree
        taskkill /PID $backend.Id /T /F | Out-Null
    }
}
