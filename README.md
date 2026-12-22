# bsrealm

Combined Mineflayer dashboard and WhatsApp group companion bot.

## Setup

1. Install Node.js 18.17 or newer.
2. Run `npm install` and `npm start`.
3. Open the web dashboard on your phone and create a private dashboard password the first time you visit. No Suga admin-token environment variable is required.
4. Unlock the dashboard, enter the Minecraft server IP/port/version/bot username and WhatsApp phone number (country code + number, digits only), then tap **Save all settings**. You can leave the group JID blank until WhatsApp is linked.
5. Tap **Check WhatsApp status / show pairing code**. On your phone, open WhatsApp → Linked devices → Link a device → Link with phone number, then enter the code shown in the dashboard.
6. Once WhatsApp is connected, tap **Load my WhatsApp groups**, choose the destination group, and save settings again.

Settings are stored in `settings.json` under `DATA_DIR`. Baileys credentials are stored in `auth_info_baileys` (or `WHATSAPP_AUTH_DIR`). Mount `DATA_DIR` to persistent storage on your host so settings, bot records, and the WhatsApp session survive restarts.

The dashboard password is created on first launch and stored as a scrypt hash in persistent app storage. All Minecraft and WhatsApp connection settings can be entered in the dashboard.


### First-time dashboard password
Open the dashboard and create a password (12+ characters). It is stored as a scrypt hash in `admin_auth.json` under the persistent data directory. No admin token or Suga environment variable is required. Keep the `/data` volume persistent; losing it removes the saved password, settings, and WhatsApp session.


### WhatsApp 405 handshake fix

BSRealm uses the pinned Baileys 7.0.0-rc14 build and resolves the live WhatsApp Web client revision with `fetchLatestWaWebVersion()` before creating a WhatsApp socket. This avoids repeatedly advertising a stale bundled client revision that WhatsApp may reject with HTTP 405. The resolved version is logged at startup.
