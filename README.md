# nodemock

Redirige el tráfico de tu app hacia **Mockoon**, por URL, sin tocar tu proyecto: tanto lo que sale
de **Node** (fetch del SSR, API routes, axios, etc.) como lo que sale del **navegador** (fetch y XHR). Lo que mockees en Mockoon responde Mockoon; el resto sigue al destino
real a través del proxy de Mockoon. Sin dependencias.

## Instalar (una vez)

```
cd <carpeta>/nodemock
npm link
```

## Usar

```
nodemock --mock https://api.ejemplo.com npm run dev
nodemock -m https://api.ejemplo.com -m https://auth.otro.com/v1 npm run dev
```

Qué hace:

1. Por cada URL crea (o reutiliza) **dos entornos** de Mockoon en `~/.nodemock/<carpeta-del-proyecto>/`,
   cada uno con su puerto (desde 3101) y **proxy activado hacia esa URL**:
   - `SSR · <host>` (`<host>.json`): requests que hace Node.
   - `Cliente · <host>` (`<host>.client.json`): requests que hace el navegador.
2. Abre Mockoon de escritorio con un **perfil propio del proyecto** (`--user-data-dir`), con solo esos
   entornos y **ya corriendo** (no hay que darle ▶). Tu Mockoon habitual no se toca.
3. Espera a que los entornos estén arriba y lanza tu comando con `NODE_OPTIONS=--require redirect.js`,
   que reescribe cada request a esas URLs (y sus sub-paths) hacia `http://127.0.0.1:<puerto>`.

En la pestaña **Logs** de cada entorno ves cada request y la mockeás con un click.
Las rutas que creás se guardan en el mismo `.json`, así que la próxima vez siguen ahí.

### Cómo se captura el cliente

El preload agrega un `<script>` en el `<head>` de las páginas HTML que sirve tu dev server (Next, Vite,
Express...). Ese script envuelve `fetch` y `XMLHttpRequest` del navegador y manda las URLs configuradas al
entorno Cliente. Funciona también con rutas del propio dev server, por ejemplo tus API routes:

```
nodemock -m https://httpbin.org -m http://localhost:3000/api npm run dev
```

- El entorno Cliente responde CORS con el origen exacto y `Allow-Credentials`, así que las cookies siguen
  viajando (si la request original era al mismo origen, se manda con `credentials: 'include'`).
- Si Mockoon no responde, el script reintenta directo a la URL original.
- El estado de Mockoon se toma al cargar la página: si arrancás o parás un entorno, recargá.

**Si el entorno está detenido, el tráfico va directo al destino real**: la app nunca se rompe por Mockoon.
La consola avisa cuando un entorno pasa a activo o detenido.

## Opciones

| Opción | |
|---|---|
| `-m, --mock <url>` | URL a interceptar (repetible o separadas por coma). También `NODEMOCK_URLS`. |
| `--dir <carpeta>` | dónde guardar los `.json` (por ejemplo `./mockoon` para versionarlos con el proyecto) |
| `--port-base <n>` | primer puerto para entornos nuevos (default 3101) |
| `--ssr-only` / `--client-only` | capturar un solo lado |
| `--no-open` | no registrar ni abrir Mockoon (por ejemplo si usás `@mockoon/cli`) |

`NODEMOCK_MOCKOON_EXE`: ruta a Mockoon si no está en el lugar estándar.

## Detalles

- Matching por prefijo: `https://api.x.com/v1` intercepta `/v1` y `/v1/...`, no `/v10`.
  Si hay varias que coinciden, gana la más específica.
- Captura `fetch` global (Next.js, undici) y `http`/`https` (axios, got, node-fetch, superagent),
  en el proceso principal y en los hijos (workers de Next), porque `NODE_OPTIONS` se hereda.
- Entornos ya existentes no se modifican: si cambiás el puerto en Mockoon, nodemock usa el nuevo.
- Si la instancia del proyecto ya está abierta, se reutiliza. Si agregás una URL nueva, nodemock la
  cierra y la vuelve a abrir con el entorno nuevo.
- Compatible con nodespy: `nodespy nodemock -m https://api.x.com npm run dev`.

## Limitaciones

- Del navegador solo `fetch` y `XMLHttpRequest`: no imágenes, `<script src>`, WebSockets ni service workers.
- Entrá por `localhost` (no por la IP de red) para que el navegador llegue a los puertos de Mockoon.
- Clientes que no usan `fetch` global ni `http`/`https` (por ejemplo `undici.request` importado
  directamente, http2) no se redirigen.
