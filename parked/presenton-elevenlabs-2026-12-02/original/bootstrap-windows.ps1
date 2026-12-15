#Requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('PyPI', 'Tsinghua')][string]$PackageIndex = 'Tsinghua',
    [string]$VoiceSourceFile = '',
    [string]$VoiceSourceDirectory = '',
    [string]$VoiceStart = '00:00:00',
    [ValidateRange(1, 30)][double]$VoiceDuration = 15,
    [switch]$SkipBuild,
    [switch]$ForceReference,
    [switch]$RunDemo
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Set-StudioToken {
    param([Parameter(Mandatory)][string]$EnvPath)
    $text = [IO.File]::ReadAllText($EnvPath)
    $expression = '(?m)^STUDIO_MCP_TOKEN=([^\r\n]*)'
    $matchesFound = [regex]::Matches($text, $expression)
    if ($matchesFound.Count -gt 1) { throw 'Duplicate STUDIO_MCP_TOKEN entries in .env; resolve them before continuing.' }
    if ($matchesFound.Count -eq 1) {
        $existing = $matchesFound[0].Groups[1].Value.Trim()
        if ($existing -and $existing -ne '""' -and $existing -ne "''") { return }
    }
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $token = [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
    if ($matchesFound.Count -eq 1) { $text = [regex]::Replace($text, $expression, ('STUDIO_MCP_TOKEN=' + $token)) }
    else { $text = $text.TrimEnd("`r", "`n") + "`nSTUDIO_MCP_TOKEN=$token`n" }
    [IO.File]::WriteAllText($EnvPath, $text, (New-Object Text.UTF8Encoding($false)))
}

function Assert-ReferenceFormat {
    param([Parameter(Mandatory)]$Probe, [double]$ExpectedDuration)
    $audio = @($Probe.streams | Where-Object { $_.codec_type -eq 'audio' })
    if ($audio.Count -ne 1 -or $audio[0].codec_name -ne 'pcm_s16le' -or
        [int]$audio[0].channels -ne 1 -or [int]$audio[0].sample_rate -ne 24000) {
        throw 'Reference must have exactly one PCM16 mono audio stream at 24000 Hz.'
    }
    $duration = [double]::Parse([string]$Probe.format.duration, [Globalization.CultureInfo]::InvariantCulture)
    if ([Math]::Abs($duration - $ExpectedDuration) -gt 0.25) {
        throw "Reference duration $duration differs from the requested $ExpectedDuration seconds. Check source/start time."
    }
}

function Write-RunLine {
    param([string]$Line)
    Write-Host $Line
    Add-Content -LiteralPath $script:LogPath -Value $Line -Encoding UTF8
}

function Invoke-Docker {
    param([Parameter(Mandatory)][string[]]$Arguments, [switch]$Capture)
    Write-RunLine ('docker ' + ($Arguments -join ' '))
    $lines = New-Object 'Collections.Generic.List[string]'
    $previousPreference = $ErrorActionPreference
    # Windows PowerShell 5.1 wraps native stderr as ErrorRecord objects; build
    # progress on stderr must not abort the pipeline before its exit code exists.
    $ErrorActionPreference = 'Continue'
    try {
        & $script:DockerExe @Arguments 2>&1 | ForEach-Object {
            $line = $_.ToString()
            $lines.Add($line)
            Write-RunLine $line
        }
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $previousPreference }
    if ($code -ne 0) { throw "Docker exited with code $code. See $script:LogPath" }
    if ($Capture) { return ($lines -join "`n") }
}

function Invoke-Compose {
    param([Parameter(Mandatory)][string[]]$Arguments, [switch]$Capture)
    Invoke-Docker -Arguments (@('compose', '--env-file', '.env') + $Arguments) -Capture:$Capture
}

function Invoke-Stage {
    param([string]$Name, [scriptblock]$Body)
    $script:CurrentStage = $Name
    Write-RunLine ("`n=== " + $Name + ' ===')
    & $Body
    $script:Checks.Add([ordered]@{ name = $Name; status = 'OK' })
}

function Read-ReferenceProbe {
    param([string]$ContainerFile)
    $json = Invoke-Compose -Arguments @('run', '--rm', '--no-deps', '-T',
        '--entrypoint', 'ffprobe', '--volume', ($script:VoiceDirectory + ':/reference:ro'),
        'tts', '-v', 'error', '-show_streams', '-show_format', '-of', 'json', $ContainerFile) -Capture
    return ($json | ConvertFrom-Json)
}

function Save-RunReport {
    $script:Report['checks'] = @($script:Checks.ToArray())
    $script:Report['finished_utc'] = [DateTime]::UtcNow.ToString('o')
    $json = $script:Report | ConvertTo-Json -Depth 8
    [IO.File]::WriteAllText($script:ReportPath, $json, (New-Object Text.UTF8Encoding($false)))
    Write-RunLine ("Report: " + $script:ReportPath)
    Write-RunLine ("Log: " + $script:LogPath)
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.Name -match '\\CodexSandbox(?:Offline|Online)$') {
    throw 'Run bootstrap-windows.ps1 manually in your own PowerShell console with Docker access. It cannot elevate the chat sandbox.'
}
if (-not $PSCommandPath) { throw 'Run the saved bootstrap-windows.ps1 file.' }
if ($VoiceStart -notmatch '^(?:\d+(?:\.\d+)?|\d{1,3}:[0-5]\d:[0-5]\d(?:\.\d+)?)$') {
    throw 'VoiceStart must be seconds or HH:MM:SS.'
}
$script:ProjectRoot = $PSScriptRoot
$script:VoiceDirectory = Join-Path $script:ProjectRoot 'workspace\brand\voice'
$runDirectory = Join-Path $script:ProjectRoot '.local-run'
[void][IO.Directory]::CreateDirectory($runDirectory)
$runId = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 6)
$script:LogPath = Join-Path $runDirectory ($runId + '.log')
$script:ReportPath = Join-Path $runDirectory 'latest-report.json'
$script:Checks = New-Object 'Collections.Generic.List[object]'
$script:CurrentStage = 'initialization'
$script:Report = [ordered]@{
    status = 'RUNNING'; started_utc = [DateTime]::UtcNow.ToString('o')
    project_directory = $script:ProjectRoot; mode = 'Windows Docker Desktop, Linux containers'
    log_path = $script:LogPath; wslconfig_modified = $false
    package_index = $PackageIndex; voice_quality_review = 'PENDING: listen to the selected fragment'
    transcript = 'PENDING: enter the exact words in speaker.txt'
    demo = 'NOT RUN'; checks = @()
}
$previousLocation = Get-Location
Set-Location -LiteralPath $script:ProjectRoot
try {
    Invoke-Stage 'Docker access and Linux engine' {
        $command = Get-Command docker.exe -ErrorAction SilentlyContinue
        if (-not $command) { throw 'Docker CLI is not on PATH. Start Docker Desktop and reopen PowerShell.' }
        $script:DockerExe = $command.Source
        Invoke-Docker -Arguments @('--version')
        Invoke-Docker -Arguments @('compose', 'version')
        $engine = Invoke-Docker -Arguments @('info', '--format', '{{.OSType}}') -Capture
        if ($engine.Trim() -ne 'linux') { throw 'Select Linux containers in Docker Desktop.' }
    }
    Invoke-Stage 'RTX 4060 passthrough and Docker disk space' {
        $cudaImage = 'nvidia/cuda:12.4.1-base-ubuntu22.04'
        $gpu = Invoke-Docker -Arguments @('run', '--rm', '--gpus', 'all', $cudaImage,
            'nvidia-smi', '--query-gpu=name,memory.total', '--format=csv,noheader,nounits') -Capture
        $gpuMatch = [regex]::Match($gpu, '(?m)^NVIDIA GeForce RTX 4060 Laptop GPU\s*,\s*(\d+)\s*$')
        if (-not $gpuMatch.Success -or [int]$gpuMatch.Groups[1].Value -lt 7680) {
            throw 'RTX 4060 Laptop GPU with about 8 GB VRAM was not found inside Docker. Check Windows NVIDIA driver and Docker Desktop WSL2 engine; do not install Linux NVIDIA drivers.'
        }
        $script:Report['gpu'] = $gpuMatch.Value.Trim()
        $df = Invoke-Docker -Arguments @('run', '--rm', '--entrypoint', 'df', $cudaImage, '-Pk', '/') -Capture
        $row = ($df.Trim() -split '\r?\n')[-1] -split '\s+'
        if ($row.Count -lt 6) { throw 'Cannot parse Docker Linux filesystem free space.' }
        $freeGiB = [double]::Parse($row[3], [Globalization.CultureInfo]::InvariantCulture) / 1048576
        $script:Report['docker_free_gib'] = [Math]::Round($freeGiB, 2)
        Write-RunLine ('Docker Linux filesystem free: {0:N1} GiB' -f $freeGiB)
        if ($freeGiB -lt 30) { throw 'At least 30 GiB free in Docker storage is required for images and Qwen weights.' }
    }
    Invoke-Stage 'Local configuration' {
        $envPath = Join-Path $script:ProjectRoot '.env'
        if (-not [IO.File]::Exists($envPath)) { [IO.File]::Copy((Join-Path $script:ProjectRoot '.env.example'), $envPath) }
        Set-StudioToken -EnvPath $envPath
        foreach ($directory in @('workspace\brand\voice', 'workspace\videos', 'workspace\auth',
            'workspace\decks\slidev', 'workspace\decks\presenton', 'empty-project')) {
            [void][IO.Directory]::CreateDirectory((Join-Path $script:ProjectRoot $directory))
        }
        Invoke-Compose -Arguments @('config', '--quiet')
    }
    Invoke-Stage 'TTS and studio images' {
        if ($SkipBuild) {
            Invoke-Compose -Arguments @('images')
            Write-RunLine 'Build skipped explicitly; startup will require existing images.'
        } else {
            $index = 'https://pypi.org/simple'
            if ($PackageIndex -eq 'Tsinghua') { $index = 'https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple' }
            Invoke-Compose -Arguments @('--progress', 'plain', 'build', '--build-arg', ('PIP_INDEX_URL=' + $index), 'tts')
            Invoke-Compose -Arguments @('--progress', 'plain', 'build', 'studio')
        }
    }
    Invoke-Stage 'Mono 24 kHz voice reference' {
        $wavPath = Join-Path $script:VoiceDirectory 'speaker.wav'
        $textPath = Join-Path $script:VoiceDirectory 'speaker.txt'
        if (-not [IO.File]::Exists($wavPath) -or $ForceReference) {
            if (-not $VoiceSourceFile) {
                if (-not $VoiceSourceDirectory) { $VoiceSourceDirectory = Join-Path $env:USERPROFILE 'Videos\Запись' }
                $candidates = @(Get-ChildItem -LiteralPath $VoiceSourceDirectory -File -Filter '*.wav' | Sort-Object Length -Descending)
                if ($candidates.Count -eq 0) { throw 'No WAV found. Specify -VoiceSourceFile with the recording path.' }
                $VoiceSourceFile = $candidates[0].FullName
            }
            $source = (Resolve-Path -LiteralPath $VoiceSourceFile).Path
            if (-not [IO.File]::Exists($source)) { throw 'VoiceSourceFile must be a file.' }
            if ([string]::Equals($source, $wavPath, [StringComparison]::OrdinalIgnoreCase)) { throw 'The source recording must differ from speaker.wav.' }
            $script:Report['reference_source'] = $source
            $script:Report['reference_start'] = $VoiceStart
            $script:Report['reference_seconds'] = $VoiceDuration
            Write-RunLine ('Selected source: ' + $source)
            $temporaryName = '.speaker-' + [Guid]::NewGuid().ToString('N') + '.wav'
            $temporaryPath = Join-Path $script:VoiceDirectory $temporaryName
            try {
                Invoke-Compose -Arguments @('run', '--rm', '--no-deps', '-T', '--entrypoint', 'ffmpeg',
                    '--volume', ($source + ':/source/reference:ro'),
                    '--volume', ($script:VoiceDirectory + ':/reference'), 'tts',
                    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', $VoiceStart,
                    '-i', '/source/reference', '-t', $VoiceDuration.ToString([Globalization.CultureInfo]::InvariantCulture),
                    '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '24000', '-af', 'highpass=f=80,loudnorm',
                    '-c:a', 'pcm_s16le', ('/reference/' + $temporaryName))
                Assert-ReferenceFormat -Probe (Read-ReferenceProbe -ContainerFile ('/reference/' + $temporaryName)) -ExpectedDuration $VoiceDuration
                if ([IO.File]::Exists($wavPath)) {
                    [IO.File]::Copy($wavPath, ($wavPath + '.' + $runId + '.bak'))
                }
                Move-Item -LiteralPath $temporaryPath -Destination $wavPath -Force
            } finally {
                if ([IO.File]::Exists($temporaryPath)) { [IO.File]::Delete($temporaryPath) }
            }
        } else {
            Write-RunLine 'Existing speaker.wav preserved.'
            Assert-ReferenceFormat -Probe (Read-ReferenceProbe -ContainerFile '/reference/speaker.wav') -ExpectedDuration $VoiceDuration
        }
        if (-not [IO.File]::Exists($textPath)) { [IO.File]::WriteAllBytes($textPath, [byte[]]@()) }
        if ([IO.File]::ReadAllText($textPath).Trim()) { $script:Report['transcript'] = 'PRESENT: accuracy still requires review' }
        Write-RunLine ('Reference ready: ' + $wavPath)
        Write-RunLine ('Enter the exact reference transcript in: ' + $textPath)
    }
    Invoke-Stage 'Container startup and health' {
        Invoke-Compose -Arguments @('up', '-d', '--no-build', '--wait', '--wait-timeout', '240', 'tts', 'studio')
        $tts = Invoke-RestMethod -Uri 'http://127.0.0.1:8004/health' -TimeoutSec 30
        if ($tts.cuda_available -ne $true) { throw 'TTS health returned cuda_available=false.' }
        $studio = Invoke-RestMethod -Uri 'http://127.0.0.1:8090/health' -TimeoutSec 30
        if ($studio.status -ne 'ok') { throw 'Studio health is not OK.' }
        $script:Report['tts_health'] = $tts
        $script:Report['studio_health'] = $studio
        Invoke-Compose -Arguments @('ps', 'tts', 'studio')
    }
    Invoke-Stage 'MCP and installed tools' {
        Invoke-Compose -Arguments @('exec', '-T', 'studio', 'node', '/opt/studio-scripts/smoke-demo.mjs', '--check-mcp')
        Invoke-Compose -Arguments @('exec', '-T', 'studio', '/opt/node_modules/.bin/playwright', '--version')
        Invoke-Compose -Arguments @('exec', '-T', 'studio', 'slidev', '--version')
        Invoke-Compose -Arguments @('exec', '-T', 'studio', 'v2', '--version')
    }
    Invoke-Stage 'NVENC initialization and real media integration' {
        [void](Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8004/v1/unload' -TimeoutSec 60)
        Invoke-Compose -Arguments @('exec', '-T', 'studio', 'flock', '-w', '300', '/gpu-lock/heavy.lock',
            'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi',
            '-i', 'color=c=black:s=1280x720:r=30', '-frames:v', '2', '-c:v', 'h264_nvenc', '-f', 'null', '-')
        Invoke-Compose -Arguments @('exec', '-T', 'studio', 'flock', '-w', '300', '/gpu-lock/heavy.lock',
            'node', '/opt/studio-tests/render-integration.mjs')
    }
    if ($RunDemo) {
        Invoke-Stage 'Narrated UI demo' {
            Invoke-Compose -Arguments @('exec', '-T', 'studio', 'node', '/opt/studio-scripts/smoke-demo.mjs')
            $script:Report['demo'] = 'RENDERED: inspect frames and listen before delivery'
        }
    }
    $script:Report['status'] = 'OK'
    Write-RunLine "`nOK: preparation and selected checks completed."
    Write-RunLine 'Visual review, reference transcript and cloned voice quality require separate review.'
    if (-not $RunDemo) { Write-RunLine 'Qwen weights and narrated demo were not run. Rerun with -SkipBuild -RunDemo after preparing the transcript.' }
    Write-RunLine 'Studio MCP: http://127.0.0.1:8090/mcp'
    Write-RunLine 'No .wslconfig changes or Windows account changes were made.'
} catch {
    $script:Report['status'] = 'FAIL'
    $script:Report['error'] = $_.Exception.Message
    $script:Checks.Add([ordered]@{ name = $script:CurrentStage; status = 'FAIL'; error = $_.Exception.Message })
    Write-RunLine ('FAIL: ' + $_.Exception.Message)
    if ($script:CurrentStage -eq 'Container startup and health') {
        try { Invoke-Compose -Arguments @('logs', '--no-color', '--tail', '80', 'tts', 'studio') } catch { Write-RunLine 'Could not collect container logs.' }
    }
    Save-RunReport
    exit 1
} finally { Set-Location -LiteralPath $previousLocation.Path }
Save-RunReport
