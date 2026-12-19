// Run with: node --test "workstation/claude/*.test.mjs"
// claude-admin.ps1 needs Windows PowerShell and DPAPI, so these run only on Windows; CI skips them.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const skip = process.platform === 'win32' ? false : 'needs Windows';
const script = fileURLToPath(new URL('./claude-admin.ps1', import.meta.url));
const SECRET = 'c2VjcmV0LXRva2Vu';
const folder = mkdtempSync(join(tmpdir(), 'claude-admin-'));
after(() => rmSync(folder, { recursive: true, force: true }));

// A fake claude that prints its arguments and telemetry environment, then the console's own
// telemetry environment after claude-admin has returned.
const fake = join(folder, 'fake.mjs');
writeFileSync(fake, `const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(OTEL_|BETA_|ENABLE_|CLAUDE_CODE_ENABLE)/.test(name)));
console.log('RAN ' + JSON.stringify({ args: process.argv.slice(2), env }));`);

function launch({ saved = true, headers = `Authorization=Basic%20${SECRET}%3D%3D`, args = '' } = {}) {
  const file = join(folder, 'otlp.clixml');
  rmSync(file, { force: true });
  const command = `
    . ([scriptblock]::Create([IO.File]::ReadAllText('${script}')))
    $global:ClaudeAdminOtlpFile = '${file}'
    ${saved ? `[pscustomobject]@{ Endpoint = 'https://otlp.example/otlp'; Headers = (ConvertTo-SecureString '${headers}' -AsPlainText -Force) } | Export-Clixml '${file}'
    if ([IO.File]::ReadAllText('${file}').Contains('${SECRET}')) { 'PLAINTEXT' }` : ''}
    function Invoke-Fake { & '${process.execPath}' '${fake}' @args }
    $global:ClaudeAdminPath = 'Invoke-Fake'
    claude-admin ${args}
    'AFTER ' + ((Get-ChildItem env: | Where-Object Name -match '^(OTEL_|BETA_|CLAUDE_CODE_ENABLE)' | ForEach-Object { $_.Name + '=' + $_.Value }) -join ';')`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OTEL_|CLAUDE_CODE_ENABLE)/.test(name)));
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { env: { ...env, OTEL_LOG_USER_PROMPTS: '1', BETA_TRACING_ENDPOINT: 'https://elsewhere.example' }, encoding: 'utf8' });
  const ran = result.stdout.split(/\r?\n/).find(line => line.startsWith('RAN '));
  return { output: result.stdout + result.stderr, ran: ran && JSON.parse(ran.slice(4)) };
}

const restored = /AFTER BETA_TRACING_ENDPOINT=https:\/\/elsewhere\.example;OTEL_LOG_USER_PROMPTS=1\r?\n/;

test('sends metrics and events as admin, content off, then restores the console', { skip }, () => {
  const { output, ran } = launch({ args: "--practice small-prompts --add-dir 'two words'" });
  assert.deepEqual(ran?.args, ['--add-dir', 'two words'], output);
  assert.deepEqual(ran.env, {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_METRICS_EXPORTER: 'otlp',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_TRACES_EXPORTER: 'none',
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'cumulative',
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example/otlp',
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Basic ${SECRET}==`,
    OTEL_METRICS_INCLUDE_REPOSITORY: 'true',
    OTEL_RESOURCE_ATTRIBUTES: 'claude.origin=admin,claude.practice=small-prompts',
    OTEL_LOG_USER_PROMPTS: '0',
    OTEL_LOG_TOOL_DETAILS: '0',
    OTEL_LOG_TOOL_CONTENT: '0',
    OTEL_LOG_ASSISTANT_RESPONSES: '0',
    OTEL_LOG_RAW_API_BODIES: '0',
  });
  assert.match(output, restored);
  assert.ok(!output.includes('PLAINTEXT'), 'the saved file must not hold the token in the clear');
});

for (const [name, options] of [['a missing file', { saved: false }], ['a malformed header', { headers: SECRET }]]) {
  test(`starts with a warning and telemetry off given ${name}`, { skip }, () => {
    const { output, ran } = launch(options);
    assert.deepEqual(ran, { args: [], env: { CLAUDE_CODE_ENABLE_TELEMETRY: '0' } }, output);
    assert.match(output, /telemetry is OFF/);
    assert.ok(!output.includes(SECRET), 'the warning must not repeat the token');
    assert.match(output, restored);
  });
}

for (const args of ['--practice', '--practice --resume', "'--practice=a,claude.origin=factory'"]) {
  test(`refuses the label in ${args}`, { skip }, () => {
    const { output, ran } = launch({ args });
    assert.equal(ran, undefined, 'Claude must not start');
    assert.match(output, /--practice needs a label/);
  });
}
