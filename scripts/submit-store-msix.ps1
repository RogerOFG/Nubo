# Create a Microsoft Store submission without replacing an existing draft.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$PackagePath,
    [Parameter(Mandatory)][ValidatePattern('^[A-Z0-9]{12}$')][string]$ProductId,
    [Parameter(Mandatory)][string]$IdentityName,
    [Parameter(Mandatory)][string]$Publisher
)

$ErrorActionPreference = 'Stop'

function Invoke-StoreRequest {
    param(
        [string]$Operation,
        [hashtable]$Request
    )
    try {
        $result = Invoke-RestMethod @Request -SkipHttpErrorCheck -StatusCodeVariable responseCode `
            -MaximumRedirection 0 -TimeoutSec 600
    } catch {
        # Request URLs can include a SAS signature. Never print the underlying error.
        throw "$Operation failed before receiving an HTTP response."
    }
    if ($responseCode -lt 200 -or $responseCode -ge 300) {
        throw "$Operation failed with HTTP $responseCode. Check Partner Center before retrying."
    }
    return $result
}

$tenantId = $env:AZURE_AD_TENANT_ID
$clientId = $env:AZURE_AD_APPLICATION_CLIENT_ID
$clientSecret = $env:AZURE_AD_APPLICATION_SECRET
if (!$tenantId -or !$clientId -or !$clientSecret) {
    throw 'Set the three AZURE_AD_* secrets in the microsoft-store GitHub environment.'
}
if ($tenantId -notmatch '^[0-9a-f-]{36}$' -or $clientId -notmatch '^[0-9a-f-]{36}$') {
    throw 'The Microsoft Entra tenant and application IDs must be GUIDs.'
}

$package = Get-Item -LiteralPath $PackagePath
$archive = [IO.Compression.ZipFile]::OpenRead($package.FullName)
try {
    $manifest = $archive.GetEntry('AppxManifest.xml')
    if (!$manifest) { throw 'The MSIX is missing its manifest.' }
    $reader = [IO.StreamReader]::new($manifest.Open())
    try {
        [xml]$manifestXml = $reader.ReadToEnd()
    } finally {
        $reader.Dispose()
    }
} finally {
    $archive.Dispose()
}
$identity = $manifestXml.Package.Identity
if ($identity.Name -cne $IdentityName -or $identity.Publisher -cne $Publisher -or
    $identity.ProcessorArchitecture -cne 'x64') {
    throw 'The MSIX does not match the configured Store identity, publisher and architecture.'
}
$version = [version]$identity.Version

$storeHost = 'https://manage.devcenter.microsoft.com'
$auth = Invoke-StoreRequest 'Microsoft Entra authentication' @{
    Uri = "https://login.microsoftonline.com/$tenantId/oauth2/token"
    Method = 'Post'
    ContentType = 'application/x-www-form-urlencoded'
    Body = @{
        grant_type = 'client_credentials'
        client_id = $clientId
        client_secret = $clientSecret
        resource = $storeHost
    }
}
if (!$auth.access_token) { throw 'Microsoft Entra did not return an access token.' }
$headers = @{ Authorization = "Bearer $($auth.access_token)" }
$appUrl = "$storeHost/v1.0/my/applications/$ProductId"
$app = Invoke-StoreRequest 'Reading the Store app' @{ Uri = $appUrl; Headers = $headers }
if ($app.packageIdentityName -cne $IdentityName -or $app.publisherName -cne $Publisher) {
    throw 'The Partner Center product does not match the MSIX identity and publisher.'
}
$publishedId = $app.lastPublishedApplicationSubmission.id
if (!$publishedId) { throw 'Nubo must already have a published Store submission.' }
if ($app.pendingApplicationSubmission.id) {
    throw 'Partner Center already has a pending submission. Review it before retrying this release.'
}

$published = Invoke-StoreRequest 'Reading the published submission' @{
    Uri = "$appUrl/submissions/$publishedId"
    Headers = $headers
}
$existingPackages = @($published.applicationPackages | Where-Object { $_.architecture -eq 'x64' })
if ($existingPackages.Count -eq 0) {
    throw 'The published listing has no x64 package. Verify the existing packages in Partner Center.'
}
foreach ($existing in $existingPackages) {
    if ($version -le [version]$existing.version) {
        throw "MSIX version $version must be greater than published x64 version $($existing.version)."
    }
}

# Microsoft expects a ZIP with the MSIX at its root, even for one package.
$zipPath = Join-Path ([IO.Path]::GetTempPath()) "nubo-store-$([guid]::NewGuid()).zip"
try {
    $zip = [IO.Compression.ZipFile]::Open($zipPath, [IO.Compression.ZipArchiveMode]::Create)
    try {
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
            $zip, $package.FullName, $package.Name, [IO.Compression.CompressionLevel]::NoCompression)
    } finally {
        $zip.Dispose()
    }

    $draft = Invoke-StoreRequest 'Creating the Store submission' @{
        Uri = "$appUrl/submissions"
        Method = 'Post'
        Headers = $headers
    }
    if (!$draft.id -or !$draft.fileUploadUrl) { throw 'Microsoft Store did not return a submission ID and upload URL.' }
    Write-Host "Created Store submission $($draft.id) for MSIX $version."
    $draftUrl = "$appUrl/submissions/$($draft.id)"
    [uri]$uploadUrl = $null
    if (![uri]::TryCreate($draft.fileUploadUrl, [UriKind]::Absolute, [ref]$uploadUrl) -or
        $uploadUrl.Scheme -ne 'https' -or !$uploadUrl.Host.EndsWith('.blob.core.windows.net')) {
        throw 'The Store returned an unexpected upload endpoint.'
    }

    foreach ($existing in $draft.applicationPackages) {
        if ($existing.architecture -eq 'x64') { $existing.fileStatus = 'PendingDelete' }
    }
    $draft.applicationPackages = @($draft.applicationPackages) + @{
        fileName = $package.Name
        fileStatus = 'PendingUpload'
        minimumDirectXVersion = 'None'
        minimumSystemRam = 'None'
    }
    $draft.PSObject.Properties.Remove('fileUploadUrl')
    $null = Invoke-StoreRequest 'Updating the Store submission' @{
        Uri = $draftUrl
        Method = 'Put'
        Headers = $headers
        ContentType = 'application/json'
        Body = $draft | ConvertTo-Json -Depth 100 -Compress
    }
    $null = Invoke-StoreRequest 'Uploading the MSIX' @{
        Uri = $uploadUrl
        Method = 'Put'
        Headers = @{ 'x-ms-blob-type' = 'BlockBlob' }
        ContentType = 'application/zip'
        InFile = $zipPath
    }
    $null = Invoke-StoreRequest 'Submitting the MSIX for certification' @{
        Uri = "$draftUrl/commit"
        Method = 'Post'
        Headers = $headers
    }
    Write-Host "Microsoft Store accepted submission $($draft.id) for processing."
} finally {
    if (Test-Path -LiteralPath $zipPath) {
        Remove-Item -LiteralPath $zipPath -ErrorAction SilentlyContinue
    }
}
