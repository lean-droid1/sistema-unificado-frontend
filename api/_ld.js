// Datos del negocio (dirección, horario, contacto) para Google y las IA.
// Lo usan api/render.js (el HTML que leen los robots, que no ejecutan JavaScript) y App.jsx (la web ya cargada),
// así los dos dicen lo mismo. Archivo con "_": Vercel no lo publica como función.

const DIAS_LD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DIAS_ES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const HORA = /^\d{1,2}:\d{2}$/;
const hh = (s) => String(s).padStart(5, '0');

// horario_local de la configuración: {"1":[["10:30","19:30"]], ...} (0 = domingo)
export function leerHorario(v) {
  try {
    const h = typeof v === 'string' ? JSON.parse(v || '') : v;
    if (!h || typeof h !== 'object') return null;
    return Object.values(h).some(f => Array.isArray(f) && f.length) ? h : null;
  } catch { return null; }
}
const franjas = (h, d) => (Array.isArray(h[String(d)]) ? h[String(d)] : [])
  .filter(f => Array.isArray(f) && HORA.test(f[0]) && HORA.test(f[1])).map(f => [hh(f[0]), hh(f[1])]).sort();

export function horarioLd(h) {
  if (!h) return null;
  const g = {};
  for (let d = 0; d < 7; d++) for (const [a, b] of franjas(h, d)) (g[a + b] = g[a + b] || { opens: a, closes: b, dias: [] }).dias.push(d);
  const out = Object.values(g).map(x => ({ '@type': 'OpeningHoursSpecification', dayOfWeek: x.dias.map(d => DIAS_LD[d]), opens: x.opens, closes: x.closes }));
  return out.length ? out : null;
}

// "Lunes a sábado: 10:30 a 19:30. Domingo: cerrado"
export function horarioTexto(h) {
  if (!h) return '';
  const grupos = [];
  for (const k of [1, 2, 3, 4, 5, 6, 0]) {
    const fr = franjas(h, k).map(f => `${f[0]} a ${f[1]}`).join(' y ') || 'cerrado';
    const u = grupos[grupos.length - 1];
    if (u && u.fr === fr) u.hasta = k; else grupos.push({ desde: k, hasta: k, fr });
  }
  return grupos.map(g => {
    const dias = DIAS_ES[g.desde] + (g.hasta !== g.desde ? ` a ${DIAS_ES[g.hasta]}` : '');
    return dias.charAt(0).toUpperCase() + dias.slice(1) + ': ' + g.fr;
  }).join('. ');
}

// "Saladillo 1996, Bosques, Florencio Varela" o "Calle 123, Florencio Varela, Buenos Aires":
// la calle es lo primero; la provincia, si está; la localidad, la última parte que no es provincia (el barrio queda en el medio)
const PROVINCIAS = /^(prov(\.|incia)?( de)? )?(buenos aires|bs\.? ?as\.?|caba|capital federal|ciudad aut[oó]noma de buenos aires|catamarca|chaco|chubut|c[oó]rdoba|corrientes|entre r[ií]os|formosa|jujuy|la pampa|la rioja|mendoza|misiones|neuqu[eé]n|r[ií]o negro|salta|san juan|san luis|santa cruz|santa fe|santiago del estero|tierra del fuego|tucum[aá]n)$/i;
export function direccionLd(dir) {
  const t = String(dir || '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const partes = t.split(',').map(s => s.trim()).filter(Boolean).filter(x => !/^(argentina|rep[uú]blica argentina)$/i.test(x));
  const a = { '@type': 'PostalAddress', streetAddress: partes[0] || t, addressCountry: 'AR' };
  const resto = [];
  for (const p of partes.slice(1)) {
    const cp = p.match(/^\(?([A-Z]?\d{4}[A-Z]{0,3})\)?\s*(.*)$/i);
    if (cp && /\d{4}/.test(cp[1])) { a.postalCode = cp[1].toUpperCase(); if (cp[2]) resto.push(cp[2]); }
    else resto.push(p);
  }
  const prov = resto.filter(x => PROVINCIAS.test(x));
  const otras = resto.filter(x => !PROVINCIAS.test(x));
  if (prov.length) a.addressRegion = prov[prov.length - 1].replace(/^prov(\.|incia)?( de)? /i, '');
  if (otras.length) a.addressLocality = otras[otras.length - 1];
  return a;
}
export const localidadDe = (dir) => (direccionLd(dir) || {}).addressLocality || '';
export const mapaUrl = (dir) => `https://maps.google.com/?q=${encodeURIComponent(String(dir || '').trim())}`;

// Ficha del negocio (mismo @id en todas las páginas: los productos la citan como vendedor y lugar de retiro)
export function negocioLd({ origin, tienda, design = {}, telefono = '', redes = [], horario = null, descripcion = '' }) {
  const n = { '@type': 'Store', '@id': origin + '/#negocio', name: tienda, url: origin + '/' };
  if (design.logo_url) { n.logo = design.logo_url; n.image = design.logo_url; }
  if (descripcion) n.description = descripcion;
  if (telefono) n.telephone = '+' + telefono;
  if (design.email_contacto) n.email = design.email_contacto;
  const ad = direccionLd(design.direccion);
  if (ad) { n.address = ad; n.hasMap = mapaUrl(design.direccion); }
  const oh = horarioLd(horario);
  if (oh) n.openingHoursSpecification = oh;
  const sa = (Array.isArray(redes) ? redes : []).filter(r => r && r.activo && /^https?:\/\//.test(r.url || '')).map(r => r.url);
  if (sa.length) n.sameAs = sa;
  return n;
}

// Página de garantía / cambios de la tienda (si existe), para enlazarla desde las fichas
export function paginaGarantia(paginas) {
  return (Array.isArray(paginas) ? paginas : []).find(p => /garant|cambio|devoluc/i.test(p.titulo || '')) || null;
}
