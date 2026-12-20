const readline = require('node:readline');
const agents = require('./agents');
const { status, submit } = require('./mailbox');
const { version } = require('./package.json');

const self = process.argv[2];
if (!Object.hasOwn(agents, self)) {
  process.stderr.write('Pass one bridge identity: claude, codex, qwen, antigravity, kimi.\n');
  process.exitCode = 1;
  return;
}

const peers = Object.keys(agents).filter((id) => id !== self);
const tools = [
  {
    name: 'send_to_agent',
    description: 'Send an explicitly requested message into another agent’s native VS Code chat panel. Returns a message ID for checking submission.',
    inputSchema: {
      type: 'object',
      properties: { to: { type: 'string', enum: peers }, text: { type: 'string', minLength: 1, maxLength: 8000 } },
      required: ['to', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'delivery_status',
    description: 'Check whether a previously queued message was submitted in the recipient’s VS Code panel.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const cli = process.argv[3];
if (cli === 'send' || cli === 'status') {
  const value = process.argv[4];
  const operation = cli === 'send' ? submit(self, value, process.argv[5]) : status(value, self);
  operation.then((result) => process.stdout.write(`${JSON.stringify(result)}\n`)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
  return;
}

async function handle({ method, params = {} }) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions.at(-1),
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-panel-bridge', version },
        instructions: 'Submit explicit user-requested messages to another agent. A submitted receipt confirms panel submission. Ask the recipient to call send_to_agent when a return message is requested.',
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools };
    case 'tools/call': {
      const args = params.arguments || {};
      try {
        let result;
        if (params.name === 'send_to_agent') {
          result = await submit(self, args.to, args.text);
        } else if (params.name === 'delivery_status') {
          result = await status(args.id, self);
        } else {
          throw new Error('Unknown bridge tool.');
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    }
    default:
      throw Object.assign(new Error('Method not found.'), { rpcCode: -32601 });
  }
}

function reply(id, payload) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...payload })}\n`);
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    reply(null, { error: { code: -32700, message: 'Parse error.' } });
    return;
  }
  if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    reply(request?.id ?? null, { error: { code: -32600, message: 'Invalid request.' } });
    return;
  }
  if (!Object.hasOwn(request, 'id')) return;
  try {
    reply(request.id, { result: await handle(request) });
  } catch (error) {
    reply(request.id, { error: { code: error.rpcCode || -32603, message: error.message } });
  }
});
