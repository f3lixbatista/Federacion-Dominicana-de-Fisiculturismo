const express = require('express');
const router = express.Router();
const { checkPermiso, checkRole } = require('../middlewares/auth');
const estadisticasController = require('../controllers/estadisticasController');
const absolutosController = require('../controllers/absolutosController');
const boletaController = require('../controllers/boletaController');
const desempateController = require('../controllers/desempateController');
const calificacionJuecesController = require('../controllers/calificacionJuecesController');
const abierta = estadisticasController.conCompetenciaAbierta;

// 1. VISTA PRINCIPAL DE ESTADÍSTICAS (LISTAR CATEGORÍAS/EVENTOS)
router.get('/', estadisticasController.listarEstadisticas);

// RUTAS ESTÁTICAS (deben ir ANTES que /:id para que Express no las intercepte)

// 4. MESA DE CÓMPUTO PARA UNA CATEGORÍA ESPECÍFICA
router.get('/mesa-computo/:eventoCatId', checkPermiso('computo', 'ver'), estadisticasController.verMesaComputo);

router.post('/guardar-voto', checkPermiso('computo', 'editar'), abierta, estadisticasController.guardarVoto);

// 5. OFICIALIZAR CATEGORÍA Y GUARDAR RESULTADOS FINALES
router.post('/oficializar-categoria', checkPermiso('computo', 'editar'), abierta, estadisticasController.oficializarCategoria);

// 7. MESA DE CÓMPUTO ESPECÍFICA PARA ABSOLUTOS
router.get('/mesa-computo-absoluto', checkPermiso('computo', 'ver'), absolutosController.verMesaComputoAbsoluto);

// 8. OFICIALIZAR GANADOR ABSOLUTO (Inyección de puntos a Team)
router.post('/oficializar-absoluto', checkPermiso('computo', 'editar'), abierta, absolutosController.oficializarAbsoluto);
router.post('/absoluto-mc', checkPermiso('computo', 'editar'), abierta, absolutosController.enviarAbsolutoMC);

// 10. PANEL DEL PRESIDENTE DE MESA
router.get('/presidente-mesa/:eventoCatId', checkPermiso('computo', 'ver'), estadisticasController.soloEstadisticaOPresidente, estadisticasController.verPresidenteMesa);

// 13. COMPARACIÓN TOP 5 — Vista del Juez (tablet)
router.get('/comparacion/:eventoCatId', checkPermiso('computo', 'ver'), estadisticasController.verComparacionJuez);

// 14. GUARDAR SELECCIÓN TOP 5 DE UN JUEZ
router.post('/guardar-top5', checkPermiso('computo', 'crear'), estadisticasController.guardarTop5);

router.post('/llamar-top5', checkPermiso('computo', 'crear'), estadisticasController.soloEstadisticaOPresidente, estadisticasController.llamarTop5);
router.get('/top5/:eventoCatId', checkPermiso('computo', 'ver'), estadisticasController.soloEstadisticaOPresidente, estadisticasController.obtenerTop5);
router.post('/pedir-desempate', checkPermiso('computo', 'editar'), abierta, desempateController.pedirDesempate);
router.post('/cancelar-desempate', checkPermiso('computo', 'editar'), abierta, desempateController.cancelarDesempate);
router.post('/marcar-finalistas', checkPermiso('computo', 'editar'), abierta, estadisticasController.marcarFinalistas);

// 15. ENVIAR CLASIFICADOS AL MC Y BACKSTAGE
router.post('/enviar-clasificados-mc', checkPermiso('computo', 'editar'), abierta, estadisticasController.enviarClasificadosMC);
router.post('/resultados-mc', checkPermiso('computo', 'editar'), abierta, estadisticasController.enviarResultadosMC);

// COLA DE RESULTADOS FINALES (Mesa Técnica → Monitor MC, por tandas)
router.post('/agregar-cola-resultados', checkPermiso('computo', 'editar'), abierta, estadisticasController.agregarColaResultados);
router.post('/enviar-cola-resultados', checkPermiso('computo', 'editar'), abierta, estadisticasController.enviarColaResultados);

// 11. IMPRESIÓN MASIVA DE CERTIFICADOS
router.get('/imprimir-certificados/:eventoId', checkPermiso('reportes', 'ver'), estadisticasController.imprimirCertificadosMasivos);

// 12. PREVISUALIZACIÓN DE CERTIFICADO PARA EL STAFF
router.get('/certificado-preview/:idCompetidor', checkPermiso('reportes', 'ver'), estadisticasController.verCertificadoPreview);

// RUTAS CON PARÁMETROS DINÁMICOS (van al final para no interceptar rutas estáticas)

// 2. VISTA DE CÁLCULOS PARA UN EVENTO ESPECÍFICO
router.get('/:id', estadisticasController.verCalculosEvento);

// 3. CÁLCULO FINAL DE POSICIONES OFICIALES (Regla IFBB - Extremas eliminadas)
router.post('/:id/calcular/:catId', checkPermiso('computo', 'editar'), estadisticasController.calcularPosiciones);

// 6. DETECTOR DE CAMPEONES Y GESTIÓN DE ABSOLUTOS
router.get('/:idEvento/absolutos', checkPermiso('computo', 'editar'), absolutosController.verGestionAbsolutos);

// IMPRESIÓN OFICIAL DE RESULTADOS DE ABSOLUTOS
router.get('/:idEvento/imprimir-absolutos', checkPermiso('reportes', 'ver'), absolutosController.imprimirResultadosAbsolutos);
router.get('/:idEvento/imprimir-certificados-absolutos', checkPermiso('reportes', 'ver'), absolutosController.imprimirCertificadosAbsolutos);
router.get('/:idEvento/boleta-absoluto', checkPermiso('computo', 'ver'), boletaController.verBoletaAbsoluto);

// La auditoría de votación vive ahora en la Mesa Técnica.
router.get('/:idEvento/mesa-estadisticas', (req, res) => res.redirect(`/eventos/${encodeURIComponent(req.params.idEvento)}/mesa-tecnica-actual`));

// Calificación de jueces: por ahora solo estadísticos, ejecutivos y administración
router.get('/:idEvento/calificacion-jueces', checkRole(['estadistico', 'ejecutivo']), calificacionJuecesController.verCalificacionJueces);
router.post('/:idEvento/calificacion-jueces/enviar', checkRole(['estadistico']), calificacionJuecesController.enviarCalificaciones);

// Boletas pequeñas para cortar, 9 por hoja
router.get('/:idEvento/boletas-cortar', checkPermiso('pesaje', 'ver'), boletaController.verBoletasPapel);

// 9. GENERAR BOLETAS DE VOTACIÓN MASIVAS (PARA IMPRESIÓN FÍSICA)
router.get('/:idEvento/imprimir-boletas', checkPermiso('pesaje', 'ver'), estadisticasController.imprimirBoletas);

module.exports = router;
