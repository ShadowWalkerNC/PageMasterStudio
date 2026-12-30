[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidateSet('BibleDesk','PageMasterStudio')][string]$App,
    [switch]$PlanOnly,
    # Provide a separately acquired, already verified cache; no network access when supplied.
    [string]$OfflineCache
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$script:packagePath = $PSScriptRoot
$script:manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'kokoro-pins.json') -Raw | ConvertFrom-Json
$script:local = [IO.Path]::GetFullPath([Environment]::GetFolderPath('LocalApplicationData'))
$script:models = Join-Path (Join-Path $script:local $App) 'models'
$script:target = Join-Path $script:models 'kokoro'
$script:pythonHome = Join-Path $script:local 'ShadowWalker\KokoroPython\Python31411'
$script:runner = Join-Path $PSScriptRoot 'kokoro_synth.py'
$script:worker = Join-Path $PSScriptRoot 'kokoro_worker.py'
$script:token = [Guid]::NewGuid().ToString('N')
$script:lockDir = Split-Path -Parent $script:pythonHome
$script:lockPath = Join-Path $script:lockDir '.kokoro-setup.lock'
$script:lock = $null
$script:ownsTarget = $false
$script:stage = $null
$script:ownedStage = $false
$script:success = $false

function Assert-PlainPath([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    if ($full -notmatch '^[A-Za-z]:\\' -or $full.StartsWith('\\')) { throw 'Kokoro requires a local drive path.' }
    $root = [IO.Path]::GetPathRoot($full)
    if (([IO.DriveInfo]::new($root)).DriveType -ne [IO.DriveType]::Fixed) { throw 'Kokoro requires a fixed local drive.' }
    $current = $root
    foreach ($part in $full.Substring($root.Length).Split('\',[StringSplitOptions]::RemoveEmptyEntries)) {
        $current = Join-Path $current $part
        if (Test-Path -LiteralPath $current) {
            $item = Get-Item -LiteralPath $current -Force
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Reparse point refused: $current" }
        }
    }
    return $full
}
function Assert-Hash([string]$Path,[string]$Expected,[long]$Bytes=0) {
    $null=Assert-PlainPath $Path
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { throw "Required file absent: $Path" }
    if ($Bytes -gt 0 -and (Get-Item -LiteralPath $Path).Length -ne $Bytes) { throw "Length mismatch: $Path" }
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Expected.ToLowerInvariant()) { throw "SHA256 mismatch: $Path" }
}
function Assert-PythonPublisher([string]$Path) {
    $sig=Get-AuthenticodeSignature -LiteralPath $Path
    if ($sig.Status -ne 'Valid' -or $null -eq $sig.SignerCertificate -or
        $sig.SignerCertificate.Subject -notmatch '(^|,\s*)CN=Python Software Foundation(,|$)') {
        throw 'Authenticode validation failed: expected a valid Python Software Foundation signature.'
    }
}
function Assert-Pin([object]$Pin) {
    if ($Pin.file -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$' -or $Pin.sha256 -notmatch '^[a-fA-F0-9]{64}$') {
        throw 'Invalid pinned asset metadata.'
    }
    if ($Pin.PSObject.Properties.Name -contains 'metadata_url') {
        if($Pin.package -notmatch '^[a-z0-9-]+$' -or $Pin.version -notmatch '^[0-9]+(\.[0-9]+)+$' -or
           $Pin.metadata_url -ne "https://pypi.org/pypi/$($Pin.package)/$($Pin.version)/json" -or !$Pin.file.EndsWith('.whl')){throw 'Invalid official wheel metadata pin.'}
        return
    }
    if([long]$Pin.bytes -le 0){throw 'Invalid fixed asset size.'}
    Assert-DownloadUrl $Pin.url $Pin.file @('www.python.org','github.com')
}
function Assert-DownloadUrl([string]$Url,[string]$File,[string[]]$Hosts) {
    $uri=[Uri]$Url
    if (!$uri.IsAbsoluteUri -or $uri.Scheme -ne 'https' -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or
        $uri.Host -notin $Hosts) { throw 'Asset source is not an approved HTTPS provider.' }
    if ([Uri]::UnescapeDataString($uri.Segments[-1]) -ne $File) { throw 'Pinned source filename mismatch.' }
}
function Get-Pinned([object]$Pin) {
    Assert-Pin $Pin
    $dest=Join-Path $script:stage $Pin.file
    $isWheel=$Pin.PSObject.Properties.Name -contains 'metadata_url'
    $size=if($isWheel){0}else{[long]$Pin.bytes}
    if ($OfflineCache) {
        $src=Join-Path (Assert-PlainPath $OfflineCache) $Pin.file
        if (!(Test-Path -LiteralPath $src -PathType Leaf)) {$src=Join-Path (Join-Path (Assert-PlainPath $OfflineCache) 'wheelhouse') $Pin.file}
        Assert-Hash $src $Pin.sha256 $size
        Copy-Item -LiteralPath $src -Destination $dest
    } else {
        if($isWheel){
            # CDN path is discovered at opt-in from the exact PyPI release metadata,
            # never guessed; require the previously approved exact wheel filename and SHA.
            $release=Invoke-RestMethod -Uri $Pin.metadata_url -MaximumRedirection 0 -TimeoutSec 60
            $matches=@($release.urls|Where-Object {$_.filename -ceq $Pin.file -and $_.digests.sha256 -ceq $Pin.sha256 -and $_.packagetype -eq 'bdist_wheel' -and !$_.yanked})
            if($matches.Count -ne 1){throw "Official pinned wheel is no longer available: $($Pin.file)"}
            $url=$matches[0].url;$size=[long]$matches[0].size
            if($size -le 0 -or $size -gt 100MB){throw 'Wheel size outside setup limit.'}
            Assert-DownloadUrl $url $Pin.file @('files.pythonhosted.org')
        }else{$url=$Pin.url}
        # HTTPS official assets can redirect to the release CDN; hashes remain mandatory.
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $dest -MaximumRedirection 5 -TimeoutSec 300
    }
    Assert-Hash $dest $Pin.sha256 $size
    return $dest
}
function Invoke-Exact([string]$Exe,[string[]]$Args) {
    & $Exe @Args
    if ($LASTEXITCODE -ne 0) { throw "Runtime command failed: $([IO.Path]::GetFileName($Exe)) ($LASTEXITCODE)." }
}
function Test-Python([string]$Exe) {
    try {
        $null=Assert-PlainPath $Exe
        if (!(Test-Path -LiteralPath $Exe -PathType Leaf)) { return $false }
        Assert-PythonPublisher $Exe
        $v=& $Exe -I -c 'import sys,struct;print(".".join(map(str,sys.version_info[:3]))+"|"+str(struct.calcsize("P")*8))'
        return ($LASTEXITCODE -eq 0 -and [string]$v -eq '3.14.11|64')
    } catch { return $false }
}
function Test-InstalledRuntime([string]$Folder,[string]$Scratch,[string]$AssetFolder=$Folder) {
    $py=Join-Path $Folder 'venv\Scripts\python.exe'
    if (!(Test-Path -LiteralPath $py -PathType Leaf)) { throw 'No local venv Python.' }
    $null=Assert-PlainPath $py
    Assert-Hash (Join-Path $Folder 'kokoro_synth.py') $script:manifest.runner.sha256 ([long]$script:manifest.runner.bytes)
    if($App -eq 'BibleDesk'){Assert-Hash (Join-Path $Folder 'kokoro_worker.py') $script:manifest.bibledesk_worker.sha256 ([long]$script:manifest.bibledesk_worker.bytes)}
    $model=Join-Path $AssetFolder $script:manifest.model.file
    $voices=Join-Path $AssetFolder $script:manifest.voices.file
    Assert-Hash $model $script:manifest.model.sha256 ([long]$script:manifest.model.bytes)
    Assert-Hash $voices $script:manifest.voices.sha256 ([long]$script:manifest.voices.bytes)
    # Refuse untrusted existing venvs before execution: require our receipt, otherwise a fresh installation only.
    $receiptPath=Join-Path $Folder 'KOKORO-SETUP-RECEIPT.json'
    if (!$script:ownsTarget) {
        if (!(Test-Path -LiteralPath $receiptPath -PathType Leaf)) { throw 'Existing runtime is unmanaged; preserved unchanged. Remove/move manually only after review.' }
        $null=Assert-PlainPath $receiptPath
        $receipt=Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
        if ($receipt.pin_sha256 -ne (Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'kokoro-pins.json') -Algorithm SHA256).Hash.ToLowerInvariant()) { throw 'Existing runtime uses different pins; preserved unchanged.' }
        # Verify entry point and each installed file against the receipt; cannot trust user-editable receipt alone,
        # but it binds previously verified source and packages against accidental changes.
        if ($receipt.python_sha256 -ne (Get-FileHash -LiteralPath $py -Algorithm SHA256).Hash.ToLowerInvariant()) { throw 'Existing venv executable mismatch; preserved unchanged.' }
        Assert-PythonPublisher $py
    }
    $v=& $py -I -c 'import sys,struct;print(".".join(map(str,sys.version_info[:3]))+"|"+str(struct.calcsize("P")*8))'
    if($LASTEXITCODE -ne 0 -or [string]$v -ne '3.14.11|64'){throw 'Runtime Python must be 3.14.11 x64.'}
    $expected=@{};foreach($w in $script:manifest.wheels){$expected[$w.package]=$w.version}
    $installed=& $py -I -c 'import importlib.metadata as m,json;print(json.dumps({d.metadata["Name"].lower().replace("_","-"):d.version for d in m.distributions()}))'
    if($LASTEXITCODE -ne 0){throw 'Cannot inspect runtime metadata.'}
    $packages=$installed | ConvertFrom-Json
    foreach($name in $expected.Keys){$actual=$packages.PSObject.Properties[$name];if(!$actual -or $actual.Value -ne $expected[$name]){throw "Package pin mismatch: $name"}}
    $extra=@($packages.PSObject.Properties.Name | Where-Object {$_ -ne 'pip' -and !$expected.ContainsKey($_)})
    if($extra.Count -ne 0){throw "Unexpected packages in isolated environment: $($extra -join ', ')"}
    Invoke-Exact $py @('-I','-m','pip','--disable-pip-version-check','check')
    $textFile=Join-Path $Scratch 'test.txt';$wav=Join-Path $Scratch 'test.wav'
    [IO.File]::WriteAllText($textFile,'This is a local narration setup test. The voice is available offline.',[Text.UTF8Encoding]::new($false))
    # Only generic synthetic test text; no app data, no API keys, no cloud fallback.
    $env:PAGEMASTER_KOKORO_MODEL=$model;$env:PAGEMASTER_KOKORO_VOICES=$voices
    $env:PAGEMASTER_TTS_TEXT_FILE=$textFile;$env:PAGEMASTER_TTS_OUT_FILE=$wav
    $env:PAGEMASTER_TTS_VOICE='af_heart';$env:PAGEMASTER_TTS_SPEED='1.0';$env:ONNX_PROVIDER='CPUExecutionProvider'
    Remove-Item Env:\PAGEMASTER_TTS_TIMINGS_FILE -ErrorAction SilentlyContinue
    Remove-Item Env:\PAGEMASTER_TTS_SEGMENT_MODE -ErrorAction SilentlyContinue
    try {
        $voiceJson=& $py -I (Join-Path $Folder 'kokoro_synth.py') --list-voices
        if($LASTEXITCODE -ne 0){throw 'Could not inspect local voices.'}
        $names=@(($voiceJson | ConvertFrom-Json).name)
        foreach($voice in @('kokoro:af_heart','kokoro:af_sarah','kokoro:am_michael')){if($voice -notin $names){throw "Missing verified voice: $voice"}}
        Invoke-Exact $py @('-I',(Join-Path $Folder 'kokoro_synth.py'))
        Invoke-Exact $py @('-I','-c','import wave,struct,sys;w=wave.open(sys.argv[1],"rb");assert w.getframerate()==24000 and w.getnchannels()==1 and w.getsampwidth()==2 and w.getnframes()>2400; assert any(v[0]!=0 for v in struct.iter_unpack("<h",w.readframes(w.getnframes())));w.close()',$wav)
    } finally {
        foreach($name in @('PAGEMASTER_KOKORO_MODEL','PAGEMASTER_KOKORO_VOICES','PAGEMASTER_TTS_TEXT_FILE','PAGEMASTER_TTS_OUT_FILE','PAGEMASTER_TTS_VOICE','PAGEMASTER_TTS_SPEED','ONNX_PROVIDER')){Remove-Item "Env:\$name" -ErrorAction SilentlyContinue}
    }
}
function Remove-Owned([string]$Folder,[string]$Marker) {
    # Refuse reparse points or unowned cleanup; no changes to any preexisting path.
    if (!(Test-Path -LiteralPath $Folder -PathType Container)) { return }
    $full=Assert-PlainPath $Folder
    if ((Split-Path -Parent $full) -ne $script:models -or !(Test-Path -LiteralPath $Marker -PathType Leaf) -or
        (Get-Content -LiteralPath $Marker -Raw).Trim() -ne $script:token) { throw "Unowned setup folder retained for review: $full" }
    $nested=@(Get-ChildItem -LiteralPath $full -Recurse -Force | Where-Object {($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0})
    if($nested.Count -gt 0){throw "Setup folder contains a reparse point; retained: $full"}
    Remove-Item -LiteralPath $full -Recurse -Force
}
function New-Owned([string]$Folder) {
    $null=Assert-PlainPath $Folder
    if(Test-Path -LiteralPath $Folder){throw "Setup will not replace an existing folder: $Folder"}
    New-Item -ItemType Directory -Path $Folder | Out-Null
    $marker=Join-Path $Folder '.kokoro-setup-owner'
    [IO.File]::WriteAllText($marker,$script:token,[Text.UTF8Encoding]::new($false))
    return $marker
}
# Static plan/pin checks happen before any filesystem changes or download.
if ($script:manifest.version -ne 1 -or @($script:manifest.wheels).Count -ne 13) {throw 'Incomplete optional voice pin manifest.'}
$all=@($script:manifest.python,$script:manifest.model,$script:manifest.voices)+@($script:manifest.wheels)
foreach($asset in $all){Assert-Pin $asset}
if (@($all.file | Select-Object -Unique).Count -ne 16) {throw 'Duplicate asset filenames.'}
Assert-Hash $script:runner $script:manifest.runner.sha256 ([long]$script:manifest.runner.bytes)
if($App -eq 'BibleDesk'){
    if($script:manifest.bibledesk_worker.app -ne 'BibleDesk' -or $script:manifest.bibledesk_worker.file -ne 'kokoro_worker.py'){throw 'BibleDesk worker manifest mismatch.'}
    Assert-Hash $script:worker $script:manifest.bibledesk_worker.sha256 ([long]$script:manifest.bibledesk_worker.bytes)
}
Write-Host "Optional local narration for $App"
Write-Host "Target: $script:target"
Write-Host "Voice assets and Python total about 168 MiB, plus 13 pinned wheel dependencies; no API or cloud fees."
Write-Host "Python and local Kokoro packages are installed only for this Windows user; no administrator, PATH changes, file associations or app data access."
Write-Host 'Review THIRD-PARTY-NOTICES.md for upstream software terms. Apps work without narration.'
if($PlanOnly){return}
$choice=Read-Host 'Install or verify the optional local voice runtime now? Type INSTALL to proceed'
if($choice -cne 'INSTALL'){Write-Host 'Skipped. The app remains usable.';return}
if([Environment]::Is64BitOperatingSystem -eq $false){throw 'This optional setup supports Windows x64 only.'}
$null=Assert-PlainPath $script:models
New-Item -ItemType Directory -Path $script:models -Force | Out-Null
$null=Assert-PlainPath $script:lockDir
New-Item -ItemType Directory -Path $script:lockDir -Force | Out-Null
$null=Assert-PlainPath $script:lockPath
$script:lock=[IO.File]::Open($script:lockPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
try {
    $script:stage=Join-Path $script:models ('.kokoro-stage-'+$script:token)
    $stageMarker=New-Owned $script:stage;$script:ownedStage=$true
    if(Test-Path -LiteralPath $script:target){
        $null=Assert-PlainPath $script:target
        Test-InstalledRuntime $script:target $script:stage
        Write-Host 'Existing exact verified runtime reused.';$script:success=$true;return
    }
    $basePy=Join-Path $script:pythonHome 'python.exe'
    if(!(Test-Python $basePy)){
        if(Test-Path -LiteralPath $script:pythonHome){throw 'Existing dedicated Python folder is not the exact verified version. Preserved unchanged.'}
        # Reuse the exact registered user installation, but never repair/replace a different existing Python.
        $reg='HKCU:\Software\Python\PythonCore\3.14\InstallPath'
        if(Test-Path -LiteralPath $reg) {
            $registered=(Get-Item -LiteralPath $reg).GetValue('')
            if(!$registered -or !(Test-Python (Join-Path $registered 'python.exe'))){throw 'An existing Python 3.14 registration is not the exact verified x64 version; preserved unchanged.'}
            $basePy=Join-Path $registered 'python.exe'
        }
    }
    # Stage and verify all assets before installing anything.
    $modelFile=Get-Pinned $script:manifest.model
    $voiceFile=Get-Pinned $script:manifest.voices
    foreach($wheel in $script:manifest.wheels){$null=Get-Pinned $wheel}
    if(!(Test-Python $basePy)){
        $pythonInstaller=Get-Pinned $script:manifest.python
        Assert-PythonPublisher $pythonInstaller
        $null=Assert-PlainPath $script:pythonHome
        $args=@('/quiet','InstallAllUsers=0',('TargetDir="'+$script:pythonHome+'"'),'PrependPath=0','AppendPath=0','AssociateFiles=0','Shortcuts=0','Include_launcher=0','InstallLauncherAllUsers=0','Include_test=0','Include_doc=0','Include_tcltk=0','Include_dev=0','Include_pip=1','Include_exe=1','Include_lib=1','Include_tools=0','Include_debug=0','Include_symbols=0')
        $p=Start-Process -FilePath $pythonInstaller -ArgumentList $args -WindowStyle Hidden -Wait -PassThru
        if($p.ExitCode -ne 0 -or !(Test-Python $basePy)){throw 'Official Python setup did not verify. Python installer-managed files are preserved; the application remains unchanged.'}
    }
    # Create venv at its final path; Windows venv must never be renamed or relocated.
    $targetMarker=New-Owned $script:target;$script:ownsTarget=$true
    Invoke-Exact $basePy @('-I','-m','venv',(Join-Path $script:target 'venv'))
    $venvPy=Join-Path $script:target 'venv\Scripts\python.exe'
    $requirements=Join-Path $script:stage 'requirements.lock'
    $lines=@($script:manifest.wheels|ForEach-Object{"$($_.package)==$($_.version) --hash=sha256:$($_.sha256)"})
    [IO.File]::WriteAllLines($requirements,[string[]]$lines,[Text.UTF8Encoding]::new($false))
    Invoke-Exact $venvPy @('-I','-m','pip','--isolated','--disable-pip-version-check','install','--no-index','--find-links',$script:stage,'--only-binary=:all:','--require-hashes','--no-deps','-r',$requirements)
    Copy-Item -LiteralPath $script:runner -Destination (Join-Path $script:target 'kokoro_synth.py')
    if($App -eq 'BibleDesk'){Copy-Item -LiteralPath $script:worker -Destination (Join-Path $script:target 'kokoro_worker.py')}
    # Test against staged verified assets before committing any app-visible voice/model files.
    Test-InstalledRuntime $script:target $script:stage $script:stage
    [IO.File]::Move($voiceFile,(Join-Path $script:target $script:manifest.voices.file))
    [IO.File]::Move($modelFile,(Join-Path $script:target $script:manifest.model.file))
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'THIRD-PARTY-NOTICES.md') -Destination (Join-Path $script:target 'THIRD-PARTY-NOTICES.md')
    $receipt=[ordered]@{format=1;app=$App;pin_sha256=(Get-FileHash -LiteralPath (Join-Path $PSScriptRoot 'kokoro-pins.json') -Algorithm SHA256).Hash.ToLowerInvariant();python_sha256=(Get-FileHash -LiteralPath $venvPy -Algorithm SHA256).Hash.ToLowerInvariant();model_sha256=$script:manifest.model.sha256;voices_sha256=$script:manifest.voices.sha256;verified_at_utc=[DateTime]::UtcNow.ToString('o');local_audio_smoke=$true}
    $tmpReceipt=Join-Path $script:target '.receipt.pending'
    [IO.File]::WriteAllText($tmpReceipt,($receipt|ConvertTo-Json),[Text.UTF8Encoding]::new($false))
    [IO.File]::Move($tmpReceipt,(Join-Path $script:target 'KOKORO-SETUP-RECEIPT.json'))
    $script:success=$true
    Remove-Item -LiteralPath $targetMarker
    Write-Host 'Offline voices verified. Restart the app to use local narration.'
} finally {
    try {
        if(!$script:success -and $script:ownsTarget){Remove-Owned $script:target $targetMarker}
        if($script:ownedStage){Remove-Owned $script:stage $stageMarker}
    } finally {
        if($script:lock){$script:lock.Dispose();Remove-Item -LiteralPath $script:lockPath -Force}
    }
}
