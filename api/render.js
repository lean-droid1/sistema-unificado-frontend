// Vercel Function — sirve el index.html de la tienda con título, descripción, imagen, canonical y
// datos estructurados (Product) ya puestos para cada producto / sección. Así Google y las redes leen
// la página sin tener que ejecutar el JavaScript. El contenido es el mismo que ve el cliente.
// Se llega acá por el rewrite de vercel.json (todas las rutas de la tienda menos "/" y archivos).
// Si algo falla, la tienda funciona igual: se sirve el index.html sin cambios o se redirige al inicio
// con ?__r=<ruta> (main.jsx restaura la ruta).
import { precioPublico, permiteTienda } from './_precio.js';
import { destinoViejo } from './_viejas.js';
import { negocioLd as negocioLdBase, leerHorario, horarioTexto, mapaUrl, paginaGarantia, localidadDe } from './_ld.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const stripHtml = (s) => String(s || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
// Igual que en App.jsx — resumen para Google (meta description): sin viñetas ni rótulos tipo "Detalles del producto", cortado en una palabra
const resumenDesc = (s, max = 160) => {
  let t = stripHtml(s).replace(/[•*>]+/g, ' ').replace(/\s+/g, ' ').trim();
  t = t.replace(/^((detalles( del producto)?|descripci[oó]n( del producto)?|especificaciones|caracter[ií]sticas)\s*:?\s*)+/i, '');
  if (t.length <= max) return t;
  const c = t.slice(0, max - 1); const k = c.lastIndexOf(' ');
  return (k > 80 ? c.slice(0, k) : c).replace(/[\s,;:.-]+$/, '') + '…';
};
const slugify = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 60).replace(/-+$/, '');
const slugPagina = (p) => slugify(p.slug || p.titulo) || String(p.id);
// Igual que waIntl en App.jsx: número de WhatsApp en formato internacional (549...)
const waIntl = (num) => {
  const orig = String(num || '').replace(/\D/g, '');
  let t = orig;
  if (t.startsWith('00')) { t = t.slice(2); if (!t.startsWith('54')) return t; }
  if (t.startsWith('54')) { t = t.slice(2); if (t.startsWith('9')) t = t.slice(1); }
  t = t.replace(/^0/, '');
  if (t.length === 12) { const la = t.startsWith('11') ? 2 : t.slice(3, 5) === '15' ? 3 : 4; if (t.slice(la, la + 2) === '15') t = t.slice(0, la) + t.slice(la + 2); }
  if (/^15\d{8}$/.test(t)) t = '11' + t.slice(2);
  return t.length === 10 ? '549' + t : orig.replace(/^00/, '');
};
// Datos del negocio para Google y las IA: el armado está en _ld.js (lo comparte con App.jsx)
const productPath = (p) => `/producto/${slugify(p.nombre || p.modelo || 'producto') || 'producto'}-${p.id}`;
const parseProdId = (seg) => { const m = String(seg || '').match(/-(\d+)$/); return m ? Number(m[1]) : (Number(seg) || null); };
const RESERVADAS = new Set(['producto', 'info', 'categoria', 'buscar', 'carrito', 'favoritos', 'contacto', 'mi-cuenta', 'panel', 'ingresar', 'registro', 'recuperar', 'preview', 'api', 'og', 'crear-tienda', 'arrepentimiento', 'reservar']);
const PRIVADAS = new Set(['buscar', 'carrito', 'favoritos', 'mi-cuenta', 'panel', 'ingresar', 'registro', 'recuperar', 'preview', 'reservar']);

// Índice de productos y categorías para las direcciones viejas (por tienda, se renueva cada 10 minutos)
const _indices = new Map();
async function datosViejas(apiUrl, headers, tenant) {
  const k = tenant || '_'; const hit = _indices.get(k);
  if (hit && Date.now() - hit.ts < 600000) return hit.d;
  const [ind, cats] = await Promise.all([
    pedir(`${apiUrl}/api/productos/indice`, { headers }, 6000),
    pedir(`${apiUrl}/api/categorias-info`, { headers }, 4000),
  ]);
  let indice = Array.isArray(ind.data) ? ind.data : null;
  if (!indice) { // API sin el índice todavía: la lista completa (más pesada)
    const full = await pedir(`${apiUrl}/api/productos?limit=5000`, { headers }, 8000);
    indice = (full.data && full.data.productos) || null;
  }
  const d = { indice: indice || [], cats: Array.isArray(cats.data) ? cats.data : [] };
  if (indice) _indices.set(k, { ts: Date.now(), d });
  return d;
}

let plantilla = null, plantillaHora = 0; // index.html de este deploy (se revalida cada 2 minutos)

function resolveTenant(host, tienda) {
  if (tienda && permiteTienda(host)) return tienda;
  if (host.includes('comerciapp.com.ar')) {
    const parts = host.split('.');
    if (parts.length >= 4 && parts[0] !== 'www') return parts[0];
  } else if (host && !/^localhost(:\d+)?$/.test(host) && !/^\d+\.\d+\.\d+\.\d+/.test(host) && !host.includes('vercel.app')) {
    return host.replace(/:\d+$/, '');
  }
  return '';
}

async function pedir(url, opts = {}, ms = 2500) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ac.signal });
    const data = r.ok ? await r.json().catch(() => null) : null;
    return { status: r.status, data };
  } catch (e) { return { status: 0, data: null }; }
  finally { clearTimeout(t); }
}

async function cargarPlantilla(origin) {
  if (plantilla && Date.now() - plantillaHora < 120000) return plantilla;
  // Justo después de un deploy, el dominio puede seguir mostrando unos segundos el index.html del deploy
  // anterior (con archivos /assets/ que ya no existen → página en blanco). Por eso se verifica que el
  // JavaScript principal exista antes de usar la plantilla; si no, se reintenta.
  for (let intento = 0; intento < 3; intento++) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 4000);
    try {
      // La app se publica como app.html (así "/" también pasa por acá); index.html queda de respaldo
      let r = await fetch(`${origin}/app.html?v=${Date.now()}`, { signal: ac.signal, cache: 'no-store' });
      if (!r.ok) r = await fetch(`${origin}/index.html?v=${Date.now()}`, { signal: ac.signal, cache: 'no-store' });
      const html = r.ok ? await r.text() : '';
      if (!html.includes('id="root"')) throw new Error('plantilla inválida');
      const js = (html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/) || html.match(/src="(\/assets\/[^"]+\.js)"/) || [])[1];
      if (js) {
        const h = await fetch(origin + js, { method: 'HEAD', signal: ac.signal, cache: 'no-store' });
        if (!h.ok) throw new Error('assets viejos');
      }
      plantilla = html; plantillaHora = Date.now();
      return html;
    } catch (e) {
      if (intento === 2) throw e;
      await new Promise(ok => setTimeout(ok, 1200));
    } finally { clearTimeout(t); }
  }
  throw new Error('sin plantilla');
}

function inyectar(html, m) {
  // WhatsApp y Facebook necesitan la imagen con dirección completa
  if (m.image && m.origin && /^\/(?!\/)/.test(m.image)) m.image = m.origin + m.image;
  let h = html
    .replace(/<title>[\s\S]*?<\/title>\s*/i, '')
    .replace(/<meta\s+(?:name|property)="(?:description|robots|og:[^"]*|twitter:[^"]*|product:[^"]*)"[^>]*>\s*/gi, '')
    .replace(/<link\s+rel="canonical"[^>]*>\s*/gi, '');
  const t = [
    `<title>${esc(m.title)}</title>`,
    `<meta name="description" content="${esc(m.desc)}" />`,
    `<meta name="robots" content="${m.noindex ? 'noindex, follow' : 'index, follow'}" />`,
    m.url ? `<link rel="canonical" href="${esc(m.url)}" />` : '',
    `<meta property="og:type" content="${esc(m.type)}" />`,
    `<meta property="og:site_name" content="${esc(m.tienda)}" />`,
    `<meta property="og:title" content="${esc(m.title)}" />`,
    `<meta property="og:description" content="${esc(m.desc)}" />`,
    m.url ? `<meta property="og:url" content="${esc(m.url)}" />` : '',
    m.image ? `<meta property="og:image" content="${esc(m.image)}" />` : '',
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${esc(m.title)}" />`,
    `<meta name="twitter:description" content="${esc(m.desc)}" />`,
    m.image ? `<meta name="twitter:image" content="${esc(m.image)}" />` : '',
    m.precio > 0 ? `<meta property="product:price:amount" content="${m.precio}" /><meta property="product:price:currency" content="ARS" />` : '',
    // Datos (no se ejecuta): la CSP no lo bloquea. Mismo id que usa App.jsx, así no se duplica.
    m.ld ? `<script type="application/ld+json" id="ld-json">${JSON.stringify(m.ld).replace(/</g, '\\u003c')}</script>` : '',
  ].filter(Boolean).join('\n');
  // Con función (no con texto): un "$" en el nombre de un producto ya no rompe el HTML
  h = h.replace(/<\/head>/i, () => `${t}\n</head>`);
  // El texto va dentro de #root: los robots de IA (ChatGPT, Claude, Perplexity) no ejecutan JavaScript y leen esto.
  // React lo reemplaza al cargar. Para la gente no se ve (aparece solo si la web tarda más de 2 s o no carga).
  if (m.cuerpo) h = h.replace(/<div id="root"><\/div>/, () => `<style>.ssr{max-width:960px;margin:0 auto;padding:28px 18px;line-height:1.55;opacity:0;animation:ssrv 0s 2s forwards}.ssr h1{font-size:1.5em;margin:0 0 .4em}.ssr h2{font-size:1.15em;margin:1.2em 0 .4em}.ssr ul{padding-left:1.2em}.ssr a{color:inherit}@keyframes ssrv{to{opacity:1}}</style>\n<div id="root"><div class="ssr">${m.cuerpo}</div></div>`);
  return h;
}

export default async function handler(req, res) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const local = /^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(host);
  const proto = String(req.headers['x-forwarded-proto'] || (local ? 'http' : 'https')).split(',')[0].trim();
  const origin = `${proto}://${host}`;
  const q = req.query || {};

  // Ruta original: viene en ?ruta= (rewrite) o, si no, en req.url
  let ruta = typeof q.ruta === 'string' ? q.ruta : '';
  if (!ruta) { try { const u = new URL(req.url, origin); if (!u.pathname.startsWith('/api/')) ruta = u.pathname; } catch (e) {} }
  ruta = '/' + String(ruta).replace(/^\/+/, '');
  const extra = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (k !== 'ruta' && typeof v === 'string') extra.set(k, v);
  const qs = extra.toString();
  const tiendaQ = typeof q.tienda === 'string' && permiteTienda(host) ? q.tienda : '';
  const keep = tiendaQ ? `?tienda=${encodeURIComponent(tiendaQ)}` : '';

  let html;
  try { html = await cargarPlantilla(origin); }
  catch (e) {
    res.statusCode = 302;
    // Directo a la app (no a "/", que también pasa por acá): main.jsx restaura la ruta
    const vuelta = ruta === '/' && typeof q.__r === 'string' ? q.__r : ruta + (qs ? '?' + qs : '');
    res.setHeader('Location', '/app.html?__r=' + encodeURIComponent(vuelta));
    res.setHeader('Cache-Control', 'no-store');
    res.end();
    return;
  }

  const enviar = (status, cuerpoHtml, cacheSeg) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', `public, max-age=0, s-maxage=${cacheSeg}, stale-while-revalidate=300`);
    res.end(cuerpoHtml);
  };

  // Sitio de ComerciApp (comerciapp.com.ar sin subdominio): su propia marca, no la de una tienda
  if (/^(www\.)?comerciapp\.com\.ar$/i.test(host.replace(/:\d+$/, ''))) {
    const a0 = ruta.split('/').filter(Boolean)[0] || '';
    const titulo = a0 === 'crear-tienda' ? 'Creá tu tienda gratis | ComerciApp' : a0 === 'ingresar' ? 'Ingresar | ComerciApp' : 'ComerciApp — Tu tienda online y tu sistema de ventas';
    const desc = 'Tienda online, pedidos, punto de venta y control de stock en un solo lugar. Sin comisiones por venta. 15 días gratis, sin tarjeta.';
    const base = `${proto}://${host}`;
    return enviar(200, inyectar(html, {
      tienda: 'ComerciApp', title: titulo, desc, image: `${base}/og-comerciapp.jpg`, type: 'website',
      url: base + (a0 === 'crear-tienda' ? '/crear-tienda' : '/'), noindex: !(a0 === '' || a0 === 'crear-tienda'), precio: 0,
      ld: a0 === '' ? { '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: 'ComerciApp', applicationCategory: 'BusinessApplication', operatingSystem: 'Web', url: base + '/', description: desc, offers: { '@type': 'Offer', price: 0, priceCurrency: 'ARS', description: '15 días de prueba gratis' } } : null,
      cuerpo: `<h1>${esc(titulo)}</h1><p>${esc(desc)}</p>`,
    }), 600);
  }

  try {
    const apiUrl = (process.env.VITE_API_URL || process.env.API_URL || '').replace(/\/$/, '');
    if (!apiUrl) return enviar(200, html, 60);
    const tenant = resolveTenant(host, tiendaQ);
    const headers = { 'Content-Type': 'application/json' };
    if (tenant) headers['X-Tenant'] = tenant;

    const parts = ruta.split('/').filter(Boolean);
    const a = parts[0] || '';
    const esProducto = a === 'producto' && parts[1];
    const prodId = esProducto ? parseProdId(parts[1]) : null;
    const esSeccion = parts.length === 1 && !RESERVADAS.has(a);
    const esInfo = a === 'info';
    const esCategoria = a === 'categoria' && parts[1];

    const esInicio = a === '';
    const [dRes, cRes, pRes, sRes, iRes, kRes, prRes, rRes, retRes] = await Promise.all([
      pedir(`${apiUrl}/api/design`, { headers }),
      pedir(`${apiUrl}/api/config`, { headers }),
      prodId ? pedir(`${apiUrl}/api/productos/id/${prodId}`, { headers }) : null,
      (esSeccion || esInicio) ? pedir(`${apiUrl}/api/secciones`, { headers }) : null,
      (esInfo || esProducto || esInicio) ? pedir(`${apiUrl}/api/paginas`, { headers }) : null,
      (esCategoria || esProducto || esInicio || esSeccion) ? pedir(`${apiUrl}/api/categorias-info`, { headers }) : null,
      prodId ? pedir(`${apiUrl}/api/promociones/activas`, { headers }) : null,
      (esInicio || esProducto) ? pedir(`${apiUrl}/api/redes-sociales`, { headers }) : null,
      (esProducto || esSeccion || esCategoria) ? pedir(`${apiUrl}/api/categorias-retiro`, { headers }) : null,
    ]);
    const design = dRes.data || {};
    const config = cRes.data || {};

    // Direcciones viejas de Empretienda (/categoria/producto, /search?q=, categorías sueltas) → página nueva con 301
    const secsLista = sRes && Array.isArray(sRes.data) ? sRes.data : null;
    const esVieja = a === 'search' || (parts.length >= 2 && !RESERVADAS.has(a))
      || (esSeccion && secsLista && !secsLista.some(s => s.slug === a || ('s-' + s.id) === a));
    if (esVieja) {
      const dv = await datosViejas(apiUrl, headers, tenant);
      const destino = destinoViejo(parts, q, { ...dv, secs: secsLista || [], config });
      if (destino) {
        const externo = /^https?:\/\//.test(destino);
        res.statusCode = 301;
        res.setHeader('Location', externo ? destino : destino + (keep ? (destino.includes('?') ? '&' : '?') + keep.slice(1) : ''));
        res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
        res.end();
        return;
      }
    }
    const tienda = design.nombre_tienda || 'Tienda';
    const m = {
      origin,
      tienda,
      title: tienda,
      desc: stripHtml(design.descripcion_tienda || config.meta_description) || `${tienda} — comprá online, envíos a todo el país.`,
      image: design.og_image || design.logo_url || '',
      type: 'website',
      url: origin + ruta + keep, // canonical sin utm/fbclid
      noindex: PRIVADAS.has(a),
      precio: 0,
      ld: null,
      cuerpo: '',
    };
    let status = 200;
    // Datos del local: dirección, horario y WhatsApp (para el texto que leen los robots y para la ficha del negocio)
    const horario = leerHorario(config.horario_local);
    const horTxt = horarioTexto(horario) || stripHtml(design.horario || '');
    const tel = waIntl(design.whatsapp_numero);
    const negocio = negocioLdBase({ origin, tienda, design, telefono: tel, redes: rRes && rRes.data, horario, descripcion: stripHtml(design.descripcion_tienda || '').slice(0, 300) });
    const fmtP = (n) => '$ ' + Number(n).toLocaleString('es-AR', { maximumFractionDigits: 0 });
    const telTxt = tel ? '+' + tel.replace(/^549(\d{2})(\d{4})(\d{4})$/, '54 9 $1 $2-$3') : '';
    const datosLocal = [
      design.direccion ? `Dirección: <a href="${esc(mapaUrl(design.direccion))}">${esc(design.direccion)}</a>` : '',
      horTxt ? `Horario de atención: ${esc(horTxt)}` : '',
      telTxt ? `WhatsApp: <a href="https://wa.me/${esc(tel)}">${esc(telTxt)}</a>` : '',
    ].filter(Boolean);
    const localHtml = datosLocal.length ? `<p>${datosLocal.join('<br>')}</p>` : '';
    const retiros = retRes && Array.isArray(retRes.data) ? retRes.data : [];
    const retiroDe = (cat) => { const k = String(cat || '').trim().replace(/\s+/g, ' ').toLowerCase(); return k ? retiros.find(r => String(r.categoria || '').trim().replace(/\s+/g, ' ').toLowerCase() === k) || null : null; };
    const garantia = paginaGarantia(iRes && iRes.data);
    const catsInfo = kRes && Array.isArray(kRes.data) ? kRes.data : [];
    const loc = localidadDe(design.direccion);
    const retiroTxt = `Solo retiro en el local${loc ? ' en ' + loc : ''}.`;

    if (esProducto) {
      const p = pRes && pRes.data;
      if (p && p.id) {
        const nom = p.nombre || p.modelo || 'Producto';
        m.title = `${nom} | ${tienda}`;
        const dLarga = resumenDesc(p.descripcion, 600);
        m.desc = resumenDesc(p.descripcion) || `${nom} — comprá en ${tienda}.`;
        m.image = p.imagen || m.image;
        m.type = 'product';
        m.url = origin + productPath(p) + keep;
        const pp = precioPublico(p, prRes && Array.isArray(prRes.data) ? prRes.data : []); // igual que la web
        const precio = (pp.moneda && pp.moneda !== 'ARS') ? 0 : pp.precio; // variantes u otra moneda: sin precio único en pesos
        m.precio = precio;
        // Precio en efectivo (regla de la categoría): solo si es menor que el de transferencia, igual que la web
        const eft = (!p.usa_variantes && !p.es_preventa && Number(p.precio_eft) > 0 && Number(p.precio_eft) < precio) ? Number(p.precio_eft) : 0;
        const retiro = p.es_digital ? null : retiroDe(p.categoria);
        const hay = p.stock > 0 || p.permitir_sin_stock || p.es_digital || p.usa_variantes;
        if (!resumenDesc(p.descripcion) && precio > 0) {
          m.desc = `${nom}. ${eft ? `Efectivo ${fmtP(eft)} · Transferencia ${fmtP(precio)}` : fmtP(precio)}${retiro ? '. Retiro en el local' : ''}. ${tienda}.`;
        }
        // Sin precio en pesos no se declara como producto (Google marca error si un producto no tiene precio)
        const ld = precio > 0 ? { '@type': 'Product', name: nom, description: m.desc } : null;
        if (ld) {
          if (m.image) ld.image = [m.image];
          if (p.sku) ld.sku = p.sku;
          if (p.marca) ld.brand = { '@type': 'Brand', name: p.marca };
          if (p.categoria) ld.category = p.categoria;
          // Un solo precio (el de lista, igual que el catálogo de Google Shopping); el de efectivo va en el texto
          ld.offers = { '@type': 'Offer', price: precio, priceCurrency: 'ARS', availability: hay ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock', url: m.url, seller: { '@id': origin + '/#negocio' } };
          if (retiro) { ld.offers.availableDeliveryMethod = 'https://schema.org/OnSitePickup'; ld.offers.availableAtOrFrom = { '@id': origin + '/#negocio' }; }
        }
        // Ruta Inicio > Categoría > Producto (igual que App.jsx)
        const catP = kRes && Array.isArray(kRes.data) ? kRes.data.find(c => c.slug === slugify(p.categoria)) : null;
        const migas = [{ '@type': 'ListItem', position: 1, name: tienda, item: origin + '/' }];
        if (catP) migas.push({ '@type': 'ListItem', position: 2, name: p.categoria, item: `${origin}/categoria/${catP.slug}` });
        migas.push({ '@type': 'ListItem', position: migas.length + 1, name: nom, item: m.url });
        m.ld = { '@context': 'https://schema.org', '@graph': [...(ld ? [ld] : []), { '@type': 'BreadcrumbList', itemListElement: migas }, negocio] };
        const precioHtml = !(precio > 0) ? '' : eft
          ? `<p>Precio en efectivo: <b>${fmtP(eft)}</b> (${Math.round((1 - eft / precio) * 100)}% menos). Por transferencia: <b>${fmtP(precio)}</b>.</p>`
          : `<p>Precio: <b>${p.usa_variantes ? 'desde ' : ''}${fmtP(precio)}</b>.</p>`;
        m.cuerpo = [
          `<p><a href="/">${esc(tienda)}</a>${catP ? ` › <a href="/categoria/${esc(catP.slug)}">${esc(p.categoria)}</a>` : ''}</p>`,
          `<h1>${esc(nom)}</h1>`,
          (p.marca || p.categoria) ? `<p>${[p.marca && `Marca: ${esc(p.marca)}`, p.categoria && `Categoría: ${esc(p.categoria)}`].filter(Boolean).join(' · ')}</p>` : '',
          precioHtml,
          `<p>${hay ? 'Disponible.' : 'Sin stock por el momento.'}${retiro ? ` Solo retiro en el local: ${esc(retiro.texto || '')}` : ''}</p>`,
          resumenDesc(p.descripcion, 1500) ? `<p>${esc(resumenDesc(p.descripcion, 1500))}</p>` : '',
          localHtml,
          garantia ? `<p><a href="/info/${esc(slugPagina(garantia))}">${esc(garantia.titulo)}</a></p>` : '',
        ].filter(Boolean).join('\n');
      } else if (pRes && pRes.status === 404) {
        status = 404; m.noindex = true; m.title = `Producto no disponible | ${tienda}`;
      }
    } else if (esSeccion) {
      const secs = sRes && Array.isArray(sRes.data) ? sRes.data : null;
      const sec = secs && secs.find(s => s.slug === a || ('s-' + s.id) === a);
      if (sec) {
        m.title = `${sec.nombre} | ${tienda}`;
        m.desc = `${sec.nombre} — ${tienda}. ${design.direccion ? `Envíos a todo el país y retiro en el local${loc ? ' en ' + loc : ''}.` : 'Envíos a todo el país.'}`;
        const pag = Number(q.pag) || 1;
        m.url = origin + '/' + (sec.slug || ('s-' + sec.id)) + (() => { const k = new URLSearchParams(); if (tiendaQ) k.set('tienda', tiendaQ); if (pag > 1) k.set('pag', String(pag)); const s = k.toString(); return s ? '?' + s : ''; })();
        // Lista de productos de la sección por categoría, con links (los robots de IA la leen sin JavaScript)
        const lp = await pedir(`${apiUrl}/api/productos?seccion_id=${encodeURIComponent(sec.id)}&limit=400`, { headers }, 4000);
        const prods = (lp.data && lp.data.productos) || [];
        const porCat = new Map();
        for (const p of prods) { const c = p.categoria || 'Otros'; if (!porCat.has(c)) porCat.set(c, []); porCat.get(c).push(p); }
        const conRetiro = [...porCat.keys()].filter(c => retiroDe(c));
        m.cuerpo = [
          `<h1>${esc(sec.nombre)}</h1>`,
          `<p>${esc(sec.nombre)} de ${esc(tienda)}: ${prods.length} productos${porCat.size ? ` en ${porCat.size} categorías` : ''}.${conRetiro.length ? ` ${esc(conRetiro.join(', '))}: solo retiro en el local.` : ''}</p>`,
          localHtml,
          ...[...porCat.entries()].map(([c, ps]) => {
            const slug = slugify(c); const enInfo = catsInfo.some(k => k.slug === slug);
            return `<h2>${enInfo ? `<a href="/categoria/${esc(slug)}">${esc(c)}</a>` : esc(c)}</h2><ul>${ps.slice(0, 120).map(p => {
              const pp = precioPublico(p, []); const pr = (pp.moneda && pp.moneda !== 'ARS') ? 0 : pp.precio;
              const e = (!p.usa_variantes && Number(p.precio_eft) > 0 && Number(p.precio_eft) < pr) ? Number(p.precio_eft) : 0;
              return `<li><a href="${esc(productPath(p))}">${esc(p.nombre || p.modelo || 'Producto')}</a>${pr > 0 ? ` — ${e ? `efectivo ${fmtP(e)} / transferencia ${fmtP(pr)}` : fmtP(pr)}` : ''}${p.stock > 0 || p.permitir_sin_stock ? '' : ' (sin stock)'}</li>`;
            }).join('')}</ul>`;
          }),
        ].filter(Boolean).join('\n');
        m.ld = { '@context': 'https://schema.org', '@graph': [
          { '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: tienda, item: origin + '/' }, { '@type': 'ListItem', position: 2, name: sec.nombre, item: m.url }] },
          { '@type': 'ItemList', itemListElement: prods.slice(0, 50).map((p, i) => ({ '@type': 'ListItem', position: i + 1, url: origin + productPath(p) })) },
          negocio,
        ] };
      } else if (secs) {
        status = 404; m.noindex = true;
      }
    } else if (esInfo) {
      const pags = iRes && Array.isArray(iRes.data) ? iRes.data : null;
      const pg = pags && (parts[1] ? pags.find(x => slugPagina(x) === parts[1]) : pags[0]);
      if (pg) {
        m.title = `${pg.titulo} | ${tienda}`;
        m.desc = resumenDesc(pg.contenido) || pg.titulo;
        m.url = origin + '/info/' + slugPagina(pg) + keep;
        m.cuerpo = `<h1>${esc(pg.titulo)}</h1><p>${esc(resumenDesc(pg.contenido, 3000))}</p>`;
      } else if (pags) {
        status = 404; m.noindex = true;
      }
    } else if (esCategoria) {
      const cats = kRes && Array.isArray(kRes.data) ? kRes.data : null;
      const cat = cats && cats.find(c => c.slug === parts[1]);
      if (cat) {
        const url = origin + '/categoria/' + cat.slug + keep;
        m.title = `${cat.titulo} | ${tienda}`;
        m.desc = resumenDesc(cat.descripcion) || `${cat.titulo}: ${cat.productos} productos en ${tienda}. ${(cat.nombres || [cat.titulo]).some(n => retiroDe(n)) ? retiroTxt : 'Envíos a todo el país.'}`;
        m.url = url;
        // Lista de productos con links (Google sigue estos links y encuentra cada ficha)
        const listas = await Promise.all(cat.nombres.map(n => pedir(`${apiUrl}/api/productos?categoria=${encodeURIComponent(n)}&limit=200`, { headers }).then(r => (r.data && r.data.productos) || [])));
        const prods = listas.flat().slice(0, 300);
        if (prods[0] && prods[0].imagen) m.image = prods[0].imagen;
        m.ld = { '@context': 'https://schema.org', '@graph': [
          { '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: tienda, item: origin + '/' }, { '@type': 'ListItem', position: 2, name: cat.titulo, item: url }] },
          { '@type': 'ItemList', itemListElement: prods.slice(0, 50).map((p, i) => ({ '@type': 'ListItem', position: i + 1, url: origin + productPath(p) })) },
        ] };
        m.cuerpo = `<h1>${esc(cat.titulo)}</h1>${cat.descripcion ? `<p>${esc(cat.descripcion)}</p>` : ''}<ul>${prods.map(p => `<li><a href="${esc(productPath(p))}">${esc(p.nombre || p.modelo || 'Producto')}</a></li>`).join('')}</ul>`;
      } else if (cats) {
        status = 404; m.noindex = true;
      }
    } else if (a === '') {
      m.ld = { '@context': 'https://schema.org', '@graph': [negocio, { '@type': 'WebSite', '@id': origin + '/#web', url: origin + '/', name: tienda, publisher: { '@id': origin + '/#negocio' } }] };
      // Quiénes son, dónde están y qué venden, con links a secciones y categorías
      const secs = (sRes && Array.isArray(sRes.data) ? sRes.data : []).filter(x => !x.requiere_aprobacion && x.visible !== false);
      m.cuerpo = [
        `<h1>${esc(tienda)}</h1>`,
        m.desc ? `<p>${esc(m.desc)}</p>` : '',
        localHtml,
        secs.length ? `<h2>Secciones</h2><ul>${secs.map(x => `<li><a href="/${esc(x.slug || ('s-' + x.id))}">${esc(x.nombre)}</a></li>`).join('')}</ul>` : '',
        catsInfo.length ? `<h2>Categorías</h2><ul>${catsInfo.slice(0, 150).map(c => `<li><a href="/categoria/${esc(c.slug)}">${esc(c.titulo)}</a> (${c.productos})</li>`).join('')}</ul>` : '',
        garantia ? `<p><a href="/info/${esc(slugPagina(garantia))}">${esc(garantia.titulo)}</a></p>` : '',
      ].filter(Boolean).join('\n');
    } else if (a === 'contacto') {
      m.title = `Contacto | ${tienda}`;
    } else if (parts.length >= 2 && a !== 'info') {
      m.noindex = true; // ruta que no existe (ej. /algo/otra): que Google no la indexe
    }
    if ((esProducto && !prodId) || ((a === 'producto' || a === 'categoria') && !parts[1])) m.noindex = true;

    enviar(status, inyectar(html, m), status === 200 ? 600 : 60);
  } catch (e) {
    enviar(200, html, 60);
  }
}
