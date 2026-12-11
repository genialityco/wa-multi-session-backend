# Guía de Despliegue - Backend WhatsApp Multi-Sesión

Esta guía documenta cómo desplegar, reiniciar y mantener el backend en un Droplet de Digital Ocean usando **PM2** y un proxy HTTPS (nginx en producción; Caddy como alternativa para un droplet nuevo).

---

## 🖥️ Servidor de producción actual

| | |
|---|---|
| URL pública | `https://apiwhatsapp.geniality.com.co` |
| Droplet | `notificaciones-wa`, usuario `root` |
| Carpeta del código | `~/wa-multi-session-backend` (rama `main`) |
| Proceso PM2 | **`wa-multisession`** (id `0`) |
| Puerto interno | `3000` |
| Proxy HTTPS | **nginx** (no Caddy) → `localhost:3000` |

> El proceso `wa-multisession}` (id `1`, con una llave al final) es un registro viejo detenido; no se usa. Se puede borrar con `pm2 delete 1 && pm2 save`.

**Si el backend se cae, no sale ningún WhatsApp de ningún evento** (notificaciones de reuniones, campañas, recordatorios). Reinicia en momentos tranquilos y verifica siempre que responda (ver [Verificar que responde](#-verificar-que-responde)).

---

## 🔧 Actualizar el Código (despliegue habitual)

```bash
cd ~/wa-multi-session-backend
git pull origin main
git diff ORIG_HEAD HEAD --stat     # ¿qué cambió con el pull?
```

**Si en la lista NO aparecen `package.json` ni `package-lock.json`** (solo cambió código), basta con reiniciar:
```bash
pm2 restart wa-multisession
```

**Solo si cambiaron `package.json` / `package-lock.json`**, instala dependencias antes de reiniciar:
```bash
npm install --omit=dev
pm2 restart wa-multisession
```

> ⚠️ **Nunca canceles (Ctrl+C) una instalación de dependencias.** `npm ci` borra `node_modules` completo antes de reinstalar y `npm install` lo modifica en el sitio: cortado a la mitad deja paquetes incompletos y el siguiente `pm2 restart` deja el backend caído (ver [ERR_MODULE_NOT_FOUND](#el-proceso-sale-online-pero-la-api-da-502)). Puede tardar varios minutos sin mostrar nada (Puppeteer y el SDK de AWS pesan). Termina cuando vuelve el prompt, normalmente con `added/changed N packages`. Para ver que avanza, en otra terminal: `ls ~/wa-multi-session-backend/node_modules | wc -l`.

Después de reiniciar, **siempre** verifica (siguiente sección).

---

## ✅ Verificar que responde

1. Logs del arranque — deben aparecer estas dos líneas después del restart:
   ```bash
   pm2 logs wa-multisession --lines 15 --nostream
   ```
   ```
   🚀 Backend multi-sesión listo en http://localhost:3000
   ✅ MongoDB conectado
   ```
2. Estado — `wa-multisession` en `online`, `uptime` subiendo y el contador `↺` sin aumentar:
   ```bash
   pm2 ls
   ```
3. Desde fuera (no envía nada; la respuesta esperada es **HTTP 400** `Faltan datos requeridos`). Un **502** significa que el backend no está escuchando:
   ```bash
   curl -s -w "\nHTTP %{http_code}\n" -X POST https://apiwhatsapp.geniality.com.co/api/send-meeting-confirmation \
     -H "Content-Type: application/json" -d "{}"
   ```

---

## 🔄 Comandos de Mantenimiento

```bash
pm2 ls                                   # estado
pm2 logs wa-multisession                 # logs en tiempo real (Ctrl+C para salir; no detiene el backend)
pm2 logs wa-multisession --lines 40 --nostream   # últimas líneas sin quedarse escuchando
pm2 restart wa-multisession              # reiniciar
pm2 stop wa-multisession                 # detener (¡corta todos los WhatsApp!)
```

Los logs se guardan en `/root/.pm2/logs/wa-multisession-out.log` y `wa-multisession-error.log`. El log de errores conserva errores de arranques anteriores: fíjate en lo que aparece **después** del último restart.

Proxy (nginx):
```bash
sudo nginx -t && sudo systemctl reload nginx     # validar y recargar configuración
grep -rn proxy_pass /etc/nginx/sites-enabled/    # a qué puerto apunta
sudo tail -n 50 /var/log/nginx/error.log
```

---

## 🆘 Troubleshooting

### El proceso sale `online` pero la API da 502
`server.js` registra un manejador de `uncaughtException` que mantiene vivo el proceso, así que PM2 puede mostrar `online` aunque el servidor nunca haya abierto el puerto. Revisa:
```bash
pm2 logs wa-multisession --lines 40 --nostream
ss -ltnp | grep node        # ¿está escuchando en :3000?
```
- **`ERR_MODULE_NOT_FOUND` / `ERR_INTERNAL_ASSERTION` en `legacyMainResolve`**: `node_modules` está incompleto (típicamente una instalación de dependencias interrumpida). Solución: `npm install --omit=dev` (esperar a que termine) y `pm2 restart wa-multisession`.
- No aparece `🚀 Backend multi-sesión listo`: el arranque falló antes de `httpServer.listen`; el error está en el log de errores.
- Sí aparece pero sigue el 502: revisa que nginx apunte al puerto `3000` (`grep proxy_pass` arriba) y que `PORT` en `.env` no lo haya cambiado.

### `MongooseError: ... buffering timed out after 10000ms`
Problema de conexión con MongoDB (red, IP no autorizada en Atlas o `MONGO_URI`). No impide que la API responda, pero afecta las funciones que usan Mongo (sesiones, confirmaciones, webhooks).

### Error de librerías faltantes (Puppeteer)
Reinstala las dependencias de Chrome (ver paso 4 de la instalación inicial).

---

## 🚀 Instalación Inicial (droplet nuevo)

### Requisitos
- Droplet Ubuntu (22.04 LTS recomendado)
- Dominio apuntando a la IP del Droplet (ej: `apiwhatsapp.geniality.com.co`)
- MongoDB Atlas o instancia MongoDB accesible

### 1. Instalar Node.js 20
```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
```

### 2. Instalar PM2 (Process Manager)
```bash
sudo npm install -g pm2
```

### 3. Instalar Dependencias de Chrome (para Puppeteer)
```bash
sudo apt-get update && sudo apt-get install -y \
    ca-certificates fonts-liberation libasound2 libatk-bridge2.0-0 \
    libatk1.0-0 libc6 libcairo2 libcups2 libdbus-1-3 libexpat1 \
    libfontconfig1 libgbm1 libgcc1 libglib2.0-0 libgtk-3-0 \
    libnspr4 libnss3 libpango-1.0-0 libpangocairo-1.0-0 \
    libstdc++6 libx11-6 libx11-xcb1 libxcb1 libxcomposite1 \
    libxcursor1 libxdamage1 libxext6 libxfixes3 libxi6 \
    libxrandr2 libxrender1 libxss1 libxtst6 lsb-release wget xdg-utils
```

### 4. Clonar e instalar
```bash
cd ~
git clone https://github.com/genialityco/wa-multi-session-backend.git
cd wa-multi-session-backend
npm ci --omit=dev
```

### 5. Configurar Variables de Entorno
```bash
nano .env
```
Mínimo:
```env
PORT=3000
MONGO_URI=mongodb+srv://usuario:password@cluster.mongodb.net/whatsapp?retryWrites=true&w=majority
```
(Las variables de la API oficial de Meta, `CAMPAIGN_API_KEY`, `WHATSAPP_WABA_ID`, webhooks, etc. se copian del `.env` del servidor actual.)

### 6. Iniciar con PM2
```bash
pm2 start server.js --name "wa-multisession"
pm2 save
pm2 startup
```
Ejecuta el comando que PM2 te sugiera (empieza con `sudo env PATH=...`).

### 7. Proxy HTTPS
Producción usa **nginx** con `proxy_pass http://localhost:3000`. Alternativa más simple para un droplet nuevo: **Caddy**, que obtiene y renueva el certificado SSL solo:
```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install caddy
sudo nano /etc/caddy/Caddyfile
```
```text
apiwhatsapp.geniality.com.co {
    reverse_proxy localhost:3000
}
```
```bash
sudo systemctl reload caddy
```
Si el dominio pasa por Cloudflare, usa SSL en modo **Full**.

---

## 📝 Notas Importantes

- **PM2** reinicia el backend si el proceso termina, pero no si queda vivo sin escuchar (ver Troubleshooting).
- Las sesiones de WhatsApp (whatsapp-web.js) se guardan en **MongoDB** (RemoteAuth), por lo que sobreviven reinicios; tras un restart pueden tardar un poco en reconectarse.
- Si cambias el `.env`, reinicia: `pm2 restart wa-multisession`.
