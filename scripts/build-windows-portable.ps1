<#
.SYNOPSIS
    Build the ArcSSH Windows Portable ZIP package (ArcSSH.exe + arcssh-mcp.exe + portable.arcssh).

.DESCRIPTION
    Pure Windows PowerShell 5.1 compatible script.
    - Reads version from VERSION file (or -Version override)
    - Compiles ArcSSH.exe (CGO_ENABLED=0) via Wails v2 and companion arcssh-mcp.exe
    - Verifies non-CGO binaries via tools/checkbuild
    - Optional Authenticode signing via WINDOWS_SIGN_PFX_PATH / WINDOWS_SIGN_PFX_BASE64
    - Invokes tools/portablezip with deterministic mtime to generate ArcSSH-<ver>-windows-<arch>.zip
    - Updates SHA256SUMS.txt in output directory
#>
[CmdletBinding()]
param(
    [string]$Version = "",
    [ValidateSet("amd64", "arm64")]
    [string]$Arch = "amd64",
    [string]$OutputDir = "dist",
    [string]$Timestamp = "",
    [switch]$SkipFrontend,
    [switch]$SkipCheckBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DistDir = if ([System.IO.Path]::IsPathRooted($OutputDir)) { $OutputDir } else { Join-Path $RepoRoot $OutputDir }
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
    param([string]$OverrideVersion, [string]$OverrideTimestamp)
    $ver = $OverrideVersion.Trim()
    if (-not $ver) {
        $verFile = Join-Path $RepoRoot "VERSION"
        if (Test-Path -LiteralPath $verFile) {
            $ver = (Get-Content -LiteralPath $verFile -Raw).Trim()
        }
    }
    if (-not $ver) {
        $ver = "0.14.1"
    }
    $ver = $ver.TrimStart("v")

    if ($ver -match '^(\d+)\.(\d+)\.(\d+)') {
        $baseSemVer = "$($Matches[1]).$($Matches[2]).$($Matches[3])"
    } else {
        throw "Invalid semantic version '$ver'. Expected MAJOR.MINOR.PATCH (optional -prerelease)."
    }

    $commit = "dev"
    $fullCommit = ""
    $commitTime = $OverrideTimestamp.Trim()
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ($gitCmd) {
        $gitShort = & git -C $RepoRoot rev-parse --short HEAD 2>$null
        if ($LASTEXITCODE -eq 0 -and $gitShort) {
            $commit = ($gitShort | Select-Object -First 1).Trim()
        }
        $gitFull = & git -C $RepoRoot rev-parse HEAD 2>$null
        if ($LASTEXITCODE -eq 0 -and $gitFull) {
            $fullCommit = ($gitFull | Select-Object -First 1).Trim()
        }
        if (-not $commitTime) {
            $gitTime = & git -C $RepoRoot show -s --format=%cI HEAD 2>$null
            if ($LASTEXITCODE -eq 0 -and $gitTime) {
                $commitTime = ($gitTime | Select-Object -First 1).Trim()
            }
        }
    }
    if (-not $commitTime) {
        $commitTime = "2026-01-01T00:00:00Z"
    }
    $buildDate = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")

    return [PSCustomObject]@{
        Version    = $ver
        BaseSemVer = $baseSemVer
        Commit     = $commit
        FullCommit = $fullCommit
        CommitTime = $commitTime
        BuildDate  = $buildDate
    }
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
$verInfo = Resolve-VersionInfo -OverrideVersion $Version -OverrideTimestamp $Timestamp
Write-Step "Building ArcSSH Windows Portable ZIP v$($verInfo.Version) (arch=$Arch, commit=$($verInfo.Commit), mtime=$($verInfo.CommitTime))"

foreach ($req in @("go", "wails")) {
    if (-not (Get-Command $req -ErrorAction SilentlyContinue)) {
        throw "Required tool '$req' is not in PATH."
    }
}

New-Item -ItemType Directory -Force -Path $DistDir | Out-Null
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

$ldflags = "-s -w -X arcssh/internal/version.Version=$($verInfo.Version) -X arcssh/internal/version.Commit=$($verInfo.Commit) -X arcssh/internal/version.BuildDate=$($verInfo.BuildDate)"
$wailsJsonPath = Join-Path $RepoRoot "wails.json"
$originalWailsJson = Get-Content -LiteralPath $wailsJsonPath -Raw
$wailsModified = $false

Push-Location $RepoRoot
try {
    $wailsObj = $originalWailsJson | ConvertFrom-Json
    if ($wailsObj.info -and $wailsObj.info.productVersion -ne $verInfo.BaseSemVer) {
        $wailsObj.info.productVersion = $verInfo.BaseSemVer
        $updatedJson = ($wailsObj | ConvertTo-Json -Depth 10) + "`n"
        [System.IO.File]::WriteAllText($wailsJsonPath, $updatedJson, (New-Object System.Text.UTF8Encoding($false)))
        $wailsModified = $true
    }

    $prevGoos = $env:GOOS
    $prevGoarch = $env:GOARCH
    $prevCgo = $env:CGO_ENABLED
    try {
        $env:CGO_ENABLED = "0"

        Write-Step "Running wails build (platform=windows/$Arch, CGO_ENABLED=0)..."
        $wailsArgs = @(
            "build",
            "-clean",
            "-trimpath",
            "-platform", "windows/$Arch",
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

        Write-Step "Building companion arcssh-mcp.exe ($Arch, CGO_ENABLED=0)..."
        $mcpExe = Join-Path $BinDir "arcssh-mcp-$Arch.exe"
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

    if (-not $SkipCheckBuild) {
        if (-not $verInfo.FullCommit) {
            throw "Cannot run checkbuild: Git HEAD commit hash unavailable."
        }
        if ($wailsModified) {
            [System.IO.File]::WriteAllText($wailsJsonPath, $originalWailsJson, (New-Object System.Text.UTF8Encoding($false)))
            $wailsModified = $false
        }
        Write-Step "Verifying non-CGO build provenance via tools/checkbuild..."
        & go run ./tools/checkbuild -program $desktopExe -revision $verInfo.FullCommit -target windows -arch $Arch
        Assert-LastExitCode "checkbuild ArcSSH.exe"
        & go run ./tools/checkbuild -program $mcpExe -revision $verInfo.FullCommit -target windows -arch $Arch
        Assert-LastExitCode "checkbuild arcssh-mcp-$Arch.exe"
    }

    Invoke-OptionalCodeSign -Files @($desktopExe, $mcpExe)

    $zipName = "ArcSSH-$($verInfo.Version)-windows-$Arch.zip"
    $zipPath = Join-Path $DistDir $zipName
    Write-Step "Creating deterministic portable archive -> $zipPath"
    & go run ./tools/portablezip `
        -program $desktopExe `
        -program-name "ArcSSH.exe" `
        -mcp $mcpExe `
        -time $verInfo.CommitTime `
        -o $zipPath
    Assert-LastExitCode "portablezip"

    if (-not (Test-Path -LiteralPath $zipPath)) {
        throw "Expected portable ZIP not found at $zipPath"
    }

    $sumsPath = Join-Path $DistDir "SHA256SUMS.txt"
    $sha256 = Update-Sha256Sums -SumsFile $sumsPath -ArtifactPath $zipPath
    $sizeMB = [Math]::Round((Get-Item -LiteralPath $zipPath).Length / 1MB, 2)

    Write-Host ""
    Write-Host "Windows Portable ZIP ready:" -ForegroundColor Green
    Write-Host "  Artifact : $zipPath ($sizeMB MB)"
    Write-Host "  SHA-256  : $sha256"
    Write-Host "  SumsFile : $sumsPath"
} finally {
    if ($wailsModified) {
        [System.IO.File]::WriteAllText($wailsJsonPath, $originalWailsJson, (New-Object System.Text.UTF8Encoding($false)))
    }
    Pop-Location
}
