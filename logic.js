/**
 * logic.js — 余裕診断 Vr13
 * =========================================
 * 役割: 状態管理・採点ロジック・画面遷移・API呼び出し
 * ルール:
 *   - 質問文・AIプロンプト文字列は data.js に書く
 *   - CSSクラス名の付け外し（UI状態）はここでよい
 *   - Codexで採点ロジックを変更する時はこのファイルだけ触る
 * 依存: data.js（RANKS, AXES, buildSessionPrompt 等）
 * =========================================
 */

// ============================================================
// ユーティリティ
// ============================================================
const $ = id => document.getElementById(id);
const wait = ms => new Promise(r => setTimeout(r, ms));
const esc = t => (t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');

// ============================================================
// ローカル採点ヘルパー（35点満点 / 1軸=最大7点）
// ============================================================
// now（状態認識）採点: 0〜2点
//   ・multi-select: 未回答=0, 1個=1, 2個以上=2
//   ・自由記述: 空=0, 抽象的（短文）=1, 具体的（状況・感情語あり or 20文字以上）=2
function computeScoreNow(ans) {
  const p = ans.probe;
  if (p && p.isFreeNow) {
    const t = (ans.nowText || '').trim();
    if (t.length === 0) return 0;
    const concreteMarkers = /感|思|辛|嬉|楽|悲|不安|焦|安心|怖|寂|心|場面|時間|とき|場所|人|関係|信頼|家族|仕事|仲間|友|自分|から|ので|ため|ように|気持|状況/;
    if (t.length >= 20 || concreteMarkers.test(t)) return 2;
    return 1;
  }
  const n = ans.nowCount || 0;
  return n >= 2 ? 2 : n === 1 ? 1 : 0;
}

// want to 採点: 0〜1点
//   ・未回答=0, 記述あり=1（choice④の最低保証ルールは廃止）
//   ・deepText（深掘り記述）優先、なければ wantText で判定
function computeScoreWant(ans) {
  const wantTextForScore = (ans.deepText || ans.wantText || '').trim();
  return wantTextForScore.length > 0 ? 1 : 0;
}

// ============================================================
// アプリ状態（State）
// ============================================================
let currentAxis = 0;      // 現在の軸インデックス（0〜4）
let phase = 'choice';     // 'choice' | 'probe'
let selectedChoice = -1;  // PHASE1の選択インデックス（0〜3）
let multiSel = new Set(); // PHASE2 now の複数選択セット
let stepData = {};        // STEPフローのラジオ選択値 { key: value }
let freeNowText = '';     // 自由記述テキスト（isFreeNow用）
let answers = [];         // 全軸の回答配列
let aiLogs = [];          // AIセッション返しのログ

// ============================================================
// 画面遷移
// ============================================================
function showScreen(id) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  $(id).classList.add('active');
  window.scrollTo(0, 0);
}

function startDiagnosis() {
  currentAxis = 0; phase = 'choice'; selectedChoice = -1;
  multiSel = new Set(); stepData = {}; freeNowText = '';
  answers = []; aiLogs = [];
  showScreen('screen-q');
  renderQuestion();
}

function restart() { startDiagnosis(); }

// ============================================================
// プログレスバー更新
// ============================================================
function updateProgress() {
  const pct = Math.round(currentAxis / AXES.length * 100);
  $('prog-fill').style.width = pct + '%';
  $('topbar-count').textContent = currentAxis + '/5';
  $('prog-steps').innerHTML = AXES.map((_, i) =>
    `<div class="ps ${i < currentAxis ? 'done' : i === currentAxis ? 'cur' : ''}"></div>`
  ).join('');
}

// ============================================================
// PHASE 1: 現在地を選ぶ（4択）
// ============================================================
function renderQuestion() {
  updateProgress();
  const ax = AXES[currentAxis];
  selectedChoice = -1;
  $('btn-next').classList.remove('ready');

  let h = `<div class="axis-badge ${ax.badge}"><span style="font-size:17px">${ax.icon}</span> 軸${ax.id}｜${ax.label}</div>
  <div class="q-step">PHASE 1 — 現在地を選ぶ</div>
  <div class="q-text">${ax.q.replace(/\n/g, '<br>')}</div>`;
  ax.choices.forEach((c, i) => {
    h += `<button class="choice-btn" onclick="selectChoice(${i})"><span class="cn">${i + 1}</span>${c}</button>`;
  });

  const el = $('q-content');
  el.innerHTML = h;
  el.classList.remove('anim'); void el.offsetWidth; el.classList.add('anim');
  phase = 'choice';
}

function selectChoice(idx) {
  selectedChoice = idx;
  document.querySelectorAll('.choice-btn').forEach((b, i) => b.classList.toggle('selected', i === idx));
  $('btn-next').classList.add('ready');
}

// ============================================================
// PHASE 2: 深掘り（now複数選択 + want to/STEPフロー）
// ============================================================
function renderProbe() {
  const ax = AXES[currentAxis];
  const p = ax.probes[selectedChoice];
  multiSel = new Set(); stepData = {}; freeNowText = '';
  $('btn-next').classList.remove('ready');

  // PHASE1選択プレビュー
  const phase1Preview = `<div style="background:var(--washi2);border:1px solid var(--karasu);border-radius:2px;padding:12px 14px;margin-bottom:16px;"><div style="font-size:9px;letter-spacing:.18em;color:var(--ink3);font-weight:700;margin-bottom:4px;">▶ PHASE 1 で選んだ現在地</div><div style="font-size:13px;color:var(--ink2);font-weight:700;">${ax.choices[selectedChoice]}</div></div>`;

  // now エリア
  let nowHtml = '';
  if (p.isFreeNow) {
    nowHtml = `<div class="divider"><span>PHASE 2 — 深掘り</span></div>
    <div class="text-block">
      <div class="text-block-head now-h"><span class="tb-num tb-now-num">今</span><div class="tb-label-wrap"><div class="tb-label now-lbl">${p.nowFreeQ}</div><div class="tb-sub">思いつくままに書いてください</div></div></div>
      <div class="text-block-body"><textarea id="ta-now-free" placeholder="${p.nowFreePh}" oninput="checkReady()"></textarea></div>
    </div>`;
  } else {
    const nowChoices = ax.id === 5 ? (ax.nowChoicesByPhase?.[selectedChoice] || ax.nowChoices || []) : ax.nowChoices || [];
    const nowQ = ax.id === 5 ? (ax.nowQByPhase?.[selectedChoice] || ax.nowQ) : ax.nowQ;
    nowHtml = `<div class="divider"><span>PHASE 2 — 深掘り</span></div>
    <div class="probe-section-q">${nowQ}</div>
    <div class="probe-hint">※ 複数選択OK（多いほど解像度が上がります）</div>
    <div class="multi-choices">${nowChoices.map((c, i) => `<div class="multi-item" id="mc-${i}" onclick="toggleMulti(${i})"><div class="multi-check"><span class="multi-check-mark">✓</span></div><span class="multi-label">${c}</span></div>`).join('')}</div>`;
  }

  // want to / STEPフロー エリア
  let deepHtml = '';
  if (p.isStep) {
    deepHtml = p.steps.map((s, i) => {
      const isLast = i === p.steps.length - 1;
      if (s.type === 'radio') {
        return `<div class="text-block"><div class="text-block-head step-h"><span class="tb-num tb-step-num">STEP${i + 1}</span><div class="tb-label-wrap"><div class="tb-label step-lbl">${s.q}</div></div></div><div class="text-block-body"><div class="radio-choices" style="padding-top:4px;">${s.ch.map((c, j) => `<div class="radio-item" id="ri-${s.key}-${j}" onclick="selectRadio('${s.key}',${j},'${c}')">${c}</div>`).join('')}</div></div></div>`;
      }
      const hCls = isLast && p.steps.length > 1 ? 'want-h' : 'step-h';
      const nCls = isLast && p.steps.length > 1 ? 'tb-want-num' : 'tb-step-num';
      const lCls = isLast && p.steps.length > 1 ? 'want-lbl' : 'step-lbl';
      const bCls = isLast && p.steps.length > 1 ? 'want-body' : '';
      const numTxt = p.steps.length === 1 ? '→' : (isLast ? '→' : `STEP${i + 1}`);
      return `<div class="text-block"><div class="text-block-head ${hCls}"><span class="tb-num ${nCls}">${numTxt}</span><div class="tb-label-wrap"><div class="tb-label ${lCls}">${s.q}</div><div class="tb-sub">思いつくままに書いてください</div></div></div><div class="text-block-body ${bCls}"><textarea id="ta-${s.key}" placeholder="${s.ph}" oninput="checkReady()"></textarea></div></div>`;
    }).join('');
  } else {
    deepHtml = `<div class="text-block"><div class="text-block-head want-h"><span class="tb-num tb-want-num">→</span><div class="tb-label-wrap"><div class="tb-label want-lbl">${p.wantQ}</div><div class="tb-sub">思いつくままに書いてください</div></div></div><div class="text-block-body want-body"><textarea id="ta-want" placeholder="${p.wantPh}" oninput="checkReady()"></textarea></div></div>`;
  }

  const el = $('q-content');
  el.innerHTML = phase1Preview + nowHtml + deepHtml + `<div class="text-hint">※ 短くてもOK。正直に書くほどAIの返しが深くなります</div>`;
  el.classList.remove('anim'); void el.offsetWidth; el.classList.add('anim');
  phase = 'probe';
}

function toggleMulti(idx) {
  if (multiSel.has(idx)) multiSel.delete(idx); else multiSel.add(idx);
  document.querySelectorAll('.multi-item').forEach((el, i) => el.classList.toggle('selected', multiSel.has(i)));
  checkReady();
}

function selectRadio(key, idx, val) {
  stepData[key] = val;
  document.querySelectorAll(`[id^="ri-${key}-"]`).forEach((el, i) => el.classList.toggle('selected', i === idx));
  checkReady();
}

// ============================================================
// 入力バリデーション
// ============================================================
function checkReady() {
  const ax = AXES[currentAxis];
  const p = ax.probes[selectedChoice];
  let ok = false;

  if (p.isFreeNow) {
    const ta = $('ta-now-free'); const tw = $('ta-want');
    ok = ta && ta.value.trim().length > 1 && tw && tw.value.trim().length >= 1;
  } else if (p.isStep) {
    const hasNow = multiSel.size > 0;
    const hasSteps = p.steps.every(s => {
      if (s.type === 'radio') return !!stepData[s.key];
      const ta = $(`ta-${s.key}`); return ta && ta.value.trim().length >= 1;
    });
    ok = hasNow && hasSteps;
  } else {
    ok = multiSel.size > 0 && $('ta-want') && $('ta-want').value.trim().length >= 1;
  }
  $('btn-next').classList.toggle('ready', ok);
}

// ============================================================
// 回答収集 & 次へ
// ============================================================
function goNext() {
  if (!$('btn-next').classList.contains('ready')) return;
  if (phase === 'choice') { renderProbe(); return; }

  const ax = AXES[currentAxis];
  const p = ax.probes[selectedChoice];

  // now テキスト収集
  let nowText = '', nowCount = 0;
  if (p.isFreeNow) {
    nowText = $('ta-now-free').value.trim(); nowCount = 1;
  } else {
    const nowChoices = ax.id === 5 ? (ax.nowChoicesByPhase?.[selectedChoice] || []) : ax.nowChoices || [];
    nowText = [...multiSel].sort((a, b) => a - b).map(i => nowChoices[i]).join('・');
    nowCount = multiSel.size;
  }

  // want to / STEP 収集
  let wantText = '', deepText = '';
  if (p.isStep) {
    const parts = p.steps.map(s => {
      if (s.type === 'radio') return stepData[s.key] || '';
      const ta = $(`ta-${s.key}`); return ta ? ta.value.trim() : '';
    });
    wantText = parts[parts.length - 1] || '';
    deepText = p.steps.map((s, i) => `${s.q}\n→「${parts[i]}」`).join('\n');
  } else {
    wantText = $('ta-want').value.trim();
    deepText = wantText;
  }

  // PHASE1スコア: 選択①=4点, ②=3点, ③=2点, ④=1点（固定）
  const phase1Score = [4, 3, 2, 1][selectedChoice] || 1;

  answers.push({
    axisId: ax.id, label: ax.label, icon: ax.icon, color: ax.color,
    choiceText: ax.choices[selectedChoice], choiceIdx: selectedChoice,
    phase1Score, nowText, nowCount, wantText, deepText, probe: p,
    aiScoreNow: null, aiScoreWant: null, aiScoreTotal: null,
    aiScoreReason: '', aiReply: ''
  });

  showAISession(answers[answers.length - 1], answers.length - 1);
}

// ============================================================
// AI セッション（軸ごとの返し）
// ============================================================
async function showAISession(ans, ansIdx) {
  showScreen('screen-ai');
  const isLast = currentAxis === AXES.length - 1;

  $('ai-axis-tag').textContent = `軸${ans.axisId}/5`;
  $('ai-progress-txt').textContent = `${ans.icon} ${ans.label} — ${currentAxis + 1}軸目`;
  $('ai-next-label').textContent = isLast ? '全軸完了 → 総合分析へ 🏔️' : '次の軸へ →';
  $('ai-next-btn').classList.remove('show');
  $('ai-status').textContent = '● 読んでいます...';

  const hist = $('chat-history');
  hist.innerHTML = `
    <div class="bubble-user">${esc(ans.choiceText)}</div>
    <div class="bubble-now"><div class="bubble-label now-lb">▶ 今の状態（${ans.nowCount}個選択）</div>${esc(ans.nowText)}</div>
    <div class="bubble-want"><div class="bubble-label want-lb">▶ 深掘り・want to</div>${esc(ans.deepText)}</div>`;

  const tr = $('think-row'); tr.classList.add('show'); await wait(700);

  // 前軸サマリー（プロンプト用）
  const prevSummary = answers.slice(0, -1).map(a =>
    `【${a.label}】「${a.choiceText}」/ 今:「${a.nowText}」/ want to:「${a.wantText}」/ スコア:${a.aiScoreTotal}/7`
  ).join('\n');

  // プロンプト生成（data.jsの関数を使用）
  const prompt = buildSessionPrompt(ans, prevSummary);

  tr.classList.remove('show');
  const aiBubble = document.createElement('div'); aiBubble.className = 'bubble-ai';
  aiBubble.innerHTML = '<div class="bubble-ai-text"><span class="ai-cursor"></span></div>';
  hist.appendChild(aiBubble); const aiText = aiBubble.querySelector('.bubble-ai-text');

  let parsed = null;
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-20250514', max_tokens: 400, messages: [{ role: 'user', content: prompt }] })
    });
    if (!res.ok) throw new Error();
    const data = await res.json(); const raw = (data.content?.[0]?.text || '').trim();
    try { parsed = JSON.parse(raw.replace(/```json|```/g, '').trim()); }
    catch (e) { const m = raw.match(/\{[\s\S]*\}/); if (m) parsed = JSON.parse(m[0]); }
  } catch (e) { parsed = null; }

  // フォールバック（data.jsの関数を使用）— APIが失敗/返答不備でも必ずローカルで完結させる
  if (!parsed || !parsed.reply || typeof parsed.reply !== 'string' || !parsed.reply.trim()) {
    parsed = buildFallbackSession(ans);
  }

  // ── 採点計算（ローカル採点で確定。APIの採点値は無視してズレを防ぐ） ──
  // now: 0〜2点（ローカル判定）
  const scoreNow = computeScoreNow(ans);
  // want to: 0〜1点（記述有無のみ。最低保証ルールは廃止）
  const scoreWant = computeScoreWant(ans);
  // 合計: PHASE1(0〜4) + now(0〜2) + want(0〜1) = 必ず 0〜7
  const total = Math.max(0, Math.min(7, ans.phase1Score + scoreNow + scoreWant));

  answers[ansIdx].aiScoreNow = scoreNow;
  answers[ansIdx].aiScoreWant = scoreWant;
  answers[ansIdx].aiScoreTotal = total;
  answers[ansIdx].aiScoreReason = parsed.reason || '';
  answers[ansIdx].aiReply = parsed.reply || '';

  // タイプライター表示
  const reply = parsed.reply || '';
  for (let i = 0; i < reply.length; i++) { await wait(16); aiText.innerHTML = esc(reply.slice(0, i + 1)) + '<span class="ai-cursor"></span>'; }
  aiText.innerHTML = esc(reply);

  // スコアバッジ
  const bw = document.createElement('div'); bw.className = 'score-badge-wrap';
  const bc = total >= 6 ? 's3' : total >= 5 ? 's2' : total >= 3 ? 's1' : 's0';
  bw.innerHTML = `<div class="score-badge ${bc}"><span class="score-dot"></span>この軸：${total}/7点（現在地${ans.phase1Score}/4+状態${scoreNow}/2+want to${scoreWant}/1）</div><div class="score-reason">${esc(parsed.reason || '')}</div>`;
  aiBubble.appendChild(bw);

  aiLogs.push({ label: ans.label, icon: ans.icon, color: ans.color, reply, nowText: ans.nowText });
  $('ai-status').textContent = '● 完了'; await wait(350); $('ai-next-btn').classList.add('show');
}

function continueAfterAI() {
  currentAxis++;
  if (currentAxis >= AXES.length) { showFinalAnalysis(); return; }
  showScreen('screen-q'); phase = 'choice'; selectedChoice = -1;
  multiSel = new Set(); stepData = {}; freeNowText = '';
  renderQuestion();
}

// ============================================================
// 最終結果画面
// ============================================================
async function showFinalAnalysis() {
  showScreen('screen-final');

  const totalRaw = answers.reduce((s, a) => s + (a.aiScoreTotal || 0), 0);
  const rank = RANKS.find(r => totalRaw >= r.min && totalRaw <= r.max) || RANKS[0];
  const rankIdx = RANKS.indexOf(rank);

  buildRankSVG(rank, totalRaw);
  $('rank-phase-tag').textContent = rank.sub; $('rank-emoji').textContent = rank.emoji;
  $('rank-name').textContent = rank.name; $('rank-pos').textContent = '現在地：' + rank.sub;
  $('sc-rank-icon').textContent = rank.emoji; $('sc-rank-name').textContent = rank.name; $('sc-rank-pos').textContent = '📍 ' + rank.sub;
  setTimeout(() => { $('sc-fill').style.width = Math.round(totalRaw / 35 * 100) + '%'; animNum('total-num', 0, totalRaw, 1200); }, 300);

  $('rank-ladder').innerHTML = `<div class="rl-title">余裕の登山フェーズ（35点満点）</div>` +
    RANKS.slice().reverse().map((r, i) => {
      const oi = RANKS.length - 1 - i; const ic = oi === rankIdx; const id = oi < rankIdx;
      return `<div class="rl-row ${ic ? 'current' : id ? 'done' : ''}"><span class="rl-icon">${r.emoji}</span><div class="rl-info"><div class="rl-name">${r.name}</div><div class="rl-pos">${r.sub}</div></div><span class="rl-range">${r.min}〜${r.max}点</span>${ic ? '<span class="rl-check">←今ここ</span>' : id ? '<span class="rl-check">✓</span>' : ''}</div>`;
    }).join('');
  $('story-text').textContent = rank.story;
  setTimeout(() => drawRadar(answers.map(a => a.aiScoreTotal || 0)), 400);

  $('axis-meters').innerHTML = answers.map((a, i) => {
    const pct = Math.round((a.aiScoreTotal || 0) / 7 * 100);
    return `<div class="axis-meter" id="am-${i}">
      <div class="axis-meter-bg" id="am-bg-${i}" style="background:${a.color}"></div>
      <div class="am-top"><span class="am-icon">${a.icon}</span><span class="am-label">${a.label}</span><span class="am-score-txt" id="am-num-${i}">0</span><span class="am-max">/7</span></div>
      <div style="display:flex;gap:6px;margin-bottom:8px;">
        <div style="flex:1;text-align:center;padding:4px;background:var(--washi2);border-radius:2px;"><span style="font-size:8px;color:var(--ink3);display:block;">現在地</span><span style="font-size:14px;font-weight:700;color:var(--ink);font-family:'Zen Antique',serif;">${a.phase1Score}/4</span></div>
        <div style="flex:1;text-align:center;padding:4px;background:var(--washi2);border-radius:2px;"><span style="font-size:8px;color:var(--ink3);display:block;">状態認識</span><span style="font-size:14px;font-weight:700;color:var(--ink);font-family:'Zen Antique',serif;">${a.aiScoreNow || 0}/2</span></div>
        <div style="flex:1;text-align:center;padding:4px;background:var(--washi2);border-radius:2px;"><span style="font-size:8px;color:var(--amber);display:block;">want to</span><span style="font-size:14px;font-weight:700;color:var(--ink);font-family:'Zen Antique',serif;">${a.aiScoreWant || 0}/1</span></div>
      </div>
      <div class="am-bar-wrap"><div class="am-bar" id="am-bar-${i}" style="background:${a.color}" data-w="${pct}"></div></div>
      <div class="am-now-lbl">今の状態</div><div class="am-now-text">${esc(a.nowText.slice(0, 60))}</div>
      <div class="am-want-lbl">want to</div><div class="am-want-text">${esc(a.wantText.slice(0, 60))}</div>
    </div>`;
  }).join('');

  answers.forEach((a, i) => setTimeout(() => {
    const bar = $(`am-bar-${i}`); const bg = $(`am-bg-${i}`);
    if (bar) { bar.style.width = bar.dataset.w + '%'; bar.classList.add('anim'); }
    if (bg) bg.style.width = (bar?.dataset.w || 0) + '%';
    animNum(`am-num-${i}`, 0, a.aiScoreTotal || 0, 800);
  }, 600 + i * 200));

  // 総合AI分析（data.jsのプロンプト関数を使用）
  const aText = $('analysis-text'); aText.innerHTML = '<span class="ai-cursor"></span>'; let narrative = '';
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-20250514', max_tokens: 750, stream: true, messages: [{ role: 'user', content: buildNarrativePrompt(answers, rank, totalRaw) }] })
    });
    if (!res.ok) throw new Error();
    const reader = res.body.getReader(); const dec = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      for (const line of dec.decode(value).split('\n')) {
        if (line.startsWith('data: ')) { const d = line.slice(6); if (d === '[DONE]') continue;
          try { const j = JSON.parse(d); if (j.type === 'content_block_delta' && j.delta?.text) { narrative += j.delta.text; aText.innerHTML = esc(narrative) + '<span class="ai-cursor"></span>'; } } catch (e) {} }
      }
    }
  } catch (e) {
    narrative = buildFallbackNarrative(answers);
    for (let i = 0; i < narrative.length; i++) { await wait(12); aText.innerHTML = esc(narrative.slice(0, i + 1)) + '<span class="ai-cursor"></span>'; }
  }
  aText.innerHTML = esc(narrative); await wait(500);

  // 自分軸言語化
  const saText = $('self-axis-text'); saText.innerHTML = '<span class="ai-cursor"></span>'; $('self-axis-card').classList.add('show'); let selfAxis = '';
  try {
    const res2 = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-20250514', max_tokens: 280, stream: true, messages: [{ role: 'user', content: buildSelfAxisPrompt(answers) }] })
    });
    if (!res2.ok) throw new Error();
    const reader2 = res2.body.getReader(); const dec2 = new TextDecoder();
    while (true) {
      const { done, value } = await reader2.read(); if (done) break;
      for (const line of dec2.decode(value).split('\n')) {
        if (line.startsWith('data: ')) { const d = line.slice(6); if (d === '[DONE]') continue;
          try { const j = JSON.parse(d); if (j.type === 'content_block_delta' && j.delta?.text) { selfAxis += j.delta.text; saText.innerHTML = esc(selfAxis) + '<span class="ai-cursor"></span>'; } } catch (e) {} }
      }
    }
  } catch (e) {
    selfAxis = buildFallbackSelfAxis();
    for (let i = 0; i < selfAxis.length; i++) { await wait(14); saText.innerHTML = esc(selfAxis.slice(0, i + 1)) + '<span class="ai-cursor"></span>'; }
  }
  saText.innerHTML = esc(selfAxis);

  // シェアリンク
  const shareText = `【余裕診断｜あーりっぱ】\nAI客観スコア ${totalRaw}/35点「${rank.sub}」の「${rank.name}」🏔️\nフェーズ別の深掘りでwant toを引き出すセッション診断、やってみて👇`;
  const shareUrl = 'https://aripa.jp/yoyu-shindan';
  $('btn-share-x').href = `https://x.com/intent/tweet?text=${encodeURIComponent(shareText)}&url=${encodeURIComponent(shareUrl)}`;
  $('btn-share-line').href = `https://social-plugins.line.me/lineit/share?url=${encodeURIComponent(shareUrl)}&text=${encodeURIComponent(shareText)}`;
}

// ============================================================
// 振り返りログ
// ============================================================
function toggleReview() {
  const sec = $('review-section'); const lbl = $('review-btn-label'); const btn = $('btn-review-toggle');
  if (!sec) return;
  const isOpen = sec.style.display !== 'none';
  if (isOpen) { sec.style.display = 'none'; lbl.textContent = '📋 セッションを振り返る'; btn.style.borderColor = 'var(--ink)'; btn.style.boxShadow = '3px 3px 0 var(--karasu)'; }
  else { buildReviewCards(); sec.style.display = 'block'; lbl.textContent = '▲ 振り返りを閉じる'; btn.style.borderColor = 'var(--amber)'; btn.style.boxShadow = '3px 3px 0 var(--amber)'; sec.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
}

function buildReviewCards() {
  const rc = $('review-cards'); if (!rc) return;
  rc.innerHTML = answers.map((a, i) => {
    const ax = AXES[i]; const p = a.probe;
    const p1Q = ax.q.split('\n')[0];
    const nowQ = p.isFreeNow ? p.nowFreeQ : (ax.id === 5 ? (ax.nowQByPhase?.[a.choiceIdx] || ax.nowQ) : ax.nowQ);
    let wantQLabel = '';
    if (p.isStep) { const last = p.steps[p.steps.length - 1]; wantQLabel = last.q; }
    else if (p.wantQ) { wantQLabel = p.wantQ; }
    const total = a.aiScoreTotal || 0;
    const sc = total >= 6 ? 'color:var(--amber);' : total >= 4 ? 'color:var(--amber2);' : 'color:var(--ink3);';
    return `<div style="background:var(--white);border:1px solid var(--karasu);border-left:3px solid ${a.color};border-radius:2px;padding:18px 18px 16px;margin-bottom:12px;">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:12px;"><span style="font-size:17px;">${a.icon}</span><span style="font-size:12px;font-weight:700;color:var(--ink2);flex:1;">${a.label}</span><span style="font-size:11px;font-weight:700;${sc}">${total}/7点（現在地${a.phase1Score}/4+状態${a.aiScoreNow || 0}/2+want to${a.aiScoreWant || 0}/1）</span></div>
      <div style="font-size:9px;letter-spacing:.12em;color:var(--ink3);font-weight:700;margin-bottom:3px;">Q. ${p1Q}</div>
      <div style="font-size:13px;color:var(--ink2);padding:7px 12px;background:var(--washi2);border-radius:2px;margin-bottom:10px;">${esc(a.choiceText)}</div>
      <div style="font-size:9px;letter-spacing:.12em;color:var(--ink3);font-weight:700;margin-bottom:3px;">Q. ${nowQ}</div>
      <div style="font-size:13px;color:var(--ink);padding:7px 12px;background:var(--washi2);border-radius:2px;margin-bottom:10px;">${esc(a.nowText)}</div>
      ${wantQLabel ? `<div style="font-size:9px;letter-spacing:.12em;color:var(--amber);font-weight:700;margin-bottom:3px;">Q. ${wantQLabel}</div>` : ''}
      <div style="font-size:13px;color:var(--ink);font-style:italic;padding:7px 12px;background:rgba(200,132,58,.07);border-left:2px solid var(--amber);border-radius:0 2px 2px 0;margin-bottom:10px;line-height:1.8;">${esc(a.deepText)}</div>
      <div style="font-size:9px;letter-spacing:.12em;color:var(--ink3);font-weight:700;margin-bottom:3px;">🤖 AIの返し</div>
      <div style="font-size:13px;color:var(--ink2);font-family:'Noto Serif JP',serif;padding:8px 12px;background:var(--white);border:1px solid var(--karasu);border-radius:2px;line-height:1.85;">${esc(a.aiReply || '—')}</div>
    </div>`;
  }).join('');
}

// ============================================================
// Canvas レーダーチャート描画
// ============================================================
function drawRadar(scores) {
  const canvas = $('radar-canvas'); if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = 260, H = 260, cx = W / 2, cy = H / 2, r = 88, n = 5, MAX = 7;
  const colors = ['#c8843a', '#7a9060', '#5a80a8', '#a87840', '#8060a8'];
  const icons = ['🌱', '⏳', '🤝', '💰', '✨'];
  const labels = ['心', '時間', '人間\n関係', '経済', '自己\n実現'];

  function pt(i, v, rr) { const a = (Math.PI * 2 / n) * i - Math.PI / 2; return [cx + Math.cos(a) * (v / MAX) * rr, cy + Math.sin(a) * (v / MAX) * rr]; }
  let prog = 0;

  function draw(p) {
    ctx.clearRect(0, 0, W, H);
    // グリッド線
    [2, 4, 6, 7].forEach(v => { ctx.beginPath(); for (let i = 0; i < n; i++) { const [x, y] = pt(i, v, r); i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); } ctx.closePath(); ctx.strokeStyle = 'rgba(200,180,140,.35)'; ctx.lineWidth = 1; ctx.stroke(); });
    // 軸線
    for (let i = 0; i < n; i++) { const [x, y] = pt(i, MAX, r); ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(x, y); ctx.strokeStyle = 'rgba(200,180,140,.35)'; ctx.lineWidth = 1; ctx.stroke(); }
    // スコアポリゴン
    ctx.beginPath(); for (let i = 0; i < n; i++) { const sv = scores[i] * p; const [x, y] = pt(i, sv, r); i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
    ctx.closePath(); ctx.fillStyle = 'rgba(200,132,58,.15)'; ctx.fill(); ctx.strokeStyle = '#c8843a'; ctx.lineWidth = 2; ctx.stroke();
    // 軸ドット
    for (let i = 0; i < n; i++) { const [x, y] = pt(i, scores[i] * p, r); ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fillStyle = colors[i]; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke(); }
    // ラベル
    for (let i = 0; i < n; i++) { const [lx, ly] = pt(i, MAX, r + 30); ctx.font = '15px serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(icons[i], lx, ly - 9); ctx.font = '9px sans-serif'; ctx.fillStyle = 'rgba(74,63,48,.7)'; labels[i].split('\n').forEach((t, j) => ctx.fillText(t, lx, ly + 7 + j * 11)); }
  }
  function anim() { if (prog < 1) { prog = Math.min(1, prog + 0.04); draw(prog); requestAnimationFrame(anim); } else draw(1); }
  anim();
}

// ============================================================
// ランクヒーロー SVG 描画
// ============================================================
function buildRankSVG(rank, score) {
  // スコアに応じた登山者位置（ふもと〜頂上）
  const pct = score / 35;
  const hx = Math.round(88 + (250 - 88) * pct);
  const hy = Math.round(222 - (222 - 32) * pct);
  const stars = Array.from({ length: 22 }).map(() => `<circle cx="${(Math.random() * 500).toFixed(1)}" cy="${(Math.random() * 110).toFixed(1)}" r="1.1" fill="#c8b898" opacity="${(Math.random() * .3 + .08).toFixed(2)}"/>`).join('');
  const lines = Array.from({ length: 8 }).map((_, i) => `<line x1="0" y1="${30 + i * 28}" x2="500" y2="${30 + i * 28}" stroke="#c8b898" stroke-width="0.4" opacity="0.16"/>`).join('');
  $('rank-svg').innerHTML = `<defs><linearGradient id="rs" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#1a1610"/><stop offset="100%" stop-color="#221c14"/></linearGradient><linearGradient id="rm" x1=".3" y1="0" x2=".7" y2="1"><stop offset="0%" stop-color="#3a3020"/><stop offset="100%" stop-color="#1c1610"/></linearGradient><linearGradient id="rn" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#f8f4ee"/><stop offset="100%" stop-color="#e8dfd0"/></linearGradient></defs>
    <rect width="500" height="240" fill="url(#rs)"/>${lines}${stars}
    <polygon points="40,235 160,145 280,235" fill="#2a2018" opacity=".6"/>
    <polygon points="280,235 390,152 500,235" fill="#2a2018" opacity=".55"/>
    <polygon points="55,235 250,32 445,235" fill="url(#rm)"/>
    <polygon points="250,32 445,235 250,235" fill="#120e08" opacity=".45"/>
    <polygon points="250,32 214,102 286,102" fill="url(#rn)" opacity=".85"/>
    <path d="M 140 210 Q 195 198 250 202 Q 305 206 360 196" stroke="${rank.color}" stroke-width="0.8" fill="none" opacity=".2"/>
    <path d="M 108 222 Q 178 210 250 216 Q 322 222 392 212" stroke="${rank.color}" stroke-width="0.8" fill="none" opacity=".15"/>
    <polyline points="90,232 136,200 172,208 218,170 240,180 250,145 252,86 250,32" stroke="${rank.color}" stroke-width="2" stroke-dasharray="5 4" fill="none" stroke-linecap="round" opacity=".8"/>
    <polygon points="28,235 38,210 48,235" fill="#4a6030" opacity=".55"/>
    <polygon points="444,235 454,208 464,235" fill="#4a6030" opacity=".5"/>
    <circle cx="${hx}" cy="${hy}" r="10" fill="${rank.color}" opacity=".15"/>
    <g transform="translate(${hx},${hy})"><circle cx="0" cy="-10" r="4" fill="${rank.color}"/><line x1="0" y1="-6" x2="0" y2="3" stroke="${rank.color}" stroke-width="2" stroke-linecap="round"/><line x1="-5" y1="-1" x2="5" y2="-1" stroke="${rank.color}" stroke-width="2" stroke-linecap="round"/><line x1="0" y1="3" x2="-3" y2="9" stroke="${rank.color}" stroke-width="2" stroke-linecap="round"/><line x1="0" y1="3" x2="3" y2="9" stroke="${rank.color}" stroke-width="2" stroke-linecap="round"/></g>
    <circle cx="250" cy="32" r="6" fill="${rank.color}"/>
    <line x1="250" y1="32" x2="250" y2="12" stroke="${rank.color}" stroke-width="1.5"/>
    <polygon points="250,12 266,20 250,28" fill="${rank.color}"/>
    <text x="380" y="155" font-size="11" fill="${rank.color}" opacity=".38">✦</text>
    <text x="110" y="148" font-size="9" fill="${rank.color}" opacity=".28">✦</text>`;
}

// ============================================================
// 数値カウントアップアニメーション
// ============================================================
function animNum(id, from, to, dur) {
  const el = $(id); if (!el) return;
  const s = performance.now();
  (function u(now) {
    const t = Math.min((now - s) / dur, 1);
    const e = t < .5 ? 2 * t * t : -1 + (4 - 2 * t) * t; // easeInOut
    el.textContent = Math.round(from + (to - from) * e);
    if (t < 1) requestAnimationFrame(u);
  })(s);
}

// ============================================================
// 初期化
// ============================================================
updateProgress();
