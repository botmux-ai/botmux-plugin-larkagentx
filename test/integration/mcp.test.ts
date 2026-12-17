import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeMcpTool, handleJsonRpcMessage, MCP_TOOLS } from '../../src/mcp/server.ts';
import { FakeWorker } from '../helpers/fake-worker.ts';

function text(result: { content: Array<{ text: string }> }): string {
  return result.content[0]?.text ?? '';
}

describe('LarkAgentX stdio MCP tools', () => {
  it('exposes exactly the 11 core IM tools and handles initialize/tools/list', async () => {
    assert.equal(MCP_TOOLS.length, 11);
    assert.deepEqual(MCP_TOOLS.map(tool => tool.name), [
      'larkagentx_status', 'larkagentx_resolve_chat', 'larkagentx_list_messages', 'larkagentx_list_members',
      'larkagentx_send_message', 'larkagentx_add_reaction', 'larkagentx_remove_reaction',
      'larkagentx_recall_message', 'larkagentx_forward_message', 'larkagentx_search', 'larkagentx_download_media',
    ]);
    const init = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-01-01' } });
    assert.equal((init?.result as { protocolVersion?: string }).protocolVersion, '2025-01-01');
    const listed = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal((listed?.result as { tools: unknown[] }).tools.length, 11);
  });

  it('routes read/send/react/search/download tools through the fake worker', async () => {
    const pluginHome = mkdtempSync(join(tmpdir(), 'larkagentx-mcp-'));
    const worker = new FakeWorker();
    try {
      const opts = { pluginHome, worker };
      assert.equal((await executeMcpTool('larkagentx_status', {}, opts)).isError, undefined);
      assert.match(text(await executeMcpTool('larkagentx_resolve_chat', { chatId: 'oc_group' }, opts)), /123/);
      assert.match(text(await executeMcpTool('larkagentx_list_messages', { chatId: 'oc_group' }, opts)), /om_root/);
      assert.match(text(await executeMcpTool('larkagentx_list_members', { chatId: 'oc_group' }, opts)), /ReviewBot/);
      const sent = await executeMcpTool('larkagentx_send_message', {
        chatId: 'oc_group', scope: 'chat', text: 'MCP message', clientRequestId: 'mcp-req-1',
      }, opts);
      assert.equal(sent.isError, undefined, text(sent));
      assert.equal(worker.byMethod('send_message').length, 1);
      const denied = await executeMcpTool('larkagentx_remove_reaction', { messageId: '101', emoji: 'OK' }, opts);
      assert.equal(denied.isError, true);
      assert.match(text(denied), /confirm=true/);
      assert.equal((await executeMcpTool('larkagentx_remove_reaction', { messageId: '101', emoji: 'OK', confirm: true }, opts)).isError, undefined);
      assert.equal((await executeMcpTool('larkagentx_recall_message', { messageId: '101', confirm: true }, opts)).isError, undefined);
      assert.equal((await executeMcpTool('larkagentx_forward_message', { messageId: '101', targetChatId: '456', confirm: true }, opts)).isError, undefined);
      const searched = await executeMcpTool('larkagentx_search', { query: 'alice' }, opts);
      assert.equal(searched.isError, undefined, text(searched));
      assert.equal(worker.byMethod('search').length, 1);

      const inline = await executeMcpTool('larkagentx_download_media', { messageId: '101', mediaType: 'image' }, opts);
      assert.equal(inline.isError, undefined, text(inline));
      const inlinePayload = JSON.parse(text(inline));
      assert.equal(Buffer.from(inlinePayload.dataBase64, 'base64').toString('utf8'), 'image');

      const outputPath = join(pluginHome, 'downloaded.png');
      const downloaded = await executeMcpTool('larkagentx_download_media', { messageId: '101', mediaType: 'image', outputPath }, opts);
      assert.equal(downloaded.isError, undefined, text(downloaded));
      assert.equal(readFileSync(outputPath, 'utf8'), 'image');
      assert.equal(statSync(outputPath).mode & 0o777, 0o600);
      const duplicate = await executeMcpTool('larkagentx_download_media', { messageId: '101', mediaType: 'image', outputPath }, opts);
      assert.equal(duplicate.isError, true, 'must never overwrite an existing download');
    } finally { rmSync(pluginHome, { recursive: true, force: true }); }
  });
});
