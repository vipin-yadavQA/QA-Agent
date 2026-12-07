# Opens QA Agent in its own app window (Chrome, else Edge, else the default browser).
# With -WaitForServer it first waits until the local server answers.
param([switch]$WaitForServer)

$url = 'http://localhost:4800'
# Check health on 127.0.0.1: "localhost" makes Windows PowerShell try IPv6 (::1) first, which the
# server doesn't listen on, so every check would time out and the window would never open.
$health = 'http://127.0.0.1:4800/api/health'

if ($WaitForServer) {
  $up = $false
  for ($i = 0; $i -lt 90; $i++) {
    try { Invoke-WebRequest -UseBasicParsing $health -TimeoutSec 3 | Out-Null; $up = $true; break } catch { Start-Sleep -Milliseconds 700 }
  }
  # Open anyway after ~1-2 minutes; the page shows a clear banner if the server is still starting.
}

function Find-Browser($exe) {
  foreach ($root in 'HKCU:', 'HKLM:') {
    $p = (Get-ItemProperty "$root\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$exe" -ErrorAction SilentlyContinue).'(default)'
    if ($p -and (Test-Path $p)) { return $p }
  }
  return $null
}

$browser = Find-Browser 'chrome.exe'
if (-not $browser) { $browser = Find-Browser 'msedge.exe' }

if ($browser) {
  Start-Process -FilePath $browser -ArgumentList "--app=$url", '--window-size=1440,960'
} else {
  Start-Process $url
}
