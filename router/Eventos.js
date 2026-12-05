const express = require('express');
const routerEventos = express.Router();
const { checkRole, checkPermiso } = require('../middlewares/auth');
const eventosController = require('../controllers/eventosController');
const estadisticasController = require('../controllers/estadisticasController');
const programaController = require('../controllers/programaController');
const boletaController = require('../controllers/boletaController');
const calificacionJuecesController = require('../controllers/calificacionJuecesController');
const cambiosController = require('../controllers/cambiosController');
const porteriaController = require('../controllers/porteriaController');
const panelesController = require('../controllers/panelesController');
const atletasController = require('../controllers/atletasController');
const inscripcionController = require('../controllers/inscripcionController');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage() });
const { cacheMiddleware } = require('../services/cache');
const { listarJuecesDePanel } = require('../services/funcionesService');

// A. LISTADO GLOBAL — cache 60 seg (cambia al crear/actualizar eventos)
routerEventos.get('/competencias', checkPermiso('eventos', 'ver'), cacheMiddleware(60), eventosController.listarEventos);

routerEventos.get('/', (req, res) => {
    res.redirect('/eventos/competencias');
});

// HISTÓRICO — cache 30 min (solo añade datos al cerrar eventos)
routerEventos.get('/historico', cacheMiddleware(1800), eventosController.verHistorico);
routerEventos.get('/:id/resultados', inscripcionController.resultadosCompletos);
routerEventos.get('/:id/resultados-publicos', eventosController.verResultadosPublicos);
routerEventos.get('/:id/resultados-publicos/exportar.xlsx', eventosController.exportarResultadosExcel);

// Jueces marcados, para el modal de paneles (antes que '/:id')
routerEventos.get('/jueces-disponibles', checkPermiso('panel_jueces', 'ver'), async (req, res) => {
    try {
        res.json({ ok: true, jueces: await listarJuecesDePanel() });
    } catch (error) {
        res.status(500).json({ ok: false, error: error.message });
    }
});

// PANELES DE JUECES
routerEventos.get('/:id/jueces', checkRole(['admin']), panelesController.verPaginaPaneles);
routerEventos.get('/:id/paneles', checkRole(['admin']), panelesController.listarPaneles);
routerEventos.post('/:id/paneles', checkRole(['admin']), panelesController.crearPanel);
routerEventos.put('/:id/paneles/:panelId/sillas', checkRole(['admin']), panelesController.guardarSillas);

// DASHBOARD DEL EVENTO
routerEventos.get('/:id', checkPermiso('eventos', 'ver'), eventosController.verDashboardEvento);

// CENTRO DE MANDO: programa de competencia
routerEventos.get('/:id/centro-mando', checkPermiso('programa', 'ver'), eventosController.verCentroMando);
routerEventos.post('/:id/cerrar', checkPermiso('eventos', 'editar'), eventosController.cerrarCompetencia);

// AUDITORÍA FINANCIERA
routerEventos.get('/:id/recaudacion', checkPermiso('finanzas', 'ver'), eventosController.verAuditoriaRecaudacion);

// EDITAR EVENTO
routerEventos.get('/editar/:id', checkPermiso('eventos', 'editar'), eventosController.verEditarEvento);
routerEventos.post('/editar/:id', checkPermiso('eventos', 'editar'), upload.fields([
    { name: 'banner_evento', maxCount: 1 },
    { name: 'banner_pesaje', maxCount: 1 }
]), eventosController.actualizarEvento);

// PRODUCCIÓN: Pantalla LED de entrada de atleta
routerEventos.get('/:idEvento/entrada/:idAtleta', checkPermiso('produccion', 'ver'), atletasController.verEntradaAtleta);

// PREPARACIÓN DE EVENTO
routerEventos.get('/preparacion-evento/:id', checkPermiso('preparacion', 'editar'), eventosController.prepararEventoPage);

// MONITOR MC
routerEventos.get('/:id/monitor-mc', checkPermiso('monitor_mc', 'ver'), eventosController.verMonitorMC);
routerEventos.post('/:id/mc-siguiente-resultado', checkPermiso('monitor_mc', 'ver'), eventosController.avanzarColaResultadosMC);

routerEventos.get('/:id/preparacion', checkPermiso('preparacion', 'editar'), eventosController.prepararEventoPage);
routerEventos.post('/preparacion/oficializar', checkPermiso('preparacion', 'editar'), eventosController.oficializarPreparacion);
routerEventos.get('/:id/programa', checkPermiso('preparacion', 'editar'), programaController.verEditorPrograma);
routerEventos.post('/:id/programa', checkPermiso('preparacion', 'editar'), programaController.guardarPrograma);
routerEventos.post('/:id/programa/invitados', checkPermiso('preparacion', 'editar'), programaController.agregarInvitado);
routerEventos.delete('/:id/programa/invitados/:invitadoId', checkPermiso('preparacion', 'editar'), programaController.eliminarInvitado);

// Cambios de categoría hasta que empieza la votación
routerEventos.get('/:id/cambios', checkPermiso('preparacion', 'editar'), cambiosController.verCambios);
routerEventos.get('/:id/cambios/atletas', checkPermiso('preparacion', 'editar'), cambiosController.buscarAtletas);
routerEventos.get('/:id/cambios/elegibles', checkPermiso('preparacion', 'editar'), cambiosController.categoriasElegibles);
routerEventos.post('/:id/cambios/mover', checkPermiso('preparacion', 'editar'), cambiosController.moverCategoria);
routerEventos.post('/:id/cambios/quitar', checkPermiso('preparacion', 'editar'), cambiosController.quitarDeCategoria);
routerEventos.post('/:id/cambios/agregar', checkPermiso('preparacion', 'editar'), cambiosController.agregarACategoria);
routerEventos.get('/:id/programa-oficial', checkPermiso('programa', 'ver'), eventosController.verProgramaOficial);
routerEventos.get('/:id/programa-resumido', checkPermiso('programa', 'ver'), eventosController.verProgramaResumido);

// MESA DE CÓMPUTO
routerEventos.get('/:id/computo/:eventoCatId', checkPermiso('computo', 'ver'), estadisticasController.verMesaComputo);
routerEventos.get('/:id/mesa-tecnica-actual', checkPermiso('computo', 'ver'), estadisticasController.verMesaComputoActual);
routerEventos.get('/:id/presidente-mesa-actual', checkPermiso('computo', 'ver'), estadisticasController.verPresidenteMesaActual);

// INYECTAR JUECES AL MC
routerEventos.post('/:id/inyectar-jueces-mc', checkPermiso('computo', 'editar'), eventosController.inyectarJuecesMC);

// VOTACIÓN: el juez accede a su boleta — se mantiene checkRole estático
// Enlace único para los jueces: sin sesión se pide la clave y se vuelve a la boleta.
const entrarYVolver = (req, res, next) => (res.locals.user ? next() : res.redirect('/login?next=' + encodeURIComponent(req.baseUrl + req.path)));
routerEventos.get('/:id/votacion', entrarYVolver, checkRole(['admin', 'juez']), boletaController.verBoleta);
routerEventos.post('/:id/votacion', checkRole(['admin', 'juez']), boletaController.enviarBoleta);
routerEventos.get('/:id/votacion/avisos', checkRole(['admin', 'juez']), boletaController.verAvisos);
routerEventos.get('/:id/votacion/calificaciones', checkRole(['admin', 'juez']), calificacionJuecesController.misCalificaciones);
routerEventos.post('/:id/votacion/calificaciones/visto', checkRole(['admin', 'juez']), calificacionJuecesController.marcarVistas);

// REPORTE OFICIAL
routerEventos.get('/:id/reporte-oficial', (req, res) => res.redirect(`/eventos/${encodeURIComponent(req.params.id)}/resultados`));

// DIPLOMA DIGITAL (público por atleta)
routerEventos.get('/atleta/:idAtleta/evento/:idEvento/diploma', eventosController.verDiplomaAtleta);

// VALIDACIÓN DE LOGRO (escaneo QR — público)
routerEventos.get('/validar-logro/:idCompetidor', eventosController.validarLogroPublico);

// CERTIFICADO OFICIAL: atleta accede al suyo — se mantiene checkRole estático
routerEventos.get('/atleta/:idAtleta/evento/:idEvento/certificado-oficial', checkRole(['admin', 'atleta', 'estadistico']), eventosController.verCertificadoOficial);

// BACKSTAGE
routerEventos.get('/:id/backstage', checkPermiso('backstage', 'ver'), eventosController.verBackstage);
routerEventos.get('/:id/backstage-seguridad', checkPermiso('backstage', 'ver'), porteriaController.verPorteria);
routerEventos.get('/:id/porteria/buscar', checkPermiso('backstage', 'ver'), porteriaController.buscarPersonas);
routerEventos.get('/:id/validar-acceso/:idPersona', checkPermiso('backstage', 'ver'), porteriaController.validarAcceso);

// DJ Y BROADCAST
routerEventos.get('/:id/dj-consola', checkPermiso('dj', 'ver'), eventosController.verDJConsola);
routerEventos.get('/:id/broadcast-live', checkPermiso('vmd', 'ver'), eventosController.verBroadcastLive);
routerEventos.post('/:id/broadcast-live/pantalla', checkPermiso('vmd', 'editar'), eventosController.transmitirPantalla);

// LOWER THIRD: Overlay para OBS/vMix (sin auth)
routerEventos.get('/:id/lower-third', eventosController.verLowerThird);

// FOTOGRAFÍA
routerEventos.get('/fotografia/gestion-atletica/:id', checkPermiso('fotografo', 'ver'), eventosController.verGestionFotografia);

// RUTAS FINANCIERAS
routerEventos.post('/ingreso-extra', checkPermiso('finanzas', 'crear'), eventosController.registrarIngresoExtra);
routerEventos.post('/gasto-operativo', checkPermiso('finanzas', 'crear'), upload.single('recibo_foto'), eventosController.registrarGastoOperativo);

// ELIMINAR EVENTO (admin only)
routerEventos.post('/:id/eliminar', checkRole(['admin']), eventosController.eliminarEvento);

module.exports = routerEventos;
