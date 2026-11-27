const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const urlMod = require('url');

const PORT = process.env.PORT || 5178;
const IS_CLOUD = !!process.env.RENDER || !!process.env.RAILWAY_ENVIRONMENT || process.env.CLOUD === '1';

let YTDLP;
if (IS_CLOUD) {
  YTDLP = 'yt-dlp';
} else {
  const BIN_DIR = path.join(os.homedir(), 'yt-telechaje', 'bin');
  YTDLP = path.join(BIN_DIR, 'yt-dlp.exe');
  process.env.PATH = BIN_DIR + ';' + (process.env.PATH || '');
}

const DOWNLOADS_DIR = path.join(os.homedir(), 'Downloads', 'VideoDL');
if (!IS_CLOUD && !fs.existsSync(DOWNLOADS_DIR)) fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });

function detectPlatform(u) {
  if (/tiktok\.com/i.test(u)) return 'tiktok';
  if (/instagram\.com|instagr\.am/i.test(u)) return 'instagram';
  if (/youtube\.com|youtu\.be/i.test(u)) return 'youtube';
  if (/twitter\.com|x\.com/i.test(u)) return 'twitter';
  if (/facebook\.com|fb\.watch/i.test(u)) return 'facebook';
  if (/pinterest\.com/i.test(u)) return 'pinterest';
  return 'other';
}

function baseArgs() {
  const a = [];
  if (IS_CLOUD) a.push('--js-runtimes', `node:${process.execPath}`);
  return a;
}

function runYtdlp(args, callback) {
  const proc = spawn(YTDLP, args);
  let stdout = '', stderr = '';
  proc.stdout.on('data', d => { stdout += d; });
  proc.stderr.on('data', d => { stderr += d; });
  proc.on('close', code => callback(code, stdout, stderr));
  proc.on('error', err => callback(-1, '', err.message));
}

function extractTags(info) {
  const tags = info.tags || [];
  const descTags = ((info.description || '').match(/#[\wÀ-ɏЀ-ӿ]+/g) || []);
  return [...new Set([...tags, ...descTags])].slice(0, 60);
}

function parseInfoLine(raw) {
  const lines = raw.trim().split('\n').filter(l => l.trim().startsWith('{'));
  return lines.map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
}

function getInfo(videoUrl, callback) {
  const platform = detectPlatform(videoUrl);
  if (IS_CLOUD && platform === 'youtube') {
    return callback(new Error('YouTube bloke IP cloud. Itilize TikTok, Instagram, Twitter oswa Facebook nan mòd cloud.'));
  }

  const args = [...baseArgs(), '--dump-json', '--skip-download'];
  // Instagram: allow carousel (no --no-playlist)
  if (platform !== 'instagram') args.push('--no-playlist');
  if (platform === 'tiktok') args.push('--extractor-args', 'tiktok:api=mobile');
  args.push(videoUrl);

  runYtdlp(args, (code, stdout, stderr) => {
    if (code !== 0) return callback(new Error(stderr.slice(-600)));
    const items = parseInfoLine(stdout);
    if (!items.length) return callback(new Error('Pa gen info jwenn'));

    const first = items[0];
    const tags = extractTags(first);
    const base = {
      title: first.title || '',
      description: (first.description || '').slice(0, 500),
      uploader: first.uploader || first.channel || first.creator || '',
      tags,
      platform,
      view_count: first.view_count || 0,
      like_count: first.like_count || 0,
      upload_date: first.upload_date || '',
      webpage_url: first.webpage_url || videoUrl,
      is_cloud: IS_CLOUD,
    };

    if (items.length > 1) {
      // Carousel
      callback(null, {
        ...base,
        type: 'carousel',
        count: items.length,
        items: items.map((item, i) => ({
          index: i + 1,
          thumbnail: item.thumbnail || '',
          duration: item.duration || 0,
          is_video: !!(item.duration && item.duration > 0),
          ext: item.ext || 'jpg',
        })),
      });
    } else {
      callback(null, {
        ...base,
        type: 'single',
        thumbnail: first.thumbnail || '',
        duration: first.duration || 0,
      });
    }
  });
}

// SSE download — disk (local mode)
function downloadToDisk(videoUrl, itemIndex, res) {
  const platform = detectPlatform(videoUrl);
  const outputTemplate = path.join(DOWNLOADS_DIR, '%(title)s_%(autonumber)s.%(ext)s');
  const args = [...baseArgs(), '-o', outputTemplate, '--merge-output-format', 'mp4', '--newline'];

  if (itemIndex) {
    args.push('--playlist-items', String(itemIndex));
  } else if (platform !== 'instagram') {
    args.push('--no-playlist');
  }

  if (platform === 'tiktok') {
    args.push('--extractor-args', 'tiktok:api=mobile');
    args.push('-f', 'download_addr-1/download_addr/h264/mp4/best');
  } else if (platform === 'instagram') {
    args.push('-f', 'best[ext=mp4]/best');
  } else {
    args.push('-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best');
  }
  args.push(videoUrl);

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' });
  const send = (type, data) => res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
  send('start', 'Telechajman kòmanse...');

  const proc = spawn(YTDLP, args);
  proc.stdout.on('data', d => send('progress', d.toString().trim()));
  proc.stderr.on('data', d => { const l = d.toString().trim(); if (l && !l.startsWith('WARNING')) send('log', l); });
  proc.on('error', e => { send('error', e.message); res.end(); });
  proc.on('close', code => { code === 0 ? send('done', DOWNLOADS_DIR) : send('error', 'Echwe kòd ' + code); res.end(); });
}

// Stream → browser (cloud/remote mode)
function streamToBrowser(videoUrl, itemIndex, res) {
  const platform = detectPlatform(videoUrl);

  runYtdlp(['--get-title', '--no-playlist', videoUrl], (code, title) => {
    const safeName = (title.trim() || 'media').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    const suffix = itemIndex ? `_${itemIndex}` : '';

    const args = [...baseArgs(), '-o', '-'];
    if (itemIndex) {
      args.push('--playlist-items', String(itemIndex));
    } else if (platform !== 'instagram') {
      args.push('--no-playlist');
    }

    if (platform === 'tiktok') {
      args.push('--extractor-args', 'tiktok:api=mobile');
      args.push('-f', 'download_addr-1/download_addr/h264/mp4');
    } else {
      args.push('-f', 'best[ext=mp4]/best');
    }
    args.push(videoUrl);

    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Disposition': `attachment; filename="${safeName}${suffix}.mp4"`,
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
    });

    const proc = spawn(YTDLP, args);
    proc.stdout.pipe(res);
    proc.stderr.on('data', () => {});
    proc.on('error', () => res.end());
    proc.on('close', () => res.end());
    res.on('close', () => { try { proc.kill(); } catch (e) {} });
  });
}

function openFolder() {
  require('child_process').exec(`explorer "${DOWNLOADS_DIR}"`);
}

// HTTP server
const server = http.createServer((req, res) => {
  const parsed = urlMod.parse(req.url, true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  if (parsed.pathname === '/') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) { res.writeHead(500); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });

  } else if (parsed.pathname === '/api/info' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let videoUrl;
      try { videoUrl = JSON.parse(body).url; } catch (e) { res.writeHead(400); return res.end(JSON.stringify({ error: 'JSON invalide' })); }
      if (!videoUrl) { res.writeHead(400); return res.end(JSON.stringify({ error: 'URL manke' })); }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      getInfo(videoUrl, (err, info) => {
        if (err) { res.writeHead(400); return res.end(JSON.stringify({ error: err.message })); }
        res.writeHead(200);
        res.end(JSON.stringify(info));
      });
    });

  } else if (parsed.pathname === '/api/download' && req.method === 'POST') {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let videoUrl, itemIndex;
      try { const b = JSON.parse(body); videoUrl = b.url; itemIndex = b.item || null; } catch (e) { res.writeHead(400); return res.end(); }
      downloadToDisk(videoUrl, itemIndex, res);
    });

  } else if (parsed.pathname === '/api/stream' && req.method === 'GET') {
    const videoUrl = parsed.query.url;
    const itemIndex = parsed.query.item ? parseInt(parsed.query.item) : null;
    if (!videoUrl) { res.writeHead(400); return res.end('URL manke'); }
    streamToBrowser(videoUrl, itemIndex, res);

  } else if (parsed.pathname === '/api/open-folder') {
    if (!IS_CLOUD) openFolder();
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true }));

  } else if (parsed.pathname === '/watch') {
    // Paj watch pou iOS — ouvri videyo kòm <video> element
    const videoUrl = parsed.query.url;
    const item = parsed.query.item || '';
    if (!videoUrl) { res.writeHead(400); return res.end('URL manke'); }
    const streamSrc = '/api/stream?url=' + encodeURIComponent(videoUrl) + (item ? '&item=' + item : '');
    const watchHtml = `<!DOCTYPE html><html><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>VideoDL — Watch</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#000;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:20px;padding:16px}
video{width:100%;max-width:560px;border-radius:10px;background:#111}
.tip{color:#aaa;font-family:-apple-system,sans-serif;font-size:.82rem;text-align:center;line-height:1.8;padding:0 8px}
.tip b{color:#fff}
.back{color:#8b5cf6;font-family:-apple-system,sans-serif;font-size:.82rem;text-decoration:none;border:1px solid #8b5cf6;padding:8px 18px;border-radius:20px}
</style></head><body>
<video controls playsinline autoplay src="${streamSrc}"></video>
<div class="tip">
  📱 <b>iPhone:</b> Tape <b>⬆ Share</b> → <b>"Save to Photos"</b><br>
  🤖 <b>Android:</b> Tape ⋮ sou videyo → <b>"Download"</b>
</div>
<a class="back" href="javascript:window.close()">✕ Fèmen tab la</a>
</body></html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(watchHtml);

  } else if (parsed.pathname === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, cloud: IS_CLOUD, version: '2.1.0' }));

  } else {
    res.writeHead(404);
    res.end('404');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  VideoDL v2.0  — http://localhost:${PORT}\n`);
});
