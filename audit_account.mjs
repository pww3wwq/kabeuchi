#!/usr/bin/env node
// 単発アカウント精査ツール（X / Threads / lit.link）
// 用途: Bio + 固定ポスト + 直近投稿テキストを取得して訴求弱点分析の素材にする
//
// Usage:
//   node audit_account.mjs --urls "https://x.com/kfree00,https://x.com/k_ainews_jp"
//   node audit_account.mjs --urls-file urls.txt --out outputs/audit_2026-05-06.json

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const opts = { urls: [], urlsFile: null, out: null, cdpUrl: 'http://127.0.0.1:9222' };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--urls') opts.urls = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--urls-file') opts.urlsFile = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--cdp-url') opts.cdpUrl = argv[++i];
  }
  if (opts.urlsFile) {
    const txt = fs.readFileSync(opts.urlsFile, 'utf-8');
    opts.urls.push(...txt.split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#')));
  }
  return opts;
}

function log(msg) {
  console.log(`[audit ${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

async function auditOne(context, url) {
  log(`navigate ${url}`);
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(5000);

    // 投稿要素レンダリング待ち（X / Threads両対応セレクタ拡張）
    const isThreads = url.includes('threads.com') || url.includes('threads.net');
    const waitSel = isThreads
      ? 'article, [data-pressable-container], div[class*="x1ja2u2z"], div[role="link"]'
      : 'article[role="article"], [data-testid="tweetText"]';
    try {
      await page.waitForSelector(waitSel, { timeout: 20000 });
    } catch (e) {
      log(`[warn] post selector timeout for ${url}`);
    }

    // スクロールで投稿読み込み追加（5回、各2秒）
    for (let i = 0; i < 5; i++) {
      await page.evaluate(() => window.scrollBy(0, 2000));
      await page.waitForTimeout(2000);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(1500);

    const data = await page.evaluate(() => {
      const safe = (s) => (s || '').trim().slice(0, 1000);
      const ogTitle = document.querySelector('meta[property="og:title"]')?.content || '';
      const ogDesc = document.querySelector('meta[property="og:description"]')?.content || '';
      const ogImage = document.querySelector('meta[property="og:image"]')?.content || '';
      const title = document.title || '';

      // X固有
      const xName = document.querySelector('[data-testid="UserName"]')?.innerText || '';
      const xBio = document.querySelector('[data-testid="UserDescription"]')?.innerText || '';
      const xLocation = document.querySelector('[data-testid="UserLocation"]')?.innerText || '';
      const xUrl = document.querySelector('[data-testid="UserUrl"]')?.innerText || '';
      const xJoinedDate = document.querySelector('[data-testid="UserJoinDate"]')?.innerText || '';

      // 投稿テキスト（X: article[role="article"] からtweetText、Threads: [data-pressable-container]）
      const tweets = [];
      const articles = document.querySelectorAll('article[role="article"]');
      articles.forEach((art, i) => {
        if (i < 30) {
          const tt = art.querySelector('[data-testid="tweetText"]');
          const text = tt ? tt.innerText : art.innerText;
          if (text && text.trim().length > 5) {
            const isPinned = art.innerText.includes('固定') || art.innerText.includes('Pinned');
            tweets.push({ pinned: isPinned, text: safe(text) });
          }
        }
      });
      // Threads fallback: 複数セレクタ試行
      if (tweets.length === 0) {
        const seen = new Set();
        const threadsSelectors = [
          '[data-pressable-container]',
          'div[role="link"]',
          'main article',
          'div.x1ypdohk',
        ];
        for (const sel of threadsSelectors) {
          document.querySelectorAll(sel).forEach((el, i) => {
            if (tweets.length >= 30) return;
            const t = (el.innerText || el.textContent || '').trim();
            if (t.length > 30 && !seen.has(t)) {
              seen.add(t);
              tweets.push({ pinned: false, text: safe(t) });
            }
          });
          if (tweets.length > 0) break;
        }
      }

      // Bio取得（Threads: meta og:descriptionが信頼性高い + ヘッダーセクション）
      let threadsBio = '';
      const headerH1 = document.querySelector('main h1')?.innerText || '';
      const headerSection = document.querySelector('main > div > div > div')?.innerText || '';
      threadsBio = (ogDesc + ' / ' + headerH1 + ' / ' + headerSection).trim();

      // フォロー/フォロワー
      const followCounts = [];
      document.querySelectorAll('a[href$="/following"], a[href$="/followers"], a[href$="/verified_followers"]').forEach(el => {
        const t = el.innerText || el.textContent || '';
        if (t.trim()) followCounts.push(safe(t));
      });

      // 固定ポスト=tweets配列に pinned:true で混入
      const pinned = tweets.filter(t => t.pinned).map(t => t.text);

      // body innerText（最初の8000字、後でAI解析用）
      const fullText = document.body ? document.body.innerText.slice(0, 12000) : '';

      return {
        url: location.href,
        title: safe(title),
        ogTitle: safe(ogTitle),
        ogDesc: safe(ogDesc),
        ogImage,
        xName: safe(xName),
        xBio: safe(xBio),
        threadsBio: safe(threadsBio),
        xLocation: safe(xLocation),
        xUrl: safe(xUrl),
        xJoinedDate: safe(xJoinedDate),
        tweets: tweets.slice(0, 30),
        followCounts: followCounts.slice(0, 10),
        pinned,
        fullText,
      };
    });

    return { input: url, ok: true, data };
  } catch (e) {
    return { input: url, ok: false, error: e.message };
  } finally {
    await page.close().catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.urls.length === 0) { console.error('--urls or --urls-file required'); process.exit(1); }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outFile = opts.out || `outputs/audit_${stamp}.json`;
  const outFull = path.isAbsolute(outFile) ? outFile : path.join(process.cwd(), outFile);
  fs.mkdirSync(path.dirname(outFull), { recursive: true });

  log(`connecting ${opts.cdpUrl}`);
  const browser = await chromium.connectOverCDP(opts.cdpUrl);
  const context = browser.contexts()[0];
  if (!context) throw new Error('no context');

  const results = [];
  for (const url of opts.urls) {
    const r = await auditOne(context, url);
    results.push(r);
    fs.writeFileSync(outFull, JSON.stringify(results, null, 2), 'utf-8');
    log(`saved ${results.length}/${opts.urls.length}`);
  }
  log(`done: ${outFull}`);
  await browser.close().catch(() => {});
}

main().catch(e => { console.error(e); process.exit(1); });
