# Export already-built local images and deployment inputs only. Never copy local state.
param(
    [Parameter(Mandatory)][string]$Destination,
    [ValidatePattern('^gbrain-server:[A-Za-z0-9._-]+$')][string]$AppImage
)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
$manifest = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'compose.netlive.yaml'))
$server = [regex]::Match($manifest, '(?m)^    image: (gbrain-server:[\w.-]+)\r?$').Groups[1].Value
$pg = [regex]::Match($manifest, '(?m)^    image: (gbrain-pg:[\w.-]+)\r?$').Groups[1].Value
if (!$server -or !$pg) { throw 'Missing image names in compose.netlive.yaml' }
if (!$AppImage) { $AppImage = $server }
if (Test-Path -LiteralPath $Destination) { throw 'Choose a new output directory' }

$help = docker run --rm --pull=never --network none --user gbrain --entrypoint gbrain $AppImage netlive-check --help
if ($LASTEXITCODE -ne 0 -or !($help -match 'Usage: gbrain netlive-check')) {
    throw 'Rebuild the Netlive application with netlive-check before export'
}
$proxyCheck = docker run --rm --pull=never --network none --user gbrain --entrypoint /bin/bash $AppImage -ec 'test -x /usr/local/bin/start-embedding-proxy.sh && test -r /usr/local/share/gbrain/embedding-proxy.cfg && /usr/sbin/haproxy -v'
if ($LASTEXITCODE -ne 0 -or !($proxyCheck -match 'HAProxy version')) {
    throw 'Rebuild the Netlive application with the HAProxy embedding scheduler before export'
}
$images = @($pg, $AppImage)
foreach ($image in $images) {
    $platform = docker image inspect -f '{{.Os}}/{{.Architecture}}' $image
    if ($LASTEXITCODE -ne 0 -or $platform -ne 'linux/amd64') { throw "Expected local linux/amd64 image $image" }
}
$outDir = (New-Item -ItemType Directory -Path $Destination).FullName
function Write-OfflineText([string]$Name, [string]$Content) {
    [IO.File]::WriteAllText((Join-Path $outDir $Name), $Content.Replace("`r`n", "`n"), $utf8)
}
Write-OfflineText 'compose.yaml' ($manifest.Replace($server, $AppImage))
foreach ($name in 'compose.dns.yaml', 'deploy.sh', '.env.example', 'README.md', 'cowork-ssh.md') {
    Write-OfflineText $name ([IO.File]::ReadAllText((Join-Path $PSScriptRoot $name)))
}
Write-OfflineText 'images.txt' (($images -join "`n") + "`n")
docker save -o (Join-Path $outDir 'images.tar') @images
if ($LASTEXITCODE -ne 0) { throw 'Failed to save local images' }
$sums = foreach ($file in Get-ChildItem -LiteralPath $outDir -File -Force | Sort-Object Name) {
    $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $($file.Name)"
}
Write-OfflineText 'SHA256SUMS' (($sums -join "`n") + "`n")
Write-Output $outDir
