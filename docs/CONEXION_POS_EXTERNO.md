# Conectar el cotizador con un POS externo (POS Django del otro equipo)

El cotizador puede trabajar con el POS de Cloudflare (como hasta ahora) o con otro POS publicado en internet.
Solo uno responde el stock a la vez. Se cambia con dos valores en `cloudflare/wrangler.toml`: `POS_API_URL` y `POS_EXTERNO`.

## 1. Token nuevo (secreto compartido)

Generar un token en el PC (no se sube a GitHub):

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Guardarlo en el cotizador:

```sh
cd cloudflare
npx wrangler secret put POS_INTEGRATION_TOKEN
```

Mandarlo por privado al otro equipo. Ellos lo guardan en su POS (por ejemplo en una variable de entorno) y lo envian
en todas las llamadas como `Authorization: Bearer <token>`.

Para que el POS de Cloudflare siga funcionando con el mismo token:

```sh
cd ../../POS/cloudflare
npx wrangler secret put ANALYZER_API_TOKEN
```

Despues de la presentacion conviene generar otro token y repetir estos pasos.

## 2. Cambiar al POS externo

En `cloudflare/wrangler.toml`:

```toml
POS_API_URL = "https://URL-DEL-POS-DJANGO"
POS_EXTERNO = "1"
```

Luego `npx wrangler deploy`. La URL debe ser `https` y sin usuario ni clave. Un `localhost` no sirve: Cloudflare no lo alcanza.
Si solo lo tienen en su PC pueden usar un tunel (`cloudflared tunnel --url http://localhost:8000` o ngrok), que entrega una URL `https`.

## 3. Volver al POS de Cloudflare

```toml
POS_API_URL = "https://punto-aparte-pos.yoposisi277.workers.dev"
POS_EXTERNO = "0"
```

Luego `npx wrangler deploy`. Si el token cambio, actualizar tambien `ANALYZER_API_TOKEN` en el POS de Cloudflare (paso 1).

## 4. Lo que debe hacer el POS externo

URL del cotizador: `https://libreria-analizador-api.yoposisi277.workers.dev`

### a) Exponer la consulta de stock (el cotizador la llama)

`POST {URL_POS}/api/integracion/stock`

- Header: `Authorization: Bearer <token>`. Si no calza: responder 401.
- Cuerpo que recibe (entre 1 y 100 productos; el cotizador manda de a 20):

```json
{ "items": [ { "sku": "LIB-001", "barcode": "7801234567890" }, { "sku": "LIB-002", "barcode": "" } ] }
```

- Respuesta 200, con un resultado por producto, en el mismo orden y con `index` igual a su posicion:

```json
{
  "results": [
    { "index": 0, "found": true, "stock": 15, "active": true },
    { "index": 1, "found": false, "reason": "not_found" }
  ]
}
```

Reglas: `stock` entero mayor o igual a 0, `active` verdadero o falso. Si `results` no tiene la misma cantidad de
productos, o falta `index`/`found`, el cotizador muestra "No se pudo obtener el stock". Debe responder en menos de 8 segundos.
Buscar por SKU y, si no hay, por codigo de barras.

### b) Importar un ticket (el POS llama al cotizador)

`GET {URL_COTIZADOR}/api/integracion/ordenes/T-0001/` con `Authorization: Bearer <token>`

Respuesta 200:

```json
{
  "numero_ticket": "T-0001",
  "estado": "PENDIENTE",
  "creada_en": "2026-12-14T21:00:00.000Z",
  "total_cotizado": 12990,
  "items": [
    { "sku": "LIB-001", "codigo_barras": "7801234567890", "nombre": "Cuaderno 100 hojas", "cantidad": 3, "precio_cotizado": 1990 }
  ]
}
```

Errores: 404 si el ticket no existe, 409 si ya esta pagado, 401 si el token no calza. El POS debe usar sus propios
precios y stock; del ticket solo se toman SKU, codigo de barras y cantidad.

### c) Avisar que se cobro (el POS llama al cotizador)

`POST {URL_COTIZADOR}/api/integracion/ordenes/T-0001/vendida/` con `Authorization: Bearer <token>`
y `Content-Type: application/json`

```json
{ "venta_id": 125 }
```

`venta_id` debe ser un numero entero positivo (el id de la venta en su POS). Respuesta 200:

```json
{ "numero_ticket": "T-0001", "estado": "PAGADA", "venta_id": "125" }
```

Repetir el aviso con el mismo `venta_id` responde lo mismo (no falla). Con otro `venta_id` responde 409.

## 5. Productos

El cotizador tiene 948 productos de demo. Para que el stock aparezca, el POS externo debe tener los mismos SKU o
codigos de barras. Si no coinciden, la conexion funciona pero todo sale "no encontrado".

## 6. Prueba rapida desde la terminal

```sh
curl -X POST https://URL-DEL-POS-DJANGO/api/integracion/stock \
  -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" \
  -d '{"items":[{"sku":"UN-SKU-REAL","barcode":""}]}'

curl https://libreria-analizador-api.yoposisi277.workers.dev/api/integracion/ordenes/T-0001/ \
  -H "Authorization: Bearer TOKEN"
```

## 7. Catálogo único (el POS manda)

Desde esta versión el POS es el dueño de los productos. El cotizador se sincroniza solo cada 10 minutos
(`[triggers] crons` en `wrangler.toml`) y con el botón **Sincronizar ahora** del Admin.

- El POS expone `GET {URL_POS}/api/integracion/catalogo?pagina=N` (token Bearer, páginas de 500) con
  `sku, codigo_barras, nombre, precio, stock, activo, categoria, marca, articulo`.
- El cotizador expone `GET {URL_COTIZADOR}/api/integracion/articulos` (token Bearer) para el campo «Artículo» del POS.
- Productos que desaparecen del POS quedan inactivos (no se borran). Los inactivos no se ofrecen en las cotizaciones.
- Artículo: si el POS trae uno que existe en el cotizador, se usa; si no, se conserva el que ya tenía; si es nuevo,
  Gemini lo clasifica (confianza alta) o queda en **Sin clasificar** con su sugerencia para confirmarlo en el Admin.
- Si el POS falla o devuelve un catálogo vacío, no se cambia nada y el error queda visible en el Admin.
