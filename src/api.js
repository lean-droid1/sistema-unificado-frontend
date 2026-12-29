const BASE = import.meta.env.VITE_API_URL || '';
let token = localStorage.getItem('gm_token') || null;
let refreshPromise = null;

// Multi-tenant: detecta el slug de la tienda según el subdominio.
// cliente.comerciapp.com.ar → 'cliente'. Dominios propios o localhost/vercel → sin slug (el server usa default o el tenant del usuario).
function getTenantSlug() {
  try {
    const host = window.location.hostname;
    // Override manual para probar sin dominio: ?tienda=slug (queda guardado en la sesión).
    // Solo en pruebas (localhost, previews de Vercel) y en el dominio principal de ComerciApp:
    // en la web de una tienda (dominio propio o subdominio) se ignora, así nadie puede mostrar otra tienda con tu dominio.
    const permiteOverride = host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.endsWith('.vercel.app') || host === 'comerciapp.com.ar' || host === 'www.comerciapp.com.ar';
    if (!permiteOverride) { sessionStorage.removeItem('tenant_override'); }
    else {
      const params = new URLSearchParams(window.location.search);
      const override = params.get('tienda');
      if (override !== null) {
        if (override === '') sessionStorage.removeItem('tenant_override');
        else sessionStorage.setItem('tenant_override', override.toLowerCase().replace(/[^a-z0-9.-]/g, '').slice(0, 80));
      }
      const saved = sessionStorage.getItem('tenant_override');
      if (saved) return saved;
    }

    // localhost / IP / vercel preview → sin slug
    if (host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.endsWith('.vercel.app')) return '';
    const parts = host.split('.');
    // subdominio de comerciapp.com.ar: cliente.comerciapp.com.ar (4 partes) → parts[0]
    if (host.includes('comerciapp.com.ar') && parts.length >= 4 && parts[0] !== 'www') return parts[0];
    // dominio propio del cliente → mandamos el host completo, el server lo resuelve por dominio_propio
    if (!host.includes('comerciapp.com.ar')) return host;
    return '';
  } catch { return ''; }
}
// Se calcula en cada pedido: el login de ComerciApp elige la tienda en el momento (antes quedaba fija al cargar la página)
let TENANT_SLUG = getTenantSlug();
// ¿Se está viendo una tienda "prestada" desde la plataforma o una prueba (?tienda=)? Ahí no se cargan scripts de terceros de la tienda.
export function esVistaPrestada() { try { const h = window.location.hostname; return !!sessionStorage.getItem('tenant_override') && (h === 'comerciapp.com.ar' || h === 'www.comerciapp.com.ar'); } catch { return false; } }

async function f(url, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  TENANT_SLUG = getTenantSlug();
  if (TENANT_SLUG) headers['X-Tenant'] = TENANT_SLUG;
  if (opts.body instanceof FormData) delete headers['Content-Type'];
  // Límite de espera: si el servidor no contesta, se corta y se muestra un error (antes la web quedaba cargando para siempre)
  const limite = opts.body instanceof FormData ? 90000 : 25000;
  const fetchConLimite = (u, o) => {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const t = ctrl ? setTimeout(() => ctrl.abort(), limite) : null;
    return fetch(u, ctrl ? { ...o, signal: ctrl.signal } : o)
      .catch(e => { if (e && e.name === 'AbortError') throw new Error('El servidor tardó demasiado en responder. Probá de nuevo.'); throw e; })
      .finally(() => { if (t) clearTimeout(t); });
  };
  const usado = token;
  const r = await fetchConLimite(`${BASE}${url}`, { ...opts, headers });
  if (r.status === 401 && usado && token && !url.includes('/login') && !url.includes('/refresh-token')) {
    // Otra pestaña (u otro pedido de esta) ya renovó la sesión: se usa ese token en vez de cerrarla
    let actual = token; try { const ls = localStorage.getItem('gm_token'); if (ls) actual = ls; } catch {}
    if (actual && actual !== usado) {
      token = actual;
      headers['Authorization'] = `Bearer ${actual}`;
      const r2 = await fetchConLimite(`${BASE}${url}`, { ...opts, headers });
      if (r2.ok) return r2.json();
      const err = await r2.json().catch(() => ({ error: r2.statusText }));
      const e2 = new Error(err.error || r2.statusText); e2.status = r2.status; e2.data = err; throw e2;
    }
    // try refresh once
    if (!refreshPromise) {
      refreshPromise = fetch(`${BASE}/api/refresh-token`, { method: 'POST', headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' } }).then(async rr=>{
        if(rr.ok){ const d=await rr.json(); if(d.token){ token=d.token; localStorage.setItem('gm_token', d.token); } return d.token; }
        throw new Error('refresh failed');
      }).finally(()=>{ refreshPromise=null; });
    }
    try {
      const newToken = await refreshPromise;
      if(newToken){
        headers['Authorization'] = `Bearer ${newToken}`;
        const r2 = await fetchConLimite(`${BASE}${url}`, { ...opts, headers });
        if(!r2.ok){ const err=await r2.json().catch(()=>({error:r2.statusText})); const e2=new Error(err.error||r2.statusText); e2.status=r2.status; throw e2; }
        return r2.json();
      }
    } catch{}
  }
  if (!r.ok) {
    const err = await r.json().catch(() => ({ error: r.statusText }));
    const e = new Error(r.status === 429 ? 'Demasiados pedidos seguidos. Esperá unos segundos y probá de nuevo.' : (err.error || r.statusText));
    e.status = r.status; // para distinguir "sesión vencida" (401) de un error de conexión
    e.data = err; // el cuerpo del error (ej. el carrito de la cuenta cuando otro dispositivo guardó antes)
    throw e;
  }
  return r.json();
}

export function setToken(t) { token = t; if (t) localStorage.setItem('gm_token', t); else localStorage.removeItem('gm_token'); }
export function getToken() { return token; }
export function isLoggedIn() { return !!token; }
export async function logout() {
  const t = token; token = null; try { localStorage.removeItem('gm_token'); } catch {}
  const slug = getTenantSlug();
  // En ComerciApp se olvida la tienda elegida al salir (si no, la landing seguía hablando con esa tienda)
  try { if (esVistaPrestada()) sessionStorage.removeItem('tenant_override'); } catch {}
  if (!t) return;
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` };
  if (slug) headers['X-Tenant'] = slug;
  await fetch(`${BASE}/api/logout`, { method: 'POST', headers, keepalive: true }).catch(() => {});
}
export async function login(usuario, password, otp_code) { const data = await f('/api/login', { method: 'POST', body: JSON.stringify({ usuario, password, otp_code }) }); if (data.token) { token = data.token; localStorage.setItem('gm_token', data.token); } return data; }
export async function register(datos) { return f('/api/register', { method: 'POST', body: JSON.stringify(datos) }); }
export async function getMe() { return f('/api/me'); }
// Al cambiar la contraseña el servidor cierra las otras sesiones y devuelve un token nuevo para esta
export async function updateMe(datos) { const d = await f('/api/me', { method: 'PUT', body: JSON.stringify(datos) }); if (d && d.token) { setToken(d.token); delete d.token; } return d; }
export async function forgotPassword(usuario) { return f('/api/forgot-password', { method: 'POST', body: JSON.stringify({ usuario }) }); }
export async function resetPassword(codigo, nueva_password) { return f('/api/reset-password', { method: 'POST', body: JSON.stringify({ codigo, nueva_password }) }); }

// maintenance
export async function getMaintenanceStatus() { return f('/api/maintenance-status'); }
export async function setMaintenanceMode(activo, mensaje, countdown) { return f('/api/maintenance-mode', { method: 'POST', body: JSON.stringify({ activo, mensaje, countdown }) }); }

// config
export async function getConfig() { return f('/api/config'); }
export async function getMiPlan() { return f('/api/mi-plan'); }
export async function updateConfig(config) { return f('/api/config', { method: 'PUT', body: JSON.stringify(config) }); }

// listas
export async function getListas() { return f('/api/listas'); }
export async function updateListas(listas) { return f('/api/listas', { method: 'PUT', body: JSON.stringify({ listas }) }); }
export async function createLista(lista) { return f('/api/listas', { method: 'POST', body: JSON.stringify(lista) }); }
export async function updateLista(id, lista) { return f(`/api/listas/${id}`, { method: 'PUT', body: JSON.stringify(lista) }); }
export async function deleteLista(id) { return f(`/api/listas/${id}`, { method: 'DELETE' }); }

// secciones
export async function getSecciones() { return f('/api/secciones'); }
export async function getSeccion(id) { return f(`/api/secciones/${id}`); }
export async function updateSeccion(id, datos) { return f(`/api/secciones/${id}`, { method: 'PUT', body: JSON.stringify(datos) }); }
export async function createSeccion(datos) { return f('/api/secciones', { method: 'POST', body: JSON.stringify(datos) }); }
export async function deleteSeccion(id, opts = {}) { const q = opts.mover_a ? `?mover_a=${opts.mover_a}` : opts.borrar_productos ? '?borrar_productos=true' : ''; return f(`/api/secciones/${id}${q}`, { method: 'DELETE' }); }
export async function getSeccionStats(id) { return f(`/api/secciones/${id}/stats`); }
export async function getStockBajo() { return f('/api/stock-bajo'); }

// upload
export async function uploadImagen(file) {
  const fd = new FormData(); fd.append('imagen', file);
  const headers = {}; if (token) headers['Authorization'] = `Bearer ${token}`; if (TENANT_SLUG) headers['X-Tenant'] = TENANT_SLUG;
  const r = await fetch(`${BASE}/api/upload`, { method: 'POST', headers, body: fd });
  if (!r.ok) { const err = await r.json().catch(() => ({ error: r.statusText })); throw new Error(err.error || 'Error al subir imagen'); }
  return r.json();
}
export async function uploadBase64(data, filename) { return f('/api/upload-base64', { method: 'POST', body: JSON.stringify({ data, filename }) }); }

// productos
export async function getProductos({ q, categoria, page = 1, limit = 50, seccion_id, marca, incluir_ocultos, orden } = {}) {
  const p = new URLSearchParams(); if (q) p.set('q', q); if (categoria) p.set('categoria', categoria);
  p.set('page', page); p.set('limit', limit); if (seccion_id) p.set('seccion_id', seccion_id); if (marca) p.set('marca', marca);
  if (incluir_ocultos) p.set('incluir_ocultos', '1');
  if (orden) p.set('orden', orden);
  return f(`/api/productos?${p}`);
}
export async function solicitarMayorista() { return f('/api/me/solicitar-mayorista', { method: 'POST' });
}
export async function getCategorias(seccion_id) { return f(`/api/categorias${seccion_id ? `?seccion_id=${seccion_id}` : ''}`); }
export async function getCategoriasAdmin(seccion_id) { return f(`/api/categorias/admin${seccion_id && seccion_id !== 'all' ? `?seccion_id=${seccion_id}` : ''}`); }
export async function renombrarCategoria(desde, hasta, seccion_id) { return f('/api/categorias/renombrar', { method: 'POST', body: JSON.stringify({ desde, hasta, seccion_id }) }); }
export async function reasignarCategoria(producto_ids, categoria) { return f('/api/categorias/reasignar', { method: 'POST', body: JSON.stringify({ producto_ids, categoria }) }); }
export async function guardarCategoriasMeta(categorias) { return f('/api/categorias/meta', { method: 'POST', body: JSON.stringify({ categorias }) }); }
export async function crearCategoria(nombre) { return f('/api/categorias/crear', { method: 'POST', body: JSON.stringify({ nombre }) }); }
export async function duplicarProducto(id) { return f(`/api/productos/${id}/duplicar`, { method: 'POST' }); }
export async function getHistorialCliente(id) { return f(`/api/usuarios/${id}/historial`); }
export async function getOrdenesCompra() { return f('/api/ordenes-compra'); }
export async function getOrdenCompra(id) { return f(`/api/ordenes-compra/${id}`); }
export async function createOrdenCompra(data) { return f('/api/ordenes-compra', { method: 'POST', body: JSON.stringify(data) }); }
export async function recibirOrdenCompra(id) { return f(`/api/ordenes-compra/${id}/recibir`, { method: 'POST' }); }
export async function deleteOrdenCompra(id) { return f(`/api/ordenes-compra/${id}`, { method: 'DELETE' }); }
export async function createProducto(producto) { return f('/api/productos', { method: 'POST', body: JSON.stringify(producto) }); }
export async function updateProducto(id, producto) { return f(`/api/productos/${id}`, { method: 'PUT', body: JSON.stringify(producto) }); }
export async function deleteProducto(id) { return f(`/api/productos/${id}`, { method: 'DELETE' }); }
export async function getCostoSospechoso() { return f('/api/productos/costo-sospechoso'); }
export async function bulkProductos(productos, opts = {}) { return f('/api/productos/bulk', { method: 'POST', body: JSON.stringify({ productos, ...opts }) }); }
// opts puede ser { reemplazar:true } o { modo:'actualizar' } o { modo:'solo_categorias' }
export async function deleteCategoria(categoria, mover_a) { return f(`/api/categorias/${encodeURIComponent(categoria)}${mover_a ? `?mover_a=${encodeURIComponent(mover_a)}` : ''}`, { method: 'DELETE' }); }
export async function deleteAllProductos() { return f('/api/productos/all', { method: 'DELETE' }); }
export async function buscarProductosAdmin(q) { return f(`/api/productos/buscar?q=${encodeURIComponent(q)}`); }
// Precio que le toca a un cliente por cada producto (lista, oferta, revendedor, promo): { [producto_id]: { precio, precio_base, moneda } }
export async function preciosCliente(producto_ids, usuario_id) { return f('/api/precios-cliente', { method: 'POST', body: JSON.stringify({ producto_ids, usuario_id: usuario_id || null }) }); }
export async function getProductoPorCodigo(codigo) { return f(`/api/productos/por-codigo/${encodeURIComponent(codigo)}`); }
export async function generarCodigos(seccion_id) { return f('/api/productos/generar-codigos', { method: 'POST', body: JSON.stringify({ seccion_id }) }); }
export async function rehostFotosRxz(limit = 15) { return f('/api/productos/rehost-imagenes', { method: 'POST', body: JSON.stringify({ limit }) }); }

// imagenes variantes
export async function getProductoImagenes(productoId) { return f(`/api/producto-imagenes/${productoId}`); }
export async function addProductoImagen(productoId, url, orden) { return f('/api/producto-imagenes', { method: 'POST', body: JSON.stringify({ producto_id: productoId, url, orden }) }); }
export async function ordenarProductoImagenes(productoId, ids) { return f('/api/producto-imagenes/reorder', { method: 'PUT', body: JSON.stringify({ items: ids.map((id, i) => ({ id, orden: i })) }) }); }
export async function deleteProductoImagen(id) { return f(`/api/producto-imagenes/${id}`, { method: 'DELETE' }); }
export async function reorderProductoImagenes(items) { return f('/api/producto-imagenes/reorder', { method: 'PUT', body: JSON.stringify({ items }) }); }
export async function getVariantes(productoId) { return f(`/api/variantes/${productoId}`); }
export async function addVariante(data) { return f('/api/variantes', { method: 'POST', body: JSON.stringify(data) }); }
export async function updateVariante(id, data) { return f(`/api/variantes/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
export async function deleteVariante(id) { return f(`/api/variantes/${id}`, { method: 'DELETE' }); }
// atributos + variantes combinadas (modelo Empretienda)
export async function getVariantesFull(productoId) { return f(`/api/productos/${productoId}/variantes-full`); }
export async function saveVariantesFull(productoId, data) { return f(`/api/productos/${productoId}/variantes-full`, { method: 'PUT', body: JSON.stringify(data) }); }

// precios
export async function ajustarPrecios(porcentaje, categoria = null) { return f('/api/precios/ajustar', { method: 'POST', body: JSON.stringify({ porcentaje, categoria }) }); }
export async function getHistorialPrecios() { return f('/api/historial-precios'); }
export async function getPreciosFijos() { return f('/api/precios-fijos'); }
export async function setPrecioFijo(producto_id, lista_precio_id, precio_fijo) { return f('/api/precios-fijos', { method: 'POST', body: JSON.stringify({ producto_id, lista_precio_id, precio_fijo }) }); }

// usuarios
export async function getUsuarios(q) { return f(`/api/usuarios${q ? `?q=${encodeURIComponent(q)}` : ''}`); }
export async function getPendientesCount() { return f('/api/usuarios/pendientes/count'); }
export async function updateUsuario(id, datos) { return f(`/api/usuarios/${id}`, { method: 'PUT', body: JSON.stringify(datos) }); }
export async function createUsuario(datos) { return f('/api/usuarios/rapido', { method: 'POST', body: JSON.stringify(datos) }); }
export async function rechazarMayorista(id) { return f(`/api/usuarios/${id}/rechazar-mayorista`, { method: 'POST' }); }
export async function aprobarUsuario(id, lista_precio_id) { return f(`/api/usuarios/${id}/aprobar`, { method: 'POST', body: JSON.stringify({ lista_precio_id }) }); }
export async function rechazarUsuario(id) { return f(`/api/usuarios/${id}/rechazar`, { method: 'POST' }); }
export async function suspenderUsuario(id, activo) { return f(`/api/usuarios/${id}/suspender`, { method: 'POST', body: JSON.stringify({ activo }) }); }
export async function resetPasswordAdmin(id) { return f(`/api/usuarios/${id}/reset-password`, { method: 'POST' }); }
export async function deleteUsuario(id) { return f(`/api/usuarios/${id}`, { method: 'DELETE' }); }

// pedidos
export async function getPedidos(params={}) { const clean = Object.fromEntries(Object.entries(params).filter(([,v]) => v !== null && v !== undefined && v !== '')); const p=new URLSearchParams(clean); return f(`/api/pedidos?${p}`); }
export async function getPedido(id) { return f(`/api/pedidos/${id}`); }
export async function getPagos(pedidoId) { return f(`/api/pedidos/${pedidoId}/pagos`); }
export async function getHistorialPedido(pedidoId) { return f(`/api/pedidos/${pedidoId}/historial`); }
export async function addPago(pedidoId, datos) { return f(`/api/pedidos/${pedidoId}/pagos`, { method: 'POST', body: JSON.stringify(datos) }); }
export async function deletePago(pedidoId, pagoId) { return f(`/api/pedidos/${pedidoId}/pagos/${pagoId}`, { method: 'DELETE' }); }
export async function createPedido(data) { return f('/api/pedidos', { method: 'POST', body: JSON.stringify(data) }); }
export async function createPedidosMulti(pedidos, is_test=false, extra={}) {
  // Si la compra sale de una charla con el asistente (últimas 48 h), se marca para las estadísticas
  let ia_sesion;
  try { const u = Number(localStorage.getItem('gm_ia_ultimo') || 0); if (u && Date.now() - u < 48 * 3600000) ia_sesion = localStorage.getItem('gm_ia_sesion') || undefined; } catch {}
  return f('/api/pedidos/multi', { method: 'POST', body: JSON.stringify({ pedidos, is_test, ...extra, ia_sesion }) });
}
// Precios, envío por tienda, cupón y totales calculados por el servidor (lo mismo que se va a cobrar)
export async function cotizarCarrito(body) { return f('/api/carrito/cotizar', { method: 'POST', body: JSON.stringify(body) }); }
// Programa de profes: código por profe, alumnos vinculados y saldo a favor
export async function getProfeMi() { return f('/api/profes/mi'); }
export async function getProfes() { return f('/api/profes'); }
export async function getProfesConfig() { return f('/api/profes/config'); }
export async function saveProfesConfig(data) { return f('/api/profes/config', { method: 'PUT', body: JSON.stringify(data) }); }
export async function saveProfeCategoria(data) { return f('/api/profes/categoria', { method: 'POST', body: JSON.stringify(data) }); }
export async function crearProfe(data) { return f('/api/profes', { method: 'POST', body: JSON.stringify(data) }); }
export async function updateProfe(id, data) { return f(`/api/profes/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
export async function getProfeDetalle(id) { return f(`/api/profes/${id}/detalle`); }
export async function addProfeAlumno(id, data) { return f(`/api/profes/${id}/alumnos`, { method: 'POST', body: JSON.stringify(data) }); }
export async function delProfeAlumno(id, aid) { return f(`/api/profes/${id}/alumnos/${aid}`, { method: 'DELETE' }); }
export async function ajusteProfe(id, data) { return f(`/api/profes/${id}/ajuste`, { method: 'POST', body: JSON.stringify(data) }); }
export async function updatePedido(id, data) { return f(`/api/pedidos/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
// Reserva de retiro: { accion: 'extender' (minutos, avisar) | 'sin_limite' | 'retirado' }
export async function reservaPedido(id, data) { return f(`/api/pedidos/${id}/reserva`, { method: 'POST', body: JSON.stringify(data) }); }
export async function validarConversion(id) { return f(`/api/pedidos/${id}/validar-conversion`, { method: 'POST' }); }
export async function getProducto(id) { return f(`/api/productos/id/${id}`); }
export async function archivarPedido(id) { return f(`/api/pedidos/${id}/archivar`, { method: 'POST' }); }
export async function desarchivarPedido(id) { return f(`/api/pedidos/${id}/desarchivar`, { method: 'POST' }); }
export async function deletePedido(id) { return f(`/api/pedidos/${id}`, { method: 'DELETE' }); }
export async function getCostosProveedor() { return f('/api/costos-proveedor'); }
export async function saveCostosProveedor(data) { return f('/api/costos-proveedor', { method: 'PUT', body: JSON.stringify(data) }); }
export async function getAnalyticsVisitas(params={}) { const p=new URLSearchParams(params); return f(`/api/analytics/visitas?${p}`); }
export async function getStats(params={}) { const p=new URLSearchParams(params); return f(`/api/stats?${p}`); }
export async function getStatsDetalle(params={}) { const p=new URLSearchParams(Object.entries(params).filter(([,v]) => v !== undefined && v !== null && v !== '')); return f(`/api/stats/detalle?${p}`); }

// cupones promos etc
export async function getCupones() { return f('/api/cupones'); }
export async function validarCupon(codigo, seccion_id, subtotal, metodo_pago, items, usuario_id) { return f('/api/cupones/validar', { method: 'POST', body: JSON.stringify({ codigo, seccion_id, subtotal, metodo_pago, items, usuario_id }) }); }
export async function createCupon(cupon) { return f('/api/cupones', { method: 'POST', body: JSON.stringify(cupon) }); }
export async function updateCupon(id, cupon) { return f(`/api/cupones/${id}`, { method: 'PUT', body: JSON.stringify(cupon) }); }
export async function deleteCupon(id) { return f(`/api/cupones/${id}`, { method: 'DELETE' }); }

export async function getPromociones() { return f('/api/promociones'); }
export async function getPromocionesActivas() { return f('/api/promociones/activas'); }
// Categorías que no se envían (solo retiro en el local): [{ categoria, texto }]
export async function getCategoriasRetiro() { return f('/api/categorias-retiro'); }
export async function guardarSoloRetiroCategoria(data) { return f('/api/categorias/solo-retiro', { method: 'POST', body: JSON.stringify(data) }); }
export async function createPromocion(p) { return f('/api/promociones', { method: 'POST', body: JSON.stringify(p) }); }
export async function updatePromocion(id,p) { return f(`/api/promociones/${id}`, { method: 'PUT', body: JSON.stringify(p) }); }
export async function deletePromocion(id) { return f(`/api/promociones/${id}`, { method: 'DELETE' }); }

export async function getPopups() { return f('/api/popups'); }
export async function getPopupsAll() { return f('/api/popups/all'); }
export async function createPopup(popup) { return f('/api/popups', { method: 'POST', body: JSON.stringify(popup) }); }
export async function updatePopup(id, popup) { return f(`/api/popups/${id}`, { method: 'PUT', body: JSON.stringify(popup) }); }
export async function deletePopup(id) { return f(`/api/popups/${id}`, { method: 'DELETE' }); }

export async function getRedesSociales() { return f('/api/redes-sociales'); }
export async function updateRedesSociales(redes) { return f('/api/redes-sociales', { method: 'PUT', body: JSON.stringify({ redes }) }); }

export async function getMenu() { return f('/api/menu'); }
export async function getMenuAll() { return f('/api/menu/all'); }
export async function createMenuItem(item) { return f('/api/menu', { method: 'POST', body: JSON.stringify(item) }); }
export async function updateMenuItem(id, item) { return f(`/api/menu/${id}`, { method: 'PUT', body: JSON.stringify(item) }); }
export async function deleteMenuItem(id) { return f(`/api/menu/${id}`, { method: 'DELETE' }); }

export async function getDesign() { return f('/api/design'); }
export async function updateDesign(config) { return f('/api/design', { method: 'PUT', body: JSON.stringify(config) }); }

export async function getMetodosPago(seccion_id) { return f(`/api/metodos-pago${seccion_id ? `?seccion_id=${seccion_id}` : ''}`); }
export async function getMetodosPagoAll() { return f('/api/metodos-pago/all'); }
export async function createMetodoPago(mp) { return f('/api/metodos-pago', { method: 'POST', body: JSON.stringify(mp) }); }
export async function updateMetodoPago(id, mp) { return f(`/api/metodos-pago/${id}`, { method: 'PUT', body: JSON.stringify(mp) }); }
export async function deleteMetodoPago(id) { return f(`/api/metodos-pago/${id}`, { method: 'DELETE' }); }

let _catsInfo = null; // se pide una vez por carga (footer + páginas de categoría)
export function getCategoriasInfo() { if (!_catsInfo) _catsInfo = f('/api/categorias-info').catch(e => { _catsInfo = null; throw e; }); return _catsInfo; }
export async function saveCategoriaSeo(data) { _catsInfo = null; return f('/api/categorias/seo', { method: 'POST', body: JSON.stringify(data) }); }
// Compra mínima por categoría (en unidades, combinando productos de la categoría)
let _minCat = null;
export function getMinimosCategoria() { if (!_minCat) _minCat = f('/api/categorias-minimos').catch(() => { _minCat = null; return []; }); return _minCat; }
// Regla de precio por categoría: { nombre, activa, margen_efectivo, recargo_transf, calculo, redondeo, redondeo_modo } → recalcula sus productos
export async function guardarReglaPrecioCategoria(data) { return f('/api/categorias/precio-regla', { method: 'POST', body: JSON.stringify(data) }); }
export async function guardarMinimoCategoria(data) { _minCat = null; return f('/api/categorias/minimo', { method: 'POST', body: JSON.stringify(data) }); }
export async function getPaginas(seccion_id) { return f(`/api/paginas${seccion_id ? `?seccion_id=${seccion_id}` : ''}`); }
export async function getPagina(id) { return f(`/api/paginas/${id}`); }
export async function createPagina(pagina) { return f('/api/paginas', { method: 'POST', body: JSON.stringify(pagina) }); }
export async function updatePagina(id, pagina) { return f(`/api/paginas/${id}`, { method: 'PUT', body: JSON.stringify(pagina) }); }
export async function deletePagina(id) { return f(`/api/paginas/${id}`, { method: 'DELETE' }); }

export async function getBadges(seccion_id) { return f(`/api/badges${seccion_id ? `?seccion_id=${seccion_id}` : ''}`); }
export async function getBadgesAll() { return f('/api/badges/all'); }
export async function createBadge(badge) { return f('/api/badges', { method: 'POST', body: JSON.stringify(badge) }); }
export async function updateBadge(id, badge) { return f(`/api/badges/${id}`, { method: 'PUT', body: JSON.stringify(badge) }); }
export async function deleteBadge(id) { return f(`/api/badges/${id}`, { method: 'DELETE' }); }

export async function getEnvioConfig(seccion_id) { return f(`/api/envio/config/${seccion_id}`); }
export async function updateEnvioConfig(seccion_id, config) { return f(`/api/envio/config/${seccion_id}`, { method: 'PUT', body: JSON.stringify(config) }); }
export async function cotizarEnvio(seccion_id, codigo_postal) { return f('/api/envio/cotizar', { method: 'POST', body: JSON.stringify({ seccion_id, codigo_postal }) }); }

// custom shipping
export async function getEnvioCustom(seccion_id) { return f(`/api/envio/custom${seccion_id ? `?seccion_id=${seccion_id}` : ''}`); }
export async function getEnvioCustomAll() { return f('/api/envio/custom/all'); }
export async function createEnvioCustom(data) { return f('/api/envio/custom', { method: 'POST', body: JSON.stringify(data) }); }
export async function updateEnvioCustom(id, data) { return f(`/api/envio/custom/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
export async function deleteEnvioCustom(id) { return f(`/api/envio/custom/${id}`, { method: 'DELETE' }); }

export async function busquedaGlobal(q) { return f(`/api/busqueda-global?q=${encodeURIComponent(q)}`); }
export async function getDolarBlue() { return f('/api/dolar-blue'); }

export async function cotizarAndreani(cp_destino, peso, volumen, seccion_id) { return f('/api/andreani/cotizar', { method: 'POST', body: JSON.stringify({ cp_destino, peso, volumen, seccion_id }) }); }
export async function getSucursalesAndreani(cp) { return f(`/api/andreani/sucursales?cp=${cp}`); }
export async function crearOrdenAndreani(datos) { return f('/api/andreani/orden', { method: 'POST', body: JSON.stringify(datos) }); }
export async function getTrackingAndreani(numEnvio) { return f(`/api/andreani/tracking/${numEnvio}`); }
export function getEtiquetaAndreaniUrl(numEnvio) { return `${BASE}/api/andreani/etiqueta/${numEnvio}`; }

export async function getSlider() { return f('/api/slider'); }
export async function getSliderAll() { return f('/api/slider/all'); }
export async function createSlider(data) { return f('/api/slider', { method: 'POST', body: JSON.stringify(data) }); }
export async function updateSlider(id, data) { return f(`/api/slider/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
export async function deleteSlider(id) { return f(`/api/slider/${id}`, { method: 'DELETE' }); }
export async function getBarras() { return f('/api/barras'); }
export async function getBarrasAll() { return f('/api/barras/all'); }
export async function createBarra(data) { return f('/api/barras', { method: 'POST', body: JSON.stringify(data) }); }
export async function updateBarra(id, data) { return f(`/api/barras/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
export async function deleteBarra(id) { return f(`/api/barras/${id}`, { method: 'DELETE' }); }
export async function getContactos(seccionId) { return f(`/api/contactos${seccionId ? `?seccion_id=${seccionId}` : ''}`); }
export async function getContactosAll() { return f('/api/contactos/all'); }
export async function createContacto(data) { return f('/api/contactos', { method: 'POST', body: JSON.stringify(data) }); }
export async function updateContacto(id, data) { return f(`/api/contactos/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
export async function deleteContacto(id) { return f(`/api/contactos/${id}`, { method: 'DELETE' }); }
export async function createLead(data) { return f('/api/leads', { method: 'POST', body: JSON.stringify(data) }); }
export async function getLeads() { return f('/api/leads'); }
export async function updateLead(id, data) { return f(`/api/leads/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
export async function deleteLead(id) { return f(`/api/leads/${id}`, { method: 'DELETE' }); }

export async function getFavoritos() { return f('/api/favoritos'); }
export async function addFavorito(productoId) { return f(`/api/favoritos/${productoId}`, { method: 'POST' }); }
export async function removeFavorito(productoId) { return f(`/api/favoritos/${productoId}`, { method: 'DELETE' }); }

// Carrito guardado en la cuenta (se recupera al ingresar desde cualquier dispositivo)
export async function getCarritoGuardado() { return f('/api/me/carrito'); }
export async function guardarCarrito(items, version) { return f('/api/me/carrito', { method: 'PUT', body: JSON.stringify({ items, version }) }); }
// Otra pestaña renovó la sesión del mismo usuario: se usa el token nuevo sin recargar
export function adoptarToken(t) { if (t) token = t; }
// Renueva la sesión si el token tiene más de 12 horas: mientras el cliente siga entrando, no se le cierra
export async function renovarSesion() {
  if (!token) return;
  try {
    const p = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (p && p.iat && Date.now() / 1000 - p.iat < 12 * 3600) return;
  } catch { return; }
  const t0 = token;
  try { const d = await f('/api/refresh-token', { method: 'POST' }); if (d && d.token && token === t0) { token = d.token; localStorage.setItem('gm_token', d.token); } } catch {} // si mientras tanto cambió (otro ingreso, cambio de clave) no se pisa
}
export async function refreshToken() { return f('/api/refresh-token', { method: 'POST' }); }
export async function otpIniciar(password) { return f('/api/me/otp/iniciar', { method: 'POST', body: JSON.stringify({ password }) }); }
export async function otpConfirmar(codigo) { return f('/api/me/otp/confirmar', { method: 'POST', body: JSON.stringify({ codigo }) }); }
export async function otpDesactivar(password) { return f('/api/me/otp', { method: 'PUT', body: JSON.stringify({ activo: false, password }) }); }
export async function notificarStock(productoId, { email, telefono, canal, motivo } = {}) { return f('/api/notificar-stock', { method: 'POST', body: JSON.stringify({ producto_id: productoId, email, telefono, canal, motivo }) }); }
// Punto de venta: apartados del mostrador (lo que está en el carrito nadie más lo puede vender)
export async function apartar(productoId, cantidad, extra = {}) { return f('/api/apartados', { method: 'POST', body: JSON.stringify({ producto_id: productoId, cantidad, ...extra }) }); }
export async function apartadosMios() { return f('/api/apartados/mios'); }
export async function apartadosEstado(ids, venta) { return f(`/api/apartados/estado?ids=${ids.join(',')}${venta ? `&venta=${encodeURIComponent(venta)}` : ''}`); }
export async function liberarApartados(venta) { return f('/api/apartados/liberar-todos', { method: 'POST', body: JSON.stringify(venta ? { venta } : {}) }); }
export async function tomarReserva(productoId, pedidoId, venta) { return f('/api/apartados/tomar-reserva', { method: 'POST', body: JSON.stringify({ producto_id: productoId, pedido_id: pedidoId, venta }) }); }
// Asistente con IA (chat de la web)
export async function getReservaRapida(t) { return f(`/api/reserva-rapida?t=${encodeURIComponent(t)}`); }
export async function reservarRapida(data) { return f('/api/reserva-rapida', { method: 'POST', body: JSON.stringify(data) }); }
export async function getWAEstado() { return f('/api/wa/estado'); }
export async function probarWA(telefono) { return f('/api/wa/probar', { method: 'POST', body: JSON.stringify({ telefono }) }); }
export async function reanudarWA() { return f('/api/wa/reanudar', { method: 'POST', body: '{}' }); }
export async function iaChat(sesion, texto, viendo) { return f('/api/ia/chat', { method: 'POST', body: JSON.stringify({ sesion, texto, viendo }) }); }
export async function getIAUso() { return f('/api/ia/uso'); }
export async function leerFacturaProveedor(archivo) { return f('/api/facturas-proveedor/leer', { method: 'POST', body: JSON.stringify({ archivo }) }); }
export async function aplicarFacturaProveedor(data) { return f('/api/facturas-proveedor/aplicar', { method: 'POST', body: JSON.stringify(data) }); }
export async function reposicion(categorias, dias) { return f('/api/reposicion', { method: 'POST', body: JSON.stringify({ categorias, dias }) }); }
export async function listaPrecios(categorias, soloStock) { return f('/api/lista-precios', { method: 'POST', body: JSON.stringify({ categorias, solo_stock: !!soloStock }) }); }
export async function getIAEstadisticas(dias) { return f(`/api/ia/estadisticas?dias=${dias || 30}`); }
export async function getIAChats(soloDerivados) { return f(`/api/ia/chats${soloDerivados ? '?derivados=1' : ''}`); }
export async function getIAChat(id) { return f(`/api/ia/chats/${id}`); }
export async function getIASinonimos() { return f('/api/ia/sinonimos'); }
export async function crearIASinonimo(palabra, equivale) { return f('/api/ia/sinonimos', { method: 'POST', body: JSON.stringify({ palabra, equivale }) }); }
export async function borrarIASinonimo(id) { return f(`/api/ia/sinonimos/${id}`, { method: 'DELETE' }); }
export async function probarIABusqueda(texto) { return f('/api/ia/probar-busqueda', { method: 'POST', body: JSON.stringify({ texto }) }); }
// Avisos del panel (campana)
export async function getAvisos() { return f('/api/avisos'); }
export async function leerAvisos(ids) { return f('/api/avisos/leer', { method: 'POST', body: JSON.stringify(ids ? { ids } : {}) }); }
export async function getPreventa(seccion_id) { return f(`/api/productos/preventa${seccion_id && seccion_id !== 'all' ? `?seccion_id=${seccion_id}` : ''}`); }
export async function recibirPreventa(id, cantidad) { return f(`/api/productos/${id}/recibir-preventa`, { method: 'POST', body: JSON.stringify(cantidad !== undefined ? { cantidad } : {}) }); }
export async function getReservadoReal(id) { return f(`/api/productos/${id}/reservado-real`); }
export async function getReportes(desde, hasta, seccion_id) { const q = new URLSearchParams(); if (desde) q.set('desde', desde); if (hasta) q.set('hasta', hasta); if (seccion_id && seccion_id !== 'all') q.set('seccion_id', seccion_id); return f(`/api/reportes?${q.toString()}`); }
export async function getCaja(desde, hasta) { const q = new URLSearchParams(); if (desde) q.set('desde', desde); if (hasta) q.set('hasta', hasta); return f(`/api/caja?${q.toString()}`); }
export async function getRelacionados(id) { return f(`/api/productos/relacionados/${id}`); }
export async function getCuentaCorriente(id) { return f(`/api/usuarios/${id}/cuenta`); }
export async function addMovimientoCuenta(id, tipo, monto, concepto) { return f(`/api/usuarios/${id}/cuenta`, { method: 'POST', body: JSON.stringify({ tipo, monto, concepto }) }); }
export async function deleteMovimientoCuenta(id) { return f(`/api/cuenta-corriente/${id}`, { method: 'DELETE' }); }
export async function getNotificacionesStock() { return f('/api/notificaciones-stock'); }
export async function avisarNotificacionStock(id) { return f(`/api/notificaciones-stock/${id}/avisar`, { method: 'POST' }); }
export async function deleteNotificacionStock(id) { return f(`/api/notificaciones-stock/${id}`, { method: 'DELETE' }); }
export async function crearCarritoAbandonado(data) { return f('/api/carritos-abandonados', { method: 'POST', body: JSON.stringify(data) }); }
export async function getCarritosAbandonados(estado) { return f(`/api/carritos-abandonados${estado ? `?estado=${estado}` : ''}`); }
export async function getCarritosStats() { return f('/api/carritos-abandonados/stats'); }
export async function marcarCarritoContactado(id) { return f(`/api/carritos-abandonados/${id}/contactado`, { method: 'POST' }); }
export async function crearCuponCarrito(id, porcentaje, horas) { return f(`/api/carritos-abandonados/${id}/cupon`, { method: 'POST', body: JSON.stringify({ porcentaje, horas }) }); }
export async function recuperarCarrito(id) { return f(`/api/carritos-abandonados/${id}/recuperar`, { method: 'POST' }); }
export async function deleteCarritoAbandonado(id) { return f(`/api/carritos-abandonados/${id}`, { method: 'DELETE' }); }
export async function guardarCarritoAbandonado(data) { return f('/api/carritos-abandonados', { method: 'POST', body: JSON.stringify(data) }); }
export async function getOfertas(limit) { return f(`/api/productos/ofertas?limit=${limit || 16}`); }
export async function getNovedades(seccion_id, limit) { return f(`/api/productos/novedades?limit=${limit || 12}${seccion_id && seccion_id !== 'all' ? `&seccion_id=${seccion_id}` : ''}`); }

export function trackEvent(eventName, params = {}) { if (typeof window.gtag === 'function') window.gtag('event', eventName, params); }
export function trackPageView(page, title) { trackEvent('page_view', { page_location: page, page_title: title }); }
export function trackProductView(producto) { trackEvent('view_item', { currency: 'ARS', value: producto.precio_base || 0, items: [{ item_id: producto.id, item_name: producto.nombre || producto.modelo, item_category: producto.categoria }] }); }
export function trackAddToCart(producto, qty, precio) { trackEvent('add_to_cart', { currency: 'ARS', value: precio * qty, items: [{ item_id: producto.id, item_name: producto.nombre || producto.modelo, item_category: producto.categoria, quantity: qty, price: precio }] }); }
export function trackPurchase(orderId, total, items) { trackEvent('purchase', { transaction_id: orderId, currency: 'ARS', value: total, items: items.map(i => ({ item_id: i.producto_id, item_name: i.nombre_producto, quantity: i.cantidad, price: i.precio_unitario })) }); }
export function trackSearch(query, resultCount) { trackEvent('search', { search_term: query, results_count: resultCount }); }

// Missing exports
export function trackSectionView(sec) { trackEvent("view_section", { section_name: sec?.nombre }); }
export async function resetPrecios(seccionId) { return f(`/api/precios/reset/${seccionId}`, { method: "POST" }); }

// ── PANEL DUEÑO: administración de tenants (solo owner) ──
export async function getTenants() { return f('/api/tenants'); }
export async function getPlataformaStats() { return f('/api/plataforma/stats'); }
export async function getPlanesPublicos() { return f('/api/planes-publicos'); }
export async function registrarTienda(data) { return f('/api/registro-tienda', { method: 'POST', body: JSON.stringify(data) }); }
export async function getPlanPrecios() { return f('/api/plataforma/precios'); }
export async function updatePlanPrecios(data) { return f('/api/plataforma/precios', { method: 'PUT', body: JSON.stringify(data) }); }
export async function getOferta() { return f('/api/plataforma/oferta'); }
export async function updateOferta(data) { return f('/api/plataforma/oferta', { method: 'PUT', body: JSON.stringify(data) }); }
export async function getPagosTenant(tenantId) { return f(`/api/plataforma/pagos/${tenantId}`); }
export async function registrarPago(data) { return f('/api/plataforma/pagos', { method: 'POST', body: JSON.stringify(data) }); }
export async function deletePagoSuscripcion(id) { return f(`/api/plataforma/pagos/${id}`, { method: 'DELETE' }); }
export async function getCobros() { return f('/api/plataforma/cobros'); }
export async function getTenant(id) { return f(`/api/tenants/${id}`); }
export async function createTenant(data) { return f('/api/tenants', { method: 'POST', body: JSON.stringify(data) }); }
export async function updateTenant(id, data) { return f(`/api/tenants/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
export async function setTenantEstado(id, estado) { return f(`/api/tenants/${id}/estado`, { method: 'POST', body: JSON.stringify({ estado }) }); }
export async function deleteTenant(id) { return f(`/api/tenants/${id}`, { method: 'DELETE' }); }

// Contador propio: se manda sin esperar respuesta (keepalive para que llegue aunque se cierre la página)
export function trackEvento(data) {
  try {
    const headers = { 'Content-Type': 'application/json' }; if (TENANT_SLUG) headers['X-Tenant'] = TENANT_SLUG;
    fetch(`${BASE}/api/track`, { method: 'POST', headers, body: JSON.stringify(data), keepalive: true }).catch(() => {});
  } catch { /* nada */ }
}
// Botón de arrepentimiento
export async function enviarArrepentimiento(data) { return f('/api/arrepentimiento', { method: 'POST', body: JSON.stringify(data) }); }
export async function getArrepentimientos() { return f('/api/arrepentimientos'); }
export async function updateArrepentimiento(id, data) { return f(`/api/arrepentimientos/${id}`, { method: 'PUT', body: JSON.stringify(data) }); }
