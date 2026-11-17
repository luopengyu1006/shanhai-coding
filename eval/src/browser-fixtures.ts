import { createServer, type Server } from 'node:http';

/**
 * 浏览器闭环 eval 的本地测试站点。
 *
 * 形态与 browser-agent 的 chrome.test.ts 保持一致：127.0.0.1 随机端口 + headless Chrome。
 * 站点刻意做得最小（两页 + 一个可"损坏"的按钮），让场景指标不被页面复杂度干扰。
 */

const HOME_HTML = `<!doctype html>
<html><head><title>Closure Home</title></head>
<body>
  <h1>Closure Home</h1>
  <button id="go">Go</button>
</body></html>`;

const HOME_BROKEN_HTML = `<!doctype html>
<html><head><title>Closure Home</title></head>
<body>
  <h1>Closure Home</h1>
  <button id="go">Go</button>
</body></html>`;

const RESULT_HTML = `<!doctype html>
<html><head><title>Result Page</title></head>
<body>
  <h1>Result Page</h1>
  <button id="done">Done</button>
</body></html>`;

const GO_SCRIPT = `<script>
  document.getElementById('go').addEventListener('click', () => {
    window.location.href = '/result';
  });
</script>`;

export interface FixtureSite {
  server: Server;
  origin: string;
  /** true = 首页 Go 按钮失去 onclick（用于 PROGRAM_STUCK 场景）。 */
  setBroken: (broken: boolean) => void;
}

export function startFixtureSite(): Promise<FixtureSite> {
  return new Promise((resolve, reject) => {
    let broken = false;
    const server = createServer((request, response) => {
      const path = (request.url ?? '/').split('?')[0] ?? '/';
      response.setHeader('content-type', 'text/html; charset=utf-8');
      if (path === '/') {
        const home = broken ? HOME_BROKEN_HTML : `${HOME_HTML}\n${GO_SCRIPT}`;
        response.end(home);
        return;
      }
      if (path === '/result') {
        response.end(RESULT_HTML);
        return;
      }
      response.statusCode = 404;
      response.end('not found');
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('no port'));
        return;
      }
      resolve({
        server,
        origin: `http://127.0.0.1:${address.port}`,
        setBroken: (value: boolean) => {
          broken = value;
        },
      });
    });
  });
}
