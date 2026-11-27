const http = require('http');
const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const urlMod = require('url');

const PORT = process.env.PORT || 5178;
const IS_CLOUD = !!process.env.RENDER || !!process.env.RAILWAY_ENVIRONMENT || process.env.CLOUD === '1';

// Binary locations: cloud uses system yt-dlp, local uses our bin/
let YTDLP, FFMPEG;
if (IS_CLOUD) {
  YTDLP = 'yt-dlp';
  FFMPEG = 'ffmpeg';
} else {
  const BIN_DIR = path.join(os.homedir(), 'yt-telechaje', 'bin');
  YTDLP = path.join(BIN_DIR, 'yt-dlp.exe');
  FFMPEG = path.join(BIN_DIR, 'ffmpeg.exe');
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
  if (/snapchat\.com/i.test(u)) return 'snapchat';
  return 'other';
}

function runYtdlp(args, callback) {
  const proc = spawn(YTDLP, args);
  let stdout = '', stderr = '';
  proc.stdout.on('data', d => { stdout += d; });
  proc.stderr.on('data', d => { stderr += d; });
  proc.on('close', code => callback(code, stdout, stderr));
  proc.on('error', err => callback(-1, '', err.message));
}

function getInfo(videoUrl, callback) {
  const platform = detectPlatform(videoUrl);
  if (IS_CLOUD && platform === 'youtube') {
    return callback(new Error('YouTube bloke IP cloud. Itilize TikTok, Instagram, Twitter oswa Facebook nan mòd cloud. YouTube disponib nan vèsyon lokal sèlman.'));
  }
  const args = ['--dump-json', '--no-playlist', '--skip-download'];
  if (IS_CLOUD) args.push('--js-runtimes', `node:${process.execPath}`);
  if (platform === 'tiktok') args.push('--extractor-args', 'tiktok:api=mobile');
  args.push(videoUrl);

  runYtdlp(args, (code, stdout, stderr) => {
    if (code !== 0) return callback(new Error(stderr.slice(-600)));
    try {
      const info = JSON.parse(stdout.trim().split('\n').pop());
      const tags = info.tags || [];
      const descTags = ((info.description || '').match(/#[\wÀ-ɏЀ-ӿ]+/g) || []);
      const allTags = [...new Set([...tags, ...descTags])].slice(0, 60);
      callback(null, {
        title: info.title || '',
        description: (info.description || '').slice(0, 500),
        thumbnail: info.thumbnail || '',
        duration: info.duration || 0,
        uploader: info.uploader || info.channel || info.creator || '',
        tags: allTags,
        categories: info.categories || [],
        platform,
        view_count: info.view_count || 0,
        like_count: info.like_count || 0,
        upload_date: info.upload_date || '',
        webpage_url: info.webpage_url || videoUrl,
        ext: info.ext || 'mp4',
      });
    } catch (e) {
      callback(new Error('Parse echwe: ' + e.message));
    }
  });
}

// SSE download — saves to disk (local mode)
function downloadToDisk(videoUrl, res) {
  const platform = detectPlatform(videoUrl);
  const outputTemplate = path.join(DOWNLOADS_DIR, '%(title)s.%(ext)s');
  const args = ['--no-playlist', '-o', outputTemplate, '--merge-output-format', 'mp4', '--newline'];
  if (IS_CLOUD) args.push('--js-runtimes', `node:${process.execPath}`);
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
  proc.on('close', code => {
    if (code === 0) send('done', DOWNLOADS_DIR);
    else send('error', 'Echwe (kòd ' + code + ')');
    res.end();
  });
}

// Stream download — pipes video bytes to browser (cloud/remote mode)
function streamToBrowser(videoUrl, res) {
  const platform = detectPlatform(videoUrl);

  // First get the title for the filename
  runYtdlp(['--get-title', '--no-playlist', videoUrl], (code, title) => {
    const safeName = (title.trim() || 'video').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);

    const args = ['--no-playlist', '-o', '-'];
    if (IS_CLOUD) args.push('--js-runtimes', `node:${process.execPath}`);
    if (platform === 'tiktok') {
      args.push('--extractor-args', 'tiktok:api=mobile');
      args.push('-f', 'download_addr-1/download_addr/h264/mp4');
    } else if (platform === 'instagram' || platform === 'twitter' || platform === 'facebook') {
      args.push('-f', 'best[ext=mp4]/best');
    } else {
      // YouTube etc: pick single pre-merged file to avoid needing ffmpeg merge in stream
      args.push('-f', 'best[ext=mp4]/bestvideo[ext=mp4]');
    }
    args.push(videoUrl);

    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Disposition': `attachment; filename="${safeName}.mp4"`,
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
      'Transfer-Encoding': 'chunked',
    });

    const proc = spawn(YTDLP, args);
    proc.stdout.pipe(res);
    proc.stderr.on('data', () => {});
    proc.on('error', () => res.end());
    proc.on('close', () => res.end());
    req_cleanup(proc, res);
  });
}

function req_cleanup(proc, res) {
  res.on('close', () => { try { proc.kill(); } catch (e) {} });
}

function openFolder() {
  const { exec } = require('child_process');
  exec(`explorer "${DOWNLOADS_DIR}"`);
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
      if (err) { res.writeHead(500); return res.end('Erè'); }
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
        res.end(JSON.stringify({ ...info, is_cloud: IS_CLOUD }));
      });
    });

  } else if (parsed.pathname === '/api/download' && req.method === 'POST') {
    // Local mode: SSE progress, save to disk
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      let videoUrl;
      try { videoUrl = JSON.parse(body).url; } catch (e) { res.writeHead(400); return res.end(); }
      downloadToDisk(videoUrl, res);
    });

  } else if (parsed.pathname === '/api/stream' && req.method === 'GET') {
    // Cloud/remote mode: stream bytes directly to browser
    const videoUrl = parsed.query.url;
    if (!videoUrl) { res.writeHead(400); return res.end('URL manke'); }
    streamToBrowser(videoUrl, res);

  } else if (parsed.pathname === '/api/open-folder') {
    if (!IS_CLOUD) openFolder();
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true }));

  } else if (parsed.pathname === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, cloud: IS_CLOUD, version: '1.0.0' }));

  } else {
    res.writeHead(404);
    res.end('404');
  }
});

server.listen(PORT, IS_CLOUD ? '0.0.0.0' : '0.0.0.0', () => {
  console.log(`\n  VideoDL v1.0  — http://localhost:${PORT}`);
  if (!IS_CLOUD) console.log(`  Rezo lokal   — http://[IP-ou]:${PORT}\n`);
  else console.log(`  Mode cloud aktif\n`);
});
