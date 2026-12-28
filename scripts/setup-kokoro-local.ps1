<#
.SYNOPSIS
  First-run local Kokoro-82M ONNX setup & 3-voice verification for PageMaster Studio.
  Strictly offline after downloading pinned Apache-2.0 official weights (or copying
  from -FromDir). Fails closed on any SHA-256 mismatch; never falls back to cloud or SAPI.
#>
param(
  [string]$TargetDir = (Join-Path $env:LOCALAPPDATA "PageMasterStudio\models\kokoro"),
  [string]$FromDir = "",
  [switch]$VerifyOnly
)

$ErrorActionPreference = "Stop"

$PINNED_MODEL_NAME = "kokoro-v1.0.int8.onnx"
$PINNED_MODEL_SHA = "6E742170D309016E5891A994E1CE1559C702A2CCD0075E67EF7157974F6406CB"
$PINNED_MODEL_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx"

$PINNED_VOICES_NAME = "voices-v1.0.bin"
$PINNED_VOICES_SHA = "BCA610B8308E8D99F32E6FE4197E7EC01679264EFED0CAC9140FE9C29F1FBF7D"
$PINNED_VOICES_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin"

$SCRIPT_DIR = Split-Path -Parent $MyInvocation.MyCommand.Path
$BUNDLED_RUNNER = Join-Path $SCRIPT_DIR "kokoro_synth.py"
if (-not (Test-Path $BUNDLED_RUNNER)) {
  $repoRunner = Join-Path (Split-Path -Parent $SCRIPT_DIR) "src-tauri\scripts\kokoro_synth.py"
  if (Test-Path $repoRunner) { $BUNDLED_RUNNER = $repoRunner }
}

function Assert-Sha256 {
  param([string]$FilePath, [string]$ExpectedSha, [string]$Label)
  if (-not (Test-Path $FilePath)) {
    throw "Missing $Label at $FilePath"
  }
  $actual = (Get-FileHash -Path $FilePath -Algorithm SHA256).Hash.ToUpperInvariant()
  if ($actual -ne $ExpectedSha.ToUpperInvariant()) {
    throw "SHA-256 mismatch for $Label ($FilePath). Expected $ExpectedSha, got $actual. Refusing unverified asset."
  }
  Write-Host "[OK] Verified $Label SHA-256 ($actual)"
}

function Find-Python3 {
  foreach ($candidate in @("py", "python")) {
    $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
    if ($cmd) {
      if ($candidate -eq "py") {
        $ver = & py -3 --version 2>&1
        if ($LASTEXITCODE -eq 0 -and $ver -match "Python 3\.(10|11|12|13)") {
          return @("py", "-3")
        }
      } else {
        $ver = & python --version 2>&1
        if ($LASTEXITCODE -eq 0 -and $ver -match "Python 3\.(10|11|12|13)") {
          return @("python")
        }
      }
    }
  }
  throw "Python 3.10-3.13 is required to initialize the local Kokoro venv (not found on PATH)."
}

if (-not (Test-Path $TargetDir)) {
  if ($VerifyOnly) {
    throw "Kokoro model directory does not exist: $TargetDir"
  }
  New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
}

$modelPath = Join-Path $TargetDir $PINNED_MODEL_NAME
$voicesPath = Join-Path $TargetDir $PINNED_VOICES_NAME
$venvDir = Join-Path $TargetDir "venv"
$venvPython = Join-Path $venvDir "Scripts\python.exe"
$installedRunner = Join-Path $TargetDir "kokoro_synth.py"

if (-not $VerifyOnly) {
  if (-not [string]::IsNullOrWhiteSpace($FromDir)) {
    Write-Host "Copying Kokoro assets from offline source: $FromDir"
    Copy-Item (Join-Path $FromDir $PINNED_MODEL_NAME) $modelPath -Force
    Copy-Item (Join-Path $FromDir $PINNED_VOICES_NAME) $voicesPath -Force
  } else {
    if (-not (Test-Path $modelPath)) {
      Write-Host "Downloading official Apache-2.0 $PINNED_MODEL_NAME (~88 MiB)..."
      Invoke-WebRequest -Uri $PINNED_MODEL_URL -OutFile $modelPath -UseBasicParsing
    }
    if (-not (Test-Path $voicesPath)) {
      Write-Host "Downloading official Apache-2.0 $PINNED_VOICES_NAME (~27 MiB)..."
      Invoke-WebRequest -Uri $PINNED_VOICES_URL -OutFile $voicesPath -UseBasicParsing
    }
  }

  try {
    Assert-Sha256 -FilePath $modelPath -ExpectedSha $PINNED_MODEL_SHA -Label $PINNED_MODEL_NAME
  } catch {
    if (Test-Path $modelPath) { Remove-Item -Force $modelPath }
    throw
  }
  try {
    Assert-Sha256 -FilePath $voicesPath -ExpectedSha $PINNED_VOICES_SHA -Label $PINNED_VOICES_NAME
  } catch {
    if (Test-Path $voicesPath) { Remove-Item -Force $voicesPath }
    throw
  }

  if (Test-Path $BUNDLED_RUNNER) {
    Copy-Item $BUNDLED_RUNNER $installedRunner -Force
  } else {
    throw "Missing kokoro_synth.py runner script."
  }

  if (-not (Test-Path $venvPython)) {
    $pyCmd = Find-Python3
    Write-Host "Creating Python virtual environment at $venvDir..."
    if ($pyCmd.Length -eq 2) {
      & $pyCmd[0] $pyCmd[1] -m venv $venvDir
    } else {
      & $pyCmd[0] -m venv $venvDir
    }
    if ($LASTEXITCODE -ne 0) { throw "Failed to create venv." }
  }

  Write-Host "Installing kokoro-onnx, onnxruntime, soundfile into venv..."
  & $venvPython -m pip install --upgrade pip
  if ($LASTEXITCODE -ne 0) { throw "Failed to upgrade pip." }
  & $venvPython -m pip install "kokoro-onnx>=0.4" "onnxruntime>=1.19" "soundfile>=0.12"
  if ($LASTEXITCODE -ne 0) { throw "Failed to install Kokoro Python packages." }
} else {
  Assert-Sha256 -FilePath $modelPath -ExpectedSha $PINNED_MODEL_SHA -Label $PINNED_MODEL_NAME
  Assert-Sha256 -FilePath $voicesPath -ExpectedSha $PINNED_VOICES_SHA -Label $PINNED_VOICES_NAME
  if (-not (Test-Path $venvPython)) { throw "Missing Kokoro venv python: $venvPython" }
  if (-not (Test-Path $installedRunner)) {
    if (Test-Path $BUNDLED_RUNNER) {
      $installedRunner = $BUNDLED_RUNNER
    } else {
      throw "Missing kokoro_synth.py runner."
    }
  }
}

# Run real 3-voice smoke synthesis check (Heart, Sarah, Michael)
$smokeDir = Join-Path ([System.IO.Path]::GetTempPath()) ("pagemaster-kokoro-verify-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $smokeDir | Out-Null
$results = @()
try {
  $testText = "The warm lantern shines beside the quiet garden gate."
  $textFile = Join-Path $smokeDir "sample.txt"
  [System.IO.File]::WriteAllText($textFile, $testText, [System.Text.UTF8Encoding]::new($false))
  foreach ($voice in @("af_heart", "af_sarah", "am_michael")) {
    $outWav = Join-Path $smokeDir "$voice.wav"
    $env:PAGEMASTER_KOKORO_MODEL = $modelPath
    $env:PAGEMASTER_KOKORO_VOICES = $voicesPath
    $env:PAGEMASTER_TTS_VOICE = $voice
    $env:PAGEMASTER_TTS_SPEED = "1.0"
    $env:PAGEMASTER_TTS_TEXT_FILE = $textFile
    $env:PAGEMASTER_TTS_OUT_FILE = $outWav
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    & $venvPython -P -B $installedRunner
    $code = $LASTEXITCODE
    $sw.Stop()
    if ($code -ne 0 -or -not (Test-Path $outWav)) {
      throw "Voice smoke synthesis failed for $voice (exit $code)"
    }
    $bytes = [System.IO.File]::ReadAllBytes($outWav)
    if ($bytes.Length -lt 44 -or [System.Text.Encoding]::ASCII.GetString($bytes, 0, 4) -ne "RIFF" -or [System.Text.Encoding]::ASCII.GetString($bytes, 8, 4) -ne "WAVE") {
      throw "Invalid WAV header produced for $voice"
    }
    $wavSha = (Get-FileHash -Path $outWav -Algorithm SHA256).Hash.ToUpperInvariant()
    Write-Host "[PASS] $voice -> $($bytes.Length) B WAV in $([math]::Round($sw.Elapsed.TotalSeconds, 2))s (SHA-256 $wavSha)"
    $results += @{
      voice = "kokoro:$voice"
      bytes = $bytes.Length
      elapsed_s = [math]::Round($sw.Elapsed.TotalSeconds, 2)
      sha256 = $wavSha
    }
  }
} finally {
  Remove-Item Env:\PAGEMASTER_KOKORO_MODEL -ErrorAction SilentlyContinue
  Remove-Item Env:\PAGEMASTER_KOKORO_VOICES -ErrorAction SilentlyContinue
  Remove-Item Env:\PAGEMASTER_TTS_VOICE -ErrorAction SilentlyContinue
  Remove-Item Env:\PAGEMASTER_TTS_SPEED -ErrorAction SilentlyContinue
  Remove-Item Env:\PAGEMASTER_TTS_TEXT_FILE -ErrorAction SilentlyContinue
  Remove-Item Env:\PAGEMASTER_TTS_OUT_FILE -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $smokeDir -ErrorAction SilentlyContinue
}

$receipt = @{
  verified_at = (Get-Date).ToUniversalTime().ToString("o")
  target_dir = $TargetDir
  model_sha256 = $PINNED_MODEL_SHA
  voices_sha256 = $PINNED_VOICES_SHA
  voices = $results
} | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText((Join-Path $TargetDir "verify-receipt.json"), $receipt + "`n", [System.Text.UTF8Encoding]::new($false))
Write-Host ""
Write-Host "[PASS] Local Kokoro-82M setup and 3-voice verification complete at $TargetDir"
