import { describe, it, expect } from 'bun:test';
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
    expect(MCP_TOOLS.length).toBe(11);
    expect(MCP_TOOLS.map(tool => tool.name)).toStrictEqual([
      'larkagentx_status', 'larkagentx_resolve_chat', 'larkagentx_list_messages', 'larkagentx_list_members',
      'larkagentx_send_message', 'larkagentx_add_reaction', 'larkagentx_remove_reaction',
      'larkagentx_recall_message', 'larkagentx_forward_message', 'larkagentx_search', 'larkagentx_download_media',
    ]);
    const init = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-01-01' } });
    expect((init?.result as { protocolVersion?: string }).protocolVersion).toBe('2025-01-01');
    const listed = await handleJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect((listed?.result as { tools: unknown[] }).tools.length).toBe(11);
  });

  it('routes read/send/react/search/download tools through the fake worker', async () => {
    const pluginHome = mkdtempSync(join(tmpdir(), 'larkagentx-mcp-'));
    const worker = new FakeWorker();
    try {
      const opts = { pluginHome, worker };
      expect((await executeMcpTool('larkagentx_status', {}, opts)).isError).toBe(undefined);
      expect(text(await executeMcpTool('larkagentx_resolve_chat', { chatId: 'oc_group' }, opts))).toMatch(/123/);
      expect(text(await executeMcpTool('larkagentx_list_messages', { chatId: 'oc_group' }, opts))).toMatch(/om_root/);
      expect(text(await executeMcpTool('larkagentx_list_members', { chatId: 'oc_group' }, opts))).toMatch(/ReviewBot/);
      const sent = await executeMcpTool('larkagentx_send_message', {
        chatId: 'oc_group', scope: 'chat', text: 'MCP message', clientRequestId: 'mcp-req-1',
      }, opts);
      expect(sent.isError).toBe(undefined);
      expect(worker.byMethod('send_message').length).toBe(1);
      const denied = await executeMcpTool('larkagentx_remove_reaction', { messageId: '101', emoji: 'OK' }, opts);
      expect(denied.isError).toBe(true);
      expect(text(denied)).toMatch(/confirm=true/);
      expect((await executeMcpTool('larkagentx_remove_reaction', { messageId: '101', emoji: 'OK', confirm: true }, opts)).isError).toBe(undefined);
      expect((await executeMcpTool('larkagentx_recall_message', { messageId: '101', confirm: true }, opts)).isError).toBe(undefined);
      expect((await executeMcpTool('larkagentx_forward_message', { messageId: '101', targetChatId: '456', confirm: true }, opts)).isError).toBe(undefined);
      const searched = await executeMcpTool('larkagentx_search', { query: 'alice' }, opts);
      expect(searched.isError).toBe(undefined);
      expect(worker.byMethod('search').length).toBe(1);

      const inline = await executeMcpTool('larkagentx_download_media', { messageId: '101', mediaType: 'image' }, opts);
      expect(inline.isError).toBe(undefined);
      const inlinePayload = JSON.parse(text(inline));
      expect(Buffer.from(inlinePayload.dataBase64, 'base64').toString('utf8')).toBe('image');

      const outputPath = join(pluginHome, 'downloaded.png');
      const downloaded = await executeMcpTool('larkagentx_download_media', { messageId: '101', mediaType: 'image', outputPath }, opts);
      expect(downloaded.isError).toBe(undefined);
      expect(readFileSync(outputPath, 'utf8')).toBe('image');
      expect(statSync(outputPath).mode & 0o777).toBe(0o600);
      const duplicate = await executeMcpTool('larkagentx_download_media', { messageId: '101', mediaType: 'image', outputPath }, opts);
      expect(duplicate.isError).toBe(true);
    } finally { rmSync(pluginHome, { recursive: true, force: true }); }
  });
});
