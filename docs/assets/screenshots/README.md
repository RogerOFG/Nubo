# Capturas reales de Nubo (`docs/assets/screenshots/`)

Esta carpeta está reservada exclusivamente para **capturas reales** de Nubo ejecutándose en Windows 10 o Windows 11.

Mientras no se añadan los archivos `.png` aquí, la web muestra automáticamente los marcadores honestos de [`docs/assets/placeholders/`](../placeholders/) sin generar errores 404 en consola.

## Tabla de nombres de archivo

| Archivo | Uso en la web | Resolución recomendada | Obligatoriedad |
| :--- | :--- | :--- | :--- |
| `screenshot-hero.png` | Imagen principal del Hero (`index.html`) | `1280 × 720` (16:9) | Recomendada |
| `screenshot-top.png` | Galería 1: isla anclada en la parte superior | `1280 × 720` (16:9) | Principal |
| `screenshot-side.png` | Galería 2: isla anclada en un borde lateral | `1280 × 720` (16:9) | Principal |
| `screenshot-lyrics.png` | Galería 3: Spotify y letras sincronizadas con LRCLIB | `1280 × 720` (16:9) | Principal |
| `screenshot-tasks.png` | Galería 4: tareas, notas, recordatorios y textos rápidos | `1280 × 720` (16:9) | Principal |
| `screenshot-state-top.png` | Sección visual: estado «Isla en la parte superior» (si falta, usa `screenshot-top.png`) | `1280 × 720` (16:9) | Opcional |
| `screenshot-state-side.png` | Sección visual: estado «Isla en un lateral» (si falta, usa `screenshot-side.png`) | `1280 × 720` (16:9) | Opcional |
| `screenshot-state-compact.png` | Sección visual: estado «Isla en modo compacto» | `1280 × 720` (16:9) | Opcional |

## Cómo activar las capturas reales

1. Guarda tus capturas reales en `docs/assets/screenshots/` respetando exactamente los nombres de la tabla anterior.
2. Registra los archivos añadidos en `docs/assets/screenshots/manifest.json`:

```json
{
  "available": [
    "screenshot-hero.png",
    "screenshot-top.png",
    "screenshot-side.png",
    "screenshot-lyrics.png",
    "screenshot-tasks.png",
    "screenshot-state-top.png",
    "screenshot-state-side.png",
    "screenshot-state-compact.png"
  ]
}
```

3. Recarga la página servida por HTTP local o GitHub Pages: cada espacio reemplazará su marcador SVG por la captura real automáticamente.
