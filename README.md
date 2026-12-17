# Central de Monitoreo

Visor web de cámaras para DVR Dahua conectados por **registro automático** (los DVR se conectan al servidor; no hace falta abrir puertos en cada sucursal).

## Componentes

| Servicio | Qué hace |
|---|---|
| `bridge` (C++, NetSDK de Dahua) | Recibe el registro automático de los DVR en el puerto **7000** y expone cada canal como stream HTTP (`/stream/<id>/<canal>/<sub\|main>`) y su estado en `/status`. |
| `go2rtc` | Convierte los streams a MSE (WebSocket) para el navegador. |
| `app` (Node.js, sin dependencias) | Login, mosaico de cámaras y `forward_auth` para el proxy. |

El tráfico web entra por un proxy inverso (Caddy) en una red Docker externa `proxy`. Ver `Caddyfile.example`.

## Puesta en marcha

1. Copia el NetSDK de Dahua Linux64 en `sdk/` (ver `sdk/LEEME.md`).
2. Crea los archivos de configuración a partir de los ejemplos:
   ```bash
   cp .env.example .env
   cp app.env.example app.env
   cp web/devices.example.json web/devices.json
   ```
   y rellena los valores (las instrucciones para generar `APP_PASS_HASH` y `SESSION_SECRET` están en `app.env.example`).
3. Coloca tus logos en `web/public/img/` (`logo.png`, `icono.png`).
4. Red compartida y arranque:
   ```bash
   docker network inspect proxy >/dev/null 2>&1 || docker network create proxy
   docker compose up -d --build
   ```
5. En cada DVR: **Red → Registro automático** → IP del servidor, puerto **7000**, y un ID de dispositivo (por ejemplo `suc01`). Ese ID es la clave en `web/devices.json`.

## Notas

- Los IDs de DVR pueden llevar mayúsculas y minúsculas, letras y números (`[A-Za-z0-9]+`).
- `probe/probe.cpp` es una herramienta de diagnóstico: escucha un registro, inicia sesión y guarda unos segundos de video en `OUT_DIR`.
