"""Busca no Zoom (zoom.com.br) produtos da Amazon, Magalu e Mercado Livre com desconto real
pelo histórico de preço e manda para a API (/api/import), para o site mostrar o gráfico.

Desconto real = preço de hoje contra a MEDIANA dos 30 dias anteriores (não o "de" da loja).
Uso: REFRESH_KEY=... python3 scripts/zoom_import.py      (DRY_RUN=1 só imprime)
MIN_DESCONTO=-100 importa todos (catálogo do site); LINKS_CACHE=arquivo.json guarda o link
da loja de cada oferta, para não passar de novo pelo redirecionamento do Zoom todo dia.
"""
import json, os, re, statistics, sys, time, urllib.error, urllib.request
from urllib.parse import urlparse, parse_qsl, urlencode, urlunparse

API = os.environ.get('API_URL', 'https://smalblackprices-api.onrender.com')
MIN_DESCONTO = float(os.environ.get('MIN_DESCONTO', '20'))  # %
UA = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130 Safari/537.36'}
Z = 'https://www.zoom.com.br'
LOJAS = {'Amazon': 'Amazon', 'Magazine Luiza': 'Magalu', 'Mercado Livre': 'Mercado Livre'}
PAGINAS = ['', 'landing-page/oferta-do-dia-zoom', 'fritadeira', 'cafeteira-eletrica',
           'caixa-de-som-bluetooth', 'celular', 'tv', 'smartwatch', 'notebook', 'tablet-ipad', 'games',
           'eletroportateis', 'beleza-e-saude', 'brinquedos', 'microondas', 'fogao', 'geladeira',
           'lavadora-roupas', 'ar-condicionado', 'bebes', 'esporte-lazer', 'informatica',
           'cama-mesa-banho', 'casa-inteligente', 'hd-externo', 'impressora-e-multifuncional',
           'smart-tv-box', 'purificador-de-agua', 'lava-loucas', 'forno']
# categoria do Zoom -> aba do site (as mesmas chaves do QUERIES do server.js)
CATEGORIA = [
    (r'celular|notebook|tablet|tv|smartwatch|hd|fone|caixa-de-som|informatica|impressora|camera', 'eletronico'),
    (r'game|console|jogos|controle|cadeira-gamer', 'video game'),
    (r'fritadeira|geladeira|lavadora|fogao|forno|microondas|ar-condicionado|lava-loucas|'
     r'cafeteira|aspirador|liquidificador|purificador|freezer|eletro', 'eletrodomestico'),
    (r'beleza|perfume|secador|chapinha|barbeador', 'beleza'),
    (r'brinquedo|boneca|lego|bebe', 'brinquedo'),
]
MAGALU_PROMOTER = '5847135'


def get(u, tentativas=3):
    """O Zoom às vezes responde 500/502/503 (instável ou limitando): tenta de novo com espera."""
    for i in range(tentativas):
        try:
            return urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=30).read().decode('utf-8', 'replace')
        except urllib.error.HTTPError as e:
            if e.code < 500 or i == tentativas - 1:
                raise
        except urllib.error.URLError:
            if i == tentativas - 1:
                raise
        time.sleep(5 * 3 ** i)  # 5 s, 15 s


def next_data(t):
    m = re.search(r'__NEXT_DATA__[^>]*>(.*?)</script>', t, re.S)
    return json.loads(m.group(1)) if m else {}


def walk(x, f):
    if isinstance(x, dict):
        f(x)
        for v in x.values():
            walk(v, f)
    elif isinstance(x, list):
        for v in x:
            walk(v, f)


def categoria(seo):
    for rx, cat in CATEGORIA:
        if re.search(rx, seo or ''):
            return cat
    return 'casa cozinha'


def link_da_loja(oid):
    """Segue o /lead do Zoom só até o 1º redirecionamento (a URL da loja)."""
    pp = next_data(get(f'{Z}/lead?oid={oid}&channel=1&index=0&sortorder=0&pagesize=1'))
    u = pp.get('props', {}).get('pageProps', {}).get('urlToRedirect')
    if not u:
        return None

    class SemSeguir(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None
    try:
        urllib.request.build_opener(SemSeguir).open(urllib.request.Request(u, headers=UA), timeout=30)
    except urllib.error.HTTPError as e:
        return e.headers.get('Location')
    return None


def afiliado(loc):
    """(id, url com o código do dono) a partir da URL da loja; tira os códigos do Zoom."""
    p = urlparse(loc or '')
    h = p.netloc.lower()
    if 'amazon.' in h:
        m = re.search(r'/(?:dp|gp/product)/([A-Z0-9]{10})', p.path)
        return (m.group(1), f'https://www.amazon.com.br/dp/{m.group(1)}') if m else (None, None)
    if 'mercadolivre' in h:
        m = re.search(r'(MLBU?-?\d+)', p.path)
        url = urlunparse(p._replace(query='matt_word=matheussouza529&matt_tool=80374618', fragment=''))
        return (('ml-' + m.group(1).replace('-', '')) if m else None, url)
    if h.endswith('magazineluiza.com.br'):
        m = re.search(r'/p/([^/]+)/', p.path)
        if not m:
            return None, None
        path = p.path.replace(f'/p/{m.group(1)}/', f'/divulgador/oferta/{m.group(1)}/', 1)
        q = {k: v for k, v in parse_qsl(p.query) if k == 'seller_id'}
        q.update({'partner_id': '3440', 'promoter_id': MAGALU_PROMOTER, 'utm_source': 'divulgador',
                  'utm_medium': 'magalu', 'utm_campaign': MAGALU_PROMOTER})
        return 'mgl-' + m.group(1), urlunparse(p._replace(path=path, query=urlencode(q), fragment=''))
    return None, None


def main():
    cache_path = os.environ.get('LINKS_CACHE')
    cache = {}
    if cache_path and os.path.exists(cache_path):
        try:
            cache = json.load(open(cache_path))
        except Exception:
            cache = {}
    produtos = {}
    for pg in PAGINAS:
        try:
            d = next_data(get(f'{Z}/{pg}'))
        except Exception as e:
            print('erro página', pg, e, file=sys.stderr); continue

        def f(x):
            b = x.get('bestOffer')
            if isinstance(b, dict) and b.get('merchantName') in LOJAS and str(x.get('url', '')).startswith('/') and not str(x.get('url')).startswith('/lead') and float(x.get('price') or 0) >= 30:
                produtos.setdefault(x['url'].split('?')[0], x)
        walk(d, f)
        time.sleep(1.5)
    print('produtos das 3 lojas:', len(produtos), file=sys.stderr)

    itens = []
    for path, x in produtos.items():
        try:
            t = get(Z + path)
        except Exception as e:
            print('erro produto', path, e, file=sys.stderr); continue
        d = next_data(t)
        hist, ofertas = {}, []

        def h(y):
            ph = y.get('priceHistory')
            if isinstance(ph, dict):
                for v in ph.values():
                    if isinstance(v, dict):
                        for dd in v.get('days') or []:
                            hist[dd['date']] = min(float(dd['price']), hist.get(dd['date'], 1e12))
            if y.get('sellerName') and y.get('id') and y.get('price'):
                ofertas.append(y)
        walk(d, h)
        loja = x['bestOffer']['merchantName']
        da_loja = [o for o in ofertas if o['sellerName'] == loja]
        dias = sorted(hist)
        if not da_loja or len(dias) < 20:
            continue
        oferta = min(da_loja, key=lambda o: float(o['price']))
        preco = round(float(oferta['price']), 2)
        mediana = statistics.median(hist[k] for k in dias[-31:-1])
        desconto = 100 * (1 - preco / mediana)
        time.sleep(1.5)
        if desconto < MIN_DESCONTO:
            continue
        oid = str(oferta['id'])
        if oid in cache:
            pid, url = cache[oid]
        else:
            pid, url = afiliado(link_da_loja(oid))
            if pid:
                cache[oid] = [pid, url]
            time.sleep(1)
        if not pid:
            print('sem link da loja:', x.get('name'), file=sys.stderr); continue
        itens.append({'id': pid, 'title': x.get('name', '')[:300], 'price': preco,
                      'original_price': round(mediana, 2) if mediana > preco else None, 'url': url, 'image': x.get('image'),
                      'store': LOJAS[loja], 'category': categoria(x.get('categorySeoUrl') or path),
                      'history': [{'day': k, 'price': hist[k]} for k in dias]})
        if desconto >= 10:
            print(f"{round(desconto)}% {LOJAS[loja]} {preco} (mediana {mediana:.2f}) {x.get('name')}", file=sys.stderr)

    if cache_path:
        json.dump(cache, open(cache_path, 'w'))
    # dois produtos do Zoom podem levar ao mesmo link da loja (mesmo ASIN/SKU); id repetido
    # no mesmo lote faz o upsert do Postgres falhar ("cannot affect row a second time") -> 500
    unicos = {}
    for it in itens:
        if it['id'] not in unicos or it['price'] < unicos[it['id']]['price']:
            unicos[it['id']] = it
    if len(unicos) < len(itens):
        print('ids repetidos removidos:', len(itens) - len(unicos), file=sys.stderr)
    itens = list(unicos.values())
    print('com desconto real >=', MIN_DESCONTO, '%:', len(itens), file=sys.stderr)
    if os.environ.get('DRY_RUN') or not itens:
        print(json.dumps(itens, ensure_ascii=False)[:3000])
        return
    salvos, falhas = 0, 0
    for i in range(0, len(itens), 40):  # o express aceita até 100 KB por chamada
        corpo = json.dumps({'items': itens[i:i + 40]}).encode()
        r, motivo = None, ''
        # a API (Render grátis + Supabase) às vezes devolve 500 num lote: tenta de novo
        # e, se não der, segue com os outros lotes em vez de perder a atualização toda
        for tentativa in range(3):
            try:
                req = urllib.request.Request(API + '/api/import', method='POST', data=corpo,
                                             headers={'Content-Type': 'application/json',
                                                      'x-refresh-key': os.environ['REFRESH_KEY'].strip()})
                r = json.loads(urllib.request.urlopen(req, timeout=300).read().decode())
                break
            except urllib.error.HTTPError as e:
                motivo = f'HTTP {e.code}: {e.read()[:300]!r}'
                if e.code < 500:
                    break
            except urllib.error.URLError as e:
                motivo = str(e)
            time.sleep(10 * (tentativa + 1))
        if r is None:
            falhas += 1
            print(f'lote {i // 40 + 1} falhou ({motivo})', file=sys.stderr)
            continue
        print(r)
        salvos += r.get('salvos', 0)
    print('total salvo:', salvos, '| lotes com falha:', falhas)
    if not salvos:
        sys.exit(1)


if __name__ == '__main__':
    main()
