// Coleta as métricas do TikTok e salva em data.json + thumbs/.
// Uso: npm run update   (ou: node fetch-tiktok.mjs)
// Variáveis opcionais:
//   TIKTOK_USER=beatrizvlrr     perfil a coletar
//   BROWSER_CHANNEL=msedge      usa o Edge/Chrome instalado em vez do Chromium do Playwright
//   HEADLESS=0                  abre a janela do navegador (útil pra depurar)

import { chromium } from 'playwright';
import sharp from 'sharp';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const USER = process.env.TIKTOK_USER || 'beatrizvlrr';
const DATA_FILE = path.join(ROOT, 'data.json');
const THUMBS = path.join(ROOT, 'thumbs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (...v) => Math.max(0, ...v.map((x) => Number(x || 0)).filter(Number.isFinite));

async function readPrevious() {
  try { return JSON.parse(await fs.readFile(DATA_FILE, 'utf8')); } catch { return null; }
}

function slimVideo(it) {
  const s = it.stats || {}, s2 = it.statsV2 || {};
  return {
    id: String(it.id),
    desc: it.desc || '',
    createTime: Number(it.createTime) || 0,
    duration: it.video?.duration || 0,
    width: it.video?.width || 0,
    height: it.video?.height || 0,
    views: num(s.playCount, s2.playCount),
    likes: num(s.diggCount, s2.diggCount),
    comments: num(s.commentCount, s2.commentCount),
    shares: num(s.shareCount, s2.shareCount),
    saves: num(s.collectCount, s2.collectCount),
    // cover = capa escolhida pela criadora, em resolução original (tplv-tiktokx-origin).
    // originCover é o 1º frame do vídeo (geralmente preto em edits), então fica só de reserva.
    _covers: [it.video?.cover, it.video?.dynamicCover, it.video?.originCover].filter(Boolean),
  };
}

async function download(request, urls, destBase) {
  for (const url of urls) {
    try {
      const res = await request.get(url, { headers: { referer: 'https://www.tiktok.com/' }, timeout: 30000 });
      if (!res.ok()) continue;
      // Converte pra WebP de alta qualidade (até 1600px no lado maior): nítido e leve
      const file = `${destBase}.webp`;
      await sharp(await res.body())
        .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 86, effort: 5 })
        .toFile(file);
      return file;
    } catch { /* tenta a próxima url */ }
  }
  return null;
}

async function existingThumb(id) {
  for (const ext of ['webp']) {
    const f = path.join(THUMBS, `${id}.${ext}`);
    try { await fs.access(f); return f; } catch {}
  }
  return null;
}

async function main() {
  await fs.mkdir(THUMBS, { recursive: true });
  await fs.mkdir(path.join(ROOT, 'assets'), { recursive: true });
  const previous = await readPrevious();

  const browser = await chromium.launch({
    headless: process.env.HEADLESS !== '0',
    channel: process.env.BROWSER_CHANNEL || undefined,
    args: ['--disable-blink-features=AutomationControlled'],
  });
  const context = await browser.newContext({
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    viewport: { width: 1366, height: 900 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  const items = new Map();
  let hasMore = true;
  page.on('response', async (res) => {
    if (!res.url().includes('/api/post/item_list')) return;
    try {
      const j = await res.json();
      (j.itemList || []).forEach((it) => items.set(String(it.id), it));
      hasMore = !!j.hasMore;
    } catch {}
  });

  console.log(`Abrindo perfil @${USER}...`);
  await page.goto(`https://www.tiktok.com/@${USER}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('#__UNIVERSAL_DATA_FOR_REHYDRATION__', { state: 'attached', timeout: 30000 });

  const userInfo = await page.evaluate(() => {
    const d = JSON.parse(document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__').textContent);
    return d.__DEFAULT_SCOPE__?.['webapp.user-detail']?.userInfo || null;
  });
  if (!userInfo?.user) throw new Error('Não consegui ler os dados do perfil (TikTok pode ter bloqueado o acesso).');
  const st = userInfo.statsV2 || userInfo.stats || {};
  const st1 = userInfo.stats || {};

  // Rola até carregar todos os vídeos
  await page.waitForTimeout(3000);
  await page.keyboard.press('Escape').catch(() => {});
  let lastCount = -1, still = 0;
  for (let i = 0; i < 80 && hasMore; i++) {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await sleep(1500);
    if (items.size === lastCount) { if (++still >= 6) break; } else { still = 0; lastCount = items.size; }
  }

  // Pega os IDs dos tiles na página e completa os que faltaram pela página do vídeo
  const tileIds = await page.$$eval('[data-e2e="user-post-item"] a[href*="/video/"]',
    (as) => as.map((a) => a.href.split('/video/')[1].split(/[?#/]/)[0]));
  const missing = [...new Set(tileIds)].filter((id) => !items.has(id));
  if (missing.length) console.log(`Buscando ${missing.length} vídeo(s) individualmente...`);
  for (const id of missing) {
    const it = await page.evaluate(async ({ user, id }) => {
      try {
        const h = await (await fetch(`/@${user}/video/${id}`)).text();
        const m = h.match(/<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);
        return JSON.parse(m[1]).__DEFAULT_SCOPE__['webapp.video-detail'].itemInfo.itemStruct;
      } catch { return null; }
    }, { user: USER, id });
    if (it) items.set(String(it.id), it);
  }
  console.log(`Vídeos coletados: ${items.size} (perfil diz ${st.videoCount})`);

  // Mantém vídeos antigos que por algum motivo não vieram dessa vez
  const videos = new Map();
  for (const v of previous?.videos || []) videos.set(v.id, v);
  for (const it of items.values()) {
    const v = slimVideo(it);
    videos.set(v.id, { ...(videos.get(v.id) || {}), ...v });
  }

  // Baixa thumbnails novas (as URLs do TikTok expiram, então guardamos uma cópia)
  let downloaded = 0;
  for (const v of videos.values()) {
    const have = await existingThumb(v.id);
    if (have) { v.thumb = path.relative(ROOT, have).replaceAll('\\', '/'); }
    else if (v._covers?.length) {
      const f = await download(context.request, v._covers, path.join(THUMBS, v.id));
      if (f) { v.thumb = path.relative(ROOT, f).replaceAll('\\', '/'); downloaded++; }
    }
    delete v._covers;
  }
  console.log(`Thumbnails novas baixadas: ${downloaded}`);

  let avatar = previous?.profile?.avatar || null;
  const av = await download(context.request, [userInfo.user.avatarLarger, userInfo.user.avatarMedium].filter(Boolean), path.join(ROOT, 'assets', 'avatar'))
    .catch(() => null);
  if (av) avatar = path.relative(ROOT, av).replaceAll('\\', '/');

  await browser.close();

  const list = [...videos.values()].sort((a, b) => b.createTime - a.createTime);
  const totalViews = list.reduce((s, v) => s + (v.views || 0), 0);
  const totalLikesVideos = list.reduce((s, v) => s + (v.likes || 0), 0);

  const data = {
    updatedAt: new Date().toISOString(),
    profile: {
      username: userInfo.user.uniqueId || USER,
      nickname: userInfo.user.nickname || USER,
      bio: userInfo.user.signature || '',
      avatar,
      followers: num(st.followerCount, st1.followerCount),
      following: num(st.followingCount, st1.followingCount),
      likes: num(st.heartCount, st.heart, st1.heartCount, st1.heart, totalLikesVideos),
      videoCount: num(st.videoCount, st1.videoCount),
      totalViews,
    },
    videos: list,
  };

  // Segurança: se a coleta veio muito incompleta, não estraga os dados bons anteriores
  if (previous && list.length < (previous.videos?.length || 0) * 0.5) {
    throw new Error('Coleta incompleta — data.json anterior mantido.');
  }

  await fs.writeFile(DATA_FILE, JSON.stringify(data, null, 1));
  console.log(`OK! ${data.profile.followers} seguidores · ${totalViews} views · ${data.profile.likes} curtidas`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
