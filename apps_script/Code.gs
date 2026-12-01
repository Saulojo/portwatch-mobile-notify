/**
 * PortWatch VI -> Telegram (Google Apps Script)
 *
 * Checa https://portwatch-vi.xyz a cada 5 minutos e manda uma mensagem no Telegram quando a
 * nota da versão líder do ranking dos testadores (PortWatch Lab) muda, ou quando outra versão
 * assume a liderança.
 *
 * Como usar (detalhes em apps_script/LEIA-ME.md):
 *   1. Preencha TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID abaixo.
 *   2. Rode a função "instalarGatilho" uma vez (e autorize o acesso).
 *   3. Pronto. Para receber o status atual quando quiser, rode "testar".
 */

const TELEGRAM_BOT_TOKEN = 'COLE_AQUI_O_TOKEN_DO_BOT';
const TELEGRAM_CHAT_ID = 'COLE_AQUI_O_CHAT_ID';
const INTERVALO_MINUTOS = 5;          // 1, 5, 10, 15 ou 30
// A nota dos testadores é recalculada a cada ~15 min e oscila um pouco a cada novo relato.
// Só avisa quando ela se afasta pelo menos isto (em pontos) da última nota avisada.
// Troca de líder sempre avisa. Use 0 para avisar qualquer mudança, mesmo de 0.1.
const VARIACAO_MINIMA = 0.5;
const TRADUZIR_PARA_PORTUGUES = true;  // textos em inglês do site passam pelo Google Tradutor

const BASE_URL = 'https://portwatch-vi.xyz';
const STATE_KEY = 'portwatch_lab_state';

// ---------------------------------------------------------------------------------------
// Funções para rodar pelo editor
// ---------------------------------------------------------------------------------------

/** Cria o gatilho que roda "verificar" a cada INTERVALO_MINUTOS. Rode uma vez. */
function instalarGatilho() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'verificar')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('verificar').timeBased().everyMinutes(INTERVALO_MINUTOS).create();
  Logger.log('Gatilho criado: verificar() a cada ' + INTERVALO_MINUTOS + ' min.');
  verificar();
}

/** Remove o gatilho (para parar o monitor). */
function removerGatilho() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'verificar')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  Logger.log('Gatilho removido.');
}

/** Manda o status atual agora, mesmo sem mudança. */
function testar() {
  checar_(true);
}

/** Chamada pelo gatilho. Só manda mensagem quando algo muda. */
function verificar() {
  checar_(false);
}

// ---------------------------------------------------------------------------------------
// Ranking dos testadores (mesmas regras de assets/js/app.js e lab-engine.js do site)
// ---------------------------------------------------------------------------------------

const LAB_MIN_TESTERS = 25;     // testadores num modo (RT ligado/desligado) para entrar no ranking
const LADDER_SHARE = 50;        // nota a partir da qual uma versão é "Jogável"
const FIDELITY_FULL_FPS = 20;   // abaixo disso a fidelidade gráfica conta só em parte
const LAB_MODES = ['on', 'off'];
const LAB_PARTS = ['perf', 'render', 'memory'];
const PART_FIELDS = { perf: ['fps'], render: ['render'], memory: ['vramGb', 'ramGb'] };

const STAGE_LABEL = {
  groundwork: 'Preparação', loads: 'Exe rodando', boots: 'Primeiro frame', menu: 'Menu principal',
  world: 'No mundo', playable: 'Jogável', complete: 'Completo',
};
const RT_LABEL = { on: 'RT ligado', off: 'RT desligado' };
const FEATURE_LABEL = {
  lighting: 'Iluminação', shadows: 'Sombras', textures: 'Texturas', characters: 'Personagens',
  vegetation: 'Vegetação', water: 'Água', sky: 'Céu', reflections: 'Reflexos',
  raytracing: 'Ray tracing', vehicles: 'Veículos', hud: 'HUD',
};

const isNum_ = (v) => v != null && v !== '' && Number.isFinite(+v);

function modeTesters_(entry, mode) {
  if (mode !== 'on' && mode !== 'off') return Math.max(modeTesters_(entry, 'on'), modeTesters_(entry, 'off'));
  const m = (entry.modes || {})[mode];
  const n = entry.rt === mode ? (m && m.testers != null ? m.testers : entry.testers) : (m && m.testers);
  return n || 0;
}

function modeEntry_(entry, mode) {
  const m = (entry.modes || {})[mode];
  if (m && m.lab) return m;
  if (entry.rt === mode && entry.lab) return entry;
  return m ? { lab: { playable: m.score >= LADDER_SHARE }, gta: { fps: m.fps, render: m.render } } : null;
}

function modeMissing_(entry, mode) {
  const m = modeEntry_(entry, mode);
  if (!m || !m.lab || !m.lab.playable) return [];
  return LAB_PARTS.filter((k) => !(PART_FIELDS[k].some((f) => isNum_((m.gta || {})[f])) || (m.need || {})[k] === 0));
}

function modeCounts_(entry, mode) {
  return modeTesters_(entry, mode) >= LAB_MIN_TESTERS && !modeMissing_(entry, mode).length;
}

// A versão vista num modo de RT, com os números só daquele modo.
function modeView_(b, mode) {
  const m = (b.modes || {})[mode];
  if (b.rt === mode) return Object.assign({}, b, { testers: m && m.testers != null ? m.testers : b.testers });
  if (!(m && m.testers > 0)) return null;
  if (m.lab) return Object.assign({}, b, m, { rt: mode });
  const playable = m.score >= LADDER_SHARE;
  return Object.assign({}, b, {
    rt: mode, testers: m.testers, withEvidence: null, byVendor: {}, burst: false, features: null,
    gta: { fps: m.fps, render: m.render }, lab: { score: m.score, reached: playable ? 'playable' : null, playable: playable },
  });
}

const byLabScore_ = (a, b) => b.lab.score - a.lab.score || b.testers - a.testers;

/** Versões no ranking, cada uma no seu melhor modo que conta, da maior nota para a menor. */
function rankLab_(community) {
  const ranked = [];
  Object.keys(community.builds || {}).forEach((id) => {
    const raw = community.builds[id];
    if ((raw.status || 'testing') !== 'testing') return;
    const b = Object.assign({}, raw, { id: id, name: raw.name || id });
    const views = LAB_MODES.map((m) => modeView_(b, m)).filter((v) => v && v.lab && Number.isFinite(v.lab.score));
    const best = views.filter((v) => modeCounts_(b, v.rt)).sort(byLabScore_)[0];
    if (best) ranked.push(Object.assign(best, { entry: b }));
  });
  return ranked.sort(byLabScore_);
}

// ---------------------------------------------------------------------------------------
// Mensagem
// ---------------------------------------------------------------------------------------

function tr_(text) {
  if (!TRADUZIR_PARA_PORTUGUES || !text) return text;
  try {
    const out = LanguageApp.translate(String(text), 'en', 'pt');
    if (!out) return text;
    return out.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  } catch (err) {
    Logger.log('Tradução falhou, mantendo em inglês: ' + err);
    return text;
  }
}

const num_ = (x) => String(Math.round(x * 10) / 10);
const pct_ = (x) => num_(x) + '%';
const pct01_ = (x) => Math.round(x * 100) + '%';
const esc_ = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attr_ = (s) => esc_(s).replace(/"/g, '&quot;');
const intBr_ = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');

function buildLine_(v) {
  const g = v.gta || {};
  return pct_(v.lab.score) + ' · ' + RT_LABEL[v.rt] + (isNum_(g.fps) ? ' · ' + num_(+g.fps) + ' FPS' : '') +
    ' · ' + intBr_(v.testers) + ' testadores';
}

function buildMessage_(community, tracker, ranked, prev, isTest) {
  const lead = ranked[0];
  const g = lead.gta || {};
  const tk = (lead.lab || {}).tracks || {};
  const score = lead.lab.score;
  const L = [];

  if (isTest) L.push('🧪 <b>PortWatch VI: status atual</b>');
  else if (!prev) L.push('🛰 <b>PortWatch VI: monitoramento iniciado</b>');
  else if (prev.leader_id !== lead.id) L.push('👑 <b>PortWatch VI: NOVO LÍDER!</b>');
  else L.push((score - prev.score > 0 ? '📈' : '📉') + ' <b>PortWatch VI: a nota do líder mudou</b>');
  L.push('<i>Ranking dos testadores (PortWatch Lab)</i>');
  L.push('');

  if (prev && !isTest) {
    const diff = score - prev.score;
    const delta = '(' + (diff >= 0 ? '+' : '−') + num_(Math.abs(diff)) + ' pts)';
    if (prev.leader_id !== lead.id) {
      L.push('<b>' + pct_(prev.score) + '</b> (' + esc_(prev.leader_name || prev.leader_id) + ') → <b>' + pct_(score) + '</b> ' + delta);
    } else {
      L.push('<b>' + pct_(prev.score) + ' → ' + pct_(score) + '</b> ' + delta);
    }
  } else {
    L.push('<b>' + pct_(score) + '</b>');
  }

  if (typeof lead.repo === 'string' && lead.repo.includes('/')) {
    const url = /^https?:\/\//.test(lead.repo) ? lead.repo : 'https://github.com/' + lead.repo;
    L.push('🏆 <b>' + esc_(lead.name) + '</b> · <a href="' + attr_(url) + '">' + esc_(lead.repo) + '</a>');
  } else {
    L.push('🏆 <b>' + esc_(lead.name) + '</b>');
  }
  L.push('<i>' + esc_((STAGE_LABEL[lead.lab.reached] || lead.lab.reached || '?') + ' · ' + RT_LABEL[lead.rt]) + '</i>');
  L.push('');

  // Números dos testadores
  L.push('👥 ' + intBr_(lead.testers) + ' testadores' +
    (isNum_(lead.withEvidence) ? ' (' + intBr_(lead.withEvidence) + ' com provas)' : ''));
  if (isNum_(lead.worksShare)) {
    L.push('✅ Chega a ' + esc_(STAGE_LABEL[lead.lab.reached] || '?') + ' em ' + pct01_(lead.worksShare) + ' dos PCs testados');
  }
  if (isNum_(g.fps)) {
    const vendors = Object.keys(lead.byVendor || {})
      .map((k) => [k, lead.byVendor[k]])
      .filter((x) => x[1] && isNum_(x[1].fps))
      .sort((a, b) => (b[1].reports || 0) - (a[1].reports || 0))
      .map((x) => esc_(x[0]) + ' ' + num_(+x[1].fps));
    L.push('⚡ <b>' + num_(+g.fps) + ' FPS</b>' +
      (lead.fpsRange ? ' (' + num_(lead.fpsRange[0]) + '–' + num_(lead.fpsRange[1]) + ')' : '') +
      (vendors.length ? ' · ' + vendors.join(' · ') : ''));
  }
  if (isNum_(g.render)) {
    const counted = isNum_(tk.renderCounted) && tk.renderCounted < tk.render - 0.005;
    L.push('🎨 Fidelidade gráfica: ' + pct01_(+g.render) +
      (counted ? ' (conta ' + pct01_(tk.renderCounted) + ' por rodar abaixo de ' + FIDELITY_FULL_FPS + ' FPS)' : ''));
  }
  if (isNum_(g.vramGb) || isNum_(g.ramGb)) {
    const atLeast = lead.memoryAtLeast || {};
    const parts = [];
    if (isNum_(g.vramGb)) parts.push((atLeast.vram ? 'mais de ' : '') + num_(+g.vramGb) + ' GB de vídeo');
    if (isNum_(g.ramGb)) parts.push((atLeast.ram ? 'mais de ' : '') + num_(+g.ramGb) + ' GB de RAM');
    L.push('💾 Memória: ' + parts.join(' · '));
  }
  if (isNum_(lead.crashesPerHour)) L.push('💥 ' + String(Math.round(+lead.crashesPerHour * 100) / 100) + ' travamentos por hora');

  // O outro modo de RT
  const otherMode = lead.rt === 'on' ? 'off' : 'on';
  const other = modeView_(lead.entry, otherMode);
  if (other && other.lab && Number.isFinite(other.lab.score)) {
    const og = other.gta || {};
    L.push('🔁 Com ' + RT_LABEL[otherMode] + ': ' + pct_(other.lab.score) +
      (isNum_(og.fps) ? ' · ' + num_(+og.fps) + ' FPS' : '') + ' (' + intBr_(other.testers) + ' testadores' +
      (modeCounts_(lead.entry, otherMode) ? '' : ', ainda não conta no ranking') + ')');
  }

  // O que está bom e o que está ruim na imagem, segundo os testadores
  const feats = Object.keys(lead.features || {})
    .filter((k) => isNum_(lead.features[k]))
    .map((k) => [FEATURE_LABEL[k] || k, +lead.features[k]])
    .sort((a, b) => b[1] - a[1]);
  if (feats.length >= 4) {
    L.push('');
    L.push('👍 <b>Melhor nos gráficos:</b> ' + feats.slice(0, 3).map((f) => esc_(f[0]) + ' ' + pct01_(f[1])).join(', '));
    L.push('👎 <b>Pior nos gráficos:</b> ' + feats.slice(-3).reverse().map((f) => esc_(f[0]) + ' ' + pct01_(f[1])).join(', '));
  }

  if (lead.burst) {
    L.push('');
    L.push('⚠️ Muitos relatos desta versão vêm de contas novas; a nota pode estar inflada.');
  }

  // Análise do PortWatch sobre o projeto, quando existe
  const effort = lead.effortId && tracker ? (tracker.efforts || []).find((e) => e.id === lead.effortId) : null;
  if (effort) {
    if (effort.summary) { L.push(''); L.push(esc_(tr_(effort.summary))); }
    if (effort.highlights && effort.highlights.length) {
      L.push('');
      L.push('✅ <b>O que funciona</b>');
      effort.highlights.forEach((h) => L.push('• ' + esc_(tr_(h))));
    }
    if (effort.blockers && effort.blockers.length) {
      L.push('');
      L.push('❌ <b>O que está travando</b>');
      effort.blockers.forEach((b) => L.push('• ' + esc_(tr_(b))));
    }
  }

  L.push('');
  L.push('<b>Top 3</b>');
  ranked.slice(0, 3).forEach((v, i) => L.push((i + 1) + '. ' + esc_(v.name) + ': ' + esc_(buildLine_(v))));

  L.push('');
  const totals = community.totals || {};
  L.push('<a href="' + BASE_URL + '/">Abrir no PortWatch</a>' +
    (isNum_(totals.testers) ? ' · ' + intBr_(totals.testers) + ' testadores no total' : '') +
    (community.updated ? ' · dados de ' + esc_(community.updated) : ''));

  let text = L.join('\n');
  if (text.length > 4000) text = text.slice(0, 3990) + '\n…';
  return text;
}

// ---------------------------------------------------------------------------------------
// Rede / estado
// ---------------------------------------------------------------------------------------

function fetchJson_(path) {
  const res = UrlFetchApp.fetch(BASE_URL + path + '?ts=' + Date.now(), {
    muteHttpExceptions: true,
    headers: { 'Cache-Control': 'no-cache' },
  });
  if (res.getResponseCode() !== 200) throw new Error(path + ' respondeu HTTP ' + res.getResponseCode());
  return JSON.parse(res.getContentText('UTF-8'));
}

function sendTelegram_(text) {
  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + TELEGRAM_BOT_TOKEN + '/sendMessage', {
    method: 'post',
    muteHttpExceptions: true,
    payload: {
      chat_id: String(TELEGRAM_CHAT_ID),
      text: text,
      parse_mode: 'HTML',
      disable_web_page_preview: 'true',
    },
  });
  if (res.getResponseCode() !== 200) {
    throw new Error('Telegram respondeu HTTP ' + res.getResponseCode() + ': ' + res.getContentText());
  }
}

function checar_(force) {
  if (TELEGRAM_BOT_TOKEN.indexOf('COLE_AQUI') === 0 || String(TELEGRAM_CHAT_ID).indexOf('COLE_AQUI') === 0) {
    throw new Error('Preencha TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID no topo do código.');
  }

  let community;
  try {
    community = fetchJson_('/data/community.json');
  } catch (err) {
    // Site fora do ar ou lento: tenta de novo na próxima execução, sem gerar e-mail de erro.
    Logger.log('Não consegui ler o site: ' + err);
    if (force) throw err;
    return;
  }

  const ranked = rankLab_(community);
  if (!ranked.length) { Logger.log('Nenhuma versão no ranking ainda.'); return; }

  const lead = ranked[0];
  const current = {
    leader_id: lead.id,
    leader_name: lead.name,
    score: lead.lab.score,
    rt: lead.rt,
    checked_at: new Date().toISOString(),
  };
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty(STATE_KEY);
  const prev = raw ? JSON.parse(raw) : null;

  const changed = !prev || prev.leader_id !== current.leader_id ||
    Math.abs(current.score - Number(prev.score)) >= Math.max(VARIACAO_MINIMA, 0.05);

  Logger.log('Líder: ' + current.leader_name + ' ' + pct_(current.score) + ' (' + RT_LABEL[current.rt] + ')' +
    (prev ? ' | último aviso: ' + prev.leader_name + ' ' + pct_(prev.score) : ''));

  if (!changed && !force) return;

  // tracker.json traz a análise do PortWatch (resumo, o que funciona, o que trava), quando a versão tem uma
  let tracker = null;
  if (lead.effortId) {
    try { tracker = fetchJson_('/data/tracker.json'); } catch (err) { Logger.log('Sem tracker.json: ' + err); }
  }

  sendTelegram_(buildMessage_(community, tracker, ranked, prev, force));
  Logger.log('Mensagem enviada no Telegram.');
  props.setProperty(STATE_KEY, JSON.stringify(current));
}
