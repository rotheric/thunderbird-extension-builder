const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { randomBytes } = require('node:crypto');
const { launch } = require('./launch.cjs');

async function main() {
  const multiDevice = process.argv[2] === '--multi-device';
  const urls = process.argv.slice(multiDevice ? 3 : 2).map(value => new URL(value).href);
  if (!urls.length || urls.length > (multiDevice ? 4 : 2)) {
    throw new Error('Usage: present.cjs [--multi-device] URL [additional URLs]');
  }
  const originFile = process.env.PRESENT_ORIGIN_FILE;
  let appOrigin, certificatePin, gatewayIp;
  if (originFile) {
    const [origin, pin, ip] = fs.readFileSync(originFile, 'utf8').trim().split(/\r?\n/);
    if (new URL(origin).origin !== origin || !origin.startsWith('https://') || !/^[A-Za-z0-9+/]{43}=$/.test(pin)) {
      throw new Error('Expected an HTTPS origin and a SHA-256 certificate public-key pin in ' + originFile);
    }
    if (process.env.PRESENT_EXPECT_HOST && new URL(origin).hostname !== process.env.PRESENT_EXPECT_HOST.toLowerCase()) {
      throw new Error('The LAN gateway publishes ' + origin + '; restart it or the presenter with the same LAN_HOSTNAME');
    }
    if (ip && net.isIPv4(ip) && new URL(origin).hostname.endsWith('.local')) gatewayIp = ip;
    appOrigin = origin;
    certificatePin = pin;
    const source = new URL(urls[0]).origin;
    for (const [index, value] of urls.entries()) {
      const url = new URL(value);
      if (url.origin === source) urls[index] = origin + url.pathname + url.search + url.hash;
    }
  }
  const sessions = multiDevice
    ? ['Desktop', 'Mobile 1', 'Mobile 2', 'Mobile 3']
    : urls.map((_, index) => 'Session ' + (index + 1));
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'present-'));
  process.on('exit', () => fs.rmSync(runtime, {recursive:true,force:true}));
  const profile = process.env.PRESENT_PROFILE || path.join(runtime, 'profile');
  const pages = [];
  for (const index of sessions.keys()) {
    const directory = index ? path.join(runtime, 'profile-' + index) : profile;
    const url = urls[index] || urls[0];
    const pin = appOrigin === new URL(url).origin ? certificatePin : undefined;
    pages.push(await launch(directory, url, multiDevice && index > 0, pin, pin && gatewayIp));
  }
  const split = multiDevice ? '1,2,3' : sessions.map((_, i) => i).join(',');
  const layouts = new Set([split, ...sessions.map((_, i) => String(i))]);
  if (multiDevice) { layouts.add('0,1'); layouts.add('0,2'); }
  let layout = {value: split, revision: 0};
  function setLayout(value) {
    if (!layouts.has(value)) throw new Error('Available layouts: ' + [...layouts].join(' | '));
    layout = {value, revision: layout.revision + 1};
    return layout;
  }
  // Local agent commands run with the launching user's privileges.
  const socket = path.join(runtime, 'control');
  const control = net.createServer({allowHalfOpen:true}, client => {
    let code = '';
    client.setEncoding('utf8').on('data', chunk => code += chunk).on('end', async () => {
      try {
        const run = new (Object.getPrototypeOf(async function() {}).constructor)('page', 'pages', 'setLayout', code);
        client.end(JSON.stringify({result:await run(pages[0], pages, setLayout)}) + '\n');
      } catch (e) { client.end(JSON.stringify({error:String(e)}) + '\n'); }
    }).on('error', () => {});
  });
  control.listen(socket);
  const prefix = '/' + randomBytes(18).toString('hex');
  const viewer = fs.readFileSync(path.join(__dirname, '../assets/viewer.html'));
  const frames = pages.map((_, i) => prefix + (i ? '/frame' + (i + 1) : '/frame'));
  const pending = [];
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    try {
      if (req.url === prefix + '/') {
        res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}).end(viewer.toString().replace('SESSION_LABELS', JSON.stringify(sessions)));
      } else if (req.url === prefix + '/layout') {
        res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(layout));
      } else if (frames.includes(req.url)) {
        const index = frames.indexOf(req.url);
        pending[index] ||= pages[index].screenshot({type:'jpeg',scale:'css',quality:88,timeout:5000}).finally(() => pending[index] = null);
        const frame = await pending[index];
        res.writeHead(200, {'Content-Type':'image/jpeg'}).end(frame);
      } else res.writeHead(404).end();
    } catch (error) { res.writeHead(503).end(String(error.message)); }
  });
  server.listen(Number(process.env.PRESENT_PORT || 0), '127.0.0.1', () => {
    const url = 'http://127.0.0.1:' + server.address().port + prefix + '/';
    if (process.env.PRESENT_SESSION_FILE) {
      const destination = path.resolve(process.env.PRESENT_SESSION_FILE);
      const instance = process.env.PRESENT_INSTANCE || os.hostname().replace(/^lima-/, '');
      const temporary = destination + '.' + randomBytes(8).toString('hex');
      fs.writeFileSync(temporary, instance + '\n' + url + '\n', {mode: 0o600, flag: 'wx'});
      fs.renameSync(temporary, destination);
    }
    console.log('Viewer ' + url);
    console.log('Control ' + socket + '\nPID ' + process.pid);
  });
  async function stop() {
    server.close();
    control.close();
    await Promise.all(pages.map(page => page.context().close()));
    process.exit();
  }
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
}
main().catch(e => { console.error(e); process.exit(1); });
