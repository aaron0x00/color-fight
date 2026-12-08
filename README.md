# Color Fight

A paper.io-style territory battle game in a single HTML file. Paint out of your base, loop back to claim the land inside, and cut rival trails before they cut yours.

**Play in the browser:** open `index.html` (or `paper-io.html`).

## Features

- **Solo vs bots** - Classic and Battle Royale modes, 1-100 bots, four map sizes
- **Battle Royale** - shrinking ring, last player standing or first to 60% of the map
- **LAN multiplayer** - host a room on your own network (same Wi-Fi), no paid server
- **Music** - three built-in chiptune tracks plus your own songs (stored in your browser)
- **Controls** - mouse, WASD/arrow keys (rebindable), touch joystick on phones/tablets

## Multiplayer (same network only)

The multiplayer server is a zero-dependency Node script. It only accepts
private/LAN addresses.

```bash
node server.js          # defaults to port 8124
```

Then every device on the same Wi-Fi opens `http://<your-lan-ip>:8124`.
One player picks **Host** and shares the 4-letter room code; others pick **Join**.

GitHub Pages hosting is static, so the published site plays solo only -
multiplayer needs `server.js` running on a machine on your network.

## Controls

| Action | Default |
| --- | --- |
| Steer | Mouse or WASD / arrow keys |
| Pause | Esc |
| Mute | M |
| Debug overlay | `` ` `` |

Keys can be rebound from **Controls** in the match setup.
