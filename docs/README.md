# Sitio web oficial de Nubo (`docs/`)

Página web oficial de **Nubo** en español e inglés, preparada para GitHub Pages desde `docs/`. Ambas versiones incluyen una portada, el simulador y páginas de privacidad y soporte.

## Características técnicas

- **Cero dependencias externas en tiempo de ejecución:** HTML5 semántico, CSS modular y JavaScript nativo sin CDN, sin rastreadores y sin fuentes externas (utiliza la pila tipográfica nativa de Windows definida en `src/style.css`).
- **Personaje e isla reales compilados (`build-sim.mjs`, `sim/`, `js/compiled/`):** el simulador interactivo (`island-sandbox.html`) y el probador de Nubo (`js/nubo-bot.js`) ejecutan el código real de `BotEngine`, los atuendos (`outfits.ts` y `wardrobe.ts`), los 10 colores (`pill-colors.ts`) y la interfaz completa de la isla con datos simulados sin backend Tauri.
- **Transparencia de capturas:** separación estricta entre marcadores honestos (`assets/placeholders/`) y capturas reales (`assets/screenshots/`).

## Estructura de archivos

```text
docs/
├── .nojekyll
├── build-sim.mjs               # Compila con esbuild los bundles reales en js/compiled/
├── index.html                  # Landing principal en español (9 secciones + SEO + JSON-LD)
├── island-sandbox.html         # Simulador interactivo real de la isla y Nubo en escritorio
├── privacy.html                # Política de privacidad oficial (URL para Microsoft Store)
├── support.html                # Soporte, verificación SHA-256 y ayuda (URL para Microsoft Store)
├── README.md                   # Esta documentación
├── sim/
│   ├── nubo-engine-entry.ts    # Entrada compilada para el motor real de Nubo y su armario
│   ├── island-sim-entry.ts     # Entrada del simulador de isla + Nubo flotante de escritorio
│   └── tauri-mock.ts           # Mock asíncrono de __TAURI_INTERNALS__ con datos ficticios
├── css/
│   ├── tokens.css              # Variables de color, tipografía y radios
│   ├── base.css                # Reset, accesibilidad, botones y reduced-motion
│   ├── components.css          # Cabecera, probador de Nubo, simulador, galería, FAQ y footer
│   └── sections.css            # Rejillas de secciones y breakpoints responsivos
├── js/
│   ├── compiled/               # Bundles generados por build-sim.mjs (nubo-engine.js, island-sim.js/css)
│   ├── nubo-bot.js             # Integración del motor real de Nubo en el armario, tarjetas y navbar
│   ├── island-demo.js          # Controlador de escenarios del simulador y selector de estados
│   ├── gallery.js              # Galería accesible con navegación por teclado
│   └── main.js                 # Menú móvil, FAQ y carga progresiva de manifest.json
└── assets/
    ├── icons/                  # Iconos copiados desde src-tauri/icons/ + og-card.svg
    ├── placeholders/           # SVGs arquitectónicos honestos etiquetados con su archivo destino
    └── screenshots/            # Destino para capturas reales + manifest.json + README.md
```

## Previsualización en local

Desde la raíz del repositorio (`c:\dev\Nubo`), puedes servir `docs/` con Python o Node:

```powershell
python -m http.server 8080 --directory docs
```

Después abre `http://127.0.0.1:8080/` en tu navegador.

> Nota: al abrir `index.html` con `file://`, el navegador puede bloquear la lectura de `assets/screenshots/manifest.json` por política CORS y mostrará los marcadores de `assets/placeholders/`. Sirviendo `docs/` por HTTP local funciona la carga progresiva completa.

## URLs de publicación (GitHub Pages y Microsoft Store)

Al activar **GitHub Pages → Deploy from a branch → `main` / `/docs`** en `RogerOFG/Nubo`:

- **Sitio web / Landing:** `https://rogerofg.github.io/Nubo/`
- **Política de privacidad (Partner Center):** `https://rogerofg.github.io/Nubo/privacy.html`
- **Soporte técnico (Partner Center):** `https://rogerofg.github.io/Nubo/support.html`
- **Inglés:** `https://rogerofg.github.io/Nubo/en/`, `https://rogerofg.github.io/Nubo/en/privacy.html` y `https://rogerofg.github.io/Nubo/en/support.html`.

Antes de publicar, ejecuta `node docs/build-sim.mjs` desde la raíz y revisa ambas portadas por HTTP local. Incluye `.nojekyll` y `js/compiled/` al subir los archivos. Una vez desplegado el sitio, comprueba que cada URL pública carga sin iniciar sesión antes de añadirla a Partner Center.

## Sustituir placeholders por capturas reales

Consulta la guía detallada en [`docs/assets/screenshots/README.md`](assets/screenshots/README.md). En resumen:

1. Copia los `.png` reales dentro de `docs/assets/screenshots/` con los nombres exactos (`screenshot-hero.png`, `screenshot-top.png`, `screenshot-side.png`, `screenshot-lyrics.png`, `screenshot-tasks.png` y opcionalmente `screenshot-state-top.png`, `screenshot-state-side.png`, `screenshot-state-compact.png`).
2. Añade esos nombres de archivo al array `"available"` en `docs/assets/screenshots/manifest.json`.
3. La galería permanece oculta hasta que exista al menos una captura registrada. Las dos portadas usan el mismo manifiesto y conservan su simulador aunque añadas `screenshot-hero.png`.
