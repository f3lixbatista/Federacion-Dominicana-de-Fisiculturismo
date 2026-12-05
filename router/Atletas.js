const express = require('express');
const router = express.Router();
const { requireAuth, checkRole, checkPermiso } = require('../middlewares/auth');
const atletasController = require('../controllers/atletasController');
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage() });
const { cacheMiddleware } = require('../services/cache');
const perfilAtletaController = require('../controllers/perfilAtletaController');
const { LIMITE_BYTES } = require('../services/documentoIdentidadService');

// Subidas con tope de tamaño que responden JSON: los formularios que las usan no esperan una página de error.
const conTope = (campos) => {
    const recibir = multer({ storage: multer.memoryStorage(), limits: { fileSize: LIMITE_BYTES, files: campos.length } }).fields(campos);
    return (req, res, next) => recibir(req, res, (error) => {
        if (!error) return next();
        const mensaje = error.code === 'LIMIT_FILE_SIZE' ? 'El archivo pesa más de 5 MB.' : 'No se pudo recibir el archivo.';
        res.status(400).json({ estado: false, mensaje });
    });
};
const unComprobante = [conTope([{ name: 'comprobante', maxCount: 1 }]), (req, res, next) => {
    req.file = req.files?.comprobante?.[0];
    next();
}];

// 1. RUTA DE AFILIACIÓN (Fuera de requireAuth)
router.post('/solicitar-afiliacion', atletasController.solicitarAfiliacion);

// 2. Middleware de protección para el resto de rutas
router.use(requireAuth);

// Comprobante de membresía (afiliación web y renovación)
router.post('/subir-comprobante-membresia', unComprobante, atletasController.subirComprobanteMembresía);
router.post('/perfil/datos', perfilAtletaController.actualizarMisDatos);
router.post('/perfil/documento-identidad', conTope([{ name: 'frente', maxCount: 1 }, { name: 'dorso', maxCount: 1 }]), perfilAtletaController.subirMiDocumento);

// Rutas de Perfil (Accesibles para el Atleta logueado)
router.get('/perfil', atletasController.verPerfilPropio);
router.post('/perfil/actualizar-team', atletasController.actualizarTeamPropio);
router.post('/perfil/subir-foto', upload.single('imagen'), atletasController.subirPublicacion);
router.post('/perfil/foto-oficial', upload.single('foto'), atletasController.actualizarFotoPerfil);
router.post('/perfil/subir-musica', upload.single('musica'), atletasController.subirMusicaCompetidor);
router.post('/perfil/like', atletasController.darLikePublicacion);
router.post('/perfil/comentar', atletasController.comentarPublicacion);
// Comprobante: el atleta accede a su propio recurso → se mantiene checkRole estático
router.get('/mi-comprobante/:idEvento', checkRole(['atleta', 'admin']), atletasController.verComprobanteInscripcion);
router.post('/validar-afiliacion', checkPermiso('atletas', 'editar'), atletasController.validarAfiliacion);

// Rutas Administrativas — cache 60 seg para la lista (invalidar al crear/editar atleta)
router.get('/', checkPermiso('atletas', 'ver'), cacheMiddleware(60), atletasController.listarAtletas);
router.get('/crear', atletasController.mostrarFormularioCrear);
router.post('/crear', checkPermiso('atletas', 'crear'), upload.none(), atletasController.crearAtleta);
router.get('/:id', checkPermiso('atletas', 'ver'), atletasController.detalleAtleta);
router.delete('/:id', checkPermiso('atletas', 'eliminar'), atletasController.eliminarAtleta);
router.put('/:id', checkPermiso('atletas', 'editar'), atletasController.actualizarAtleta);

module.exports = router;
