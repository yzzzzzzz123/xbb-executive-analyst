"""Exercise administrator service controls against an isolated HTTP server and SQLite DB."""
from pathlib import Path
import json
import os
import socket
import subprocess
import tempfile
import time
import urllib.request

from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / '.runtime' / 'admin-modules-20261022' / 'browser'


def main():
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0))
        port = reservation.getsockname()[1]
    base = f'http://127.0.0.1:{port}'
    with tempfile.TemporaryDirectory(prefix='xbb-service-browser-') as temporary:
        fixture = Path(temporary) / 'fixture.cjs'
        fixture.write_text('''
const path = require('node:path');
const root = process.argv[2];
const {WebAccounts,hashPassword}=require(path.join(root,'shared/security/web-accounts.js'));
const {createWebServer}=require(path.join(root,'shared/web/server.js'));
(async()=>{
const store=new WebAccounts(path.join(__dirname,'accounts.sqlite3'));
store.importAdmin({username:'browser-admin',display_name:'测试管理员',passwordHash:await hashPassword('ServiceBrowser123')});
const app=createWebServer({config:{publicOrigin:process.argv[3]},accountStore:store,
agent:{answer:async()=>({answer:'隔离的浏览器验证结果'})}});
app.server.listen(Number(new URL(process.argv[3]).port),'127.0.0.1');
process.on('SIGTERM',async()=>{await app.close();store.close();process.exit(0);});
})().catch(e=>{console.error(e);process.exit(1)});
''', encoding='utf-8')
        process = subprocess.Popen(['node', str(fixture), str(ROOT), base], cwd=ROOT,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        try:
            for _ in range(100):
                if process.poll() is not None:
                    raise RuntimeError(process.stderr.read().decode('utf-8', errors='replace'))
                try:
                    urllib.request.urlopen(base + '/api/health', timeout=1).close()
                    break
                except OSError:
                    time.sleep(.1)
            else:
                raise RuntimeError('isolated server did not start')
            with sync_playwright() as pw:
                browser = pw.chromium.launch(headless=True)
                context = browser.new_context(viewport={'width': 1440, 'height': 960})
                page = context.new_page()
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto(base, wait_until='networkidle')
                expect(page.locator('#service-nav')).to_be_hidden()
                before = page.request.get(base + '/api/session').json()['account']['id']
                expect(page.get_by_text('账号管理', exact=True)).to_have_count(0)
                page.locator('#admin-entry').click()
                page.locator('#admin-username').fill('browser-admin')
                page.locator('#admin-password').fill('ServiceBrowser123')
                page.locator('#admin-login-form button[type=submit]').click()
                expect(page.locator('#service-page h1')).to_have_text('分析服务管理')
                expect(page.locator('#service-nav')).to_be_visible()
                page.evaluate('''() => {
                  const original = window.fetch.bind(window);
                  window.holdServicePost = true;
                  window.fetch = async (input, options) => {
                    if (input === '/api/admin/analysis-service' && options?.method === 'POST' && window.holdServicePost) {
                      window.holdServicePost = false;
                      await new Promise(resolve => { window.releaseServicePost = resolve; });
                    }
                    const response = await original(input, options);
                    if (input === '/api/health' && window.holdHealthResponse) {
                      window.holdHealthResponse = false;
                      await new Promise(resolve => { window.releaseHealthResponse = resolve; });
                    }
                    return response;
                  };
                }''')
                page.get_by_role('button', name='暂停接收新分析', exact=True).click()
                page.wait_for_function('typeof window.releaseServicePost === "function"')
                page.get_by_role('button', name='刷新状态', exact=True).click()
                expect(page.get_by_role('button', name='暂停接收新分析', exact=True)).to_be_visible()
                page.evaluate('window.releaseServicePost()')
                expect(page.get_by_role('button', name='恢复接收新分析', exact=True)).to_be_visible()
                assert page.request.get(base + '/api/health').json()['accepting'] is False
                page.locator('#chat-nav').click()
                page.locator('#question').fill('暂停时不能提交')
                expect(page.locator('#send')).to_be_disabled(timeout=1000)
                page.locator('#service-nav').click()
                page.reload(wait_until='networkidle')
                expect(page.get_by_role('button', name='恢复接收新分析', exact=True)).to_be_visible()
                page.screenshot(path=str(ARTIFACTS / 'service-desktop.png'), full_page=True)
                page.set_viewport_size({'width': 390, 'height': 844})
                expect(page.locator('#service-nav')).to_be_visible()
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                page.screenshot(path=str(ARTIFACTS / 'service-mobile.png'), full_page=True)
                page.evaluate('''() => {
                  const original = window.fetch.bind(window);
                  window.fetch = async (input, options) => {
                    const response = await original(input, options);
                    if (input === '/api/health') {
                      await new Promise(resolve => { window.releaseOldHealth = resolve; });
                      window.fetch = original;
                    }
                    return response;
                  };
                  void checkHealth();
                }''')
                page.wait_for_function('typeof window.releaseOldHealth === "function"')
                page.get_by_role('button', name='恢复接收新分析', exact=True).click()
                expect(page.get_by_role('button', name='暂停接收新分析', exact=True)).to_be_visible()
                page.evaluate('window.releaseOldHealth()')
                page.locator('#chat-nav').click()
                page.locator('#question').fill('恢复后立即可提问')
                expect(page.locator('#send')).to_be_enabled(timeout=1000)
                page.locator('#admin-logout').click()
                expect(page.locator('#service-nav')).to_be_hidden()
                expect(page.locator('#service-page')).to_be_empty()
                assert page.request.get(base + '/api/session').json()['account']['id'] == before
                assert page.request.get(base + '/api/admin/analysis-service').status == 403
                assert page.request.get(base + '/api/accounts').status == 404
                page.goto(base + '/#service', wait_until='networkidle')
                expect(page.locator('#service-page')).to_be_hidden()
                expect(page).to_have_url(base + '/#chat')
                assert not errors, errors
                browser.close()
            print(json.dumps({'success': True, 'checks': 'login, service control, reload persistence, desktop/mobile, logout restoration, removed accounts, denied deep link, no page errors'}))
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            process.stderr.close()


if __name__ == '__main__':
    main()
