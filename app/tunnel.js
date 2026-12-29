// « Ouvrir en ligne » : rend le serveur du jeu joignable par Internet, sans toucher à la box.
// On utilise un « quick tunnel » Cloudflare (gratuit, sans compte) : l'outil officiel cloudflared
// est téléchargé une seule fois, vérifié (SHA-256), puis lancé seulement tant que le monde est en ligne.
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const VERSION = '2026.12.2';
const FILES = {
  'win32-x64': ['cloudflared-windows-amd64.exe', '6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264'],
  'linux-x64': ['cloudflared-linux-amd64', '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2'],
};
const DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.cache'), 'minecraft-v2-en-ligne');
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

let child = null, run = 0, shown = false; // shown : le lien a été donné au jeu

async function tool(progress) {
  if (process.env.MCV2_TUNNEL) return process.env.MCV2_TUNNEL; // autre programme de tunnel (tests)
  const f = FILES[process.platform + '-' + process.arch];
  if (!f) throw new Error('unsupported');
  const file = path.join(DIR, VERSION + '-' + f[0]);
  try { if (sha(await fs.promises.readFile(file)) === f[1]) return file; } catch (e) {}
  progress('download');
  let buf;
  try {
    const r = await fetch(`https://github.com/cloudflare/cloudflared/releases/download/${VERSION}/${f[0]}`, { signal: AbortSignal.timeout(300000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    buf = Buffer.from(await r.arrayBuffer());
  } catch (e) { throw new Error('download'); }
  if (sha(buf) !== f[1]) throw new Error('checksum');
  await fs.promises.mkdir(DIR, { recursive: true });
  await fs.promises.writeFile(file, buf, { mode: 0o755 });
  return file;
}

// Le nom du lien met parfois du temps à exister dans l'annuaire d'Internet (DNS). L'ouvrir trop tôt donne
// « site inaccessible », et le PC garde cette erreur en mémoire : on n'affiche le lien qu'une fois le nom publié.
// On interroge les annuaires publics directement, pour ne pas mettre d'erreur en mémoire sur ce PC.
const DOH = ['https://cloudflare-dns.com/dns-query', 'https://dns.google/resolve'];
async function published(host) {
  const r = await Promise.all(DOH.map(async u => {
    try {
      const a = await fetch(`${u}?name=${host}&type=A`, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) });
      const j = await a.json(); return j.Status === 0 && !!(j.Answer && j.Answer.length);
    } catch (e) { return null; } // annuaire injoignable
  }));
  return r.includes(false) ? false : r.includes(true) ? true : null; // null : impossible de vérifier
}
async function waitPublished(host, alive) {
  let ok = null;
  const t0 = Date.now(); // vu en vrai : le nom peut mettre plusieurs minutes à apparaître
  for (const end = t0 + 900000; Date.now() < end && alive();) {
    await new Promise(r => setTimeout(r, 3000));
    ok = await published(host); if (ok) return true;
    if (ok === null && Date.now() - t0 > 60000) return null;
  }
  return ok; // false : le lien n'existe pas ; null : non vérifiable, on le donne quand même
}

// Ouvre le tunnel vers le port local. Renvoie l'adresse https://….trycloudflare.com ; onDown : tunnel coupé ensuite.
async function open(port, progress, onDown) {
  close(); shown = false;
  const me = ++run;
  const file = await tool(progress);
  if (me !== run) throw new Error('cancelled');
  progress('connect');
  await fs.promises.mkdir(DIR, { recursive: true });
  const cfg = path.join(DIR, 'vide.yml'); // ignore une éventuelle configuration cloudflared déjà présente sur le PC
  await fs.promises.writeFile(cfg, '');
  if (me !== run) throw new Error('cancelled');
  const url = await new Promise((resolve, reject) => {
    const c = spawn(file, ['tunnel', '--config', cfg, '--no-autoupdate', '--url', 'http://127.0.0.1:' + port], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child = c;
    let log = '', url = null, up = false;
    const fail = why => { clearTimeout(timer); if (child === c) child = null; try { c.kill(); } catch (e) {} reject(new Error(why)); };
    const timer = setTimeout(() => fail('timeout'), 60000);
    const read = d => {
      if (up) return;
      log = (log + d).slice(-20000);
      const m = log.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/); if (m) url = m[0];
      if (url && /Registered tunnel connection/.test(log)) { up = true; clearTimeout(timer); resolve(url); }
    };
    c.stdout.on('data', read); c.stderr.on('data', read);
    c.on('error', () => fail('blocked'));
    c.on('exit', () => { const mine = child === c; if (!up) fail(mine ? 'stopped' : 'cancelled'); else if (mine) { child = null; if (shown) onDown(); } });
  });
  if (process.env.MCV2_TUNNEL) { shown = true; return url; }
  progress('dns');
  const ok = await waitPublished(new URL(url).hostname, () => me === run && child);
  if (me !== run) throw new Error('cancelled');
  if (!child) throw new Error('stopped');
  if (ok === false) { close(); throw new Error('dns'); }
  shown = true;
  return url;
}

function close() { run++; const c = child; child = null; if (c) { try { c.kill(); } catch (e) {} } }
process.on('exit', close);

module.exports = { open, close, published };
