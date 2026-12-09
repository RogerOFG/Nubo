# Nubo para Windows 0.5.17

Alarmas renovadas, centro de notificaciones, copias de configuración y mejoras para los agentes y la música.

El MSIX para Microsoft Store se genera por separado y se envía manualmente desde Partner Center.

## Centro de notificaciones

- El historial conserva el mismo texto de la tarjeta de finalización, incluido el último paso disponible cuando el agente no entrega una respuesta final. La copia guardada no cambia al avanzar otra tarea.
- Las finalizaciones repetidas de un mismo turno enriquecen el aviso original si llega texto adicional, sin recrearlo como no leído ni volver a interrumpir al usuario. Aceptar conserva el registro leído en «Todo».
- La asociación de cada tarjeta con su aviso utiliza su vista e identificador concreto, incluidos los avisos de integraciones.
- Antigravity recupera la respuesta pública en turnos cuyo inicio quedó fuera del tramo leído del registro. Las señales de agente todavía ocupado, error o cancelación no se presentan como finalizaciones correctas.

## Recordatorios y selección de hora

- Los nuevos avisos de recordatorios muestran el nombre de la tarea, la hora y su frecuencia, con el estado «Es la hora».
- Nubo acompaña los recordatorios con un reloj que se anima mientras el grupo contiene avisos sin leer. Al leerlos se conserva el reloj sin movimiento; se respeta la preferencia de movimiento reducido.
- Selector de horas y minutos dentro de la tarjeta, con columnas desplazables, selección por clic o teclado y una transición de apertura que sigue siendo visible si las animaciones están pausadas. Ya no es necesario escribir los dos puntos.
- Aceptar aplica la hora al editor; cancelar conserva la anterior. «Ninguno» permite crear una tarea sin aviso horario. Escape cierra primero el reloj sin cerrar el editor.

## Tarjeta de alarma y aviso compacto

- El borde derecho de las acciones coincide con el de la información de la tarea. El reloj del aviso compacto comparte el balanceo de la tarjeta abierta.
- La barra de cierre refleja el plazo real de 15 segundos de la alarma, incluso con el cursor encima o la isla fijada, y se cancela al plegarse o cambiar de vista.
- Distribución equilibrada: Nubo ocupa la columna izquierda y el contenido y las tres acciones quedan alineados a la derecha, con botones proporcionados. En los laterales las acciones pasan debajo del contenido.
- El personaje salta y se balancea periódicamente mientras la tarjeta está abierta, además de la reacción inicial; se respeta el movimiento reducido del sistema.
- Las alarmas abren una tarjeta propia con Nubo animado, el nombre de la tarea y su horario, con acciones para marcarla como hecha o posponerla 5 o 10 minutos.
- Tras 15 segundos sin responder, la tarjeta se pliega aunque el cursor siga encima. Cerrar la tarjeta también la pliega sin completar la tarea ni dar por respondido el aviso.
- La isla compacta conserva un aviso ámbar entre Nubo y los demás agentes, con la hora de la alarma y un indicador si hay varias pendientes. Sustituye temporalmente la hora, las letras y el consumo, sin modificar esas preferencias; se retira al responder y se restaura la presentación habitual.
- Se elimina el punto rojo de recordatorios de la isla compacta. Se adapta el aviso a los bordes laterales.
- Las alarmas simultáneas se atienden una a una; las diarias e intervalos conservan su cadencia. Posponer crea una nueva aparición con su horario real y su propio registro sin leer.
- Las solicitudes reales de permisos y otras tarjetas que ya esperan una respuesta conservan su prioridad. Un guardado fallido deja la alarma pendiente.

## Respuesta final de Antigravity

- El mensaje genérico de cierre ya no impide consultar la respuesta pública de la conversación. Se admiten ambos registros conocidos y la recuperación de la ruta cuando el evento solo entrega el identificador de conversación.
- Se compara la petición del usuario sin metadatos variables del contexto, y se descartan mensajes intermedios seguidos de herramientas o pasos todavía en ejecución.
- Reintentos breves y acotados cuando el cierre llega antes de que el registro contenga la respuesta. El historial y la tarjeta usan el texto público recuperado; el razonamiento interno no se muestra.

## Preguntas de Codex

- Detección de preguntas síncronas y asíncronas de la app de Codex; las asíncronas se confirman con el registro local cuando la app acepta mostrarlas.
- Aviso con el texto de la pregunta, acceso al chat de origen y botón Aceptar. No se ofrecen decisiones de permisos ni se responde automáticamente.
- El texto permanece estable aunque el agente siga usando herramientas; la pregunta se conserva en el historial y se marca como leída al interactuar o recibir su respuesta en Codex.
- Lectura local acotada mediante el comprobador de turnos existente, sin nuevas peticiones a servicios externos ni cambios en la política de aprobación de Codex.

## Preguntas según su canal de respuesta

- Las preguntas de Claude Code recibidas mediante una solicitud de hook pendiente conservan la selección y envío de respuestas desde la isla, independientemente del terminal que ejecute el agente.
- Las preguntas observadas de Codex y Antigravity muestran el texto original y explican que deben responderse en la aplicación de origen. No se presentan opciones que no puedan enviarse al agente.
- Antigravity abre su propia aplicación cuando está visible, en lugar de buscar una terminal. Las sesiones de Claude Code mantienen su asociación individual con la ventana detectada; no se infiere el origen por el nombre del proyecto ni porque Claude Desktop esté abierto.
- Abrir el origen marca únicamente el aviso correspondiente como leído después de que Windows confirme la apertura. Si no se puede localizar la ventana, Nubo avisa del fallo y conserva el aviso sin leer.
- Recuperación del origen de sesiones de Claude que ya estaban ejecutándose al abrir Nubo: identidad de sesión, PID y fecha real de creación del proceso, sin confundir sesiones que comparten proyecto ni procesos cuyo PID se reutilizó.
- Si un daemon eliminó la asociación con la ventana original, «Abrir terminal» permite seleccionar una ventana existente de Warp, Windows Terminal, Claude Desktop o un editor compatible. Se recuerda por sesión durante la ejecución de Nubo; se valida que la ventana siga abierta y pertenezca al usuario. Cancelar no responde a la pregunta ni marca el aviso como leído.

## Centro de notificaciones (diseño y acciones)

- Engranaje de Ajustes estable al seleccionarlo y giro sobre su propio eje durante un segundo al hacer clic. Se elimina el botón de silenciar de la cabecera; el control permanece en Sonido.
- El retrato de cada agente permanece visible al desplazar grupos largos de notificaciones y se retira con su propio grupo al llegar el siguiente agente. En grupos de una sola notificación queda centrado verticalmente. Se conserva el recorte de las esquinas sin crear un contenedor que impida el comportamiento sticky.

- Nueva campana en la cabecera, con indicador de avisos no leídos.
- Historial de finalizaciones, errores, preguntas y solicitudes de permisos de agentes; recordatorios de tareas; nuevas versiones y errores de actualización; novedades de Nubo; resumen semanal; y avisos de las integraciones, incluido WhatsApp.
- Filtros por agentes, recordatorios, actualizaciones, integraciones y Nubo, combinables con no leídas. Sin buscador ni estrellas.
- Tarjetas con el Nubo, color y accesorio de cada agente; agrupación de avisos consecutivos de la misma fuente y día, con divisores internos y fondos suaves en lugar de una franja lateral.
- Actualización disponible destacada en un encabezado fijo fuera del scroll, con acceso a su tarjeta.
- Botón de fijar/desfijar. El historial vuelve a respetar el cierre automático cuando no está fijado.
- Aceptar, abrir el agente, responder permisos o preguntas, gestionar recordatorios y actuar sobre una actualización marcan su aviso como leído. Una alerta visible no cuenta como perdida mientras espera la respuesta; al cerrarse automáticamente sin interacción queda no leída.
- Agrupación por fecha, orden descendente, detalle expandible, marcar todas como leídas, borrar individualmente y limpiar las leídas.
- Diseño compacto para techo, piso y laterales, con scroll fino y colores por categoría.
- Hasta 200 avisos guardados localmente durante 30 días. No se recuperan retrospectivamente eventos anteriores a esta función.
- Las solicitudes históricas solo pueden abrir su solicitud original mientras siga pendiente; el historial no responde ni reenvía permisos.
- Las finalizaciones nuevas se guardan sin interrumpir la lectura del centro. Las solicitudes reales de permisos mantienen su atención prioritaria.
- Políticas de privacidad en español e inglés actualizadas con el almacenamiento local del historial.

## Actualizaciones y resumen semanal

- Las alertas de actualización y resumen semanal permanecen abiertas hasta que el usuario responda.
- Las comprobaciones de actualización fallidas se reintentan a los cinco minutos. Las comprobaciones correctas mantienen su intervalo de seis horas; el planificador revisa cuándo corresponde comprobar sin consultar GitHub cada minuto.
- La actividad en curso del resumen se guarda antes de terminar el agente, con recuperación tras cerrar Nubo y continuidad de los contadores sin duplicarlos al reabrir.

## Apertura de terminales

- «Abrir terminal» recupera la ventana de origen de la sesión; se elimina la apertura automática de VS Code cuando no se encuentra.
- El hook mantiene su conexión hasta que Nubo procesa el evento, con el límite de tiempo existente, para evitar perder la relación entre el proceso y su ventana.
- Captura de la ventana concreta de consolas clásicas y de las presentaciones ConPTY que exponen su propietario, además de la detección por procesos de terminales y editores.
- La asociación se conserva tras finalizar la sesión para poder usar el botón de su alerta. Se valida que la ventana siga existiendo y pertenezca al proceso registrado.
- Las tarjetas de finalización y de permisos abren su propia sesión aunque llegue actividad de otra sesión del mismo agente. El arrastre de archivos usa también la ventana concreta cuando está disponible.

## Letras y música

- Consulta de fuentes de letras sincronizadas con alternativas a LRCLIB, incluido Unison y LRC.RED cuando se configura el contacto requerido.
- Las letras sin tiempos no se muestran. La isla compacta conserva las barras de sonido cuando ninguna fuente tiene una letra sincronizada compatible.
- El panel expandido conserva el mensaje «Letra no disponible» cuando no hay letra sincronizada; las barras de sonido se mantienen como alternativa en la isla compacta.
- Ajuste local de sincronización por canción en pasos de medio segundo, dentro de un rango de ±15 segundos.
- Restaurado el adelanto general de 1 segundo; las correcciones individuales de cada canción se suman a esa base.

## Copias de configuración

- Exportar e importar desde Ajustes → General → Copia de configuración, con archivo JSON portable y vista previa de las secciones incluidas.
- Incluye preferencias de la isla y chat, accesorios y colores, textos rápidos, tareas, notas, preferencias portables del dictado, diccionario y estilos personalizados.
- Excluye credenciales, claves API, direcciones vinculadas a credenciales, permisos y vínculos de dispositivos, grabaciones e historiales. Los permisos y conexiones del equipo se conservan.
- Validación de formato, versión, secciones, tipos, rangos y límite de 8 MB antes de restaurar.
- Restauración confirmada por el usuario y aplicada al reiniciar, antes de arrancar los controladores; copia previa y registro de recuperación para las escrituras interrumpidas.

## Validación

- Correcciones de dependencias: `serde_json` 1.0.156, `zstd` 0.13.4, `zstd-safe` 7.4.2 y `zstd-sys` 2.2.0. Se mantienen visibles los avisos restantes de la cadena ZIP de compilación de Sherpa; no se añaden excepciones a la auditoría. Los paquetes de Windows utilizan la biblioteca nativa precompilada y verificada.
- Pruebas nativas de la aplicación: 669 aprobadas y 7 omitidas. Hook: 46 aprobadas. Clippy terminó correctamente, con advertencias existentes. Auditoría de JavaScript: cero vulnerabilidades.
- Comprobación de TypeScript y compilación de la interfaz correctas.
- Suite completa: 653 pruebas aprobadas y 7 omitidas, sin fallos, incluidos el adelanto de letras, las copias de configuración, el destino de cada tarjeta, el contenido del historial, las preguntas síncronas y asíncronas de Codex, la selección explícita del origen de una sesión, el reloj y el guardado de la hora elegida.
- Las alarmas se prueban con el límite absoluto de 15 segundos, cola de tareas, lectura del aviso correcto, posposición de 5 y 10 minutos al cruzar medianoche, conservación de cadencia, guardado fallido, botones de una tarjeta desactualizada y llegada de permisos mientras se guarda. La prueba de entrega comprueba que posponer genera una nueva aparición sin leer con su hora real.
- 46 pruebas del hook y 13 de asociación de ventanas aprobadas; nueve pruebas de Codex verifican también la confirmación de preguntas, sus respuestas y los límites entre turnos.
- Cinco pruebas nativas de configuración verifican exclusión de credenciales, validación, restauración portable, conservación de permisos del equipo y recuperación de escrituras interrumpidas. También se comprueba el diálogo de exportación de notas y JSON.
- Revisión visual del centro horizontal y lateral, filtros activos, lectura de detalles y cabecera con ambos indicadores de consumo.
- Pruebas de límite y persistencia del historial, orden cronológico, combinación de filtros, renderizado seguro del texto y solicitudes caducadas.
