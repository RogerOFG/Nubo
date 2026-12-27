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

  # Nubo installs the relay found beside it: an old one there would undo a new build.
  $source = Join-Path $repo 'target\release'
  $folder = Join-Path $env:LOCALAPPDATA 'Nubo'
  $files = 'nubo.exe', 'nubo-hook.exe'
  foreach ($file in $files) {
    if (-not (Test-Path -LiteralPath (Join-Path $source $file))) { throw "Not built: $file" }
  }
  New-Item -ItemType Directory -Force -Path $folder | Out-Null

  Get-Process -Name nubo -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-Sleep -Milliseconds 600

  try {
    foreach ($file in $files) {
      # A relay still answering an agent keeps its file busy for a moment.
      for ($try = 1; ; $try++) {
        try {
          Copy-Item -LiteralPath (Join-Path $source $file) -Destination (Join-Path $folder $file) -Force
          break
        } catch {
          if ($try -ge 10) { throw }
          Start-Sleep -Milliseconds 500
        }
      }
    }
  } finally {
    # Whatever happened to the copy, Nubo was running and is started again.
    $app = Join-Path $folder 'nubo.exe'
    if (Test-Path -LiteralPath $app) { Start-Process -FilePath $app }
  }
  $files | ForEach-Object { Get-Item -LiteralPath (Join-Path $folder $_) } | Select-Object FullName, LastWriteTime, Length
} finally {
  Pop-Location
}
