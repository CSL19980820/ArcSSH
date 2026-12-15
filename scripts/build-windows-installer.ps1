<#
.SYNOPSIS
    Build the ArcSSH Windows NSIS setup installer (ArcSSH.exe + arcssh-mcp.exe).

.DESCRIPTION
    Pure Windows PowerShell 5.1 compatible script.
    - Reads version from VERSION file (or -Version override)
    - Automatically finds makensis.exe or zero-pollution caches official portable NSIS 3.13 under .tools/nsis/
    - Compiles companion arcssh-mcp.exe with ldflags version injection
    - Compiles ArcSSH.exe via Wails v2 (-webview2 embed -nsis) and invokes makensis with custom defines
    - Optional Authenticode signing via WINDOWS_SIGN_PFX_PATH / WINDOWS_SIGN_PFX_BASE64
    - Writes final installer and SHA256SUMS.txt into dist/
#>
[CmdletBinding()]
param(
    [string]$Version = "",
    [ValidateSet("amd64", "arm64")]
    [string]$Arch = "amd64",
    [ValidateSet("user", "machine")]
    [string]$Scope = "user",
    [string]$OutputDir = "dist",
    [switch]$SkipFrontend,
    [switch]$SkipPortableNSISDownload
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DistDir = if ([System.IO.Path]::IsPathRooted($OutputDir)) { $OutputDir } else { Join-Path $RepoRoot $OutputDir }
$InstallerDir = Join-Path $RepoRoot "build\windows\installer"
$BinDir = Join-Path $RepoRoot "build\bin"

function Write-Step {
    param([string]$Message)
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Assert-LastExitCode {
    param([string]$Context)
    if ($LASTEXITCODE -ne 0) {
        throw "$Context failed with exit code $LASTEXITCODE"
    }
}

function Resolve-VersionInfo {
    param([string]$OverrideVersion)
    $ver = $OverrideVersion.Trim()
    if (-not $ver) {
        $verFile = Join-Path $RepoRoot "VERSION"
        if (Test-Path $verFile) {
            $ver = (Get-Content -LiteralPath $verFile -Raw).Trim()
        }
    }
    if (-not $ver) {
        $ver = "0.12.0"
    }
    $ver = $ver.TrimStart("v")

    if ($ver -match '^(\d+)\.(\d+)\.(\d+)') {
        $fileVer = "$($Matches[1]).$($Matches[2]).$($Matches[3]).0"
        $baseSemVer = "$($Matches[1]).$($Matches[2]).$($Matches[3])"
    } else {
        throw "Invalid semantic version '$ver'. Expected MAJOR.MINOR.PATCH (optional -prerelease)."
    }

    $commit = "dev"
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ($gitCmd) {
        $gitOut = & git -C $RepoRoot rev-parse --short HEAD 2>$null
        if ($LASTEXITCODE -eq 0 -and $gitOut) {
            $commit = ($gitOut | Select-Object -First 1).Trim()
        }
    }

    $buildDate = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    return [PSCustomObject]@{
        Version     = $ver
        BaseSemVer  = $baseSemVer
        FileVersion = $fileVer
        Commit      = $commit
        BuildDate   = $buildDate
    }
}

function Resolve-MakeNSIS {
    param([bool]$AllowPortableDownload)

    $cmd = Get-Command makensis -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }

    $knownCandidates = @(
        "C:\Program Files (x86)\NSIS\makensis.exe",
        "C:\Program Files\NSIS\makensis.exe",
        (Join-Path $RepoRoot ".tools\nsis\nsis-3.13\makensis.exe"),
        (Join-Path $RepoRoot ".tools\nsis\makensis.exe")
    )
    foreach ($candidate in $knownCandidates) {
        if (Test-Path -LiteralPath $candidate) {
            return $candidate
        }
    }

    $toolsNsisRoot = Join-Path $RepoRoot ".tools\nsis"
    if (Test-Path -LiteralPath $toolsNsisRoot) {
        $found = Get-ChildItem -LiteralPath $toolsNsisRoot -Recurse -Filter "makensis.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) {
            return $found.FullName
        }
    }

    if (-not $AllowPortableDownload) {
        throw "makensis.exe not found. Install NSIS (winget install NSIS.NSIS) or omit -SkipPortableNSISDownload to use portable NSIS cache."
    }

    Write-Step "makensis.exe not found; caching official portable NSIS 3.13 under .tools/nsis/ (zero system pollution)..."
    New-Item -ItemType Directory -Force -Path $toolsNsisRoot | Out-Null

    $nsisVer = "3.13"
    $zipPath = Join-Path $toolsNsisRoot "nsis-$nsisVer.zip"
    $downloadUrls = @(
        "https://downloads.sourceforge.net/project/nsis/NSIS%203/$nsisVer/nsis-$nsisVer.zip",
        "https://sourceforge.net/projects/nsis/files/NSIS%203/$nsisVer/nsis-$nsisVer.zip/download"
    )

    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $curlExe = Get-Command curl.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue
    $downloaded = $false
    foreach ($url in $downloadUrls) {
        try {
            Write-Host "    Downloading $url"
            Remove-Item -LiteralPath $zipPath -ErrorAction SilentlyContinue
            if ($curlExe) {
                & $curlExe -fL --retry 3 --connect-timeout 20 -A "curl/8.0" -o $zipPath $url
                if ($LASTEXITCODE -ne 0) {
                    throw "curl.exe exited with code $LASTEXITCODE"
                }
            } else {
                $prevProgress = $ProgressPreference
                $ProgressPreference = "SilentlyContinue"
                try {
                    Invoke-WebRequest -Uri $url -OutFile $zipPath -UseBasicParsing -UserAgent "curl/8.0" -MaximumRedirection 10
                } finally {
                    $ProgressPreference = $prevProgress
                }
            }
            if ((Test-Path -LiteralPath $zipPath) -and ((Get-Item -LiteralPath $zipPath).Length -gt 1000000)) {
                $hdr = [System.IO.File]::ReadAllBytes($zipPath)[0..1]
                if ($hdr[0] -eq 0x50 -and $hdr[1] -eq 0x4B) {
                    $downloaded = $true
                    break
                }
                Write-Warning "Downloaded file from $url is not a valid ZIP archive."
            }
        } catch {
            Write-Warning "Download failed from $url : $($_.Exception.Message)"
        }
    }

    if (-not $downloaded) {
        throw "Failed to download portable NSIS $nsisVer. Please install NSIS manually or place makensis.exe under .tools/nsis/."
    }

    $sevenZipCandidates = @(
        $env:SEVENZIP_EXE,
        (Get-Command 7z -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue),
        "C:\Program Files\7-Zip\7z.exe",
        "C:\Program Files (x86)\7-Zip\7z.exe"
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }

    if ($sevenZipCandidates) {
        $sevenZip = $sevenZipCandidates | Select-Object -First 1
        & $sevenZip x "-o$toolsNsisRoot" -y $zipPath | Out-Null
        Assert-LastExitCode "7-Zip extraction of portable NSIS"
    } else {
        Expand-Archive -LiteralPath $zipPath -DestinationPath $toolsNsisRoot -Force
    }
    Remove-Item -LiteralPath $zipPath -ErrorAction SilentlyContinue

    $foundAfter = Get-ChildItem -LiteralPath $toolsNsisRoot -Recurse -Filter "makensis.exe" | Select-Object -First 1
    if (-not $foundAfter) {
        throw "Portable NSIS extracted, but makensis.exe was not found under $toolsNsisRoot"
    }
    return $foundAfter.FullName
}

function Invoke-OptionalCodeSign {
    param([string[]]$Files)

    $pfxPath = $env:WINDOWS_SIGN_PFX_PATH
    $pfxBase64 = $env:WINDOWS_SIGN_PFX_BASE64
    $pfxPass = $env:WINDOWS_SIGN_PFX_PASSWORD
    $timestampUrl = if ($env:WINDOWS_SIGN_TIMESTAMP_URL) { $env:WINDOWS_SIGN_TIMESTAMP_URL } else { "http://timestamp.digicert.com" }

    if (-not $pfxPath -and -not $pfxBase64) {
        Write-Host "    Code signing skipped (WINDOWS_SIGN_PFX_PATH / WINDOWS_SIGN_PFX_BASE64 not configured)." -ForegroundColor Yellow
        return
    }

    $tempPfx = $null
    try {
        if (-not $pfxPath -and $pfxBase64) {
            $tempPfx = Join-Path ([System.IO.Path]::GetTempPath()) ("arcssh-sign-" + [Guid]::NewGuid().ToString("N") + ".pfx")
            [System.IO.File]::WriteAllBytes($tempPfx, [System.Convert]::FromBase64String($pfxBase64))
            $pfxPath = $tempPfx
        }

        $signTool = Get-Command signtool.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue
        if (-not $signTool) {
            $sdkMatch = Get-ChildItem -Path "C:\Program Files (x86)\Windows Kits\10\bin\*\x64\signtool.exe" -ErrorAction SilentlyContinue |
                Sort-Object FullName -Descending | Select-Object -First 1
            if ($sdkMatch) { $signTool = $sdkMatch.FullName }
        }
        if (-not $signTool) {
            throw "Signing certificate is configured, but signtool.exe was not found."
        }

        foreach ($file in $Files) {
            if (-not (Test-Path -LiteralPath $file)) { continue }
            Write-Step "Signing $(Split-Path -Leaf $file)"
            $signArgs = @("sign", "/f", $pfxPath, "/fd", "SHA256", "/tr", $timestampUrl, "/td", "SHA256")
            if ($pfxPass) {
                $signArgs += @("/p", $pfxPass)
            }
            $signArgs += $file
            & $signTool @signArgs
            Assert-LastExitCode "signtool sign $file"
        }
    } finally {
        if ($tempPfx -and (Test-Path -LiteralPath $tempPfx)) {
            Remove-Item -LiteralPath $tempPfx -ErrorAction SilentlyContinue
        }
    }
}

function Update-Sha256Sums {
    param(
        [string]$SumsFile,
        [string]$ArtifactPath
    )
    $fileName = Split-Path -Leaf $ArtifactPath
    $hash = (Get-FileHash -LiteralPath $ArtifactPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $entry = "$hash  $fileName"

    $lines = New-Object System.Collections.Generic.List[string]
    if (Test-Path -LiteralPath $SumsFile) {
        foreach ($line in (Get-Content -LiteralPath $SumsFile)) {
            if ($line -and (-not $line.EndsWith("  $fileName"))) {
                $lines.Add($line)
            }
        }
    }
    $lines.Add($entry)
    [System.IO.File]::WriteAllLines($SumsFile, $lines, (New-Object System.Text.UTF8Encoding($false)))
    return $hash
}

# =============================================================================
# Main execution
# =============================================================================
$verInfo = Resolve-VersionInfo -OverrideVersion $Version
Write-Step "Building ArcSSH Windows Installer v$($verInfo.Version) (arch=$Arch, scope=$Scope, commit=$($verInfo.Commit))"

foreach ($req in @("go", "wails")) {
    if (-not (Get-Command $req -ErrorAction SilentlyContinue)) {
        throw "Required tool '$req' is not in PATH."
    }
}

$makensisExe = Resolve-MakeNSIS -AllowPortableDownload (-not $SkipPortableNSISDownload)
$makensisDir = Split-Path -Parent $makensisExe
$env:PATH = "$makensisDir;$env:PATH"
Write-Host "    Using makensis: $makensisExe"

New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

$ldflags = "-s -w -X arcssh/internal/version.Version=$($verInfo.Version) -X arcssh/internal/version.Commit=$($verInfo.Commit) -X arcssh/internal/version.BuildDate=$($verInfo.BuildDate)"

$wailsJsonPath = Join-Path $RepoRoot "wails.json"
$originalWailsJson = Get-Content -LiteralPath $wailsJsonPath -Raw

Push-Location $RepoRoot
try {
    # Temporarily sync wails.json info.productVersion to BaseSemVer so Windows manifest & winres remain strictly valid
    $wailsObj = $originalWailsJson | ConvertFrom-Json
    if ($wailsObj.info -and $wailsObj.info.productVersion -ne $verInfo.BaseSemVer) {
        $wailsObj.info.productVersion = $verInfo.BaseSemVer
        $updatedJson = ($wailsObj | ConvertTo-Json -Depth 10) + "`n"
        [System.IO.File]::WriteAllText($wailsJsonPath, $updatedJson, (New-Object System.Text.UTF8Encoding($false)))
    }

    # 1. Build desktop binary + generate Wails wails_tools.nsh & WebView2 bootstrapper
    Write-Step "Running wails build (platform=windows/$Arch, scope=$Scope)..."
    $wailsArgs = @(
        "build",
        "-clean",
        "-trimpath",
        "-platform", "windows/$Arch",
        "-installscope", $Scope,
        "-webview2", "embed",
        "-nsis",
        "-ldflags", $ldflags
    )
    if ($SkipFrontend) {
        $wailsArgs += "-s"
    }
    & wails @wailsArgs
    Assert-LastExitCode "wails build"

    $desktopExe = Join-Path $BinDir "ArcSSH.exe"
    if (-not (Test-Path -LiteralPath $desktopExe)) {
        throw "Expected Wails output binary not found at $desktopExe"
    }

    # 2. Build companion arcssh-mcp.exe
    Write-Step "Building companion arcssh-mcp.exe ($Arch)..."
    $mcpExe = Join-Path $BinDir "arcssh-mcp-$Arch.exe"
    $prevGoos = $env:GOOS
    $prevGoarch = $env:GOARCH
    $prevCgo = $env:CGO_ENABLED
    try {
        $env:GOOS = "windows"
        $env:GOARCH = $Arch
        $env:CGO_ENABLED = "0"
        & go build -trimpath -ldflags $ldflags -o $mcpExe ./cmd/arcssh-mcp
        Assert-LastExitCode "go build ./cmd/arcssh-mcp"
    } finally {
        $env:GOOS = $prevGoos
        $env:GOARCH = $prevGoarch
        $env:CGO_ENABLED = $prevCgo
    }

    # Optional signing of inner executables before packaging into NSIS
    Invoke-OptionalCodeSign -Files @($desktopExe, $mcpExe)

    # 3. Build final NSIS setup executable with full companion binary, semantic version & incremental delta fingerprints
    $setupFileName = "ArcSSH-$($verInfo.Version)-windows-$Arch-setup.exe"
    $finalSetupPath = Join-Path $DistDir $setupFileName
    $execLevel = if ($Scope -eq "user") { "user" } else { "admin" }
    $archMacro = if ($Arch -eq "arm64") { "-DARG_WAILS_ARM64_BINARY=$desktopExe" } else { "-DARG_WAILS_AMD64_BINARY=$desktopExe" }

    $mainSha256 = (Get-FileHash -LiteralPath $desktopExe -Algorithm SHA256).Hash.ToLowerInvariant()
    $mainSize = (Get-Item -LiteralPath $desktopExe).Length
    $mcpSha256 = (Get-FileHash -LiteralPath $mcpExe -Algorithm SHA256).Hash.ToLowerInvariant()
    $mcpSize = (Get-Item -LiteralPath $mcpExe).Length

    Write-Step "Compiling final NSIS installer -> $finalSetupPath"
    Push-Location $InstallerDir
    try {
        $nsisArgs = @(
            "-INPUTCHARSET", "UTF8",
            $archMacro,
            "-DARG_ARCSSH_MCP_BINARY=$mcpExe",
            "-DARG_MAIN_SHA256=$mainSha256",
            "-DARG_MAIN_SIZE=$mainSize",
            "-DARG_MCP_SHA256=$mcpSha256",
            "-DARG_MCP_SIZE=$mcpSize",
            "-DINFO_PRODUCTVERSION=$($verInfo.Version)",
            "-DINFO_FILEVERSION=$($verInfo.FileVersion)",
            "-DWAILS_INSTALL_SCOPE=$Scope",
            "-DREQUEST_EXECUTION_LEVEL=$execLevel",
            "-DARG_OUTFILE=$finalSetupPath",
            "project.nsi"
        )
        & $makensisExe @nsisArgs
        Assert-LastExitCode "makensis project.nsi"
    } finally {
        Pop-Location
    }

    if (-not (Test-Path -LiteralPath $finalSetupPath)) {
        throw "Expected installer not found at $finalSetupPath"
    }

    Invoke-OptionalCodeSign -Files @($finalSetupPath)

    $sumsPath = Join-Path $DistDir "SHA256SUMS.txt"
    $sha256 = Update-Sha256Sums -SumsFile $sumsPath -ArtifactPath $finalSetupPath
    $sizeMB = [Math]::Round((Get-Item -LiteralPath $finalSetupPath).Length / 1MB, 2)

    Write-Host ""
    Write-Host "Windows Installer ready:" -ForegroundColor Green
    Write-Host "  Artifact : $finalSetupPath ($sizeMB MB)"
    Write-Host "  SHA-256  : $sha256"
    Write-Host "  SumsFile : $sumsPath"
    Write-Host "  Silent   : `"$finalSetupPath`" /S /D=C:\Path\To\ArcSSH"
} finally {
    # Always restore wails.json cleanly
    [System.IO.File]::WriteAllText($wailsJsonPath, $originalWailsJson, (New-Object System.Text.UTF8Encoding($false)))
    Pop-Location
}
