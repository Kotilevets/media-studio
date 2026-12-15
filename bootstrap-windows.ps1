#Requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('PyPI', 'Tsinghua')][string]$PackageIndex,
    [string]$VoiceSourceFile = '',
    [string]$VoiceSourceDirectory = '',
    [string]$VoiceStart = '00:00:00',
    [ValidateRange(1, 30)][double]$VoiceDuration = 15,
    [switch]$SkipBuild,
    [switch]$ForceReference,
    [switch]$RunDemo,
    [ValidateSet('auto', 'cpu', 'nvidia')][string]$Accelerator,
    [switch]$Check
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
    if ($ExpectedDuration -gt 0 -and [Math]::Abs($duration - $ExpectedDuration) -gt 0.25) {
        throw "Reference duration $duration differs from the requested $ExpectedDuration seconds. Check source/start time."
    }
}

function Write-RunLine {
    param([string]$Line)
    Write-Host $Line
    if (-not $Check) { Add-Content -LiteralPath $script:LogPath -Value $Line -Encoding UTF8 }
}

function Invoke-Docker {
    param([Parameter(Mandatory)][string[]]$Arguments, [switch]$Capture)
    Write-RunLine ('docker ' + ($Arguments -join ' '))
    $previousPreference = $ErrorActionPreference
    # Windows PowerShell 5.1 wraps native stderr as ErrorRecord objects; build
    # progress on stderr must not abort the pipeline before its exit code exists.
    $ErrorActionPreference = 'Continue'
    try {
        if ($Capture) {
            # Keep Docker's progress/warnings on stderr out of ffprobe JSON.
            $lines = & $script:DockerExe @Arguments
        } else {
            & $script:DockerExe @Arguments 2>&1 | ForEach-Object { Write-RunLine $_.ToString() }
        }
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $previousPreference }
    if ($code -ne 0) { throw "Docker exited with code $code." }
    if ($Capture) { return ($lines -join "`n") }
}

function Invoke-Compose {
    param([Parameter(Mandatory)][string[]]$Arguments, [switch]$Capture)
    Invoke-Docker -Arguments (@('compose') + $script:ComposeFiles + $Arguments) -Capture:$Capture
}

function Get-StudioAccelerator {
    param([string]$Requested)
    $launcher = Get-Command py.exe -CommandType Application -ErrorAction SilentlyContinue
    $arguments = @()
    if ($launcher) { $arguments += '-3' }
    else { $launcher = Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue }
    if (-not $launcher) { throw 'Install Python 3 and reopen PowerShell to run the hardware check.' }
    $arguments += @('scripts/hardware.py', '--json')
    if ($Requested) { $arguments += @('--accelerator', $Requested.ToLowerInvariant()) }
    # hardware.py reads STUDIO_ACCELERATOR from the shell or .env, probes
    # Docker and returns JSON on stdout. Its diagnostics go to stderr.
    $output = & $launcher.Source @arguments
    if ($LASTEXITCODE -ne 0) {
        throw 'Hardware selection failed. Check the Python and Docker diagnostics above.'
    }
    $mode = ($output -join "`n") | ConvertFrom-Json
    if ($mode.backend -notin @('cpu', 'nvidia') -or $mode.requested -notin @('cpu', 'nvidia', 'auto')) {
        throw 'Invalid result from scripts/hardware.py.'
    }
    return $mode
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
if ($ForceReference -and -not ($VoiceSourceFile -or $VoiceSourceDirectory)) {
    throw '-ForceReference needs -VoiceSourceFile or -VoiceSourceDirectory.'
}
$script:ProjectRoot = $PSScriptRoot
$script:VoiceDirectory = Join-Path $script:ProjectRoot 'workspace\brand\voice'
$runDirectory = Join-Path $script:ProjectRoot '.local-run'
if (-not $Check) { [void][IO.Directory]::CreateDirectory($runDirectory) }
$runId = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 6)
$script:LogPath = Join-Path $runDirectory ($runId + '.log')
$script:ReportPath = Join-Path $runDirectory 'latest-report.json'
$script:Checks = New-Object 'Collections.Generic.List[object]'
$script:CurrentStage = 'initialization'
$script:Report = [ordered]@{
    status = 'RUNNING'; started_utc = [DateTime]::UtcNow.ToString('o')
    project_directory = $script:ProjectRoot; mode = 'Windows Docker Desktop, Linux containers'
    log_path = $script:LogPath; wslconfig_modified = $false
    package_index = $(if ($PackageIndex) { $PackageIndex } else { 'Compose configuration' })
    voice_quality_review = 'PENDING: listen to the selected fragment'
    transcript = 'PENDING: enter the exact words in speaker.txt'
    demo = 'NOT RUN'; checks = @()
}
$previousLocation = Get-Location
$previousGpuTts = $env:STUDIO_GPU_TTS_DEVICE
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
    Invoke-Stage 'Local configuration' {
        if ($Check) { return }
        $envPath = Join-Path $script:ProjectRoot '.env'
        if (-not [IO.File]::Exists($envPath)) { [IO.File]::Copy((Join-Path $script:ProjectRoot '.env.example'), $envPath) }
        Set-StudioToken -EnvPath $envPath
        foreach ($directory in @('workspace\brand\voice', 'workspace\videos', 'workspace\auth',
            'workspace\decks\slidev', 'empty-project')) {
            [void][IO.Directory]::CreateDirectory((Join-Path $script:ProjectRoot $directory))
        }
    }
    Invoke-Stage 'Hardware selection' {
        $script:Hardware = Get-StudioAccelerator -Requested $Accelerator
        $script:ComposeFiles = @('-f', 'docker-compose.yml')
        if ($script:Hardware.backend -eq 'nvidia') {
            $script:ComposeFiles += @('-f', 'docker-compose.gpu.yml')
            $env:STUDIO_GPU_TTS_DEVICE = if ($script:Hardware.requested -eq 'nvidia') { 'cuda' } else { 'auto' }
        }
        Write-RunLine ('Selected accelerator: ' + $script:Hardware.backend)
        $script:Report['accelerator'] = $script:Hardware.backend
        Invoke-Compose -Arguments @('config', '--quiet')
    }
    if ($Check) {
        Write-RunLine 'OK: Docker and the selected Compose configuration are available. No services started.'
        return
    }
    Invoke-Stage 'TTS and studio images' {
        if ($SkipBuild) {
            Invoke-Compose -Arguments @('images')
            Write-RunLine 'Build skipped explicitly; startup will require existing images.'
        } else {
            $build = @('--progress', 'plain', 'build')
            if ($PackageIndex) {
                $index = 'https://pypi.org/simple'
                if ($PackageIndex -eq 'Tsinghua') { $index = 'https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple' }
                $build += @('--build-arg', ('PIP_INDEX_URL=' + $index))
            }
            Invoke-Compose -Arguments ($build + @('tts'))
            Invoke-Compose -Arguments @('--progress', 'plain', 'build', 'studio')
        }
    }
    Invoke-Stage 'Mono 24 kHz voice reference' {
        $wavPath = Join-Path $script:VoiceDirectory 'speaker.wav'
        $textPath = Join-Path $script:VoiceDirectory 'speaker.txt'
        if (-not [IO.File]::Exists($wavPath) -or $ForceReference) {
            if (-not ($VoiceSourceFile -or $VoiceSourceDirectory)) {
                if ($RunDemo) { throw '-RunDemo requires speaker.wav or a reference supplied with -VoiceSourceFile.' }
                $script:Report['voice_quality_review'] = 'NO REFERENCE'
                $script:Report['transcript'] = 'NO REFERENCE'
                Write-RunLine 'Starting without narration. Supply -VoiceSourceFile to enable local speech synthesis.'
                return
            }
            if (-not $VoiceSourceFile) {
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
            Assert-ReferenceFormat -Probe (Read-ReferenceProbe -ContainerFile '/reference/speaker.wav')
        }
        if (-not [IO.File]::Exists($textPath)) { [IO.File]::WriteAllBytes($textPath, [byte[]]@()) }
        if ([IO.File]::ReadAllText($textPath).Trim()) { $script:Report['transcript'] = 'PRESENT: accuracy still requires review' }
        Write-RunLine ('Reference ready: ' + $wavPath)
        Write-RunLine ('Enter the exact reference transcript in: ' + $textPath)
    }
    Invoke-Stage 'Container startup and health' {
        Invoke-Compose -Arguments @('up', '-d', '--no-build', '--force-recreate', '--wait', '--wait-timeout', '300', 'tts', 'studio')
        $tts = Invoke-RestMethod -Uri 'http://127.0.0.1:8004/health' -TimeoutSec 30
        if ($tts.device -notin @('cpu', 'cuda') -or
            ($script:Hardware.backend -eq 'cpu' -and $tts.device -ne 'cpu') -or
            ($script:Hardware.requested -eq 'nvidia' -and $tts.device -ne 'cuda')) {
            throw "Unexpected speech device '$($tts.device)'. Check the hardware settings and rebuild the images."
        }
        Write-RunLine ('Speech device: ' + $tts.device)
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
    Invoke-Stage 'H.264 encoder and real media integration' {
        [void](Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8004/v1/unload' -TimeoutSec 60)
        Invoke-Compose -Arguments @('exec', '-T', 'studio', 'flock', '-w', '300', '/gpu-lock/heavy.lock',
            'node', '--input-type=module', '-e',
            "import {chooseEncoder} from '/opt/studio-helpers/video-composer.mjs'; console.log(await chooseEncoder())")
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
    if (-not $Check) { Save-RunReport }
    exit 1
} finally {
    $env:STUDIO_GPU_TTS_DEVICE = $previousGpuTts
    Set-Location -LiteralPath $previousLocation.Path
}
Save-RunReport
