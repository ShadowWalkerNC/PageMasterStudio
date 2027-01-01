param([Parameter(Mandatory=$true)][string]$Payload,
      [Parameter(Mandatory=$true)][string]$Lock,
      [Parameter(Mandatory=$true)][string]$ExpectedLockSha256,
      [Parameter(Mandatory=$true)][string]$Icon,
      [Parameter(Mandatory=$true)][string]$Compiler)
$ErrorActionPreference='Stop'
function Digest($p){ (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant() }
function Plain($p){
  $x=Get-Item -LiteralPath $p -Force
  $at=$x
  while($null -ne $at){
    if($at.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Reparse path denied'}
    if($at.PSIsContainer){$at=$at.Parent}else{$at=$at.Directory}
  }
  if($x.FullName -notmatch '^[A-Za-z]:\\'){throw 'Local drive path required'}
  $x
}
if((Digest $Lock) -ne $ExpectedLockSha256.ToLowerInvariant()){throw 'Independent lock digest mismatch'}
$m=Get-Content -Raw -LiteralPath $Lock|ConvertFrom-Json
if($m.version -ne '0.1.3' -or $m.status -ne 'unsigned 0.1.3 exact Windows payload, fresh install only'){throw 'Wrong candidate'}
if((Digest (Join-Path $PSScriptRoot 'PageMasterStudio.nsi')) -ne $m.recipeSha256){throw 'Recipe mismatch'}
if((Digest (Plain $Icon).FullName) -ne $m.iconSha256){throw 'Icon mismatch'}
if((Digest (Plain $Compiler).FullName) -ne $m.compilerSha256){throw 'Compiler mismatch'}
$r=(Plain $Payload).FullName
$all=@(Get-ChildItem -LiteralPath $r -Recurse -Force)
foreach($x in $all){ if($x.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Payload reparse denied'} }
$paths=@($all|Where-Object {!$_.PSIsContainer}|ForEach-Object {$_.FullName.Substring($r.Length+1).Replace('\','/')})
$expected=@($m.files.PSObject.Properties.Name)
if($paths.Count -ne $expected.Count -or @(Compare-Object $paths $expected).Count -gt 0){throw 'Exact payload admission mismatch'}
foreach($row in $m.files.PSObject.Properties){
  if($row.Name -match '(^|/)\.\.(/|$)' -or [IO.Path]::IsPathRooted($row.Name)){throw 'Unsafe lock path'}
  $f=Plain (Join-Path $r $row.Name)
  if($f.Length -ne $row.Value.bytes -or (Digest $f.FullName) -ne $row.Value.sha256){throw 'Payload hash/size mismatch'}
  if($row.Name.EndsWith('.exe')){
    $stream=$f.OpenRead()
    try{$reader=[IO.BinaryReader]::new($stream);if($reader.ReadUInt16() -ne 0x5a4d){throw 'PE MZ mismatch'};$stream.Position=0x3c;$pe=$reader.ReadUInt32();if($pe -gt ($stream.Length-6)){throw 'PE offset invalid'};$stream.Position=$pe;if($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664){throw 'PE x64 mismatch'}}finally{$stream.Dispose()}
  }
}
Write-Output ('Verified exact Windows payload: '+$paths.Count+' files. No compile, installation, signing, publication or rights admission performed.')
