# bsrealm Minecraft Bots

bsrealm is a lightweight Mineflayer-based companion bot service for Minecraft Java.

## Features
- Joins a Java server and automatically reconnects after disconnects.
- Player-like mode: looks around, walks, sprints, sneaks, jumps and occasionally changes hotbar slots.
- Optional PvP sparring mode that only approaches and attacks the exact Minecraft username entered by the owner.
- Stand-still mode for servers that reject movement packets.
- Small-host settings and optional bot persistence.

## Run locally
Install Node.js 18 or later, then run:

```sh
npm install
npm start
```

Open http://localhost:3000.

## Hosting
Upload the folder to a Node.js host and use `npm start`. Set `PORT` if required.
For persistent bot configuration, mount a volume at `/data` or set `DATA_DIR` to a writable persistent directory.

## Limits
The service currently allows one bot per owner and five bots total. Change `MAX_BOTS_PER_OWNER` and `MAX_BOTS_TOTAL` near the top of `server.js` if your host has enough resources.

Bots use offline authentication (`auth: 'offline'`), so the target server must permit offline-mode connections. Only use bots on servers where you have permission. PvP is deliberately limited to the exact target username configured by the owner; it is a basic sparring behavior, not a trained or competitive combat AI.
