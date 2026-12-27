# Nubo para Windows 0.5.19

Endurecimiento de seguridad en aprobaciones y lanzadores, optimizaciones de rendimiento y memoria, y nueva alerta compacta lateral.

## Seguridad y control

- Las tarjetas de permiso muestran ahora el comando completo con desplazamiento antes de autorizar; si llega truncado, no permite aprobar a ciegas desde la isla.
- Protección en lanzadores `npm`/`cmd` (incluyendo ejecuciones sin prompt inicial) para evitar ejecutar shims plantados en la carpeta del proyecto.
- Vista previa completa en los planes de correo (`Para`, `CC`, cuerpo y todos los adjuntos) y bloqueo del envío automático si el reparto de páginas de un PDF es ambiguo.
- Restricción estricta de los ajustes que puede modificar cada ventana de Nubo.

## Rendimiento y estabilidad

- Tope de fotogramas (**60 FPS activo / 30 FPS en reposo**) en la isla y la cabecera del Hub, dejando de animar elementos fuera de vista y optimizando el brillo de estado «trabajando».
- Limpieza de nodos y listeners al navegar entre páginas del Hub para evitar crecimiento de memoria.
- Actualización incremental de la lista de notificaciones, escritura agrupada de `recap`, menor carga en `localStorage` y caché en la búsqueda de ventanas de sesión.
- Carga bajo demanda de «Qué hay de nuevo», reduciendo el bundle principal de la isla en ~20%.

## Terminal Warp y alerta compacta lateral

- Memoria y detección mejoradas para ventanas de terminal Warp y ejecución de `open_session_window` / `select_session_window` fuera del hilo de UI.
- Rediseño de la alerta compacta en borde lateral con mayor espacio vertical y animación de entrada y salida del indicador de completado.
