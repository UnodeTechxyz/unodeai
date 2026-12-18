# Read-only Windows OS adapter helper. Executed as fixed -Command text with data arguments.
param([Parameter(Mandatory=$true)][ValidateSet('folder','acl')][string]$Operation,
      [string]$PathsBase64)
$ErrorActionPreference = 'Stop'
if ($Operation -eq 'folder') {
    $folder = [Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData)
    if ([string]::IsNullOrWhiteSpace($folder)) { throw 'CommonApplicationData unavailable' }
    [Console]::WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($folder)))
    exit
}
$paths = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PathsBase64)))
$entries = @()
foreach ($path in $paths) {
    $reparse = ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) -ne 0
    if ($reparse) { throw 'Reparse point in policy path' }
    $acl = Get-Acl -LiteralPath $path
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    $aces = $null
    if ($null -ne $raw.DiscretionaryAcl) {
        $aces = @()
        foreach ($ace in $raw.DiscretionaryAcl) {
            if ($ace -isnot [Security.AccessControl.CommonAce] -or $ace.IsCallback) { throw 'Unsupported ACE' }
            $aces += @{
                sid = $ace.SecurityIdentifier.Value
                qualifier = $ace.AceQualifier.ToString()
                mask = $ace.AccessMask
                flags = [int]$ace.AceFlags
            }
        }
    }
    $entries += @{ owner = $raw.Owner.Value; aces = $aces }
}
[Console]::WriteLine((ConvertTo-Json -InputObject $entries -Depth 6 -Compress))
