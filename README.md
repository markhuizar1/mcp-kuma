# mcp-kuma

Servidor MCP de **solo lectura** para [Uptime Kuma](https://github.com/louislam/uptime-kuma). Permite a Claude consultar el estado actual de los monitores del panel de DTEC sin depender de las notificaciones.

Versión de Kuma soportada: **2.5.13**. Otras versiones pueden cambiar los eventos internos de Socket.IO (ver la tabla más abajo).

## Qué hace

- Abre **una** conexión Socket.IO persistente a Kuma, inicia sesión como administrador y guarda en memoria el último estado de cada monitor y sus heartbeats.
- Expone cinco herramientas MCP que leen esa caché. Cada respuesta incluye la hora del último dato y avisa si está desactualizado.
- Se publica en HTTP (Streamable HTTP con token Bearer) para el conector personalizado de Claude, o por STDIO para pruebas locales.
- Kuma no se expone a internet: el MCP habla con él dentro del clúster.

## Solo lectura, y por qué

Kuma 2.x tiene un solo usuario, el administrador, y su cuenta puede pausar, editar o borrar monitores. Por eso la restricción de solo lectura está en el código, no en los permisos de Kuma:

- Todo lo que sale hacia Kuma pasa por `emitRead` en `src/kuma/client.ts`. Solo acepta cuatro eventos: `login`, `loginByToken`, `getMonitorBeats` y `monitorImportantHeartbeatListPaged`. Cualquier otro nombre lanza un error antes de enviar nada.
- La guardia estática `tests/read-only-static.test.ts` falla si aparece `.emit(`, `.emitWithAck(`, `.timeout(`, `.volatile` o `.compress(` fuera del cuerpo de `emitRead`, si aparece `socket.send(` fuera de ese cuerpo (`res.send` de Express sí está permitido en el servidor HTTP), o si `socket.io-client` se importa fuera de `client.ts`.
- Cualquier cambio en `src/kuma/client.ts` o en esas pruebas debe revisarse con cuidado.

## Eventos de Kuma 2.5.13

Verificados contra `server/server.js`, `server/client.js`, `server/uptime-kuma-server.js` y `server/model/monitor.js` del tag 2.5.13.

Cliente a servidor (los únicos que emite el MCP):

| Evento | Argumentos | Respuesta (callback) |
|---|---|---|
| `login` | `{ username, password, token? }` | `{ ok: true, token: <JWT> }`, `{ tokenRequired: true }` (2FA) o `{ ok: false, msg }` |
| `loginByToken` | `jwt` | `{ ok: true }` o `{ ok: false, msg }` |
| `getMonitorBeats` | `monitorID, periodHours` | `{ ok, data: Heartbeat[] }` (orden ascendente) |
| `monitorImportantHeartbeatListPaged` | `monitorID, offset, count` | `{ ok, data: Heartbeat[] }` (solo cambios de estado) |

Servidor a cliente (tras el login y en vivo):

- `loginRequired` y `autoLogin`: al conectar.
- `monitorList`, `updateMonitorIntoList` y `deleteMonitorFromList`: la lista de monitores.
- `heartbeatList`, `heartbeat`: heartbeats (últimos 100 al iniciar sesión y en vivo).
- `uptime` y `avgPing`: uptime de 24 h y ping medio.

Estados de heartbeat: 0 abajo, 1 arriba, 2 pendiente, 3 mantenimiento. `important = 1` marca un cambio de estado.

Kuma no tiene API REST de estado. La llave de API solo sirve para `/metrics`, que no da errores ni historial, así que no se usa.

## Herramientas

| Herramienta | Qué devuelve |
|---|---|
| `kuma_estado_general` | Total de monitores y cuántos están arriba, abajo, pendientes, en mantenimiento, pausados o sin datos. Los grupos no se cuentan. |
| `kuma_monitores_caidos` | Monitores abajo o pendientes, con nombre, tipo, destino, desde cuándo, último error y último ping. |
| `kuma_listar_monitores` | Todos los monitores con nombre, grupo, tipo, estado, última verificación y uptime de 24 h. Filtros opcionales `estado` y `texto`. |
| `kuma_detalle_monitor` | Un monitor por `id` o `nombre`, con sus últimos heartbeats (20 por defecto, máximo 100). Si el nombre coincide con varios, lista sus ids. |
| `kuma_salud_conexion` | Si el MCP está conectado y con sesión en Kuma, el estado del login, el último error, las reconexiones y la antigüedad del último dato. |

Todas las herramientas son de solo lectura (`readOnlyHint: true`).

## Variables de entorno

| Variable | Obligatoria | Por defecto | Descripción |
|---|---|---|---|
| `KUMA_URL` | Sí | — | Dirección interna de Kuma, por ejemplo `http://uptime-kuma.monitoring.svc.cluster.local:3001`. |
| `KUMA_USERNAME` | Sí | — | Usuario de Kuma (administrador). |
| `KUMA_PASSWORD` | Sí | — | Contraseña de Kuma. En producción, en un Secret. Nunca en el repositorio. |
| `KUMA_STALE_SECONDS` | No | `300` | Segundos sin datos a partir de los cuales el dato se marca como desactualizado. |
| `MCP_MODE` | No | `stdio` | `stdio` o `http`. |
| `AUTH_TOKEN` | Sí en `http` | — | Token Bearer que debe mandar el cliente a `/mcp`. Mínimo 32 caracteres (en `http`; si es más corto, el proceso no arranca). Generarlo con `openssl rand -hex 32`. |
| `PORT` | No | `3000` | Puerto HTTP (solo modo `http`). |
| `MCP_HTTP_HOST` | No | `0.0.0.0` | Dirección de escucha HTTP. |
| `MCP_MAX_SESSIONS` | No | `25` | Sesiones MCP simultáneas. Por encima responde 503. |
| `MCP_AUTH_FAIL_LIMIT` | No | `20` | Intentos de autenticación fallidos por IP y minuto antes de responder 429. `0` lo apaga. Cuenta por la IP que ve el pod; detrás de un proxy (Traefik) es la IP del proxy, ver la sección de seguridad. |
| `LOG_LEVEL` | No | `info` | `debug`, `info`, `warn` o `error`. Un valor desconocido equivale a `info`. |

Las variables pueden venir de un archivo `.env` en el directorio de trabajo (ver `.env.example`).

## Ejecución local

Requiere Node.js 22 o superior.

```bash
npm ci
npm run build
npm test
npm run lint
```

**STDIO** (para pruebas con un cliente MCP local). El proceso termina cuando se cierra stdin:

```bash
KUMA_URL=http://127.0.0.1:3001 KUMA_USERNAME=admin KUMA_PASSWORD=... npm start
```

**HTTP** (el modo que usa el conector de Claude):

```bash
MCP_MODE=http AUTH_TOKEN=... KUMA_URL=... KUMA_USERNAME=admin KUMA_PASSWORD=... PORT=3000 npm start
```

`npm run dev` y `npm run dev:http` hacen lo mismo con `tsx` y el código fuente.

## Endpoints (modo HTTP)

- `POST /mcp`, `GET /mcp`, `DELETE /mcp`: el protocolo MCP. Requieren `Authorization: Bearer <AUTH_TOKEN>`. Sin token o con token incorrecto responden 401.
- `GET /health`: sin autenticación. Responde solo `status`, `kuma` (`conectado`, `desconectado` o `sin_sesion`) y `lastDataAgeSeconds`. No revela nombres de monitores ni errores.

## Docker

```bash
docker build -t mcp-kuma .
docker compose up -d
```

La imagen corre como usuario `node` (no root) y tiene un `HEALTHCHECK` contra `/health`. El `.dockerignore` excluye `.env`. El workflow `.github/workflows/docker-publish.yml` publica `ghcr.io/markhuizar1/mcp-kuma` en amd64 y arm64 al empujar un tag `v*`.

## Conexión en Claude

En Claude, agrega un **conector personalizado**:

- URL: `https://mcp-kuma.dtec.mx/mcp`
- Autenticación: Bearer con el valor de `AUTH_TOKEN`.

La dirección aplica cuando el MCP esté desplegado en el clúster.

## Seguridad

- El token Bearer se compara en tiempo constante (SHA-256 y `crypto.timingSafeEqual`). Los intentos fallidos se limitan por IP.
- `MCP_AUTH_FAIL_LIMIT` cuenta por la IP que ve el pod. Detrás de Traefik, esa IP es la del proxy para todos los clientes, así que un atacante que falle la autenticación podría bloquear también a Claude. En el clúster se pone `MCP_AUTH_FAIL_LIMIT=0` y la protección la dan la lista de IPs de Anthropic y el límite por token en Traefik (igual que en mcp-chatwoot).
- Las sesiones MCP tienen ID generado por el servidor. Un ID desconocido responde 404.
- Los logs no incluyen contraseñas, tokens de sesión de Kuma, `AUTH_TOKEN` ni la query string de las peticiones.
- Las respuestas de error no muestran pilas de llamadas.
- Kuma no se publica. En el clúster, el Ingress solo expone `/mcp` y una NetworkPolicy limita la salida del pod al Service de Kuma.

## Limitaciones

- No soporta 2FA. Se recomienda una cuenta de Kuma dedicada si la versión lo permite.
- Una sola instancia: una réplica, una conexión a Kuma.
- Los datos viven en memoria y se reconstruyen al reconectar. Tras un reinicio, las primeras respuestas dependen de lo que Kuma envíe al iniciar sesión.

## Licencia

MIT. Ver [LICENSE](LICENSE).
