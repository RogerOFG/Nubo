# Microsoft Store — Nubo 0.5.17

Paquete: `Nubo-Windows-0.5.17-x64-store.msix`.
Versión del manifiesto MSIX: `1.5.17.0`.
Identidad: `RogerOFG.NuboApp`.

## Novedades — español

- Nuevo centro de notificaciones con historial local, filtros, avisos agrupados por agente y acceso al mensaje original.
- Alarmas de tareas con Nubo animado, selector de hora y botones para completar o posponer 5 o 10 minutos. Tras 15 segundos, la isla se pliega y conserva el aviso pendiente en formato compacto.
- Exportación e importación de preferencias, tareas, notas y textos rápidos, sin incluir credenciales ni historiales.
- Mejoras en los avisos de finalización y preguntas de agentes, y en la apertura de su ventana de origen.
- Más fuentes de letras sincronizadas, adelanto general de un segundo y ajuste por canción. Se conservan las barras de sonido cuando no hay letra sincronizada.
- Reintentos de actualización y conservación de la actividad en curso para el resumen semanal.

## What's new — English

- New notification center with local history, filters, grouped agent notifications and the original message.
- Task alarms with an animated Nubo, a time picker, and buttons to complete or snooze for 5 or 10 minutes. After 15 seconds, the island folds and keeps the pending alarm visible in compact mode.
- Export and import preferences, tasks, notes and quick texts, excluding credentials and histories.
- Improved agent completion and question alerts, and navigation to the originating window.
- More synced lyric sources, a one-second lead and per-song timing adjustments. Sound bars remain when synced lyrics are unavailable.
- Update retries and recovery of ongoing activity for the weekly recap.

## Preparación del envío manual

1. En la ficha existente de NuboApp, crear o continuar el envío de actualización.
2. En Paquetes, cargar el MSIX de esta versión y esperar a que termine la validación. Conservar las arquitecturas que sigan siendo necesarias.
3. Guardar Paquetes. Añadir las novedades anteriores a las fichas en español e inglés que estén habilitadas y guardar cada ficha.
4. Revisar que todas las secciones estén completas y enviar a certificación.

No subir el instalador `.exe` en la sección de paquetes MSIX. No se necesita configurar Entra ni contratar un certificado para este envío mediante Microsoft Store.

## Comprobación para revisión

Nubo es una utilidad de escritorio para Windows; utiliza `runFullTrust` para la isla flotante y las integraciones de escritorio. No se han añadido capacidades restringidas en esta actualización. Las integraciones opcionales requieren su configuración propia; no es necesario conectarlas para crear tareas, probar una alarma, consultar el historial o exportar las preferencias.

Crear una tarea con una hora próxima permite comprobar la tarjeta de alarma, la cuenta atrás de 15 segundos y el aviso compacto. Los botones de completar o posponer resuelven únicamente la alarma seleccionada.

La firma y distribución del paquete enviado se gestionan por Microsoft Store. Las instalaciones externas siguen usando las releases de GitHub.
