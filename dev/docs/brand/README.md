# Brand assets

| File | Use |
|------|-----|
| `Upriv-wordmark.svg` | Header / splash — white on transparent |
| `Upriv-wordmark-{white,black,navy}.svg` / `.png` | Fixed-color wordmark exports |
| `Upriv.svg` / `Upriv.png` | App icon, 512×512 PNG |
| `Upriv-icon.svg` / `Upriv-icon.png` | `U` with a blue line in place of priv (favicon, tray) |

PNG files are rasterized from SVG (`cairosvg`). Documented in **SDD §8.2.1** and **PRD §3.7**. The apps carry their own copies: `dev/apps/desktop/assets/`, `dev/apps/desktop/public/`, `dev/apps/mobile/assets/brand/`, and `dev/apps/electron/build/icons/`.

| Variant | Hex |
|---------|-----|
| White | `#FFFFFF` |
| Black | `#000000` |
| Navy | `#0B0E1E` |

Dark theme tokens: background `#0f172a`, foreground `#f8fafc`, accent `#6b8cff`.
