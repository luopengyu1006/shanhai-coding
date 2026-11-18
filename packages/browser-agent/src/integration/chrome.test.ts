import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findChromeExecutable } from '../cdp/chrome.ts';
import { defaultConfig } from '../config.ts';
import { BrowserHost } from '../host/browser-host.ts';
import { createLogger } from '../util/logger.ts';
import { Redactor } from '../util/redact.ts';
import { MemorySecretStore } from '../vault/store.ts';
import { Vault } from '../vault/vault.ts';

const HOME_HTML = `<!doctype html>
<html><head><title>Fixture Home</title></head>
<body>
  <h1>Fixture Home</h1>
  <button id="show">Show Dialog</button>
  <a href="/form">Form page</a>
  <a href="/form" target="_blank">Popup Form</a>
  <button id="blankpop" onclick="window.open('about:blank')">Blank Popup</button>
  <label for="email">Email</label>
  <input id="email" name="email" type="text" />
  <button id="disabled" disabled>Disabled Action</button>
  <button id="covered" style="position:absolute;left:40px;top:360px;width:120px;height:32px;z-index:1">Covered Action</button>
  <div id="cover" style="position:absolute;left:30px;top:350px;width:180px;height:60px;background:#eee;z-index:2"></div>
  <button id="danger">Delete account</button>
  <div id="overlay" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:1"></div>
  <div id="dialog" role="dialog" style="display:none;position:fixed;left:320px;top:160px;width:380px;height:154px;background:#fff;z-index:2">
    <span>Session expired</span>
    <button id="renew">Renew</button>
    <button id="cancel">Cancel</button>
  </div>
  <script>
    document.getElementById('show').addEventListener('click', () => {
      document.getElementById('dialog').style.display = 'block';
      document.getElementById('overlay').style.display = 'block';
    });
    document.getElementById('renew').addEventListener('click', () => {
      document.getElementById('dialog').style.display = 'none';
      document.getElementById('overlay').style.display = 'none';
    });
    document.getElementById('cancel').addEventListener('click', () => {
      document.getElementById('dialog').style.display = 'none';
      document.getElementById('overlay').style.display = 'none';
    });
  </script>
</body></html>`;

const CARDS_HTML = `<!doctype html>
<html><head><title>Fixture Cards</title></head>
<body>
  <h1>Fixture Cards</h1>
  <a href="/" id="card" style="display:block;width:400px;height:120px">
    <h2>Card Title</h2>
    <span>12万 03:00</span>
  </a>
</body></html>`;

const FORM_HTML = `<!doctype html>
<html><head><title>Fixture Form</title></head>
<body>
  <h1>Form Page</h1>
  <label for="email">Email</label><input id="email" name="email" type="text" />
  <label for="password">Password</label><input id="password" name="password" type="password" />
  <button id="login">Login</button>
  <a href="/">Back</a>
</body></html>`;

const FRAME_HOST_HTML = `<!doctype html>
<html><head><title>Frame Host</title></head>
<body><h1>Frame Host</h1><iframe id="inner" src="FRAME_URL" title="Inner Frame"></iframe></body></html>`;

const FRAME_HTML = `<!doctype html>
<html><head><title>Inner Frame</title></head>
<body><h1>Inner Frame Content</h1><button id="inner-button">Inner Button</button></body></html>`;

const CHROME_PATH = (() => {
  try {
    return findChromeExecutable(null);
  } catch {
    return null;
  }
})();

function startServer(
  handler: (path: string) => { html?: string; type?: string } | null,
): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      const path = (request.url ?? '/').split('?')[0] ?? '/';
      const found = handler(path);
      if (found === null || found.html === undefined) {
        response.statusCode = 404;
        response.end('not found');
        return;
      }
      response.setHeader('content-type', found.type ?? 'text/html; charset=utf-8');
      response.end(found.html);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

async function rmWithRetry(path: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

describe.skipIf(CHROME_PATH === null)('BrowserHost integration (real Chrome)', () => {
  let home: string;
  let host: BrowserHost;
  let appServer: Server;
  let frameServer: Server;
  let appPort: number;
  const logs: string[] = [];

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'codel-browser-it-'));
    const frame = await startServer((path) => (path === '/frame' ? { html: FRAME_HTML } : null));
    frameServer = frame.server;
    const app = await startServer((path) => {
      if (path === '/') return { html: HOME_HTML };
      if (path === '/form') return { html: FORM_HTML };
      if (path === '/cards') return { html: CARDS_HTML };
      if (path === '/frame-host') {
        return {
          // 用 localhost 而非 127.0.0.1：端口不同仍是同 site，不会产生 OOPIF；
          // 只有跨 site 的 iframe 才会被 Chrome 放进独立进程/target。
          html: FRAME_HOST_HTML.replace('FRAME_URL', `http://localhost:${frame.port}/frame`),
        };
      }
      return null;
    });
    appServer = app.server;
    appPort = app.port;

    const config = defaultConfig(home);
    config.browser.browserPath = CHROME_PATH;
    config.browser.headless = true;
    config.browser.profileDir = join(home, 'profile');
    config.browser.crawlProfileDir = join(home, 'profile-crawl');
    config.browser.launchTimeoutMs = 30_000;
    config.memory.dir = join(home, 'memory');
    config.vault.dir = join(home, 'vault');
    config.perception.quietMs = 60;
    config.perception.maxWaitMs = 800;
    config.execution.navigationTimeoutMs = 20_000;

    const redactor = new Redactor();
    const logger = createLogger({
      level: 'debug',
      redactor,
      sink: (line) => {
        logs.push(line);
      },
    });
    const vault = new Vault({
      config,
      wsUrl: '',
      logger,
      redactor,
      store: new MemorySecretStore(),
    });
    host = new BrowserHost({ config, logger, redactor, vault });
    await host.ensureStarted();
  }, 120_000);

  afterAll(async () => {
    await host?.shutdown();
    await new Promise((resolve) => appServer?.close(resolve));
    await new Promise((resolve) => frameServer?.close(resolve));
    await rmWithRetry(home);
  }, 120_000);

  it('navigates and reports actionability, then clicks and learns transitions', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    const snapshot = await host.navigate(`${base}/`);
    expect(snapshot.text).toContain('Fixture Home');
    expect(snapshot.text).toContain('button "Show Dialog"');
    expect(snapshot.text).toContain('textbox "Email"');
    expect(snapshot.text).toContain('NOT_ACTIONABLE(disabled)');
    expect(snapshot.text).toContain('NOT_ACTIONABLE(covered-by');

    const clicked = await host.click({ role: 'button', name: 'Show Dialog' });
    expect(clicked.diff).toContain('dialog "Session expired"');
    expect(clicked.diff).toContain('button "Renew"');

    const renewed = await host.click({ role: 'button', name: 'Renew' });
    expect(renewed.diff).toContain('button "Renew"');
    expect(renewed.diff).toContain('-');

    const typed = await host.type({ role: 'textbox', name: 'Email', text: 'user@example.com' });
    expect(typed.diff).toContain('textbox "Email"');
    expect(typed.diff).toContain('value=16chars');

    const memory = await host.memoryAction({ action: 'inspect', origin: base });
    expect(memory.text).toContain('origin=http://127.0.0.1:');
    expect(memory.text).toContain('textbox.email');
    expect(memory.text).toContain('button.show-dialog');
    expect(memory.text).toContain('destructive');
  }, 120_000);

  it('selector 兜底定位：role+name 不匹配时按 CSS 选择器点击，并返回跳转后的新页快照', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/form`);
    // 故意给一个不存在的 role+name，只留 selector —— 旧实现直接 TARGET_NOT_FOUND。
    const back = await host.click({ role: 'button', name: '不存在的按钮', selector: 'a' });
    expect(back.url).toBe(`${base}/`);
    // 跳转后必须带回新页内容，而不是空状态（否则模型会判定点击失败）。
    expect(back.title).toBe('Fixture Home');
    expect(back.text).toContain('button "Show Dialog"');
    expect(back.diff).toContain('Show Dialog');
  }, 120_000);

  it('点标题（heading）不可交互时，直接告诉模型该点的 ref', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/cards`);
    let error: unknown = null;
    try {
      await host.click({ role: 'heading', name: 'Card Title' });
    } catch (e) {
      error = e;
    }
    const err = error as {
      code?: string;
      details?: { clickableVia?: { ref?: string } };
    } | null;
    expect(err?.code).toBe('NOT_ACTIONABLE');
    const via = err?.details?.clickableVia;
    expect(via?.ref).toBeDefined();
    // 按提示的 ref 再点一次必须成功（回到首页）。
    const clicked = await host.click({ ref: via?.ref });
    expect(clicked.url).toBe(`${base}/`);
  }, 120_000);

  it('runs a deterministic program by opId', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/`);
    const program = {
      programId: 'it-show-dialog',
      origin: base,
      steps: [
        { op: 'invoke', opId: 'button.show-dialog' },
        { op: 'invoke', opId: 'button.renew' },
      ],
    };
    const planned = await host.plan(program, { origin: base });
    expect(planned.warnings).toEqual([]);
    const result = await host.runProgram(program);
    expect(result.report.ok).toBe(true);
    expect(result.report.steps.every((step) => step.ok)).toBe(true);
  }, 120_000);

  it('crawls in dry-run mode without executing destructive operations', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    const report = await host.learn({ url: `${base}/`, dryRun: true, maxDepth: 1 });
    expect(report.dryRun).toBe(true);
    expect(report.operationsDiscovered).toBeGreaterThan(0);
    expect(report.skippedDestructive).toBeGreaterThan(0);
    expect(report.actionsTried).toBe(0);
  }, 120_000);

  it('fills a secret through an independent Vault CDP session', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/form`);
    await host.vault.register({
      origin: base,
      name: 'PASSWORD',
      value: 's3cret-password',
    });

    const result = await host.runProgram({
      programId: 'it-secret-fill',
      origin: base,
      steps: [{ op: 'fill', role: 'textbox', name: 'Password', secretRef: '{{PASSWORD}}' }],
    });
    expect(result.report.ok, result.text).toBe(true);
    expect(result.text).not.toContain('s3cret-password');

    const snapshot = await host.snapshot({ full: true });
    expect(snapshot.text).toContain('textbox "Password"');
    expect(snapshot.text).toContain('secret');
    expect(snapshot.text).not.toContain('s3cret-password');

    const page = await host.getPage();
    await expect(
      host.vault.fillSecret(
        page,
        { role: 'textbox', name: 'Password' },
        '{{PASSWORD}}',
        'https://evil.example',
      ),
    ).rejects.toMatchObject({ code: 'VAULT_ORIGIN_MISMATCH' });
  }, 120_000);

  it('attaches cross-origin iframe targets lazily', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/frame-host`);
    await new Promise((resolve) => setTimeout(resolve, 800));
    const frames = host.listFrames();
    expect(frames.length, logs.slice(-30).join('\n')).toBeGreaterThan(0);
    const frameId = frames[0]?.targetId;
    expect(frameId).toBeDefined();
    const snapshot = await host.snapshot({ frameId });
    expect(snapshot.text).toContain('Inner Frame Content');
    expect(snapshot.text).toContain('button "Inner Button"');
  }, 120_000);

  // ─── ADR-0091：截图产出 + 失败自截图（真实 Chrome） ──────────────────

  it('browser_screenshot: 真实截图落盘 + clip 钳制 + base64 可解码', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/`);
    const shot = await host.screenshot({
      clip: { x: 0, y: 0, width: 5000, height: 4000 },
    });
    // defaultConfig：viewport 1280x800；clip 被 maxWidth/maxHeight=1280 钳制
    expect(shot.width).toBe(1280);
    expect(shot.height).toBe(800);
    expect(shot.path.startsWith(home)).toBe(true);
    expect(shot.bytes).toBeGreaterThan(0);
    // 落盘文件存在且与 base64 解码一致（jpeg 魔数 FF D8）
    const file = await import('node:fs/promises').then((fs) => fs.readFile(shot.path));
    expect(file[0]).toBe(0xff);
    expect(file[1]).toBe(0xd8);
    expect(Buffer.from(shot.images[0]?.data ?? '', 'base64').subarray(0, 2)).toEqual(
      file.subarray(0, 2),
    );
    expect(shot.text).toContain(`[screenshot ${shot.path}]`);
  }, 120_000);

  it('失败自截图：PROGRAM_STUCK 类可恢复错误附图且受每任务上限约束', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/`);
    // 用 host.failureScreenshot 直接验证真实链路（浏览器存活 → 截图产出）
    const first = await host.failureScreenshot('it-vision-key');
    expect(first).not.toBeNull();
    expect(first?.path.startsWith(home)).toBe(true);
    expect(Buffer.from(first?.data ?? '', 'base64').length).toBeGreaterThan(0);
    // 默认 maxFailureShotsPerTask=2：第三张起被闸门拦下（显式降级）
    const second = await host.failureScreenshot('it-vision-key');
    expect(second).not.toBeNull();
    const third = await host.failureScreenshot('it-vision-key');
    expect(third).toBeNull();
  }, 120_000);

  // ─── ADR-0092：预览投屏（真实 Chrome CDP screencast） ──────────────

  it('browser_preview: start 后收到真实帧（mobile 预设改视口），stop 后静默', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/`);
    const frames: Array<{ data: string; mimeType: string; width: number; height: number }> = [];
    host.onPreviewFrame((frame) => {
      frames.push(frame);
    });

    // 设备预设会真实改视口（mobile = 390x844）并开启投屏
    const start = await host.previewControl({ action: 'start', device: 'mobile' });
    expect(start.text).toContain('preview started');
    expect(start.text).toContain('device=mobile');
    expect(start.text).toContain('390x844');

    // 导航触发页面变化 → Chrome 推帧（轮询等待，上限 10s）
    await host.navigate(`${base}/form`);
    const deadline = Date.now() + 10_000;
    while (frames.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(frames.length).toBeGreaterThan(0);
    const frame = frames[0];
    expect(frame?.mimeType).toBe('image/jpeg');
    // 帧宽高 = 投屏启动时的视口（mobile 预设）
    expect(frame?.width).toBe(390);
    expect(frame?.height).toBe(844);
    const bytes = Buffer.from(frame?.data ?? '', 'base64');
    expect(bytes.length).toBeGreaterThan(0);
    // jpeg 魔数 FF D8（真实帧，非空串）
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);

    // stop：停投屏（未启动时也静默不抛 —— 幂等）
    const stop = await host.previewControl({ action: 'stop' });
    expect(stop.text).toContain('preview stopped');
    await expect(host.previewControl({ action: 'stop' })).resolves.toMatchObject({
      text: 'preview stopped',
    });

    // 停→再启（用户实测场景）：不应再出现 -32000 already active / -32001 session not found
    const frames2: Array<{ data: string }> = [];
    host.onPreviewFrame((frame) => {
      frames2.push(frame);
    });
    const restart = await host.previewControl({ action: 'start', device: 'desktop' });
    expect(restart.text).toContain('preview started');
    await host.navigate(`${base}/form`);
    const deadline2 = Date.now() + 10_000;
    while (frames2.length === 0 && Date.now() < deadline2) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(frames2.length).toBeGreaterThan(0);
    await host.previewControl({ action: 'stop' });
  }, 120_000);

  // ─── 2026-11-17：主页面 target 丢失 → 自动重建（-32001 恢复） ─────────

  it('主页面 target 被关闭后自动重建（快照/导航不再 -32001）', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/`);
    const internal = host as unknown as {
      page: { targetId: string } | null;
      client: { send: (method: string, params: Record<string, unknown>) => Promise<unknown> };
    };
    const targetId = internal.page?.targetId;
    expect(targetId).toBeDefined();
    if (targetId === undefined) return;
    // 模拟用户关掉 tab / 页面崩溃：直接销毁 target，session 随之失效
    await internal.client.send('Target.closeTarget', { targetId });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // 自动重建：快照正常返回，且能继续导航
    const snapshot = await host.snapshot({});
    expect(typeof snapshot.text).toBe('string');
    const nav = await host.navigate(`${base}/form`);
    expect(nav.text).toContain('Form Page');
  }, 120_000);

  // ─── 2026-11-18：单 tab 约束 + 空闲自动关闭（内存治理） ─────────────────

  it('多余 tab 自动关闭（singleTab 默认开启）', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/`);
    const internal = host as unknown as {
      client: { send: (m: string, p: Record<string, unknown>) => Promise<unknown> };
    };
    const created = (await internal.client.send('Target.createTarget', {
      url: 'about:blank',
    })) as { targetId?: string };
    expect(created.targetId).toBeDefined();
    // 触发一次工具调用 → ensureStarted 清理多余 tab（closeTarget 异步，轮询确认）
    await host.snapshot({});
    const deadline = Date.now() + 5_000;
    let extras = 1;
    while (extras > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const targets = (await internal.client.send('Target.getTargets', {})) as {
        targetInfos?: Array<{ targetId?: string; type?: string }>;
      };
      extras = (targets.targetInfos ?? []).filter(
        (t) => t.type === 'page' && t.targetId === created.targetId,
      ).length;
    }
    expect(extras).toBe(0);
    const all = (await internal.client.send('Target.getTargets', {})) as {
      targetInfos?: Array<{ type?: string }>;
    };
    expect((all.targetInfos ?? []).filter((t) => t.type === 'page').length).toBeLessThanOrEqual(1);
  }, 120_000);

  it('空闲超时自动关闭浏览器，下次调用自动重建', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/`);
    const internal = host as unknown as {
      page: unknown;
      config: { browser: { idleShutdownMs: number } };
    };
    const before = internal.config.browser.idleShutdownMs;
    internal.config.browser.idleShutdownMs = 300;
    try {
      await host.snapshot({});
      const deadline = Date.now() + 8_000;
      while (internal.page !== null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(internal.page).toBeNull();
      // 下次调用自动重建（无需重启 MCP 进程）
      const nav = await host.navigate(`${base}/form`);
      expect(nav.text).toContain('Form Page');
    } finally {
      internal.config.browser.idleShutdownMs = before;
    }
  }, 120_000);

  // ─── 2026-11-18：target=_blank 点击接管新标签页 ───────────────────────

  it('点击 target=_blank 链接 → 自动接管新标签页（不再被 singleTab 关掉）', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/`);
    const out = await host.click({ role: 'link', name: 'Popup Form' });
    // 新页被接管：返回的文本来自新页（Form Page），而不是旧页的 diff
    expect(out.text).toContain('Form Page');
    const internal = host as unknown as { page: { targetId: string } | null };
    expect(internal.page?.targetId).toBeDefined();
  }, 120_000);

  it('点击打开 about:blank 新窗口 → 不接管空白页（保留当前页）', async () => {
    const base = `http://127.0.0.1:${appPort}`;
    await host.navigate(`${base}/`);
    const out = await host.click({ role: 'button', name: 'Blank Popup' });
    // 空窗口不接管：返回的仍是当前页（127.0.0.1），而不是 about:blank
    expect(out.url).toContain('127.0.0.1');
    expect(out.url).not.toContain('about:blank');
    expect(out.text).not.toContain('about:blank');
  }, 120_000);
});
