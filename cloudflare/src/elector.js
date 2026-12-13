// Elección de productos con Gemini: para cada línea de la lista, Gemini elige entre los artículos candidatos
// que encontró el buscador (buscador.js) o dice que ninguno corresponde. Entiende sinónimos y contexto
// («plumón permanente» = marcador, «carpeta de cartulinas» ≠ carpeta) que la comparación de texto no ve.
// Si Gemini falla o responde algo inválido, se conserva el emparejamiento por texto: nunca bloquea la lista.
import { llamarGemini } from './lector.js';

export const PROMPT_ELECCION = 'Eres vendedor de una librería escolar en Chile. Para cada línea de una lista de útiles '
  + 'escolares tienes artículos candidatos del catálogo (id y nombre). Elige el id del artículo que el vendedor '
  + 'entregaría para esa línea, o null si ninguno corresponde. Reglas: '
  + '1) Importa el tipo de producto: "carpeta de cartulinas" es cartulina, "caja de lápices de cera" son crayones, '
  + '"plumón" o "scripto" es marcador, "pegamento en barra" es adhesivo en barra, "croquera" es cuaderno croquis. '
  + '2) Si el artículo indica medida, número de hojas o contenido (cm, mm, hojas, g, ml), debe coincidir con la línea; '
  + 'un artículo genérico sin medida sirve si no hay uno con la medida exacta. '
  + '3) Colores, marca sugerida, "de buena calidad" o la asignatura no cambian el artículo. '
  + '4) No elijas un artículo solo porque comparte una palabra (punta roma, papel, sobre, caja). '
  + 'confianza: "alta" si es claramente el producto pedido; "media" si es el más cercano pero puede no ser exacto. '
  + 'Responde un objeto por línea, con el mismo número de línea "i".';

const ESQUEMA = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      i: { type: 'INTEGER' },
      id: { type: 'INTEGER', nullable: true },
      confianza: { type: 'STRING', enum: ['alta', 'media'] },
    },
    required: ['i', 'id', 'confianza'],
  },
};

export const CONFIANZA_ALTA = 0.95;
export const CONFIANZA_MEDIA = 0.75;

/** ¿Está activa la elección con IA? Requiere la clave de Gemini y ELECCION_IA = "1" (wrangler.toml). */
export const eleccionActiva = (env) => Boolean(env.GEMINI_API_KEY) && String(env.ELECCION_IA ?? '') === '1';

/** consultas: [{ texto, candidatos: [[id, nombre], ...] }]. Devuelve un arreglo paralelo de
 *  { articuloId, estado, confianza } o null donde no hay decisión válida (se queda el emparejamiento por texto).
 *  Lanza LectorError si Gemini no responde; quien llama decide el respaldo. */
export async function elegirArticulos(env, consultas, opciones = {}) {
  const lineas = consultas.map(({ texto, candidatos }, i) => ({ i, linea: String(texto).slice(0, 200), candidatos: candidatos.map(([id, nombre]) => ({ id, nombre })) }));
  if (!lineas.length) return [];
  const partes = [{ text: PROMPT_ELECCION }, { text: JSON.stringify(lineas) }];
  const configuracion = { responseSchema: ESQUEMA };
  const presupuesto = Number(env.GEMINI_ELECCION_THINKING ?? NaN);
  if (Number.isInteger(presupuesto) && presupuesto >= 0) configuracion.thinkingConfig = { thinkingBudget: presupuesto };
  const texto = await llamarGemini(env, partes, configuracion, { ...opciones, modelo: env.GEMINI_ELECCION_MODEL });
  let respuesta;
  try { respuesta = JSON.parse(texto); } catch { return consultas.map(() => null); }
  if (!Array.isArray(respuesta)) return consultas.map(() => null);
  const resultado = consultas.map(() => null);
  for (const r of respuesta) {
    if (!r || !Number.isInteger(r.i) || r.i < 0 || r.i >= consultas.length || resultado[r.i]) continue;
    const media = r.confianza !== 'alta';
    if (r.id === null || r.id === undefined) {
      // «Ninguno» seguro: no encontrado. «Ninguno» dudoso: se deja el emparejamiento por texto.
      if (!media) resultado[r.i] = { articuloId: null, estado: 'NO_ENCONTRADO', confianza: 0 };
      continue;
    }
    if (!consultas[r.i].candidatos.some(([id]) => id === r.id)) continue;  // solo ids que se le ofrecieron
    resultado[r.i] = media
      ? { articuloId: r.id, estado: 'DUDOSO', confianza: CONFIANZA_MEDIA }
      : { articuloId: r.id, estado: 'RECONOCIDO', confianza: CONFIANZA_ALTA };
  }
  return resultado;
}
