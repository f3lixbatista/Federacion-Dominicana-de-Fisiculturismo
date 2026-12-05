// Lo que el atleta con sesión hace sobre su propia ficha. El id sale siempre de la sesión.
const { supabaseAdmin } = require('../config/supabase');
const { invalidarPrefijo } = require('../services/cache');
const { buscarAtletaPorDocumento } = require('../services/idfdffService');
const documentos = require('../services/documentoIdentidadService');
const { camposBloqueados, cambiosPermitidos, DatosInvalidos, COLUMNAS } = require('../services/datosAtletaService');

const SIN_FICHA = 'Primero completa tu afiliación.';

const actualizarMisDatos = async (req, res) => {
    const id = res.locals.user.id;
    try {
        const { data: atleta, error } = await supabaseAdmin.from('atletas').select(COLUMNAS).eq('id', id).maybeSingle();
        if (error) throw error;
        if (!atleta) return res.status(404).json({ estado: false, mensaje: SIN_FICHA });

        const cambios = cambiosPermitidos(req.body, atleta, await camposBloqueados(id, atleta));
        if (!Object.keys(cambios).length) return res.json({ estado: true, mensaje: 'No había cambios que guardar.' });

        if (cambios.cedula || cambios.pasaporte) {
            const repetido = await buscarAtletaPorDocumento({ cedula: cambios.cedula, pasaporte: cambios.pasaporte, excluirId: id });
            if (repetido) return res.status(409).json({ estado: false, mensaje: 'Ese documento ya está registrado a nombre de otro atleta. Escribe a la federación.' });
        }

        const { error: errGuardar } = await supabaseAdmin.from('atletas').update(cambios).eq('id', id);
        if (errGuardar) throw errGuardar;
        if (cambios.nombre) await supabaseAdmin.from('profiles').update({ nombre: cambios.nombre }).eq('id', id);

        invalidarPrefijo('/atletas');
        res.json({ estado: true, mensaje: 'Datos actualizados.' });
    } catch (error) {
        if (error instanceof DatosInvalidos) return res.status(400).json({ estado: false, mensaje: error.message });
        console.error('Error actualizando datos del atleta:', error.message);
        res.status(500).json({ estado: false, mensaje: 'No se pudieron guardar los datos.' });
    }
};

const subirMiDocumento = async (req, res) => {
    const id = res.locals.user.id;
    try {
        const { data: atleta, error } = await supabaseAdmin.from('atletas').select('id').eq('id', id).maybeSingle();
        if (error) throw error;
        if (!atleta) return res.status(404).json({ estado: false, mensaje: SIN_FICHA });

        await documentos.guardar(id, req.body.tipo, req.files);
        res.json({ estado: true, mensaje: 'Documento recibido.' });
    } catch (error) {
        if (error instanceof documentos.DocumentoInvalido) return res.status(400).json({ estado: false, mensaje: error.message });
        console.error('Error guardando documento de identidad:', error.message);
        res.status(500).json({ estado: false, mensaje: 'No se pudo guardar el documento. Intenta de nuevo.' });
    }
};

module.exports = { actualizarMisDatos, subirMiDocumento };
