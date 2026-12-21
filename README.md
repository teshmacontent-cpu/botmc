# bsrealm

Combined Mineflayer dashboard and WhatsApp group companion bot.

## Setup

1. Install Node.js 18.17 or newer.
2. Run `npm install` and `npm start`.
3. In your hosting environment, set `(no admin environment variable needed)` to a long private password. This protects the dashboard's private settings, WhatsApp pairing code, and group list. Keep it secret.
4. Open the web dashboard on your phone. Enter that admin token, tap **Load saved settings** if needed, fill in the Minecraft server IP/port/version/bot username and WhatsApp phone number, then tap **Save all settings**.
5. Once WhatsApp is connected, tap **Load groups from linked WhatsApp**, choose the destination group, and save settings again if you changed it.
6. Tap **Check WhatsApp status / show pairing code**. On your phone, open WhatsApp → Linked devices → Link a device → Link with phone number, then enter the pairing code.

Settings are stored in `settings.json` under `DATA_DIR`. Baileys credentials are stored in `auth_info_baileys` (or `WHATSAPP_AUTH_DIR`). Mount `DATA_DIR` to persistent storage on your host so settings, bot records, and the WhatsApp session survive restarts.

The admin token remains a hosting environment secret; all Minecraft and WhatsApp connection settings can be entered in the dashboard.


### First-time dashboard password
Open the dashboard and create a password (12+ characters). It is stored as a scrypt hash in `admin_auth.json` under the persistent data directory. No admin token or Suga environment variable is required. Keep the `/data` volume persistent; losing it removes the saved password, settings, and WhatsApp session.
