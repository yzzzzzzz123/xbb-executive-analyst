# Template installed only into the deployed XBB overlay. No credentials here.
# This preserves the application's approved query/exporter code boundary.
# Same-UID Unix permissions do not isolate a compromised Web process.
$script:XbbLinuxStateRoot = '/srv/state/xbb'
$script:XbbLinuxProjectRoot = '/srv/apps/xbb-executive-analyst'
$script:XbbLinuxOwner = 'fde-xbb'
$script:XbbLinuxHelperPath = $PSCommandPath

function Assert-XbbLinuxCaller([switch]$QueryOnly) {
    if (-not [Runtime.InteropServices.RuntimeInformation]::IsOSPlatform([Runtime.InteropServices.OSPlatform]::Linux)) {
        throw 'XBB Linux crypto is available only on Linux.'
    }
    $helper = [IO.Path]::GetFullPath($script:XbbLinuxHelperPath)
    $allowed = @([IO.Path]::GetFullPath((Join-Path $script:XbbLinuxProjectRoot 'skills/xbb-executive-analyst/scripts/query-xbb.ps1')))
    if (-not $QueryOnly) { $allowed += [IO.Path]::GetFullPath((Join-Path $script:XbbLinuxProjectRoot 'shared/xbb/export-live-data.ps1')) }
    $caller = @(Get-PSCallStack | Where-Object {
        -not [string]::IsNullOrWhiteSpace($_.ScriptName) -and [IO.Path]::GetFullPath($_.ScriptName) -cne $helper
    } | Select-Object -First 1)
    if ($caller.Count -ne 1 -or [IO.Path]::GetFullPath($caller[0].ScriptName) -cnotin $allowed) {
        throw 'XBB Linux crypto may be called only by the approved query/exporter.'
    }
    $expectedUid = & /usr/bin/id -u -- $script:XbbLinuxOwner 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]$expectedUid -notmatch '^\d+$') { throw 'XBB Linux owner cannot be resolved.' }
    $currentUid = & /usr/bin/id -u 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]$currentUid -cne [string]$expectedUid) { throw 'XBB Linux crypto requires its configured application UID.' }
}

function Assert-XbbLinuxPrivatePath([string]$Path, [switch]$Directory) {
    $resolved = [IO.Path]::GetFullPath($Path)
    $state = [IO.Path]::GetFullPath($script:XbbLinuxStateRoot).TrimEnd('/')
    if ($resolved -cne $state -and -not $resolved.StartsWith($state + '/', [StringComparison]::Ordinal)) {
        throw 'XBB private path escaped its configured state directory.'
    }
    $item = Get-Item -LiteralPath $resolved -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $item.PSIsContainer -ne [bool]$Directory) {
        throw 'XBB private paths must be regular files/directories without symlinks.'
    }
    $expectedUid = & /usr/bin/id -u -- $script:XbbLinuxOwner 2>$null
    $metadata = & /usr/bin/stat -c '%u %a' -- $resolved 2>$null
    $expectedMode = if ($Directory) { '700' } else { '600' }
    if ($LASTEXITCODE -ne 0 -or [string]$metadata -cne "$expectedUid $expectedMode") {
        throw 'XBB private path requires the application owner and mode 0700/0600.'
    }
}

function Initialize-XbbLinuxDirectory([string]$Path) {
    Assert-XbbLinuxCaller -QueryOnly
    $state = [IO.Path]::GetFullPath($script:XbbLinuxStateRoot).TrimEnd('/')
    $resolved = [IO.Path]::GetFullPath($Path)
    if (-not $resolved.StartsWith($state + '/', [StringComparison]::Ordinal)) { throw 'XBB runtime path escaped state.' }
    Assert-XbbLinuxPrivatePath -Path $state -Directory
    $current = $state
    foreach ($component in $resolved.Substring($state.Length + 1).Split('/')) {
        if ([string]::IsNullOrWhiteSpace($component)) { throw 'XBB runtime path is invalid.' }
        $current = Join-Path $current $component
        if (-not [IO.Directory]::Exists($current)) {
            [IO.Directory]::CreateDirectory($current) | Out-Null
            [IO.File]::SetUnixFileMode($current, [IO.UnixFileMode]448)
        }
        Assert-XbbLinuxPrivatePath -Path $current -Directory
    }
}

function Read-XbbLinuxKey {
    Assert-XbbLinuxCaller
    $private = Join-Path $script:XbbLinuxStateRoot 'private'
    Assert-XbbLinuxPrivatePath -Path $script:XbbLinuxStateRoot -Directory
    Assert-XbbLinuxPrivatePath -Path $private -Directory
    $path = Join-Path $private 'crm.key'
    Assert-XbbLinuxPrivatePath -Path $path
    $bytes = [IO.File]::ReadAllBytes($path)
    if ($bytes.Length -ne 32) { [Array]::Clear($bytes, 0, $bytes.Length); throw 'XBB Linux key must be 32 bytes.' }
    return ,$bytes
}

function Protect-XbbLinuxBytes([byte[]]$Plain, [byte[]]$Key, [string]$Version, [string]$Context) {
    $nonce = [byte[]]::new(12)
    $tag = [byte[]]::new(16)
    $ciphertext = [byte[]]::new($Plain.Length)
    $aad = [Text.Encoding]::UTF8.GetBytes($Context)
    $aes = $null
    $rng = $null
    try {
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        $rng.GetBytes($nonce)
        $aes = [Security.Cryptography.AesGcm]::new($Key, 16)
        $aes.Encrypt($nonce, $Plain, $ciphertext, $tag, $aad)
        $envelope = [ordered]@{
            schemaVersion = $Version; algorithm = 'AES-256-GCM'
            nonce = [Convert]::ToBase64String($nonce)
            tag = [Convert]::ToBase64String($tag)
            ciphertext = [Convert]::ToBase64String($ciphertext)
        }
        return ,([Text.UTF8Encoding]::new($false).GetBytes(($envelope | ConvertTo-Json -Compress)))
    } finally {
        if ($aes) { $aes.Dispose() }
        if ($rng) { $rng.Dispose() }
        foreach ($buffer in @($nonce, $tag, $ciphertext, $aad)) { if ($null -ne $buffer) { [Array]::Clear($buffer, 0, $buffer.Length) } }
    }
}

function Unprotect-XbbLinuxBytes([byte[]]$Protected, [byte[]]$Key, [string]$Version, [string]$Context) {
    $nonce = $tag = $ciphertext = $plain = $aad = $null
    $aes = $null
    try {
        $envelope = [Text.UTF8Encoding]::new($false, $true).GetString($Protected) | ConvertFrom-Json -ErrorAction Stop
        $fields = @($envelope.PSObject.Properties.Name | Sort-Object)
        if (($fields -join ',') -cne 'algorithm,ciphertext,nonce,schemaVersion,tag' -or
            [string]$envelope.schemaVersion -cne $Version -or [string]$envelope.algorithm -cne 'AES-256-GCM') {
            throw 'Invalid envelope.'
        }
        $nonce = [Convert]::FromBase64String([string]$envelope.nonce)
        $tag = [Convert]::FromBase64String([string]$envelope.tag)
        $ciphertext = [Convert]::FromBase64String([string]$envelope.ciphertext)
        if ($nonce.Length -ne 12 -or $tag.Length -ne 16 -or $ciphertext.Length -eq 0) { throw 'Invalid envelope.' }
        $plain = [byte[]]::new($ciphertext.Length)
        $aad = [Text.Encoding]::UTF8.GetBytes($Context)
        $aes = [Security.Cryptography.AesGcm]::new($Key, 16)
        $aes.Decrypt($nonce, $ciphertext, $tag, $plain, $aad)
        $result = $plain
        $plain = $null
        return ,$result
    } catch {
        # Suppress exception values: no credential, cipher material, or facts in logs.
        throw 'XBB encrypted data authentication failed.'
    } finally {
        if ($aes) { $aes.Dispose() }
        foreach ($buffer in @($nonce, $tag, $ciphertext, $plain, $aad)) { if ($null -ne $buffer) { [Array]::Clear($buffer, 0, $buffer.Length) } }
    }
}

function Get-XbbLinuxCredential([switch]$IdentityOnly) {
    Assert-XbbLinuxCaller
    $key = $protected = $plain = $null
    try {
        $key = Read-XbbLinuxKey
        $path = Join-Path $script:XbbLinuxStateRoot 'private/crm-credentials.json'
        Assert-XbbLinuxPrivatePath -Path $path
        if ((Get-Item -LiteralPath $path).Length -gt 65536) { throw 'XBB credential envelope is too large.' }
        $protected = [IO.File]::ReadAllBytes($path)
        $plain = Unprotect-XbbLinuxBytes -Protected $protected -Key $key -Version 'xbb-linux-credentials-v1' -Context 'xbb-linux-credentials-v1'
        $credential = [Text.UTF8Encoding]::new($false, $true).GetString($plain) | ConvertFrom-Json -ErrorAction Stop
        $fields = @($credential.PSObject.Properties.Name | Sort-Object)
        if (($fields -join ',') -cne 'apiToken,baseUrl,corpid') { throw 'XBB credential payload fields are invalid.' }
        foreach ($field in @('baseUrl', 'corpid', 'apiToken')) {
            if ($credential.$field -isnot [string] -or [string]::IsNullOrWhiteSpace($credential.$field)) { throw 'XBB credential payload is incomplete.' }
        }
        $uri = [Uri]$credential.baseUrl
        if (-not $uri.IsAbsoluteUri -or $uri.Scheme -cne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment) { throw 'XBB credential base URL must be HTTPS.' }
        if ($IdentityOnly) { return [pscustomobject]@{ baseUrl = $credential.baseUrl; corpid = $credential.corpid } }
        return $credential
    } catch {
        throw 'XBB Linux credentials could not be loaded by the approved runner.'
    } finally {
        foreach ($buffer in @($key, $protected, $plain)) { if ($null -ne $buffer) { [Array]::Clear($buffer, 0, $buffer.Length) } }
        $credential = $null
    }
}

function Protect-XbbLinuxCache([byte[]]$Bytes, [string]$CachePath) {
    Assert-XbbLinuxCaller -QueryOnly
    $key = $null
    try {
        $key = Read-XbbLinuxKey
        $context = 'xbb-linux-cache-v1' + "`n" + [IO.Path]::GetFileName($CachePath)
        return ,(Protect-XbbLinuxBytes -Plain $Bytes -Key $key -Version 'xbb-linux-cache-v1' -Context $context)
    } finally { if ($null -ne $key) { [Array]::Clear($key, 0, $key.Length) } }
}

function Unprotect-XbbLinuxCache([byte[]]$Bytes, [string]$CachePath) {
    Assert-XbbLinuxCaller -QueryOnly
    Assert-XbbLinuxPrivatePath -Path $CachePath
    $key = $null
    try {
        $key = Read-XbbLinuxKey
        $context = 'xbb-linux-cache-v1' + "`n" + [IO.Path]::GetFileName($CachePath)
        return ,(Unprotect-XbbLinuxBytes -Protected $Bytes -Key $key -Version 'xbb-linux-cache-v1' -Context $context)
    } finally { if ($null -ne $key) { [Array]::Clear($key, 0, $key.Length) } }
}
