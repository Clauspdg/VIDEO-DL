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
    const videoUrl = parsed.query.url;
    const item = parsed.query.item || '';
    if (!videoUrl) { res.writeHead(400); return res.end('URL manke'); }
    const streamSrc = '/api/stream?url=' + encodeURIComponent(videoUrl) + (item ? '&item=' + item : '');
    const watchHtml = `<!DOCTYPE html><html><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>VideoDL</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{background:#0d0f14;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:-apple-system,sans-serif;color:#fff;padding:16px;gap:16px}
.player{width:100%;max-width:520px;position:relative;background:#111;border-radius:12px;overflow:hidden;min-height:200px}
video{width:100%;display:block;border-radius:12px;background:#000}
.loading{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:#111;border-radius:12px}
.bar{width:72%;height:5px;background:#1e2330;border-radius:3px;overflow:hidden}
.fill{height:100%;background:linear-gradient(90deg,#8b5cf6,#06d6a0);border-radius:3px;width:0%;transition:width .4s}
.pct{font-size:.8rem;color:#5a6075}
.actions{width:100%;max-width:520px;display:flex;flex-direction:column;gap:10px}
.btn-save{background:linear-gradient(135deg,#8b5cf6,#6d28d9);border:none;color:#fff;padding:14px;border-radius:12px;font-size:.95rem;font-weight:700;cursor:pointer;display:none}
.btn-dl{background:#181c24;border:1px solid #252830;color:#e8eaf0;padding:12px;border-radius:12px;font-size:.85rem;font-weight:600;cursor:pointer;display:none}
.tip{font-size:.74rem;color:#3a3f52;text-align:center;line-height:1.7}
.close{font-size:.78rem;color:#8b5cf6;cursor:pointer;text-align:center;padding:6px}
.err{color:#f72585;font-size:.82rem;text-align:center}
</style></head><body>
<div class="player">
  <video id="vid" controls playsinline></video>
  <div class="loading" id="loading">
    <div class="bar"><div class="fill" id="fill"></div></div>
    <div class="pct" id="pct">Ap prepare videyo...</div>
  </div>
</div>
<div class="actions">
  <button class="btn-save" id="btn-save">📤 Sove nan Galri / Pataje</button>
  <button class="btn-dl" id="btn-dl">⬇ Telechaje Fichye</button>
  <div class="tip" id="tip"></div>
  <div class="err" id="err"></div>
  <div class="close" onclick="window.close()">✕ Fèmen — retounen sou VideoDL</div>
</div>
<script>
const SRC="${streamSrc}";
let blob=null;
(async()=>{
  const fill=document.getElementById('fill');
  const pct=document.getElementById('pct');
  const loading=document.getElementById('loading');
  const vid=document.getElementById('vid');
  const saveBtn=document.getElementById('btn-save');
  const dlBtn=document.getElementById('btn-dl');
  const tip=document.getElementById('tip');
  const err=document.getElementById('err');
  try{
    const r=await fetch(SRC);
    if(!r.ok)throw new Error('Sèvè: '+r.status);
    const cl=r.headers.get('content-length');
    const reader=r.body.getReader();
    const chunks=[];
    let got=0;
    while(true){
      const{done,value}=await reader.read();
      if(done)break;
      chunks.push(value);
      got+=value.length;
      const mb=(got/1048576).toFixed(1);
      if(cl){const p=Math.min(99,Math.round(got/+cl*100));fill.style.width=p+'%';pct.textContent='Telechaje... '+p+'%';}
      else{fill.style.width=Math.min(90,got/5242880*100)+'%';pct.textContent='Telechaje... '+mb+' MB';}
    }
    blob=new Blob(chunks,{type:'video/mp4'});
    const bUrl=URL.createObjectURL(blob);
    vid.src=bUrl;
    fill.style.width='100%';
    pct.textContent='Prèt ✓';
    setTimeout(()=>loading.style.display='none',500);
    saveBtn.style.display='block';
    dlBtn.style.display='block';
    const ios=/iPad|iPhone|iPod/.test(navigator.userAgent);
    tip.innerHTML=ios?'📱 Tape <b style="color:#e8eaf0">Sove nan Galri</b> → chwazi <b style="color:#e8eaf0">Save to Photos</b>':'⬇ Klike pou telechaje oswa pataje fichye a';
    saveBtn.onclick=async()=>{
      if(navigator.share){
        try{
          const f=new File([blob],'video.mp4',{type:'video/mp4'});
          if(navigator.canShare&&navigator.canShare({files:[f]})){await navigator.share({files:[f],title:'Videyo'});return;}
        }catch(e){}
      }
      const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='video.mp4';a.click();
    };
    dlBtn.onclick=()=>{const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='video.mp4';a.click();};
  }catch(e){
    err.textContent='❌ '+e.message;
    pct.textContent='Echwe';
    fill.style.background='#f72585';
  }
})();
</script>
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
