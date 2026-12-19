# claude-admin: the native Windows Claude Code, kept as an unsandboxed admin console.
# Dot-sourced by the PowerShell profile. Installed by hand; see workstation/README.md.
$global:ClaudeAdminPath = (Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
$global:ClaudeAdminOtlpFile = Join-Path $env:USERPROFILE '.config\claude-telemetry\otlp.clixml'

# Asks for the endpoint and header and stores them. The header is encrypted with Windows DPAPI, so
# only this Windows user can read it back. Agents in WSL and backups see only the encrypted text.
function Set-ClaudeAdminTelemetry {
    $endpoint = (Read-Host 'OTLP endpoint (https://...)').Trim()
    $headers = Read-Host 'OTLP headers (Authorization=Basic ...)' -AsSecureString
    New-Item -ItemType Directory -Force (Split-Path $global:ClaudeAdminOtlpFile) | Out-Null
    [pscustomobject]@{ Endpoint = $endpoint; Headers = $headers } | Export-Clixml $global:ClaudeAdminOtlpFile
    Get-ClaudeAdminTelemetry | Out-Null
    Write-Host "Saved to $global:ClaudeAdminOtlpFile"
}

# Returns the endpoint and headers, or throws saying what is wrong without repeating the contents.
function Get-ClaudeAdminTelemetry {
    $file = $global:ClaudeAdminOtlpFile
    if (-not (Test-Path -LiteralPath $file)) { throw "$file is missing; run Set-ClaudeAdminTelemetry" }
    try {
        $saved = Import-Clixml -LiteralPath $file -ErrorAction Stop
        $headers = (New-Object System.Net.NetworkCredential('', $saved.Headers)).Password
    } catch { throw "$file can't be read; run Set-ClaudeAdminTelemetry" }
    # Claude Code sends headers as given, and Grafana refuses the %20 its own guides use.
    $headers = $headers.Trim().Replace('%20', ' ').Replace('%3D', '=')
    if ($saved.Endpoint -notmatch '^(https://|http://127\.0\.0\.1:)\S+$') { throw "the endpoint in $file isn't an https URL" }
    if ($headers -cnotmatch '^Authorization=Basic [A-Za-z0-9+/]+=*$') { throw "the headers in $file aren't 'Authorization=Basic <base64>'" }
    [pscustomobject]@{ Endpoint = $saved.Endpoint; Headers = $headers }
}

function claude-admin {
    if (-not $global:ClaudeAdminPath) { Write-Error 'claude-admin: native Claude Code not found.'; return }

    # An optional label for a way of working being tried out: claude-admin --practice small-prompts
    $claudeArgs = @($args)
    $practice = $null
    if ($claudeArgs.Count -gt 0 -and "$($claudeArgs[0])" -match '^--practice(=.*)?$') {
        if ($Matches[1]) { $practice = $Matches[1].Substring(1); $skip = 1 } else { $practice = "$($claudeArgs[1])"; $skip = 2 }
        if ($practice -cnotmatch '^[a-z0-9][a-z0-9._-]{0,39}$') {
            Write-Error "claude-admin: --practice needs a label of lower-case letters, digits, '.', '_' or '-' (40 at most)."
            return
        }
        $claudeArgs = @($claudeArgs | Select-Object -Skip $skip)
    }

    Write-Host 'Native Windows Claude Code: UNSANDBOXED admin console.' -ForegroundColor Yellow

    # The settings match run-agent.mjs: metrics and events on, traces and all content off,
    # cumulative metrics because Grafana Cloud discards delta ones.
    try {
        $otlp = Get-ClaudeAdminTelemetry
        $settings = @{
            CLAUDE_CODE_ENABLE_TELEMETRY = '1'
            OTEL_METRICS_EXPORTER = 'otlp'
            OTEL_LOGS_EXPORTER = 'otlp'
            OTEL_TRACES_EXPORTER = 'none'
            OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE = 'cumulative'
            OTEL_EXPORTER_OTLP_PROTOCOL = 'http/protobuf'
            OTEL_EXPORTER_OTLP_ENDPOINT = $otlp.Endpoint
            OTEL_EXPORTER_OTLP_HEADERS = $otlp.Headers
            OTEL_METRICS_INCLUDE_REPOSITORY = 'true'
            OTEL_RESOURCE_ATTRIBUTES = 'claude.origin=admin' + $(if ($practice) { ",claude.practice=$practice" })
            OTEL_LOG_USER_PROMPTS = '0'
            OTEL_LOG_TOOL_DETAILS = '0'
            OTEL_LOG_TOOL_CONTENT = '0'
            OTEL_LOG_ASSISTANT_RESPONSES = '0'
            OTEL_LOG_RAW_API_BODIES = '0'
        }
    } catch {
        $settings = @{ CLAUDE_CODE_ENABLE_TELEMETRY = '0' }
        Write-Host "claude-admin: telemetry is OFF for this session: $($_.Exception.Message)." -ForegroundColor Red
        # The full-screen interface hides the line as soon as it starts.
        if (-not [Console]::IsErrorRedirected) { Start-Sleep -Seconds 3 }
    }

    # $env: outlives the function, so put the console back as it was: the token must not stay in it.
    $switches = 'CLAUDE_CODE_ENABLE_TELEMETRY|CLAUDE_CODE_ENHANCED_TELEMETRY_BETA|ENABLE_ENHANCED_TELEMETRY_BETA|ENABLE_BETA_TRACING_DETAILED|BETA_TRACING_ENDPOINT'
    $isTelemetry = { $_.Name -match "^(OTEL_.*|$switches)$" }
    $before = @(Get-ChildItem env: | Where-Object $isTelemetry)
    try {
        $before | ForEach-Object { Remove-Item "env:$($_.Name)" }
        $settings.GetEnumerator() | ForEach-Object { Set-Item "env:$($_.Key)" $_.Value }
        & $global:ClaudeAdminPath @claudeArgs
    } finally {
        Get-ChildItem env: | Where-Object $isTelemetry | ForEach-Object { Remove-Item "env:$($_.Name)" }
        $before | ForEach-Object { Set-Item "env:$($_.Name)" $_.Value }
    }
}
