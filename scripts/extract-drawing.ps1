param(
  [Parameter(Mandatory = $true)][string]$Drawing,
  [Parameter(Mandatory = $true)][string]$Out,
  [string]$SolidWorksDir = 'D:\ProgramFiles\SOLIDWORKS Corp\SOLIDWORKS'
)

$ErrorActionPreference = 'Stop'

$redist = Join-Path $SolidWorksDir 'api\redist'
$sld = Join-Path $redist 'SolidWorks.Interop.sldworks.dll'
$cst = Join-Path $redist 'SolidWorks.Interop.swconst.dll'
if (-not (Test-Path $sld)) { throw "SolidWorks interop assembly not found: $sld" }
if (-not (Test-Path $cst)) { throw "SolidWorks interop assembly not found: $cst" }

$csFile = Join-Path $PSScriptRoot 'SldExtract.cs'
if (-not (Test-Path $csFile)) { throw "extractor source not found: $csFile" }

# Load the interop assemblies first so the compiled type can resolve them at run time
# (they are not in the GAC, so Add-Type's reference alone is not enough).
[System.Reflection.Assembly]::LoadFrom($sld) | Out-Null
[System.Reflection.Assembly]::LoadFrom($cst) | Out-Null

Add-Type -Path $csFile -ReferencedAssemblies @(
  $sld,
  $cst,
  'System.Web.Extensions.dll',
  'System.dll',
  'System.Core.dll'
)

$json = [SldExtract]::Run($Drawing)
$dir = Split-Path -Parent $Out
if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
[System.IO.File]::WriteAllText($Out, $json, (New-Object System.Text.UTF8Encoding($false)))
Write-Output $Out
