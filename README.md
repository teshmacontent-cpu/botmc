# AFK Bots for Minecraft Java

## Easiest way: upload to a host
1. Upload this whole folder (or the zip) to your Node.js host.
2. Set the start command to:  npm start
3. Open the link your host gives you. Done.

## On your own PC
Install Node.js (nodejs.org), open this folder in a terminal, then run:
    npm start
Open http://localhost:3000

## Settings (top of server.js)
- MAX_BOTS_PER_OWNER: bots per visitor (default 1)
- MAX_BOTS_TOTAL: bots in total (default 5; fits a 256 MB host)

Bots join in offline mode, so only cracked (non-premium) servers work.
