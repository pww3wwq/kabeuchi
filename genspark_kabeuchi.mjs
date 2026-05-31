#!/usr/bin/env node
// Genspark多モデル壁打ち CLI（MCP不要、Brave CDP直接接続版）
// 用途: Playwright MCP切断時の/壁打ち代替、将来の他用途流用
//
// Usage:
//   node genspark_kabeuchi.mjs --prompt-file prompts/foo.txt
//   node genspark_kabeuchi.mjs --prompt-file prompts/foo.txt --models "o3-pro,GPT-5.5"
//   echo "プロンプト本体" | node genspark_kabeuchi.mjs --stdin
//
// Options:
//   --prompt-file <path>   プロンプトファイル（UTF-8）
//   --prompt <text>        プロンプト直接指定
//   --stdin                stdinから読む
//   --models <csv>         デフォルト: "o3-pro,GPT-5.5,Gemini 3.1 Pro Preview"
//   --cdp-url <url>        デフォルト: http://127.0.0.1:9222
//   --out-dir <path>       デフォルト: outputs/<timestamp>
//   --gather-wait <sec>    送信→回収の最初の待機（デフォルト60）

import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

// ---------- 引数パース ----------
function parseArgs(argv) {
  const opts = {
    promptFile: null,
    prompt: null,
    stdin: false,
    models: ['o3-pro', 'GPT-5.5', 'Gemini 3.1 Pro Preview'],
    cdpUrl: 'http://127.0.0.1:9222',
    outDir: null,
    gatherWait: 60,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--prompt-file') opts.promptFile = argv[++i];
    else if (a === '--prompt') opts.prompt = argv[++i];
    else if (a === '--stdin') opts.stdin = true;
    else if (a === '--models') opts.models = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--cdp-url') opts.cdpUrl = argv[++i];
    else if (a === '--out-dir') opts.outDir = argv[++i];
    else if (a === '--gather-wait') opts.gatherWait = parseInt(argv[++i], 10);
  }
  return opts;
}

async function readStdin() {
  return await new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => resolve(data));
  });
}

function ts() {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

function log(msg) {
  console.log(`[kabeuchi ${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

// ---------- モデル切替（JS evaluate直接） ----------
async function switchModel(page, modelName) {
  // Step A: ドロップダウン開く
  const opened = await page.evaluate(() => {
    const btn = document.querySelector('.model-selection-button');
    if (btn) { btn.click(); return true; }
    return false;
  });
  if (!opened) return { ok: false, reason: 'dropdown button not found' };
  await page.waitForTimeout(800);

  // Step B: 対象モデル選択
  const selected = await page.evaluate((name) => {
    const target = document.querySelector(`img[alt="${name}"]`);
    if (target) {
      const option = target.closest('div[class]');
      if (option) { option.click(); return true; }
    }
    // fallback: textContentマッチ
    const items = document.querySelectorAll('.model-selection-button + * div, [role="menuitem"], [class*="model"] [class*="item"]');
    for (const el of items) {
      if (el.textContent && el.textContent.trim().includes(name)) {
        el.click();
        return true;
      }
    }
    return false;
  }, modelName);
  if (!selected) return { ok: false, reason: `model "${modelName}" not found in dropdown` };
  await page.waitForTimeout(500);

  // Step C: 確認
  const current = await page.evaluate(() => {
    const btn = document.querySelector('.model-selection-button');
    return btn ? btn.textContent.trim() : 'unknown';
  });
  return { ok: true, current };
}

// ---------- プロンプト送信 ----------
async function sendPrompt(page, prompt) {
  // textareaのセレクタ複数試行
  const selectors = [
    'textarea[placeholder*="何でも"]',
    'textarea[placeholder*="尋ねて"]',
    'textarea',
    '[contenteditable="true"]',
  ];
  let typed = false;
  for (const sel of selectors) {
    const el = await page.$(sel);
    if (el) {
      await el.click();
      // fill()は値を直接set→改行が送信Enterとして誤発火しない
      await el.fill(prompt);
      typed = true;
      break;
    }
  }
  if (!typed) throw new Error('textbox not found');

  // 送信ボタン or Enter
  await page.waitForTimeout(500);
  // 送信ボタン優先（textareaに残ってても確実）
  const sendBtn = await page.$('button[type="submit"], button[aria-label*="送信"], button[aria-label*="Send"], button.send-button');
  if (sendBtn) {
    await sendBtn.click();
  } else {
    await page.keyboard.press('Enter');
  }
  await page.waitForTimeout(2000);

  // URL変化を待つ（/agents?id=xxx になる）
  for (let i = 0; i < 20; i++) {
    const url = page.url();
    if (url.includes('id=') || url.includes('/chat/')) return url;
    await page.waitForTimeout(500);
  }
  return page.url();
}

// ---------- 応答回収 ----------
async function harvest(page) {
  return await page.evaluate(() => {
    const pp = [];
    document.querySelectorAll('p').forEach(p => {
      const t = p.textContent.trim();
      if (t) pp.push(t);
    });
    const fullText = document.body ? document.body.innerText.substring(0, 30000) : '';
    return { paragraphs: pp.join('\n\n'), fullText };
  });
}

// ---------- 1モデル送信 ----------
async function sendToModel(context, modelName, prompt) {
  log(`[${modelName}] new tab`);
  const page = await context.newPage();
  try {
    await page.goto('https://www.genspark.ai/agents?type=ai_chat', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(3000);

    log(`[${modelName}] switching model`);
    const sw = await switchModel(page, modelName);
    if (!sw.ok) {
      log(`[${modelName}] WARN: model switch failed: ${sw.reason}, continuing with default`);
    } else {
      log(`[${modelName}] model now: ${sw.current}`);
    }

    log(`[${modelName}] sending prompt (${prompt.length} chars)`);
    const url = await sendPrompt(page, prompt);
    log(`[${modelName}] URL: ${url}`);

    return { model: modelName, url, error: null };
  } catch (e) {
    log(`[${modelName}] ERROR: ${e.message}`);
    return { model: modelName, url: page.url(), error: e.message };
  } finally {
    await page.close().catch(() => {});
  }
}

// ---------- 1モデル回収 ----------
async function gatherFromModel(context, modelName, url, retries = 2, retryWait = 30) {
  if (!url) return { model: modelName, response: '', note: 'no url' };
  log(`[${modelName}] gather attempt 1: ${url}`);
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(8000);

    let result = await harvest(page);
    let attempt = 1;
    while ((!result.paragraphs || result.paragraphs.length < 200) && attempt <= retries) {
      log(`[${modelName}] response too short (${result.paragraphs.length}), waiting ${retryWait}s for retry ${attempt + 1}`);
      await page.waitForTimeout(retryWait * 1000);
      result = await harvest(page);
      attempt++;
    }
    return {
      model: modelName,
      url,
      response: result.paragraphs,
      fullText: result.fullText,
      attempts: attempt,
    };
  } catch (e) {
    return { model: modelName, url, response: '', error: e.message };
  } finally {
    await page.close().catch(() => {});
  }
}

// ---------- メインフロー ----------
async function main() {
  const opts = parseArgs(process.argv);

  // プロンプト取得
  let prompt = '';
  if (opts.promptFile) prompt = fs.readFileSync(opts.promptFile, 'utf-8');
  else if (opts.prompt) prompt = opts.prompt;
  else if (opts.stdin) prompt = await readStdin();
  else {
    console.error('ERROR: --prompt-file / --prompt / --stdin のいずれか必須');
    process.exit(1);
  }
  prompt = prompt.trim();
  if (!prompt) { console.error('ERROR: empty prompt'); process.exit(1); }

  // 出力ディレクトリ
  const stamp = ts();
  const outDir = opts.outDir || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\//, '')), 'outputs', stamp);
  fs.mkdirSync(outDir, { recursive: true });
  log(`output dir: ${outDir}`);
  fs.writeFileSync(path.join(outDir, 'prompt.txt'), prompt, 'utf-8');

  // CDP接続
  log(`connecting to CDP: ${opts.cdpUrl}`);
  const browser = await chromium.connectOverCDP(opts.cdpUrl);
  const contexts = browser.contexts();
  const context = contexts[0];
  if (!context) { throw new Error('no browser context found'); }

  // 各モデル送信
  const sendResults = [];
  for (const m of opts.models) {
    const r = await sendToModel(context, m, prompt);
    sendResults.push(r);
    fs.writeFileSync(path.join(outDir, 'send_results.json'), JSON.stringify(sendResults, null, 2), 'utf-8');
  }

  // 待機
  log(`waiting ${opts.gatherWait}s before harvest`);
  await new Promise(r => setTimeout(r, opts.gatherWait * 1000));

  // 各モデル回収（推論モデル順に長く待つ）
  const harvests = [];
  // Geminiから順番に回収（早い→遅い）
  const order = [...sendResults].sort((a, b) => {
    const score = (m) => {
      if (m.includes('Gemini')) return 0;
      if (m.includes('GPT')) return 1;
      if (m.includes('o3')) return 2;
      return 3;
    };
    return score(a.model) - score(b.model);
  });
  for (const sr of order) {
    const retries = sr.model.includes('o3') ? 3 : sr.model.includes('GPT') ? 2 : 1;
    const retryWait = sr.model.includes('o3') ? 60 : 30;
    const h = await gatherFromModel(context, sr.model, sr.url, retries, retryWait);
    harvests.push(h);
    fs.writeFileSync(path.join(outDir, 'harvests.json'), JSON.stringify(harvests, null, 2), 'utf-8');
  }

  // markdown レポート
  let md = `# 壁打ちレポート（Genspark CLI実行）\n\n`;
  md += `- 実行: ${stamp}\n- モデル: ${opts.models.join(', ')}\n\n`;
  md += `## プロンプト\n\n\`\`\`\n${prompt.slice(0, 2000)}${prompt.length > 2000 ? '\n...(truncated)' : ''}\n\`\`\`\n\n`;
  for (const h of harvests) {
    md += `---\n\n## ${h.model}\n`;
    md += `URL: ${h.url}\n`;
    if (h.error) md += `\nERROR: ${h.error}\n\n`;
    if (h.response) md += `\n${h.response}\n\n`;
    else md += `\n(応答取得失敗、fullText冒頭): ${(h.fullText || '').slice(0, 500)}\n\n`;
  }
  fs.writeFileSync(path.join(outDir, 'report.md'), md, 'utf-8');
  log(`report saved: ${outDir}/report.md`);

  await browser.close().catch(() => {});
  log('done');
}

main().catch(e => { console.error(e); process.exit(1); });
