-- Catálogo único: el POS es la fuente de los productos y el cotizador se sincroniza desde él (src/catalogo.js).
ALTER TABLE producto ADD COLUMN activo INTEGER NOT NULL DEFAULT 1;
-- De dónde salió el artículo del producto: SEMILLA (catálogo inicial), POS (lo eligieron en el POS),
-- IA (Gemini con confianza alta), MANUAL (Admin del cotizador) o PENDIENTE (está en «Sin clasificar»).
ALTER TABLE producto ADD COLUMN articulo_origen TEXT NOT NULL DEFAULT 'SEMILLA';
-- Sugerencia de la IA cuando no está segura: el Admin la confirma con un clic.
ALTER TABLE producto ADD COLUMN articulo_sugerido_id INTEGER REFERENCES articulo(id) ON DELETE SET NULL;
-- 1 = la IA ya lo intentó: no se vuelve a gastar una llamada a Gemini en cada sincronización.
ALTER TABLE producto ADD COLUMN ia_intentada INTEGER NOT NULL DEFAULT 0;
-- El artículo reservado «Sin clasificar» lo crea la primera sincronización (src/catalogo.js), no esta migración.

CREATE TABLE IF NOT EXISTS sync_catalogo (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    ultima_ok TEXT,
    ultimo_intento TEXT,
    ultimo_error TEXT,
    resumen_json TEXT
);
INSERT OR IGNORE INTO sync_catalogo (id) VALUES (1);
