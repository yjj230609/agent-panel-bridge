const vscode = require('vscode');
const fs = require('node:fs/promises');
const { spawn } = require('node:child_process');
const path = require('node:path');
const agents = require('./agents');
const mailbox = require('./mailbox');
const { sendToAntigravity } = require('./antigravity');

const retryInterval = 5000;
const waitLimit = 300000;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function showAgent(agent) {
  const extension = vscode.extensions.getExtension(agent.extension);
  if (!extension) {
    throw new Error(`Not installed: ${agent.label}`);
  }
  await extension.activate();
  await vscode.commands.executeCommand(agent.open);
}

function nativeCall(request) {
  return new Promise((resolve, reject) => {
    const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(powershell, [
      '-NoProfile', '-NonInteractive', '-STA', '-File', path.join(__dirname, 'native-panel.ps1'),
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Native panel confirmation timed out. Check the panel before retrying.'));
    }, 15000);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        if (code !== 0) {
          throw new Error(stderr.trim() || `Native panel helper exited with code ${code}.`);
        }
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

function messageFor(request) {
  const sender = agents[request.from]?.label ?? 'User';
  return `[Agent Panel Bridge · ${sender} → ${agents[request.to].label} · ${request.id}]\n\n${request.text}`;
}

function activate(context) {
  if (process.platform !== 'win32') {
    return;
  }
  const output = vscode.window.createOutputChannel('Agent Panel Bridge');
  const inbox = path.join(mailbox.home, 'inbox');
  const inflight = path.join(mailbox.home, 'inflight');
  let processing = false;
  let enabled = context.workspaceState.get('enabled', false);

  async function poll() {
    if (processing || !enabled || !vscode.window.state.focused || !vscode.workspace.name) {
      return;
    }
    processing = true;
    try {
      await fs.mkdir(inbox, { recursive: true });
      await fs.mkdir(inflight, { recursive: true });
      const filename = await mailbox.nextPending(inbox);
      if (!filename) {
        return;
      }
      const claimed = path.join(inflight, filename);
      try {
        await fs.rename(path.join(inbox, filename), claimed);
      } catch (error) {
        if (error.code === 'ENOENT') {
          return;
        }
        throw error;
      }
      const request = JSON.parse(await fs.readFile(claimed, 'utf8'));
      let receipt;
      try {
        const agent = Object.hasOwn(agents, request.to) && agents[request.to];
        if (!agent || (request.from !== 'user' && !Object.hasOwn(agents, request.from)) ||
            request.from === request.to || `${request.id}.json` !== filename ||
            typeof request.text !== 'string' || !request.text.trim() ||
            request.text.length > 8000 || request.text.includes('\0')) {
          throw new Error('Invalid bridge message.');
        }
        if (!request.retryAt && !agent.preferVisiblePanel) {
          await showAgent(agent);
          await wait(900);
        }
        const text = messageFor(request);
        if (!vscode.window.state.focused) {
          receipt = { state: 'deferred', code: 'window-unfocused', error: 'The VS Code window lost focus.' };
        } else if (request.to === 'antigravity') {
          const server = vscode.workspace.getConfiguration('agentPanelBridge').get('antigravityServer');
          receipt = await sendToAntigravity(server, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, text);
        } else {
          const native = {
            agent,
            windowLabel: vscode.workspace.name,
            action: 'send',
            text,
            allowQueuedFollowUp: Boolean(agent.queueButton) &&
              vscode.workspace.getConfiguration('chatgpt').get('followUpQueueMode', 'queue') === 'queue',
          };
          receipt = await nativeCall(native);
          if (receipt.code === 'panel-hidden' && agent.preferVisiblePanel && !request.retryAt && vscode.window.state.focused) {
            await showAgent(agent);
            await wait(900);
            if (vscode.window.state.focused) {
              receipt = await nativeCall(native);
            }
          }
          if (receipt.code === 'composer-unavailable' && !request.retryAt && agent.openComposer && vscode.window.state.focused) {
            await vscode.commands.executeCommand(agent.openComposer);
            await wait(1200);
            if (vscode.window.state.focused) {
              receipt = await nativeCall(native);
            }
          }
        }
      } catch (error) {
        receipt = { state: 'failed', error: error.message };
      }
      if (receipt.state === 'deferred') {
        const now = Date.now();
        const deadline = request.waitUntil ? Date.parse(request.waitUntil) : now + waitLimit;
        if (now < deadline) {
          const pending = {
            ...request,
            waitUntil: new Date(deadline).toISOString(),
            retryAt: new Date(Math.min(now + retryInterval, deadline)).toISOString(),
            waitingFor: receipt.code,
          };
          await mailbox.writeJson(claimed, pending);
          await fs.rename(claimed, path.join(inbox, filename));
          if (!request.retryAt || request.waitingFor !== receipt.code) {
            output.appendLine(`${request.id} ${request.from} → ${request.to} waiting — ${receipt.error}`);
          }
          return;
        }
        receipt = { ...receipt, state: 'failed', error: `Timed out after 5 minutes. ${receipt.error}` };
      }
      await mailbox.writeJson(path.join(mailbox.home, 'receipts', filename), {
        id: request.id, from: request.from, to: request.to, ...receipt,
        updatedAt: new Date().toISOString(),
      });
      await fs.unlink(claimed);
      output.appendLine(`${request.id} ${request.from} → ${request.to} ${receipt.state}${receipt.error ? ` — ${receipt.error}` : ''}`);
      if (receipt.state !== 'submitted') {
        void vscode.window.showWarningMessage(`Agent Panel Bridge · ${receipt.error || receipt.state}`);
      }
    } catch (error) {
      output.appendLine(error.message);
    } finally {
      processing = false;
    }
  }

  async function setEnabled(value) {
    if (value && !vscode.workspace.name) {
      await vscode.window.showWarningMessage('Agent Panel Bridge needs an open workspace or folder.');
      return;
    }
    enabled = value;
    await context.workspaceState.update('enabled', value);
    void vscode.window.showInformationMessage(value ? 'Agent Panel Bridge is enabled in this workspace.' : 'Agent Panel Bridge is paused.');
    void poll();
  }

  context.subscriptions.push(
    output,
    vscode.commands.registerCommand('agentPanelBridge.enable', () => setEnabled(true)),
    vscode.commands.registerCommand('agentPanelBridge.pause', () => setEnabled(false)),
    vscode.commands.registerCommand('agentPanelBridge.send', async () => {
      if (!enabled) {
        await setEnabled(true);
      }
      if (!enabled) return;
      const choices = Object.entries(agents).map(([id, agent]) => ({ id, label: agent.label }));
      const recipient = await vscode.window.showQuickPick(choices, { placeHolder: 'Recipient' });
      if (!recipient) return;
      const text = await vscode.window.showInputBox({ prompt: `Message to ${recipient.label}`, ignoreFocusOut: true });
      if (!text) return;
      const { id } = await mailbox.submit('user', recipient.id, text);
      output.appendLine(`${id} queued for ${recipient.label}`);
      void poll();
    }),
    vscode.commands.registerCommand('agentPanelBridge.status', () => {
      output.appendLine(enabled ? 'The bridge is enabled in this workspace.' : 'The bridge is paused in this workspace.');
      output.show();
    }),
    vscode.window.onDidChangeWindowState(() => void poll()),
  );
  const timer = setInterval(() => void poll(), 700);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
}

module.exports = { activate };
