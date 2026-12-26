# Build release nubo.exe and install it directly into %LOCALAPPDATA%\Nubo\nubo.exe
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $repo
try {
  $vcvars = 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat'
  if (Test-Path -LiteralPath $vcvars) {
    cmd.exe /c "`"$vcvars`" && npx.cmd --no-install tauri build --no-bundle"
  } else {
    & npx.cmd --no-install tauri build --no-bundle
  }
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  Get-Process -Name nubo -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Milliseconds 600

  $src = Join-Path $repo 'target\release\nubo.exe'
  $dst = Join-Path $env:LOCALAPPDATA 'Nubo\nubo.exe'
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
  Copy-Item -LiteralPath $src -Destination $dst -Force
  Start-Process -FilePath $dst
  Get-Item -LiteralPath $dst | Select-Object FullName, LastWriteTime, Length
} finally {
  Pop-Location
}
