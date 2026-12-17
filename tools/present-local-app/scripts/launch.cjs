const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium, devices } = require(require.resolve('playwright', { paths: [process.cwd(), __dirname] }));

async function launch(profile, url, mobile, certificatePin, gatewayIp) {
  // Lima images can have a newer system cache and a project-matched user cache.
  const executable = chromium.executablePath();
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH;
  let executablePath;
  if (!fs.existsSync(executable) && cache && path.isAbsolute(cache)) {
    const candidate = path.join(os.homedir(), '.cache/ms-playwright', path.relative(cache, executable));
    if (fs.existsSync(candidate)) executablePath = candidate;
  }
  const context = await chromium.launchPersistentContext(profile, {
    executablePath,
    viewport: { width: 1280, height: 800 },
    args: [
      ...(certificatePin ? ['--ignore-certificate-errors-spki-list=' + certificatePin] : []),
      ...(gatewayIp ? ['--host-resolver-rules=MAP ' + new URL(url).hostname + ' ' + gatewayIp] : []),
    ],
    ...(mobile ? devices['Pixel 7'] : {}),
  });
  await context.addInitScript(() => {
    const cursor = document.createElement('div');
    cursor.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;border:3px solid white;background:#075bd4dd;box-shadow:0 0 0 3px #102f65,0 2px 8px #0009;border-radius:50%;width:28px;height:28px;transform:translate(-50%,-50%);display:none';
    function mark(x, y) {
      if (!cursor.isConnected) document.documentElement.append(cursor);
      Object.assign(cursor.style, {left: x + 'px', top: y + 'px', display: 'block'});
    }
    addEventListener('mousemove', e => mark(e.clientX, e.clientY), true);
    addEventListener('pointerdown', e => {
      mark(e.clientX, e.clientY);
      cursor.animate([{scale:'1.8'}, {scale:'1'}], {duration:800});
    }, true);
  });
  const page = context.pages()[0];
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  return page;
}

module.exports = { launch };
