// A minimal ACP agent for tests: streams text, asks permission once, then answers.
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
acp
  .agent({ name: 'fake' })
  .onRequest(acp.methods.agent.initialize, () => ({ protocolVersion: acp.PROTOCOL_VERSION, agentCapabilities: { loadSession: false } }))
  .onRequest(acp.methods.agent.session.new, () => ({ sessionId: 'fake-session' }))
  .onRequest(acp.methods.agent.session.prompt, async (c) => {
    const { sessionId } = c.params;
    const say = (text) => c.client.notify(acp.methods.client.session.update, { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
    await say('Working on: ' + c.params.prompt[0].text + '. ');
    await c.client.notify(acp.methods.client.session.update, { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Write notes.txt', kind: 'edit', status: 'pending' } });
    const r = await c.client.request(acp.methods.client.session.requestPermission, {
      sessionId,
      toolCall: { toolCallId: 't1', title: 'Write notes.txt', kind: 'edit' },
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const ok = r.outcome.outcome === 'selected' && r.outcome.optionId !== 'no';
    await c.client.notify(acp.methods.client.session.update, { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: ok ? 'completed' : 'failed' } });
    await say(ok ? 'Wrote the file.' : 'Skipped the file.');
    return { stopReason: 'end_turn' };
  })
  .connect(stream);
