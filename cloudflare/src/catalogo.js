// Catálogo único: el POS es el dueño de los productos (SKU, nombre, precio, código de barras, activo) y el cotizador
// se pone al día desde GET {POS}/api/integracion/catalogo. Corre solo cada 10 minutos (cron en wrangler.toml) y con
// el botón «Sincronizar ahora» del Admin.
//
// El artículo (tipo de producto con el que se reconocen las listas) no lo conoce el POS de forma obligatoria:
// 1) si el POS trae un artículo que existe aquí, se usa ese;
// 2) si no, y el producto ya tenía uno elegido (catálogo inicial, Admin o IA), se conserva;
// 3) si no, Gemini lo elige entre los candidatos del buscador. Con confianza alta queda asignado; si duda queda en
//    «Sin clasificar» con su sugerencia, para que el Admin la confirme. Lo que eligió una persona nunca lo pisa la IA.
import { candidatos } from './buscador.js';
import { elegirArticulos, eleccionActiva } from './elector.js';
import { normalizar, reparar } from './texto.js';

export const ARTICULO_SIN_CLASIFICAR = 'Sin clasificar';
const MAX_PAGINAS = 40;                 // 20.000 productos: tope de seguridad
const MAX_RESPUESTA = 2_000_000;
const LOTE_ESCRITURA = 100;             // sentencias por batch de D1
const MAX_CLASIFICAR_POR_CORRIDA = 40;  // productos por llamada a Gemini; el resto sigue en la próxima corrida

export class CatalogoPosError extends Error {
  constructor(message) { super(message); this.name = 'CatalogoPosError'; }
}

/** ¿El catálogo lo manda el POS? Hace falta la URL y el token de integración. */
export const catalogoDesdePos = (env) => Boolean(env.POS_API_URL && env.POS_INTEGRATION_TOKEN);

const texto = (valor, maximo) => String(valor ?? '').trim().slice(0, maximo);
const entero = (valor) => (Number.isSafeInteger(valor) && valor >= 0 ? valor : null);

function urlCatalogo(env, pagina) {
  let url;
  try { url = new URL(env.POS_API_URL); } catch { throw new CatalogoPosError('La URL del POS no es válida.'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new CatalogoPosError('La URL del POS debe ser HTTPS y sin credenciales.');
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/api/integracion/catalogo`;
  url.search = `?pagina=${pagina}`;
  url.hash = '';
  return url;
}

/** Lee todas las páginas del catálogo del POS y valida cada producto. */
export async function leerCatalogoPos(env) {
  const usarBinding = env.POS?.fetch && String(env.POS_EXTERNO ?? '') !== '1';
  const fetcher = usarBinding ? env.POS.fetch.bind(env.POS) : fetch;
  const productos = [];
  let pagina = 1;
  for (let vueltas = 0; pagina && vueltas < MAX_PAGINAS; vueltas += 1) {
    let respuesta;
    try {
      respuesta = await fetcher(urlCatalogo(env, pagina), {
        headers: { Accept: 'application/json', Authorization: `Bearer ${env.POS_INTEGRATION_TOKEN}` },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      if (error instanceof CatalogoPosError) throw error;
      throw new CatalogoPosError('No se pudo conectar con el POS para leer el catálogo.');
    }
    const cuerpo = await respuesta.text();
    if (!respuesta.ok) throw new CatalogoPosError(`El POS respondió HTTP ${respuesta.status} al leer el catálogo.`);
    if (cuerpo.length > MAX_RESPUESTA) throw new CatalogoPosError('La respuesta del catálogo del POS es demasiado grande.');
    let datos;
    try { datos = JSON.parse(cuerpo); } catch { throw new CatalogoPosError('El POS devolvió un catálogo inválido.'); }
    if (!Array.isArray(datos?.productos)) throw new CatalogoPosError('El POS devolvió un catálogo inválido.');
    for (const p of datos.productos) {
      const sku = texto(p?.sku, 40);
      const nombre = texto(p?.nombre, 150);
      const precio = entero(p?.precio);
      if (!sku || !nombre || precio === null) continue;   // un producto roto no detiene la sincronización
      productos.push({
        sku, nombre, precio,
        stock: entero(p.stock) ?? 0,
        activo: p.activo === false ? 0 : 1,
        codigo_barras: texto(p.codigo_barras, 30),
        marca: texto(p.marca, 60),
        categoria: texto(p.categoria, 60),
        articulo: texto(p.articulo, 120),
      });
    }
    pagina = Number.isSafeInteger(datos.siguiente) && datos.siguiente > pagina ? datos.siguiente : null;
  }
  if (pagina) throw new CatalogoPosError('El catálogo del POS tiene demasiadas páginas.');
  const vistos = new Set();
  return productos.filter((p) => (vistos.has(p.sku) ? false : vistos.add(p.sku)));
}

async function escribir(env, sentencias) {
  for (let i = 0; i < sentencias.length; i += LOTE_ESCRITURA) await env.DB.batch(sentencias.slice(i, i + LOTE_ESCRITURA));
}

async function idSinClasificar(env) {
  await env.DB.prepare('INSERT OR IGNORE INTO articulo (nombre) VALUES (?)').bind(ARTICULO_SIN_CLASIFICAR).run();
  return (await env.DB.prepare('SELECT id FROM articulo WHERE nombre = ?').bind(ARTICULO_SIN_CLASIFICAR).first()).id;
}

async function gamaPorDefecto(env) {
  return (await env.DB.prepare('SELECT id FROM gama ORDER BY id LIMIT 1').first())?.id
    ?? (await env.DB.prepare("INSERT INTO gama (nombre) VALUES ('General') RETURNING id").first()).id;
}

/** Gemini clasifica los productos pendientes que aún no intentó. Devuelve cuántos quedaron asignados. */
export async function clasificarPendientes(env, { limite = MAX_CLASIFICAR_POR_CORRIDA } = {}) {
  if (!eleccionActiva(env)) return { asignados: 0, dudosos: 0 };
  const sinClasificar = await idSinClasificar(env);
  const pendientes = (await env.DB.prepare(
    "SELECT id, nombre FROM producto WHERE articulo_origen = 'PENDIENTE' AND ia_intentada = 0 AND activo = 1 ORDER BY id LIMIT ?",
  ).bind(limite).all()).results ?? [];
  if (!pendientes.length) return { asignados: 0, dudosos: 0 };
  const articulos = ((await env.DB.prepare('SELECT id, nombre FROM articulo WHERE id <> ? ORDER BY id').bind(sinClasificar).all()).results ?? [])
    .map((a) => [a.id, a.nombre]);
  const consultas = pendientes.map((p) => ({ texto: reparar(p.nombre), candidatos: candidatos(reparar(p.nombre), articulos).map(([id, nombre]) => [id, reparar(nombre)]) }));
  let elegidos;
  try {
    elegidos = await elegirArticulos(env, consultas);
  } catch (error) {
    console.warn('Clasificación con Gemini no disponible; se reintenta en la próxima sincronización:', error?.message);
    return { asignados: 0, dudosos: 0, error: String(error?.message ?? error) };
  }
  let asignados = 0, dudosos = 0;
  const sentencias = pendientes.map((p, i) => {
    const e = elegidos[i];
    if (e?.estado === 'RECONOCIDO' && e.articuloId) {
      asignados += 1;
      return env.DB.prepare("UPDATE producto SET articulo_id = ?, articulo_origen = 'IA', articulo_sugerido_id = NULL, ia_intentada = 1 WHERE id = ? AND articulo_origen = 'PENDIENTE'")
        .bind(e.articuloId, p.id);
    }
    dudosos += 1;
    return env.DB.prepare("UPDATE producto SET articulo_sugerido_id = ?, ia_intentada = 1 WHERE id = ? AND articulo_origen = 'PENDIENTE'")
      .bind(e?.articuloId ?? null, p.id);
  });
  await escribir(env, sentencias);
  return { asignados, dudosos };
}

/** Sincroniza el catálogo del cotizador con el del POS. Devuelve un resumen y lo guarda en sync_catalogo. */
export async function sincronizarCatalogo(env, { ahora = new Date().toISOString() } = {}) {
  if (!catalogoDesdePos(env)) return { omitida: true, motivo: 'POS_API_URL o POS_INTEGRATION_TOKEN sin configurar' };
  await env.DB.prepare('UPDATE sync_catalogo SET ultimo_intento = ? WHERE id = 1').bind(ahora).run();
  try {
    const pos = await leerCatalogoPos(env);
    if (!pos.length) throw new CatalogoPosError('El POS devolvió un catálogo vacío: no se cambia nada por seguridad.');
    const sinClasificar = await idSinClasificar(env);
    const gama = await gamaPorDefecto(env);
    const articuloPorNombre = new Map(((await env.DB.prepare('SELECT id, nombre FROM articulo WHERE id <> ?').bind(sinClasificar).all()).results ?? [])
      .map((a) => [normalizar(reparar(a.nombre)), a.id]));
    const locales = new Map(((await env.DB.prepare(
      'SELECT id, sku, nombre, precio, stock, activo, codigo_barras, marca, categoria, articulo_id, articulo_origen FROM producto',
    ).all()).results ?? []).map((p) => [p.sku, p]));

    const resumen = { creados: 0, actualizados: 0, desactivados: 0, sin_cambios: 0, articulo_del_pos: 0, articulo_desconocido: 0 };
    const sentencias = [];
    const enPos = new Set();
    for (const p of pos) {
      enPos.add(p.sku);
      const local = locales.get(p.sku);
      const delPos = p.articulo ? articuloPorNombre.get(normalizar(reparar(p.articulo))) : null;
      if (p.articulo && !delPos) resumen.articulo_desconocido += 1;
      let articuloId, origen;
      if (delPos) {
        [articuloId, origen] = [delPos, 'POS'];
        if (!local || local.articulo_id !== delPos) resumen.articulo_del_pos += 1;
      } else if (local && local.articulo_origen !== 'PENDIENTE' && local.articulo_id !== sinClasificar) {
        [articuloId, origen] = [local.articulo_id, local.articulo_origen];
      } else {
        [articuloId, origen] = [sinClasificar, 'PENDIENTE'];
      }
      if (!local) {
        resumen.creados += 1;
        sentencias.push(env.DB.prepare(`INSERT INTO producto (sku, nombre, articulo_id, gama_id, precio, stock, marca, codigo_barras, categoria, activo, articulo_origen)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(p.sku, p.nombre, articuloId, gama, p.precio, p.stock, p.marca, p.codigo_barras, p.categoria, p.activo, origen));
        continue;
      }
      const igual = local.nombre === p.nombre && local.precio === p.precio && local.stock === p.stock && local.activo === p.activo
        && local.codigo_barras === p.codigo_barras && local.marca === p.marca && local.categoria === p.categoria
        && local.articulo_id === articuloId && local.articulo_origen === origen;
      if (igual) { resumen.sin_cambios += 1; continue; }
      resumen.actualizados += 1;
      const cambiaArticulo = local.articulo_id !== articuloId;
      sentencias.push(env.DB.prepare(`UPDATE producto SET nombre = ?, precio = ?, stock = ?, activo = ?, codigo_barras = ?, marca = ?, categoria = ?,
          articulo_id = ?, articulo_origen = ?${cambiaArticulo ? ', articulo_sugerido_id = NULL' : ''} WHERE id = ?`)
        .bind(p.nombre, p.precio, p.stock, p.activo, p.codigo_barras, p.marca, p.categoria, articuloId, origen, local.id));
    }
    // Lo que ya no está en el POS no se borra (hay listas y tickets que lo usan): queda inactivo.
    for (const local of locales.values()) {
      if (!enPos.has(local.sku) && local.activo) {
        resumen.desactivados += 1;
        sentencias.push(env.DB.prepare('UPDATE producto SET activo = 0 WHERE id = ?').bind(local.id));
      }
    }
    await escribir(env, sentencias);
    const ia = await clasificarPendientes(env);
    const pendientes = (await env.DB.prepare("SELECT COUNT(*) AS n FROM producto WHERE articulo_origen = 'PENDIENTE' AND activo = 1").first())?.n ?? 0;
    Object.assign(resumen, { total_pos: pos.length, clasificados_ia: ia.asignados, sin_clasificar: pendientes, ...(ia.error ? { error_ia: ia.error } : {}) });
    await env.DB.prepare('UPDATE sync_catalogo SET ultima_ok = ?, ultimo_error = NULL, resumen_json = ? WHERE id = 1').bind(ahora, JSON.stringify(resumen)).run();
    return { ok: true, ...resumen };
  } catch (error) {
    const mensaje = error instanceof CatalogoPosError ? error.message : `Error inesperado: ${error?.message ?? error}`;
    await env.DB.prepare('UPDATE sync_catalogo SET ultimo_error = ? WHERE id = 1').bind(mensaje).run();
    if (!(error instanceof CatalogoPosError)) console.error('Sincronización del catálogo falló', error);
    return { ok: false, error: mensaje };
  }
}

export async function estadoSincronizacion(env) {
  const fila = await env.DB.prepare('SELECT ultima_ok, ultimo_intento, ultimo_error, resumen_json FROM sync_catalogo WHERE id = 1').first();
  let resumen = null;
  try { resumen = fila?.resumen_json ? JSON.parse(fila.resumen_json) : null; } catch { resumen = null; }
  return { activa: catalogoDesdePos(env), ultima_ok: fila?.ultima_ok ?? null, ultimo_intento: fila?.ultimo_intento ?? null, ultimo_error: fila?.ultimo_error ?? null, resumen };
}

/** Nombres de los artículos (sin el reservado) para el campo «Artículo» del POS. */
export async function nombresArticulos(env) {
  const filas = (await env.DB.prepare('SELECT nombre FROM articulo WHERE nombre <> ? ORDER BY nombre COLLATE NOCASE').bind(ARTICULO_SIN_CLASIFICAR).all()).results ?? [];
  return filas.map((a) => reparar(a.nombre));
}
