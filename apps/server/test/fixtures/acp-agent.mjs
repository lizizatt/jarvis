#!/usr/bin/env node
// Fake `copilot --acp` for tests. Each prompt line is a directive; see the switch below.
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
let shellCwd = process.cwd();
let nextId = 1000;
let toolId = 0;
const waiting = new Map();
let cancelHandler;

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const update = (sessionId, value) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } });
const say = (sessionId, text) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const options = [
  { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'allow_always', kind: 'allow_always', name: 'Always allow' },
  { optionId: 'reject_once', kind: 'reject_once', name: 'Deny' },
];

function ask(sessionId, toolCall) {
  const id = nextId++;
  send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId, toolCall, options } });
  return new Promise((resolve) => waiting.set(id, resolve));
}

async function tool(sessionId, toolCall, onAllowed) {
  update(sessionId, { sessionUpdate: 'tool_call', ...toolCall, status: 'pending' });
  const response = await ask(sessionId, toolCall);
  const outcome = response.outcome?.outcome === 'selected' ? response.outcome.optionId : 'cancelled';
  if (outcome === 'allow_once' || outcome === 'allow_always') {
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: 'completed', rawOutput: onAllowed?.() ?? {} });
  } else {
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: 'failed',
      rawOutput: { message: 'The user rejected this tool call.', code: 'rejected' } });
  }
  say(sessionId, `perm ${toolCall.toolCallId} ${outcome}\n`);
  return outcome;
}

function shell(command) {
  return { toolCallId: `tool-${++toolId}`, title: 'Run command', kind: 'execute', rawInput: { command, commands: [command] } };
}
function file(kind, path) {
  return { toolCallId: `tool-${++toolId}`, title: kind === 'read' ? 'Access paths outside trusted directories' : 'Create file', kind,
    rawInput: { path }, locations: [{ path }] };
}

async function runPrompt(sessionId, text) {
  for (const line of text.split('\n')) {
    const [directive, ...rest] = line.trim().replaceAll('$CWD', process.cwd()).split(' ');
    const value = rest.join(' ');
    if (directive === 'SAY') say(sessionId, value);
    else if (directive === 'PROMPT') say(sessionId, text);
    else if (directive === 'SESSION') say(sessionId, `session ${sessionId}`);
    else if (directive === 'SLOW') await new Promise((resolve) => setTimeout(resolve, Number(value)));
    else if (directive === 'ENV') say(sessionId, JSON.stringify({ args, cwd: process.cwd(), tmpdir: process.env.TMPDIR ?? null }));
    else if (directive === 'SHELL') {
      await tool(sessionId, shell(value), () => {
        const cd = /^cd\s+(\S+)$/.exec(value);
        if (cd) shellCwd = cd[1];
        return { contents: [{ type: 'shell_exit', shellId: '0', exitCode: 0, cwd: shellCwd }] };
      });
    } else if (directive === 'WRITE') await tool(sessionId, file('edit', value));
    else if (directive === 'READ') await tool(sessionId, file('read', value));
    else if (directive === 'PARALLEL-WRITE') await Promise.all(rest.map((path) => tool(sessionId, file('edit', path))));
    else if (directive === 'HANG') {
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: `tool-${++toolId}`, title: 'Wait', kind: 'execute', status: 'in_progress' });
      return new Promise((resolve) => { cancelHandler = () => resolve({ stopReason: 'cancelled' }); });
    } else if (directive === 'HANG-ASK') {
      const pending = tool(sessionId, shell('gio trash --empty'));
      return new Promise((resolve) => { cancelHandler = async () => { await pending; resolve({ stopReason: 'cancelled' }); }; });
    } else if (directive === 'CRASH') process.exit(3);
  }
  return { stopReason: 'end_turn' };
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined) { waiting.get(message.id)?.(message.result ?? {}); waiting.delete(message.id); return; }
  const reply = (result) => send({ jsonrpc: '2.0', id: message.id, result });
  if (message.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  else if (message.method === 'session/new') reply({ sessionId: `fake-session-${process.pid}` });
  else if (message.method === 'session/load') {
    say(message.params.sessionId, 'REPLAYED HISTORY');
    reply({});
  } else if (message.method === 'session/prompt') {
    const text = message.params.prompt.map((block) => block.text ?? '').join('\n');
    reply(await runPrompt(message.params.sessionId, text));
  } else if (message.method === 'session/cancel') cancelHandler?.();
});
