const { spawn } = require('node:child_process');
const readline = require('node:readline');
const path = require('node:path');
const { access } = require('node:fs/promises');
const { version } = require('./package.json');

async function sendToAntigravity(server, cwd, text) {
  if (!server || typeof server !== 'string') {
    throw new Error('Set agentPanelBridge.antigravityServer to the path of antigravity-bridge mcp/server.mjs first.');
  }
  await access(server);
  return new Promise((resolve, reject) => {
    const child = spawn('node.exe', [server], {
      cwd: cwd || path.dirname(server),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = readline.createInterface({ input: child.stdout });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Antigravity did not confirm delivery. Check its native panel before retrying.'));
    }, 35000);
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', () => {
      clearTimeout(timer);
      reject(new Error('The Antigravity bridge closed before confirming delivery.'));
    });
    lines.on('line', (line) => {
      try {
        const response = JSON.parse(line);
        if (response.id !== 2) return;
        const content = response.result?.content?.[0]?.text;
        if (response.error || response.result?.isError || !content) {
          throw new Error('The local Antigravity bridge rejected the message or could not reach its hub.');
        }
        const result = JSON.parse(content);
        if (!result.ok || !result.open?.opened || !result.cascadeId) {
          resolve({ state: 'unconfirmed', error: 'Antigravity did not confirm opening the native conversation.' });
        } else {
          resolve({ state: 'submitted', conversation: result.cascadeId });
        }
      } catch (error) {
        reject(error);
      }
      child.kill();
    });
    for (const request of [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agent-panel-bridge', version } } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/call', params: { name: 'antigravity_send', arguments: { text } } },
    ]) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...request })}\n`);
    }
  });
}

module.exports = { sendToAntigravity };
