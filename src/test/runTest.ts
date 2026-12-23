import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, '..', '..');
  const extensionTestsPath = path.resolve(__dirname, 'suite', 'index');
  const fixtures = path.resolve(extensionDevelopmentPath, 'test', 'fixtures');
  // Throw-away profile: the tests write settings (tcl.tclshPath, ...) that must never reach the user's real VS Code.
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tcl-vscode-test-'));
  try {
    await runTests({
      version: process.env.VSCODE_TEST_VERSION ?? 'stable',
      extensionDevelopmentPath,
      extensionTestsPath,
      launchArgs: [
        fixtures,
        '--disable-extensions',
        '--disable-workspace-trust',
        `--user-data-dir=${path.join(profile, 'user-data')}`,
        `--extensions-dir=${path.join(profile, 'extensions')}`,
      ],
    });
  } catch (err) {
    console.error('Integration tests failed:', err);
    process.exitCode = 1;
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

void main();
