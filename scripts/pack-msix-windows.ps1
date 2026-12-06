# Assemble a Windows x64 MSIX with either a development or Partner Center identity.
[CmdletBinding(DefaultParameterSetName = 'Development')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Store')]
    [switch]$Store,
    [Parameter(Mandatory, ParameterSetName = 'Store')]
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9.-]{2,49}$')]
    [string]$IdentityName,
    [Parameter(Mandatory, ParameterSetName = 'Store')]
    [ValidateNotNullOrEmpty()]
    [string]$Publisher,
    [Parameter(Mandatory, ParameterSetName = 'Store')]
    [ValidateNotNullOrEmpty()]
    [string]$PublisherDisplayName,
    [Parameter(Mandatory, ParameterSetName = 'Store')]
    [ValidateNotNullOrEmpty()]
    [string]$DisplayName,
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$hookBuild = Join-Path $repo 'target\msix-hook'
$unsignedDevelopmentOid = 'OID.2.25.311729368913984317654407730594956997722=1'
if ($Store) {
    if ($IdentityName -eq 'RogerOFG.Nubo.Dev' -or $Publisher -match [regex]::Escape($unsignedDevelopmentOid)) {
        throw 'Use the production package identity and publisher from Partner Center.'
    }
    $channel = 'store'
} else {
    $IdentityName = 'RogerOFG.Nubo.Dev'
    $Publisher = "CN=Nubo Development, $unsignedDevelopmentOid"
    $PublisherDisplayName = 'Nubo Development'
    $DisplayName = 'Nubo MSIX Preview'
    $channel = 'preview'
}

$sdkBin = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Windows Kits\10\bin'
$makeAppx = Get-Command makeappx.exe -CommandType Application -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty Source
if (-not $makeAppx -and (Test-Path -LiteralPath $sdkBin -PathType Container)) {
    $makeAppx = Get-ChildItem -LiteralPath $sdkBin -Directory |
        Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
        Sort-Object { [version]$_.Name } -Descending |
        ForEach-Object { Join-Path $_.FullName 'x64\makeappx.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Select-Object -First 1
}
if (-not $makeAppx) {
    throw 'MakeAppx.exe is required. Install the Windows SDK packaging tools.'
}

$config = Get-Content -LiteralPath (Join-Path $repo 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
if ($config.version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') {
    throw 'The app version must have three numeric components for a Store package.'
}
$appVersion = [version]$config.version
if ($appVersion.Major -ge 65535 -or $appVersion.Minor -gt 65535 -or $appVersion.Build -gt 65535) {
    throw "The app version $appVersion is out of range for a Store package."
}
# Keep increases in the app version ordered across 0.x and 1.x while ensuring
# the first MSIX component is positive and reserving the fourth for the Store.
$packageVersion = [version]::new(($appVersion.Major + 1), $appVersion.Minor, $appVersion.Build, 0)

if (-not $SkipBuild) {
    Push-Location -LiteralPath $repo
    try {
        & npm.cmd run tauri -- build --no-bundle --ci -- --locked
        if ($LASTEXITCODE -ne 0) { throw "Tauri failed with exit code $LASTEXITCODE." }
        # Claude Code invokes the staged relay outside Nubo's package. Link its
        # CRT statically so it can run without access to package frameworks.
        & cargo rustc --locked --release -p nubo-hook --target-dir $hookBuild -- -C target-feature=+crt-static
        if ($LASTEXITCODE -ne 0) { throw "Relay build failed with exit code $LASTEXITCODE." }
    } finally {
        Pop-Location
    }
}

$release = Join-Path $repo 'target\release'
$app = Get-Item -LiteralPath (Join-Path $release 'nubo.exe')
$hook = Get-Item -LiteralPath (Join-Path $hookBuild 'release\nubo-hook.exe')
if ($app.VersionInfo.ProductVersion -ne $config.version) {
    throw "nubo.exe is $($app.VersionInfo.ProductVersion), expected $($config.version). Rebuild before packaging."
}
foreach ($exe in @($app, $hook)) {
    $reader = [System.IO.BinaryReader]::new($exe.OpenRead())
    try {
        if ($reader.ReadUInt16() -ne 0x5a4d) { throw "$($exe.Name) is not a Windows PE file." }
        $reader.BaseStream.Position = 0x3c
        $reader.BaseStream.Position = $reader.ReadUInt32()
        if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) {
            throw "$($exe.Name) must be a Windows x64 executable."
        }
    } finally {
        $reader.Dispose()
    }
}

$output = Join-Path $repo 'target\msix'
$work = Join-Path $output ([guid]::NewGuid().ToString('N'))
$stage = Join-Path $work 'package'
$assets = Join-Path $stage 'Assets'
$expanded = Join-Path $work 'verified'
try {
    New-Item -ItemType Directory -Path $assets -Force | Out-Null
    Copy-Item -LiteralPath $app.FullName, $hook.FullName -Destination $stage
    Copy-Item -LiteralPath @((Join-Path $repo 'LICENSE'), (Join-Path $repo 'NOTICE.md')) -Destination $stage
    New-Item -ItemType Directory -Path (Join-Path $stage 'THIRD_PARTY') | Out-Null
    Copy-Item -LiteralPath (Join-Path $repo 'THIRD_PARTY\phone-link-LICENSE.txt') -Destination (Join-Path $stage 'THIRD_PARTY')

    Add-Type -AssemblyName System.Drawing
    $icon = [System.Drawing.Image]::FromFile((Join-Path $repo 'src-tauri\icons\icon.png'))
    try {
        $logos = [ordered]@{ 'StoreLogo.png' = 50; 'Square44x44Logo.png' = 44; 'Square150x150Logo.png' = 150 }
        foreach ($logo in $logos.GetEnumerator()) {
            $size = $logo.Value
            $bitmap = [System.Drawing.Bitmap]::new($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
            try {
                $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
                try {
                    $graphics.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
                    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                    $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
                    $graphics.DrawImage($icon, 0, 0, $size, $size)
                } finally {
                    $graphics.Dispose()
                }
                $bitmap.Save((Join-Path $assets $logo.Key), [System.Drawing.Imaging.ImageFormat]::Png)
            } finally {
                $bitmap.Dispose()
            }
        }
    } finally {
        $icon.Dispose()
    }

    $manifest = [System.Xml.XmlDocument]::new()
    $manifest.Load((Join-Path $repo 'src-tauri\AppxManifest.xml'))
    $ns = [System.Xml.XmlNamespaceManager]::new($manifest.NameTable)
    $ns.AddNamespace('f', $manifest.DocumentElement.NamespaceURI)
    $ns.AddNamespace('uap', 'http://schemas.microsoft.com/appx/manifest/uap/windows10')
    $ns.AddNamespace('desktop', 'http://schemas.microsoft.com/appx/manifest/desktop/windows10')
    $identity = $manifest.SelectSingleNode('/f:Package/f:Identity', $ns)
    $identity.SetAttribute('Name', $IdentityName)
    $identity.SetAttribute('Publisher', $Publisher)
    $identity.SetAttribute('Version', $packageVersion.ToString())
    $manifest.SelectSingleNode('/f:Package/f:Properties/f:DisplayName', $ns).InnerText = $DisplayName
    $manifest.SelectSingleNode('/f:Package/f:Properties/f:PublisherDisplayName', $ns).InnerText = $PublisherDisplayName
    $visuals = $manifest.SelectSingleNode('//uap:VisualElements', $ns)
    $visuals.SetAttribute('DisplayName', $DisplayName)
    $startup = $manifest.SelectSingleNode('//desktop:StartupTask', $ns)
    $startup.SetAttribute('DisplayName', $DisplayName)
    $manifest.Save((Join-Path $stage 'AppxManifest.xml'))

    $fileName = "Nubo-Windows-$appVersion-x64-$channel.msix"
    $candidate = Join-Path $work $fileName
    & $makeAppx pack /d $stage /p $candidate
    if ($LASTEXITCODE -ne 0) { throw "MakeAppx pack failed with exit code $LASTEXITCODE." }
    & $makeAppx unpack /p $candidate /d $expanded
    if ($LASTEXITCODE -ne 0) { throw "MakeAppx unpack failed with exit code $LASTEXITCODE." }
    foreach ($file in Get-ChildItem -LiteralPath $stage -Recurse -File) {
        $relative = $file.FullName.Substring($stage.Length + 1)
        $sourceHash = (Get-FileHash -LiteralPath $file.FullName).Hash
        $packedHash = (Get-FileHash -LiteralPath (Join-Path $expanded $relative)).Hash
        if ($sourceHash -ne $packedHash) {
            throw "Package verification failed for $relative."
        }
    }

    $package = Join-Path $output $fileName
    Move-Item -LiteralPath $candidate -Destination $package -Force
    Get-FileHash -LiteralPath $package -Algorithm SHA256
} finally {
    if (Test-Path -LiteralPath $work -PathType Container) {
        $stagingInfo = Get-Item -LiteralPath $work -Force
        $resolvedOutput = (Resolve-Path -LiteralPath $output).ProviderPath
        $checkedPath = (Resolve-Path -LiteralPath $work).ProviderPath
        if ((Split-Path -Parent $checkedPath) -ne $resolvedOutput -or
            $stagingInfo.Name -notmatch '^[a-f0-9]{32}$' -or
            ($stagingInfo.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Refusing to clean an unexpected MSIX staging directory.'
        }
        Remove-Item -LiteralPath $checkedPath -Recurse -Force
    }
}
