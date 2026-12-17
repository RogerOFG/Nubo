# Próxima versión — cambios locales pendientes de publicar

Los cambios publicados en 0.5.17 están documentados en [las notas de la versión](releases/windows-0.5.17.md).

- Windows vuelve a colocar la isla por encima de ventanas normales que la oculten sin tomar el foco. Respeta las aplicaciones a pantalla completa.
- Los avisos de agentes y alarmas esperan su turno mientras respondes una pregunta, lees otra alerta o editas tareas. Los permisos vencidos se retiran de la cola.
- Finalizaciones en primer plano: consulta de solo lectura de la ventana de origen. Si coincide, aviso compacto de 6 segundos con color del agente, confirmación y adelanto del mensaje, sin abrir la isla. Los avisos permanecen en el historial.
- Si no se puede identificar la ventana, se conserva la alerta habitual. Preguntas, permisos y alarmas mantienen su prioridad. El plazo de consulta es de 300 ms y se descartan resultados si el agente ya empezó otra actividad.
- Windows identifica sesiones de terminal mediante su HWND y PID registrados. Antigravity y Codex en ChatGPT también admiten la detección de su aplicación en primer plano; no se deduce una terminal por el nombre del proyecto.
- Corregida la detección en primer plano de Claude Desktop (incluida su instalación de Microsoft Store): se reconoce claude.exe aunque la sesión no tenga una ventana de terminal asociada.
- Revisión común de las finalizaciones de Claude Code y los diez agentes del catálogo. El catálogo de aplicaciones de origen tiene una prueba de cobertura para evitar omisiones; los agentes de terminal usan la asociación registrada por el hook.
- Se reconoce el propietario de una terminal con una sola ventana cuando falta el HWND exacto. Si hay varias ventanas del mismo propietario, se exige la asociación exacta para evitar avisos silenciosos en la ventana equivocada.
- Se consulta directamente el proceso de primer plano, en lugar de enumerar todos los procesos, y el límite de consulta pasa a 1,2 segundos. El registro local distingue detección positiva, negativa, error y agotamiento del plazo sin guardar el texto de la conversación.
- Los resultados atrasados de un turno anterior no reemplazan una alerta nueva ni una solicitud que requiere respuesta. No se han realizado pruebas reales de agentes que no están instalados: se verifican su catálogo y el flujo común con pruebas automatizadas.
- Diagnóstico de desaparición de la isla con el proceso activo: errores de arranque e interfaz registrados localmente por tipo y ubicación, sin registrar el mensaje de excepción. El bucle de dibujo libera su estado al fallar y reintenta con espera progresiva, evitando quedar bloqueado por una excepción transitoria. La causa exacta del incidente observado sigue sin confirmarse con los registros anteriores.
- Corregida una colisión CSS entre la categoría Nubo del historial y el canvas del avatar: los avisos de esa categoría ya no heredan el tamaño de 70x70 ni la desactivación de clics del dibujo. Verificación visual y prueba de regresión para las cinco categorías.
- Ajuste del arranque en monitores con escalas diferentes: colocar primero la isla, comprobar el zoom durante un período acotado y mostrarla después. Se repite la estabilización al cambiar de pantalla y se registra el DPR final para diagnosticar arranques con tamaño incorrecto.
- Persistencia de la categoría y del filtro de no leídas del centro de notificaciones en settings.json. Se restauran incluso cuando los ajustes llegan después de construir la vista, y se incluyen en las copias de configuración. Los cambios de filtro ya no se pierden al reiniciar.
- El selector de recuperación de sesiones CLI excluye Claude Desktop. Los agentes de aplicación conservan su apertura propia. Si solo hay una ventana válida, se abre y recuerda directamente; con varias ventanas se mantiene el selector. Los fallos de apertura no marcan el aviso como leído.

- La detección de finalización en primer plano recupera la identidad de sesiones CLI desde sus metadatos locales cuando el hook ya salió, sin activar ventanas. Verifica sesión, PID, fecha de creación y usuario; conserva el aviso grande si la ventana no se puede identificar.

- Letras Enhanced LRC: las marcas de tiempo por palabra ya no se muestran como texto; se conservan las palabras, los tiempos de línea y el adelanto de 1 s.

- Con OK Nubo desactivado, Flow carga Parakeet en segundo plano al iniciar la captura del dictado. Activar el atajo, reanudar Nubo o descargar el modelo ya no lo carga en memoria. Se mantiene la liberación tras cinco minutos de inactividad.

- Los instaladores EXE y MSI de Windows dejan de crear accesos directos en el escritorio, también en instalaciones silenciosas. Se mantiene el menú Inicio.

- Abrir terminal reutiliza la ventana elegida manualmente para nuevas sesiones del mismo agente y carpeta mientras siga disponible. La ventana identificada directamente por la sesión conserva prioridad.
 - El resumen semanal cancela cualquier cuenta atrás al abrirse y vuelve al terminar o vencer una solicitud de permiso que lo interrumpió. Se mantiene abierto hasta que el usuario lo cierre o cambie de vista.
