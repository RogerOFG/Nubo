# Nubo para Windows 0.5.18

Editor de notas con Markdown en vivo, modo ampliado sin distracciones y mejoras de estabilidad en edición y multi-monitor.

## Notas con Markdown en vivo y modo ampliado

- Botón explícito para ampliar Notas al 100% del espacio (tanto en vista horizontal como en vista lateral) con transición fluida en CSS Grid, y botón para volver a la vista dividida.
- En modo ampliado editando, el menú superior de la isla se oculta automáticamente para ganar altura y reaparece suavemente al acercar el puntero al borde superior.
- Barra superior limpia: campo de título a la izquierda y controles compactos a la derecha (negrita, cursiva, encabezado, lista, checklist, código en línea, zoom `A−`/`A+`, Guardar y Contraer), con resaltado visual del formato activo.
- Formato Markdown en tiempo real mientras escribes (`**negrita**`, `*cursiva*`, `~~tachado~~`, `` `código` ``, `#`, `- `, `1. `, `[ ] `, `> `, `---`), activación y desactivación limpia de estilos y checkboxes sin saltos de línea ni nodos `contenteditable="false"`.
- Mayor altura de Tareas y Notas en modo lateral (`430px`) para editar notas cómodamente incluso sin ampliar.

## Estabilidad al editar y multi-monitor

- Las alertas de agentes y los cambios de pin en segundo plano ya no cierran la isla ni sacan al usuario del editor de notas mientras escribe.
- Corrección del escalado DPI al iniciar Nubo en un monitor secundario con distinta escala al monitor principal, evitando que la isla aparezca reducida al arrancar.
