import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../config.ts';
import { BrowserHost } from '../host/browser-host.ts';
import { BrowserAgentError } from '../util/errors.ts';
import { createLogger } from '../util/logger.ts';
import { createBrowserMcpServer } from './server.ts';

function fakeHost(): BrowserHost {
  const config = defaultConfig();
  const host = new BrowserHost({
    config,
    logger: createLogger({ level: 'error', sink: () => undefined }),
  });
  host.navigate = async (url: string) => ({
    text: `URL ${url}\nbutton "Go" [e1] @(1,2 3x4) ACTIONABLE`,
    state: {
      stateId: 'state:/:#deadbeef',
      fingerprint: 'deadbeef',
      urlPattern: '/',
      ops: 1,
      transitions: 0,
    },
    url,
    title: 'Fake',
    settle: null,
  });
  host.status = async () => 'mode=managed connected=false';
  return host;
}

async function connect(host: BrowserHost) {
  const server = createBrowserMcpServer(host);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client, server };
}

describe('MCP server', () => {
  it('registers the browser tool surface and returns structured output', async () => {
    const host = fakeHost();
    const { client, server } = await connect(host);
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((tool) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'browser_navigate',
          'browser_snapshot',
          'browser_click',
          'browser_type',
          'browser_learn',
          'browser_run',
          'browser_memory',
          'browser_vault',
          'browser_status',
        ]),
      );

      const result = (await client.callTool({
        name: 'browser_navigate',
        arguments: { url: 'https://example.com' },
      })) as { content: Array<{ type: string; text?: string }>; structuredContent?: unknown };
      const text = result.content[0]?.text ?? '';
      expect(text).toContain('button "Go"');
      expect(result.structuredContent).toMatchObject({ url: 'https://example.com' });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('returns isError with a stable code when the host throws', async () => {
    const host = fakeHost();
    host.navigate = async () => {
      throw new BrowserAgentError('URL_BLOCKED', 'metadata endpoint blocked', {
        details: { category: 'metadata' },
      });
    };
    const { client, server } = await connect(host);
    try {
      const result = (await client.callTool({
        name: 'browser_navigate',
        arguments: { url: 'http://169.254.169.254/' },
      })) as { isError?: boolean; content: Array<{ text?: string }> };
      expect(result.isError).toBe(true);
      const payload = JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;
      expect(payload['code']).toBe('URL_BLOCKED');
      expect(payload['details']).toEqual({ category: 'metadata' });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
