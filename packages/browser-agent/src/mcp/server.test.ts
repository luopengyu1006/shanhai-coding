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
          'browser_guide',
          'browser_task',
          'browser_navigate',
          'browser_snapshot',
          'browser_click',
          'browser_type',
          'browser_upload',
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

  it('exposes browser_guide and ADR-0090 permission annotations', async () => {
    const host = fakeHost();
    const { client, server } = await connect(host);
    try {
      const tools = (await client.listTools()).tools;
      const guide = tools.find((tool) => tool.name === 'browser_guide');
      expect(guide?.annotations?.readOnlyHint).toBe(true);

      const click = tools.find((tool) => tool.name === 'browser_click');
      expect(click?.annotations?.openWorldHint).toBe(true);
      expect(click?.annotations?.destructiveHint).toBeUndefined();

      const type = tools.find((tool) => tool.name === 'browser_type');
      expect(type?.annotations?.openWorldHint).toBe(true);
      expect(type?.annotations?.destructiveHint).toBeUndefined();

      const run = tools.find((tool) => tool.name === 'browser_run');
      expect(run?.annotations?.destructiveHint).toBe(true);
      expect(run?.annotations?.openWorldHint).toBe(true);

      const learn = tools.find((tool) => tool.name === 'browser_learn');
      expect(learn?.annotations?.destructiveHint).toBe(true);

      const task = tools.find((tool) => tool.name === 'browser_task');
      expect(task?.annotations?.destructiveHint).toBe(true);
      expect(task?.annotations?.openWorldHint).toBe(true);

      const upload = tools.find((tool) => tool.name === 'browser_upload');
      expect(upload?.annotations?.destructiveHint).toBe(true);
      expect(upload?.annotations?.openWorldHint).toBe(true);

      const workflow = (await client.callTool({
        name: 'browser_guide',
        arguments: {},
      })) as { content: Array<{ text?: string }> };
      expect(workflow.content[0]?.text).toContain('BROWSER WORKFLOW');
      expect(workflow.content[0]?.text).toContain('browser_task');
      // 首跑路线修正：快照驱动直合成，不再引导预学习
      expect(workflow.content[0]?.text).toContain('FIRST RUN');
      expect(workflow.content[0]?.text).toContain('No pre-learning is required');
      expect(workflow.content[0]?.text).toContain('NOT a prerequisite');

      const schema = (await client.callTool({
        name: 'browser_guide',
        arguments: { topic: 'program-schema' },
      })) as { content: Array<{ text?: string }> };
      expect(schema.content[0]?.text).toContain('Program IR schema');
      expect(schema.content[0]?.text).toContain('assertNode');
      expect(schema.content[0]?.text).toContain('assertUrl');
      expect(schema.content[0]?.text).toContain('first-run programs normally use role+name');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
