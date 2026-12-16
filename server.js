const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.set('trust proxy', 1);
app.use(cors({ origin: 'https://smalblackprices.netlify.app' }));
app.use(express.json({ limit: '1mb' })); // /api/import manda lotes com histórico
app.use('/api/', rateLimit({ windowMs: 60 * 1000, max: 300 }));

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

const MAX_AGE_DAYS = 6;

// [categoria do site, termo buscado na Amazon] - 3 por dia, em rodízio de 4 dias
// (12 termos = 90 créditos/mês da GeckoAPI; cada termo volta a cada 4 dias, dentro de
// MAX_AGE_DAYS). Ordem pensada para o rodízio: 18/11 TV/iPhone/air fryer, 19/11 geladeira...
const QUERIES = [
  ['eletrodomestico', 'geladeira frost free'],
  ['eletronico', 'celular samsung galaxy'],
  ['eletronico', 'notebook'],
  ['eletronico', 'fone bluetooth'],
  ['beleza', 'perfume'],
  ['eletrodomestico', 'maquina de lavar'],
  ['casa cozinha', 'utensilios de cozinha'],
  ['video game', 'console video game'],
  ['brinquedo', 'brinquedos'],
  ['trending', 'smart tv 4k'],
  ['trending', 'iphone'],
  ['trending', 'air fryer']
];
const CATEGORY_KEYS = new Set(QUERIES.map(q => q[0]));

function cleanQuery(q) {
  return typeof q === 'string' ? q.trim().toLowerCase().slice(0, 100) : '';
}

function parsePrice(val) {
  if (typeof val === 'number') return val;
  const s = String(val || '').replace(/[^\d.,]/g, '');
  return parseFloat(s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s) || 0;
}

const sinceDate = () => new Date(Date.now() - MAX_AGE_DAYS * 86400000).toISOString();
// Data de hoje no horário de Brasília, ex.: "2026-11-16"
const brDate = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

// Busca palavra por palavra: "tv samsung" encontra "Samsung Smart TV"
function matchWords(query, q) {
  for (const w of q.split(/\s+/)) query = query.ilike('title', `%${w}%`);
  return query;
}

// Busca tolerante a erro de digitação ("ipone" -> "iphone"), pela função
// search_products_fuzzy do Supabase (pg_trgm). Se ela não existir, devolve vazio.
async function fuzzySearch(q, limit) {
  const { data, error } = await supabase.rpc('search_products_fuzzy', { q, since: sinceDate(), max_rows: limit });
  if (error) { console.error('fuzzy:', error.message); return []; }
  return data || [];
}

function findItems(data) {
  let best = [];
  for (const v of Object.values(data || {})) {
    if (Array.isArray(v) && v.length > best.length && v[0] && typeof v[0] === 'object'
        && 'name' in v[0]) best = v;
  }
  return best;
}

async function geckoSearch(keyword) {
  const res = await fetch('https://api.geckoapi.com.br/v1/extract', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.GECKO_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      target: 'amazon.com.br',
      type: 'plp',
      url: `https://www.amazon.com.br/s?k=${encodeURIComponent(keyword).replace(/%20/g, '+')}`,
      page: 1,
      keyword
    })
  });
  if (!res.ok) throw new Error(`GeckoAPI ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  return findItems(json.data);
}

// A GeckoAPI manda títulos com códigos HTML: "D&#x27;Água" -> "D'Água"
const ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
function decodeHtml(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
    const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return String.fromCodePoint(code);
  });
}

// Campos da GeckoAPI: url, sku, name, price, asin, thumbnail, aggregateRating...
function mapAmazon(item) {
  const price = parsePrice(item.price);
  if (!item.asin || !item.name || !(price > 0)) return null;
  return {
    id: item.asin,
    title: decodeHtml(String(item.name)).slice(0, 300),
    price,
    url: `https://www.amazon.com.br/dp/${item.asin}`,
    image: item.thumbnail || null,
    store: 'Amazon'
  };
}

async function saveProducts(rows, category) {
  const now = new Date().toISOString();
  const { error } = await supabase.from('products')
    .upsert(rows.map(r => ({ ...r, category, updated_at: now })));
  if (error) throw new Error('Supabase products: ' + error.message);
  const { error: e2 } = await supabase.from('prices')
    .upsert(rows.map(r => ({ product_id: r.id, price: r.price, day: brDate() })),
      { onConflict: 'product_id,day' });
  if (e2) throw new Error('Supabase prices: ' + e2.message);
}

app.post('/api/refresh', async (req, res) => {
  if (!process.env.REFRESH_KEY || req.get('x-refresh-key') !== process.env.REFRESH_KEY) {
    return res.status(401).json({ error: 'não autorizado' });
  }
  const day = Math.floor(Date.parse(brDate()) / 86400000);
  const today = [0, 1, 2].map(i => QUERIES[(day * 3 + i) % QUERIES.length]);

  const report = await Promise.all(today.map(async ([category, keyword]) => {
    try {
      const items = await geckoSearch(keyword);
      const mapped = items.map(mapAmazon).filter(Boolean);
      const rows = [...new Map(mapped.map(r => [r.id, r])).values()];
      if (rows.length) await saveProducts(rows, category);
      return { keyword, recebidos: items.length, salvos: rows.length,
               campos: items[0] ? Object.keys(items[0]) : [] };
    } catch (e) {
      return { keyword, erro: e.message };
    }
  }));

  console.log(JSON.stringify(report));
  catalogCache.at = 0;
  // Tudo falhou (ex.: créditos da GeckoAPI acabaram): o job do GitHub fica vermelho
  res.status(report.every(r => r.erro) ? 502 : 200).json(report);
});
// Importa produtos de outra fonte (ex.: Zoom) junto com o histórico de preço deles,
// para o site mostrar o gráfico. Chamado pelo workflow zoom.yml com a mesma REFRESH_KEY.
// Corpo: { items: [{ id, title, price, url, image, store, category, original_price?,
//                    history: [{ day: "2026-11-20", price: 123.4 }] }] }
app.post('/api/import', async (req, res) => {
  if (!process.env.REFRESH_KEY || req.get('x-refresh-key') !== process.env.REFRESH_KEY) {
    return res.status(401).json({ error: 'não autorizado' });
  }
  const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 200) : [];
  const ok = (it) => it && typeof it.id === 'string' && it.id.length <= 40 && it.title &&
    Number(it.price) > 0 && /^https:\/\//.test(it.url || '') && it.store && CATEGORY_KEYS.has(it.category);
  const rows = items.filter(ok);
  if (!rows.length) return res.status(400).json({ error: 'nenhum item válido' });
  const now = new Date().toISOString();
  const base = (r) => ({ id: r.id, title: String(r.title).slice(0, 300), price: Number(r.price),
    url: r.url, image: r.image || null, store: String(r.store).slice(0, 40),
    category: r.category, updated_at: now });
  try {
    let { error } = await supabase.from('products')
      .upsert(rows.map(r => ({ ...base(r), original_price: Number(r.original_price) || null })));
    if (error && /original_price/.test(error.message)) {
      ({ error } = await supabase.from('products').upsert(rows.map(base)));
    }
    if (error) throw new Error('products: ' + error.message);
    // Dias antigos: só preenche o que falta (não apaga o que a GeckoAPI já gravou)
    const old = rows.flatMap(r => (Array.isArray(r.history) ? r.history : [])
      .filter(h => /^\d{4}-\d{2}-\d{2}$/.test(h.day) && Number(h.price) > 0 && h.day !== brDate())
      .slice(-60).map(h => ({ product_id: r.id, price: Number(h.price), day: h.day })));
    for (let i = 0; i < old.length; i += 500) {
      const { error: e } = await supabase.from('prices')
        .upsert(old.slice(i, i + 500), { onConflict: 'product_id,day', ignoreDuplicates: true });
      if (e) throw new Error('prices: ' + e.message);
    }
    const { error: e2 } = await supabase.from('prices')
      .upsert(rows.map(r => ({ product_id: r.id, price: Number(r.price), day: brDate() })),
        { onConflict: 'product_id,day' });
    if (e2) throw new Error('prices: ' + e2.message);
    catalogCache.at = 0;
    res.json({ salvos: rows.length, dias: old.length, ignorados: items.length - rows.length });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: e.message });
  }
});

// Ordem do site = mesma régua do bot: menor preço já visto > abaixo do típico > resto
// > acima do típico; dentro de cada grupo, o maior desconto primeiro.
async function priceHistory(ids) {
  const since = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
  const byId = new Map();
  for (let from = 0; ; from += 1000) { // o Supabase entrega no máximo 1000 linhas por vez
    const { data, error } = await supabase.from('prices').select('product_id,price')
      .gte('day', since).order('product_id').order('day').range(from, from + 999);
    if (error) throw error;
    for (const row of data) {
      if (!ids.has(row.product_id)) continue;
      if (!byId.has(row.product_id)) byId.set(row.product_id, []);
      byId.get(row.product_id).push(Number(row.price));
    }
    if (data.length < 1000 || from > 20000) break;
  }
  return byId;
}

// Liga a oferta do canal ao produto monitorado (mesmos ids que o /api/import e a GeckoAPI usam)
function historyIdFromUrl(url) {
  try {
    const u = new URL(url);
    const h = u.hostname;
    if (h.endsWith('amazon.com.br')) {
      const m = u.pathname.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/);
      return m ? m[1] : null;
    }
    if (h.endsWith('magazineluiza.com.br')) {
      const m = u.pathname.match(/\/(?:p|divulgador\/oferta)\/([^/]+)\//);
      return m ? 'mgl-' + m[1] : null;
    }
    if (h.includes('mercadolivre')) {
      const m = u.pathname.match(/(MLBU?)-?(\d+)/);
      return m ? 'ml-' + m[1] + m[2] : null;
    }
  } catch { /* link inválido */ }
  return null;
}

function dealScore(p, prices) {
  const fromOriginal = p.originalPrice > p.price ? 1 - p.price / p.originalPrice : 0;
  if (!prices || prices.length < 2 || !(p.price > 0)) return [2, fromOriginal];
  const sorted = [...prices].sort((a, b) => a - b);
  const min = sorted[0];
  const typical = sorted[Math.floor(sorted.length / 2)];
  if (sorted[sorted.length - 1] - min < min * 0.01) return [2, fromOriginal]; // preço parado
  const save = Math.max(fromOriginal, 1 - p.price / typical);
  if (p.price <= min * 1.01) return [0, save];
  if (p.price < typical) return [1, save];
  return [3, 0];
}

function toFront(r) {
  return {
    id: r.id,
    title: r.title,
    price: Number(r.price),
    originalPrice: r.original_price ? Number(r.original_price) : null,
    url: r.url,
    image: r.image,
    store: r.store,
    storeLogo: r.store === 'Amazon' ? '🅰️' : '🛒',
    rating: null,
    checkedAt: r.updated_at
  };
}

// Health check: o cron-job.org chama a cada 10 min para o Render grátis não dormir.
app.get('/api/health', (req, res) => res.json({ ok: true }));

// Catálogo inteiro para o site buscar no navegador (rápido, sem uma chamada por letra).
// Produtos monitorados (Amazon, com histórico) + ofertas que o bot postou no canal (3 lojas).
let catalogCache = { at: 0, data: null };
app.get('/api/catalog', async (req, res) => {
  try {
    if (!catalogCache.data || Date.now() - catalogCache.at > 5 * 60 * 1000) {
      const [prod, chan] = await Promise.all([
        supabase.from('products').select('*').gte('updated_at', sinceDate())
          .order('updated_at', { ascending: false }).limit(1000),
        supabase.from('channel_offers').select('*')
          .gte('posted_at', new Date(Date.now() - 7 * 86400000).toISOString())
          .order('posted_at', { ascending: false }).limit(200)
      ]);
      if (prod.error) throw prod.error;
      if (chan.error) console.error('channel_offers:', chan.error.message);
      const products = prod.data.map(r => ({ ...toFront(r), category: r.category }));
      const chanRows = chan.data || [];
      let hist = new Map();
      try {
        hist = await priceHistory(new Set([...products.map(p => p.id),
          ...chanRows.map(r => historyIdFromUrl(r.url)).filter(Boolean)]));
      }
      catch (e) { console.error('prices:', e.message); } // sem histórico: ordena só pelo desconto
      const score = new Map(products.map(p => [p.id, dealScore(p, hist.get(p.id))]));
      products.sort((a, b) => score.get(a.id)[0] - score.get(b.id)[0] || score.get(b.id)[1] - score.get(a.id)[1]);
      catalogCache = { at: Date.now(), data: {
        products,
        channel: chanRows.map(r => {
          const hid = historyIdFromUrl(r.url);
          return {
            id: 'c' + r.id, title: r.title, price: Number(r.price),
            originalPrice: r.original_price ? Number(r.original_price) : null,
            url: r.url, image: r.image, store: r.store, checkedAt: r.posted_at, fromChannel: true,
            // id do produto monitorado com o mesmo link: o site busca /api/history com ele
            historyId: hid && (hist.get(hid) || []).length >= 2 ? hid : null
          };
        }),
        generatedAt: new Date().toISOString()
      } };
    }
    res.set('Cache-Control', 'public, max-age=300');
    res.json(catalogCache.data);
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: 'Falha ao ler catálogo' });
  }
});

app.post('/api/trending', async (req, res) => {
  try {
    const { data, error } = await supabase.from('products').select('*')
      .gte('updated_at', sinceDate()).order('updated_at', { ascending: false }).limit(48);
    if (error) throw error;
    res.json({ results: data.map(toFront) });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: 'Falha ao ler ofertas' });
  }
});

app.post('/api/search', async (req, res) => {
  const q = cleanQuery(req.body.query);
  if (!q) return res.status(400).json({ error: 'Termo inválido' });
  try {
    let query = supabase.from('products').select('*').gte('updated_at', sinceDate());
    query = CATEGORY_KEYS.has(q) ? query.eq('category', q) : matchWords(query, q);
    const { data, error } = await query.order('updated_at', { ascending: false }).limit(48);
    if (error) throw error;
    const rows = data.length || CATEGORY_KEYS.has(q) ? data : await fuzzySearch(q, 48);
    res.json({ results: rows.map(toFront) });
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: 'Falha na busca' });
  }
});

app.post('/api/suggest', async (req, res) => {
  const q = cleanQuery(req.body.query);
  if (q.length < 2) return res.json({ suggestions: [] });
  try {
    const base = supabase.from('products').select('title').gte('updated_at', sinceDate());
    let { data } = await matchWords(base, q).limit(5);
    if (!data || !data.length) data = await fuzzySearch(q, 5);
    res.json({ suggestions: [...new Set((data || []).map(r => r.title))] });
  } catch {
    res.json({ suggestions: [] });
  }
});

app.post('/api/history', async (req, res) => {
  const { product_id } = req.body;
  if (typeof product_id !== 'string' || product_id.length > 40) {
    return res.status(400).json({ error: 'id inválido' });
  }
  try {
    const { data, error } = await supabase.from('prices')
      .select('day, price').eq('product_id', product_id).order('day');
    if (error) throw error;
    if (!data || data.length < 2) return res.status(404).json({ error: 'Pouco histórico' });
    const vals = data.map(r => Number(r.price)).sort((a, b) => a - b);
    res.json({ data: {
      points: data.map(r => ({ date: r.day, price: Number(r.price) })),
      min: vals[0],
      max: vals[vals.length - 1],
      median: vals[Math.floor(vals.length / 2)]
    }});
  } catch (e) {
    console.error(e.message);
    res.status(500).json({ error: 'Falha ao ler histórico' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log('Servidor rodando na porta ' + PORT));
