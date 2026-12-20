const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const name = 'agent_panel_bridge';
const executable = process.execPath.replaceAll('\\', '/');
const script = path.join(__dirname, 'mcp.js').replaceAll('\\', '/');
const profiles = {
  claude: ['.claude.json', { type: 'stdio' }],
  qwen: ['.qwen/settings.json', {}],
  kimi: ['.kimi-code/mcp.json', { enabled: true }],
  antigravity: ['.gemini/config/mcp_config.json', {}],
};

function planJson(file, agent, attributes) {
  const source = fs.readFileSync(file, 'utf8');
  const parse = (text) => JSON.parse(text.replace(/^\uFEFF/, ''));
  const config = parse(source);
  const servers = config.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new Error(`Missing mcpServers object in ${file}`);
  }
  const entry = { ...attributes, command: executable, args: [script, agent] };
  if (Object.hasOwn(servers, name)) {
    if (JSON.stringify(servers[name]) !== JSON.stringify(entry)) {
      throw new Error(`Existing ${name} entry differs in ${file}`);
    }
    return { agent, file, source };
  }
  const location = [...source.matchAll(/"mcpServers"\s*:\s*\{/g)];
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const comma = Object.keys(servers).length ? ',' : '';
  const expected = JSON.stringify({ ...config, mcpServers: { [name]: entry, ...servers } });
  for (const match of location) {
    const offset = match.index + match[0].length;
    const rest = source.slice(offset);
    const indent = rest.match(/^[ \t]*\r?\n([ \t]+)"/)?.[1] || '    ';
    const updated = `${source.slice(0, offset)}${newline}${indent}"${name}": ${JSON.stringify(entry)}${comma}${rest}`;
    try {
      if (JSON.stringify(parse(updated)) === expected) return { agent, file, source, updated };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw new Error(`The top-level mcpServers object could not be edited safely in ${file}`);
}

function planCodex(file) {
  const source = fs.readFileSync(file, 'utf8');
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const table = `[mcp_servers.${name}]`;
  const entry = [
    table,
    `command = ${JSON.stringify(executable)}`,
    `args = ${JSON.stringify([script, 'codex'])}`,
  ].join(newline);
  if (source.split(/\r?\n/).some((line) => line.trim() === table)) {
    if (!source.includes(entry)) {
      throw new Error(`Existing ${name} entry differs in ${file}`);
    }
    return { agent: 'codex', file, source };
  }
  return { agent: 'codex', file, source, updated: `${source}${newline}${newline}${entry}${newline}` };
}

const home = os.homedir();
const plans = Object.entries(profiles).map(([agent, [file, attributes]]) => (
  planJson(path.join(home, file), agent, attributes)
));
plans.push(planCodex(path.join(home, '.codex', 'config.toml')));
const apply = process.argv.includes('--apply');
for (const { agent, file, source, updated } of plans) {
  if (apply && updated) {
    if (fs.readFileSync(file, 'utf8') !== source) {
      throw new Error(`Configuration changed during registration: ${file}`);
    }
    const pending = `${file}.agent-panel-bridge-${process.pid}.tmp`;
    try {
      fs.writeFileSync(pending, updated, { flag: 'wx' });
      fs.renameSync(pending, file);
    } finally {
      fs.rmSync(pending, { force: true });
    }
  }
  process.stdout.write(`${agent}\t${updated ? (apply ? 'registered' : 'ready') : 'already registered'}\t${file}\n`);
}
