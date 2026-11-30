// Web Push sem dependências: o servidor manda um "toque" sem conteúdo (assinado com VAPID) e o
// service worker do aparelho busca o resumo. Assim nenhum dado passa pelo serviço de push.

const FUSO = 'America/Sao_Paulo';
const SERVICOS_ACEITOS = [/^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/];

// Só aceita endereços dos serviços de push dos navegadores (o Worker nunca chama um endereço qualquer).
export function endpointValido(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 1000) return false;
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && SERVICOS_ACEITOS.some(r => r.test(u.hostname));
  } catch { return false; }
}

function b64url(dados) {
  let s = '';
  for (const b of new Uint8Array(dados)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const textoB64url = obj => b64url(new TextEncoder().encode(JSON.stringify(obj)));

let tabelasProntas = false;
export async function garantirTabelasPush(db) {
  if (tabelasProntas) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS push_chaves (id INTEGER PRIMARY KEY CHECK (id = 1), publica TEXT NOT NULL, privada TEXT NOT NULL)'),
    db.prepare(`CREATE TABLE IF NOT EXISTS push_inscricoes (
      endpoint TEXT PRIMARY KEY, username TEXT NOT NULL, empresa_id INTEGER NOT NULL,
      criado_em TEXT NOT NULL DEFAULT (datetime('now')))`),
  ]);
  tabelasProntas = true;
}

// As chaves VAPID são criadas no primeiro uso e ficam só no banco (nunca no repositório).
export async function chavesVapid(db) {
  await garantirTabelasPush(db);
  const ler = async () => (await db.prepare('SELECT publica, privada FROM push_chaves WHERE id = 1').all()).results[0];
  let chaves = await ler();
  if (chaves) return chaves;
  const par = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publica = b64url(await crypto.subtle.exportKey('raw', par.publicKey));
  const privada = JSON.stringify(await crypto.subtle.exportKey('jwk', par.privateKey));
  await db.prepare('INSERT OR IGNORE INTO push_chaves (id, publica, privada) VALUES (1, ?, ?)').bind(publica, privada).run();
  return ler();
}

export async function enviarPush(endpoint, chaves, contato) {
  const corpo = `${textoB64url({ typ: 'JWT', alg: 'ES256' })}.${textoB64url({
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contato,
  })}`;
  const chave = await crypto.subtle.importKey('jwk', JSON.parse(chaves.privada), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const assinatura = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, chave, new TextEncoder().encode(corpo));
  return fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `vapid t=${corpo}.${b64url(assinatura)}, k=${chaves.publica}`, TTL: '43200', Urgency: 'normal' },
  });
}

// Quantos documentos estão vencidos / a vencer, contando o "hoje" no horário de Brasília.
export async function resumoEmpresa(db, empresaId, agora = new Date()) {
  const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' }).format(agora);
  const [colabs, tipos, cfg] = await Promise.all([
    db.prepare('SELECT docs FROM colaboradores WHERE empresa_id = ? AND deletado_em IS NULL').bind(empresaId).all(),
    db.prepare('SELECT sigla FROM doc_types WHERE empresa_id = ?').bind(empresaId).all(),
    db.prepare("SELECT valor FROM config WHERE empresa_id = ? AND chave = 'avisoDias'").bind(empresaId).all(),
  ]);
  const avisoDias = parseInt(cfg.results[0] && cfg.results[0].valor, 10) || 30;
  const siglas = new Set(tipos.results.map(t => t.sigla));
  let vencidos = 0, aVencer = 0;
  for (const c of colabs.results) {
    let docs = {};
    try { docs = JSON.parse(c.docs) || {}; } catch { /* registro quebrado: ignora */ }
    for (const [sigla, data] of Object.entries(docs)) {
      if (!data || !siglas.has(sigla)) continue;
      const dias = Math.round((Date.parse(data + 'T00:00:00Z') - Date.parse(hoje + 'T00:00:00Z')) / 86400000);
      if (dias < 0) vencidos++; else if (dias <= avisoDias) aVencer++;
    }
  }
  return { vencidos, aVencer, avisoDias };
}

// A inscrição só vale enquanto o usuário existir e ainda tiver acesso àquela empresa.
const INSCRICOES_VALIDAS = `SELECT i.endpoint, i.empresa_id FROM push_inscricoes i
  JOIN users u ON u.username = i.username AND (u.role = 'admin' OR u.empresa_id = i.empresa_id)`;

export async function inscricaoValida(db, endpoint) {
  await garantirTabelasPush(db);
  return (await db.prepare(`${INSCRICOES_VALIDAS} WHERE i.endpoint = ?`).bind(endpoint).all()).results[0] || null;
}

export async function apagarInscricao(db, endpoint) {
  await db.prepare('DELETE FROM push_inscricoes WHERE endpoint = ?').bind(endpoint).run();
}

// Rodada diária: só toca nos aparelhos cuja empresa tem algo vencido ou a vencer.
export async function enviarAvisosDiarios(db, contato) {
  await garantirTabelasPush(db);
  const { results } = await db.prepare(INSCRICOES_VALIDAS).all();
  if (!results.length) return { enviados: 0 };
  const chaves = await chavesVapid(db);
  const resumos = new Map();
  let enviados = 0;
  for (const i of results) {
    try {
      if (!resumos.has(i.empresa_id)) resumos.set(i.empresa_id, await resumoEmpresa(db, i.empresa_id));
      const r = resumos.get(i.empresa_id);
      if (!r.vencidos && !r.aVencer) continue;
      const resp = await enviarPush(i.endpoint, chaves, contato);
      if (resp.status === 404 || resp.status === 410) await apagarInscricao(db, i.endpoint);
      else if (resp.ok) enviados++;
      else console.error('Push recusado', resp.status);
    } catch (err) { console.error('Falha ao enviar push', err); }
  }
  return { enviados };
}
