// Investment Agent - cloud alert checker (runs in GitHub Actions)
// Reads the portfolio from the private Gist, checks market alerts, sends them to Telegram.
// Alert state is kept in the same Gist (file: alert_state.json) so each crossing fires only once.
// v45: MA150 slope (10 trading days) in alerts, Israeli/manual-price securities skipped,
//      moving averages written to alert_state.json ("ma") so the app can show them immediately,
//      manual runs send an above/below MA150 summary per account.

const GIST_TOKEN = process.env.GIST_TOKEN;
const GIST_ID    = process.env.GIST_ID;
const TG_TOKEN   = process.env.TG_TOKEN;
const TG_CHAT    = process.env.TG_CHAT;
const DRY_RUN    = process.env.DRY_RUN === '1';
const COOLDOWN_MS = 6 * 60 * 60 * 1000; // same ticker+type at most once per 6 hours
const ENABLE_RSI_SUPPORT = false;       // set to true to also get RSI and support-break alerts
const SLOPE_DAYS = 10;                  // MA150 slope = MA150 today vs MA150 ten trading days ago

// ---------- indicators (same math as the app) ----------
export function calcMA(arr, n) { if (arr.length < n) return null; return arr.slice(-n).reduce((a, b) => a + b, 0) / n; }
export function calcRSI(arr, n = 14) {
  if (arr.length < n + 1) return null;
  const ch = arr.slice(1).map((c, i) => c - arr[i]);
  const rc = ch.slice(-n);
  let g = 0, l = 0;
  rc.forEach(c => c > 0 ? g += c : l += Math.abs(c));
  const ag = g / n, al = l / n;
  return al === 0 ? 100 : 100 - (100 / (1 + ag / al));
}
export function analyze(closes) {
  if (!closes || closes.length < 20) return null;
  const ma150 = calcMA(closes, 150);
  const ma200 = calcMA(closes, 200);
  const rsi = calcRSI(closes);
  // MA150 ten trading days ago -> slope of the average
  const ma150Prev = closes.length >= 150 + SLOPE_DAYS ? calcMA(closes.slice(0, -SLOPE_DAYS), 150) : null;
  const slopePct = (ma150 && ma150Prev) ? (ma150 - ma150Prev) / ma150Prev * 100 : null;
  // support = lowest close of the previous 20 completed bars (excludes the live bar, otherwise a break can never be detected)
  const prior = closes.slice(-21, -1);
  const support = prior.length ? Math.min(...prior) : null;
  return { ma150, ma150Prev, slopePct, ma200, rsi, support };
}

// Same fields/logic as the app's analyzeSimple, so the app can use these values as-is
export function appAnalysis(closes) {
  if (!closes || closes.length < 20) return null;
  const p = closes[closes.length - 1];
  const ma50 = calcMA(closes, 50), ma150 = calcMA(closes, 150), ma200 = calcMA(closes, 200);
  const rsi = calcRSI(closes);
  const last20 = closes.slice(-20);
  let status = 'NEUTRAL';
  if (ma200 && rsi !== null) {
    if (p > ma200 && rsi < 70) status = 'STRONG';
    if (rsi > 75) status = 'OVERBOUGHT';
    if (p < ma200) status = 'WEAK';
    if (ma50 && ma150 && p > ma50 && ma50 > ma150 && ma150 > ma200 && rsi < 65) status = 'STRONG';
  }
  const ma150Prev = closes.length >= 150 + SLOPE_DAYS ? calcMA(closes.slice(0, -SLOPE_DAYS), 150) : null;
  return { price: p, ma50, ma150, ma150Prev, ma200, rsi, support: Math.min(...last20), resistance: Math.max(...last20), status };
}

// ---------- alert rules (same rules as the app's checkAlerts) ----------
export function slopeText(a) {
  if (a.slopePct == null) return '';
  return a.slopePct > 0
    ? `\nממוצע 150 בעלייה ↗ (${a.slopePct.toFixed(2)}% ב-${SLOPE_DAYS} ימים)`
    : `\nממוצע 150 בירידה ↘ (${a.slopePct.toFixed(2)}% ב-${SLOPE_DAYS} ימים)`;
}
export function evaluate(ticker, price, a, prev) {
  const out = [];
  if (!a || !price || !prev) return out;
  if (a.ma150 && prev.ma150) {
    if (prev.price < prev.ma150 && price >= a.ma150) {
      const rising = a.slopePct != null && a.slopePct > 0;
      const verdict = a.slopePct == null ? '' : rising ? '\n✅ הממוצע בעלייה — כניסה אפשרית' : '\n⚠ הממוצע בירידה — לא מומלץ להיכנס (חציה בלי מגמה)';
      out.push({ type: 'MA150_UP', text: `${ticker} חצה מעלה את ממוצע 150 ($${a.ma150.toFixed(2)}) 🚀${slopeText(a)}${verdict}` });
    }
    if (prev.price > prev.ma150 && price <= a.ma150) {
      const falling = a.slopePct != null && a.slopePct <= 0;
      const verdict = a.slopePct == null ? '' : falling ? '\n🔴 הממוצע בירידה — יציאה אפשרית' : '\nℹ הממוצע עדיין בעלייה — ייתכן תיקון/רעש, לא בהכרח יציאה';
      out.push({ type: 'MA150_DN', text: `${ticker} ירד מתחת לממוצע 150 ($${a.ma150.toFixed(2)}) ⚠${slopeText(a)}${verdict}` });
    }
  }
  if (a.ma200 && prev.ma200) {
    if (prev.price < prev.ma200 && price >= a.ma200) out.push({ type: 'MA200_UP', text: `${ticker} חצה מעלה את ממוצע 200 ($${a.ma200.toFixed(2)}) 🚀` });
    if (prev.price > prev.ma200 && price <= a.ma200) out.push({ type: 'MA200_DN', text: `${ticker} ירד מתחת לממוצע 200 ($${a.ma200.toFixed(2)}) ⚠` });
  }
  if (ENABLE_RSI_SUPPORT) {
    if (a.rsi > 75 && prev.rsi <= 75) out.push({ type: 'RSI_OB', text: `${ticker} RSI הגיע ל-${a.rsi.toFixed(1)} — אזור over-bought` });
    if (a.support && price < a.support && prev.price >= a.support) out.push({ type: 'SUP_BRK', text: `${ticker} שבר תמיכה ב-$${a.support.toFixed(2)}` });
  }
  return out;
}

// One line per security for the manual-run summary: above/below MA150 + slope
export function ma150Line(ticker, price, a) {
  if (!a || !a.ma150 || !price) return null;
  const gap = (price - a.ma150) / a.ma150 * 100;
  const arrow = a.slopePct == null ? '' : a.slopePct > 0 ? ' ↗' : ' ↘';
  return { gap, text: `${gap >= 0 ? '▲' : '▼'} ${ticker} ${gap >= 0 ? '+' : ''}${gap.toFixed(1)}%${arrow}  (MA150 ${a.ma150.toFixed(2)})` };
}

// ---------- data ----------
async function fetchYahoo(ticker) {
  const urls = [
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=1y`,
    `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=1y`,
  ];
  for (const url of urls) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; InvestmentAgent/1.0)' } });
      if (!r.ok) continue;
      const d = await r.json();
      const res = d?.chart?.result?.[0];
      const closes = (res?.indicators?.quote?.[0]?.close || []).filter(c => c != null);
      const price = res?.meta?.regularMarketPrice ?? closes[closes.length - 1];
      if (closes.length >= 20 && price) return { closes, price };
    } catch (e) { /* try next */ }
  }
  return null;
}

async function gistGet() {
  const r = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
    headers: { Authorization: `token ${GIST_TOKEN}`, 'User-Agent': 'investment-agent' }
  });
  if (!r.ok) throw new Error(`Gist read failed: HTTP ${r.status}`);
  return r.json();
}

async function gistSaveState(state) {
  const r = await fetch(`https://api.github.com/gists/${GIST_ID}`, {
    method: 'PATCH',
    headers: { Authorization: `token ${GIST_TOKEN}`, 'User-Agent': 'investment-agent', 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: { 'alert_state.json': { content: JSON.stringify(state, null, 2) } } })
  });
  if (!r.ok) throw new Error(`Gist state save failed: HTTP ${r.status}`);
}

async function tgSend(text) {
  if (DRY_RUN) { console.log('[DRY_RUN] would send:', text); return; }
  const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: TG_CHAT, text })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.ok) throw new Error(`Telegram failed: ${d.description || r.status}`);
}

// ---------- main ----------
export async function main() {
  for (const [k, v] of Object.entries({ GIST_TOKEN, GIST_ID, TG_TOKEN, TG_CHAT })) {
    if (!v) throw new Error(`Missing secret: ${k}`);
  }
  const gist = await gistGet();
  const raw = gist.files?.['investment_data.json']?.content;
  if (!raw) throw new Error('investment_data.json not found in Gist');
  const securities = JSON.parse(raw).securities || [];
  const state = gist.files?.['alert_state.json']?.content ? JSON.parse(gist.files['alert_state.json'].content) : { tickers: {}, lastSent: {} };
  state.tickers ||= {}; state.lastSent ||= {}; state.ma ||= {};

  // Israeli funds/bonds imported from the bank file have no live feed (noLive) — skip them
  const live = securities.filter(s => s.ticker && !s.noLive);
  const tickers = [...new Set(live.map(s => s.ticker))];
  const accountsOf = {};   // ticker -> accounts that hold it (holdings only)
  for (const s of live) if (s.list === 'holdings' && s.account) (accountsOf[s.ticker] ||= new Set()).add(s.account);

  let ok = 0, failed = [], sent = 0;
  const now = Date.now();
  const summary = {};      // account -> [{gap,text}]

  for (const ticker of tickers) {
    const data = await fetchYahoo(ticker);
    await new Promise(r => setTimeout(r, 300));
    if (!data) { failed.push(ticker); continue; }
    ok++;
    const a = analyze(data.closes);
    const alerts = evaluate(ticker, data.price, a, state.tickers[ticker]);
    for (const al of alerts) {
      const key = `${ticker}|${al.type}`;
      if (state.lastSent[key] && now - state.lastSent[key] < COOLDOWN_MS) continue;
      await tgSend(`📈 ${ticker}\n${al.text}`);
      state.lastSent[key] = now;
      sent++;
    }
    if (a) state.tickers[ticker] = { price: data.price, ma150: a.ma150 || 0, ma200: a.ma200 || 0, rsi: a.rsi ?? 50 };
    const full = appAnalysis(data.closes);
    if (full) state.ma[ticker] = { ts: now, ...full };   // lets the app show averages immediately (even on the phone)
    const line = ma150Line(ticker, data.price, a);
    if (line) for (const acc of (accountsOf[ticker] || [])) (summary[acc] ||= []).push(line);
  }

  console.log(`checked=${ok} failed=${failed.length} sent=${sent}`);
  if (failed.length) console.log('no data for:', failed.join(', '));
  if (ok === 0) throw new Error('No price data for any ticker');
  if (!DRY_RUN) await gistSaveState(state);

  // Manual runs (Run workflow button) also send a short status message, so you can confirm Telegram works,
  // followed by an above/below-MA150 summary per account.
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    const extra = failed.length ? `, ${failed.length} ללא נתונים (${failed.join(', ')})` : '';
    await tgSend(`✅ בדיקת התראות ידנית: נבדקו ${ok} ניירות${extra}`);
    for (const acc of Object.keys(summary).sort()) {
      const lines = summary[acc].sort((x, y) => y.gap - x.gap).map(l => l.text);
      await tgSend(`📊 חשבון ${acc} — מול ממוצע 150\n(▲ מעל, ▼ מתחת · ↗ ממוצע עולה, ↘ ממוצע יורד)\n\n${lines.join('\n')}`);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(e => { console.error(e.message); process.exit(1); });
}
